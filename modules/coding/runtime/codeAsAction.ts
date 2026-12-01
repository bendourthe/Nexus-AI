import { runCodeAsAction, type CodeAsActionRequest, type CodeAsActionResult, type GuardedCodeActionPort } from "../../../core/project/codeAsAction.js";
import { createHeadlessTools, type HeadlessToolContext } from "./headlessTools.js";
import type { HeadlessConfirmFn } from "./headlessGuards.js";

/** Reuse one adapter per project so competing action batches share its lane. */
export function createGuardedCodeActionPort(options: {
  readonly context: HeadlessToolContext;
  readonly revision: () => string | Promise<string>;
  readonly confirm?: HeadlessConfirmFn;
}): GuardedCodeActionPort {
  const context = { ...options.context, ...(options.context.workspaceRoots ? { workspaceRoots: Object.freeze([...options.context.workspaceRoots]) } : {}) };
  let lane: Promise<unknown> = Promise.resolve();
  return {
    revision: options.revision,
    execute(action, expectedRevision, signal) {
      const execute = async (): Promise<CodeAsActionResult & { readonly revision?: string }> => {
        if (signal?.aborted || context.signal?.aborted) return { ok: false, deny: "cancelled" };
        if (await options.revision() !== expectedRevision) return { ok: false, deny: "conflict", output: "The project changed before the file action." };
        const combined = signal && context.signal ? AbortSignal.any([signal, context.signal]) : signal ?? context.signal;
        const tools = createHeadlessTools({ guards: {
          confirm: options.confirm ? async (...args) => {
            if (combined?.aborted) return false;
            let cancel: (() => void) | undefined;
            const decision = Promise.resolve().then(() => options.confirm!(...args));
            const cancelled = new Promise<boolean>((resolve) => {
              if (!combined) return;
              cancel = () => resolve(false);
              combined.addEventListener("abort", cancel, { once: true });
              if (combined.aborted) cancel();
            });
            let approved: boolean;
            try {
              approved = await Promise.race([decision, cancelled]);
            } finally {
              if (cancel) combined?.removeEventListener("abort", cancel);
            }
            if (!approved || combined?.aborted) return false;
            const currentRevision = await options.revision();
            return !combined?.aborted && currentRevision === expectedRevision;
          } : undefined,
        } });
        const tool = tools.find((candidate) => candidate.name === action.tool);
        if (!tool) return { ok: false, deny: "permission", output: "This file tool is unavailable in the guarded host." };
        const result = await tool.execute({ ...action.args }, { ...context, signal: combined });
        if (!result.success) return { ok: false, deny: combined?.aborted ? "cancelled" : "permission", output: result.error ?? result.output };
        try {
          return { ok: true, output: result.output, revision: await options.revision() };
        } catch {
          // The action already succeeded. The kernel reports its completion
          // and stops the batch when a resulting revision is unavailable.
          return { ok: true, output: result.output };
        }
      };
      const pending = lane.then(execute, execute);
      lane = pending.then(() => undefined, () => undefined);
      return pending;
    },
  };
}

/** Explicit per-call opt-in; no runtime setting and no change to JSON tools. */
export function runHeadlessCodeAsAction(
  request: CodeAsActionRequest,
  port?: GuardedCodeActionPort,
): Promise<CodeAsActionResult> {
  return runCodeAsAction(request, port);
}
