/**
 * Opt-in code-as-action kernel. Each run uses a disposable worker and a
 * separate QuickJS WebAssembly module, without Node or browser capabilities.
 *
 * Opt-in per run. Direct filesystem and network from the worker are rejected.
 * Mutating operations must still pass PermissionTiers + ConfirmationGate at
 * the composition root; this module only enforces the sandbox contract.
 */

import { Worker } from "node:worker_threads";
import { CODE_ACTION_WORKER_SOURCE } from "./codeActionWorker.js";

export type CodeAsActionDeny = "fs" | "network" | "timeout" | "disabled" | "invalid" | "resource" | "cancelled" | "execution" | "permission" | "conflict";

export interface CodeAsActionRequest {
  readonly source: string;
  readonly enabled?: boolean;
  readonly timeoutMs?: number;
  readonly allowFs?: boolean;
  readonly allowNetwork?: boolean;
  readonly language?: "javascript" | "query";
  readonly data?: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

export interface CodeAsActionResult {
  readonly ok: boolean;
  readonly deny?: CodeAsActionDeny;
  readonly output?: string;
  /** Acknowledged successes, not a claim that a failed operation had no effect. */
  readonly completedActions?: number;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_SOURCE_BYTES = 65_536;
const MAX_DATA_BYTES = 262_144;
const MAX_ACTIVE_RUNS = 2;
let activeRuns = 0;

export interface CodeActionTool {
  readonly tool: "read_file" | "write_file" | "edit_file" | "create_file";
  readonly args: Readonly<Record<string, unknown>>;
}

/** Implemented by the host using its existing permission/confirmation owner. */
export interface GuardedCodeActionPort {
  revision(): string | Promise<string>;
  execute(action: CodeActionTool, expectedRevision: string, signal?: AbortSignal): Promise<CodeAsActionResult & { readonly revision?: string }>;
}

function runIsolate(req: CodeAsActionRequest, timeoutMs: number, data: string): Promise<CodeAsActionResult> {
  return new Promise((resolve) => {
    let worker: Worker;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: CodeAsActionResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.signal?.removeEventListener("abort", abort);
      const released = (): void => { resolve(result); };
      void worker.terminate().then(released, released);
    };
    const abort = (): void => finish({ ok: false, deny: "cancelled" });
    try {
      worker = new Worker(CODE_ACTION_WORKER_SOURCE, {
        eval: true, execArgv: [], env: {},
        resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
        workerData: { source: req.source, data, language: req.language ?? "javascript", timeoutMs, moduleRoot: __filename },
      });
    } catch {
      resolve({ ok: false, deny: "execution", output: "The isolated worker could not start." });
      return;
    }
    worker.on("message", (result: CodeAsActionResult) => finish(req.signal?.aborted ? { ok: false, deny: "cancelled" } : result));
    worker.on("error", (error) => finish({ ok: false, deny: "resource", output: error.message.slice(0, 2_048) }));
    worker.on("exit", (code) => finish({ ok: false, deny: "execution", output: `Isolated worker exited before returning a result (${code}).` }));
    timer = setTimeout(() => finish({ ok: false, deny: "timeout", output: "The isolated execution exceeded its deadline." }), timeoutMs);
    req.signal?.addEventListener("abort", abort, { once: true });
    if (req.signal?.aborted) abort();
  });
}

export async function runCodeAsAction(req: CodeAsActionRequest, port?: GuardedCodeActionPort): Promise<CodeAsActionResult> {
  req = { ...req };
  if (req.enabled !== true) {
    return { ok: false, deny: "disabled" };
  }
  if (req.allowNetwork === true) {
    return { ok: false, deny: "network" };
  }
  if (req.allowFs === true) {
    return { ok: false, deny: "fs" };
  }
  const timeout = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 10_000) {
    return { ok: false, deny: "timeout" };
  }
  if (req.signal?.aborted) return { ok: false, deny: "cancelled" };
  if (typeof req.source !== "string" || req.source.length > MAX_SOURCE_BYTES || !req.source.trim() || Buffer.byteLength(req.source, "utf8") > MAX_SOURCE_BYTES ||
    (req.language !== undefined && req.language !== "javascript" && req.language !== "query")) {
    return { ok: false, deny: "invalid", output: "Provide nonempty JavaScript or Query DSL within the 64 KiB source limit." };
  }
  let completedActions = 0;
  let dispatching = false;
  if (activeRuns >= MAX_ACTIVE_RUNS) return { ok: false, deny: "resource", output: "Both code execution slots are busy. Retry after a running program or action batch finishes." };
  activeRuns++;
  try {
    const data = JSON.stringify(req.data ?? {}, (_key, value: unknown) => {
      if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint" || (typeof value === "number" && !Number.isFinite(value))) throw new Error("Input is not JSON data.");
      return value;
    });
    if (!data || Buffer.byteLength(data, "utf8") > MAX_DATA_BYTES) return { ok: false, deny: "resource", output: "Input exceeds the 256 KiB snapshot limit." };
    let revision = port ? await port.revision() : undefined;
    if (req.signal?.aborted) return { ok: false, deny: "cancelled" };
    const result = await runIsolate(req, timeout, data);
    if (!result.ok || !result.output) return result;
    const value: unknown = JSON.parse(result.output);
    if (!value || typeof value !== "object" || !("actions" in value)) return result;
    const actions = (value as { actions: unknown }).actions;
    if (!Array.isArray(actions) || actions.length > 16 || actions.some((action: unknown) => {
      if (!action || typeof action !== "object") return true;
      const item = action as { tool?: unknown; args?: unknown };
      return !["read_file", "write_file", "edit_file", "create_file"].includes(String(item.tool)) ||
        !item.args || typeof item.args !== "object" || Array.isArray(item.args) || Object.keys(item).some((key) => key !== "tool" && key !== "args");
    })) return { ok: false, deny: "invalid", output: "Actions must contain at most 16 named file-tool requests with object arguments." };
    if (actions.length && (!port || typeof revision !== "string" || !revision)) return { ok: false, deny: "permission", output: "File actions require the host's guarded tool dispatcher and an input revision." };
    const toolResults: CodeAsActionResult[] = [];
    for (const action of actions as CodeActionTool[]) {
      if (req.signal?.aborted) return { ok: false, deny: "cancelled", completedActions };
      if (await port!.revision() !== revision) return { ok: false, deny: "conflict", completedActions, output: "The project changed during execution. Refresh its snapshot and retry." };
      dispatching = true;
      const outcome = await port!.execute(action, revision!, req.signal);
      dispatching = false;
      toolResults.push(outcome);
      if (!outcome.ok) return { ...outcome, completedActions };
      completedActions++;
      if (!outcome.revision) return { ok: false, deny: "conflict", completedActions, output: "The file action completed, but the host could not confirm its resulting revision. Inspect the project before retrying; remaining actions were not executed." };
      revision = outcome.revision;
    }
    return { ok: true, output: JSON.stringify({ value, toolResults }), completedActions };
  } catch (error) {
    return { ok: false, deny: dispatching ? "execution" : "invalid", completedActions,
      output: (dispatching ? "An action may have taken effect; inspect the project before retrying. " : "") + (error instanceof Error ? error.message.slice(0, 2_048) : "Invalid isolated request.") };
  } finally {
    activeRuns--;
  }
}
