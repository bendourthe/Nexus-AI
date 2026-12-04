import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import * as path from "node:path";
import type { LLMClient, LLMChatRequest } from "../../../../modules/coding/llm/types.js";
import { killTree, tuningWorkerProcessOptions } from "./killTree.js";

const LOAD_TIMEOUT_MS = 5 * 60 * 1000;
// Each golden task's own time limit cancels its requests; this only catches a
// worker that hangs without the task noticing.
const REQUEST_TIMEOUT_MS = 15 * 60 * 1000;

interface Worker {
  readonly process: ChildProcessWithoutNullStreams;
  readonly exited: Promise<void>;
  readonly buffered: string[];
  readonly waiters: Array<(line: string | null) => void>;
  alive: boolean;
  fatal: string;
}

/**
 * One resident `evaluate --serve` worker per model under evaluation. Loading
 * the model once keeps a multi-turn golden task inside its time limit. A task
 * timeout cancels its request by killing the worker tree; the next request
 * starts a fresh worker. `close()` ends it.
 */
export function createWorkerEvalClient(input: { python: string; cwd: string; base: string; pins?: string; adapter?: string; runs: string; signal: AbortSignal }): { client: LLMClient; ready(): Promise<void>; contextTokens(): number; drain(): Promise<void>; close(): Promise<void> } {
  let current: Worker | undefined;
  let readyPromise: Promise<void> | undefined;
  /** The window the worker loaded the model with; known once `ready()` resolves. */
  let window = 0;
  let queue: Promise<unknown> = Promise.resolve();

  function start(): Worker {
    const child = spawn(input.python, ["-m", "runtimes.tuning.evaluate", "--serve", "--base-model", input.base, ...(input.pins ? ["--pins", input.pins] : []), ...(input.adapter ? ["--adapter", input.adapter] : [])], { ...tuningWorkerProcessOptions, cwd: input.cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: { ...process.env, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1" } });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-8192); });
    const kill = () => killTree(child);
    input.signal.addEventListener("abort", kill, { once: true });
    let finish!: () => void;
    const worker: Worker = { process: child, exited: new Promise<void>((resolve) => { finish = resolve; }), buffered: [], waiters: [], alive: true, fatal: "tuning-eval-worker-failed" };
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (!line.startsWith("{")) return;
      const waiter = worker.waiters.shift();
      if (waiter) waiter(line); else worker.buffered.push(line);
    });
    // State is per worker, so a late exit of a replaced worker cannot fail
    // requests that belong to its successor.
    const done = () => {
      if (!worker.alive) return;
      worker.alive = false;
      input.signal.removeEventListener("abort", kill);
      try {
        const detail = JSON.parse(stderr.trim().split(/\r?\n/).at(-1) ?? "") as { error?: unknown };
        if (typeof detail.error === "string" && /^[a-z][a-z0-9-]{0,100}$/.test(detail.error)) worker.fatal = detail.error;
      } catch { /* Raw library logs never become UI error text. */ }
      for (const waiter of worker.waiters.splice(0)) waiter(null);
      finish();
    };
    child.once("close", done);
    child.once("error", done);
    return worker;
  }

  function nextLine(worker: Worker, timeoutMs: number, timeoutError: string, signal?: AbortSignal): Promise<string> {
    const buffer = worker.buffered.shift();
    if (buffer !== undefined) return Promise.resolve(buffer);
    if (!worker.alive) return Promise.reject(new Error(input.signal.aborted ? "cancelled" : worker.fatal));
    return new Promise<string>((resolve, reject) => {
      let failure: Error | undefined;
      const stop = (error: Error) => { failure = error; killTree(worker.process); };
      const timer = setTimeout(() => stop(new Error(timeoutError)), timeoutMs);
      const abort = () => stop(new Error("cancelled"));
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      worker.waiters.push((line) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (line !== null) resolve(line);
        else reject(failure ?? new Error(input.signal.aborted ? "cancelled" : worker.fatal));
      });
    });
  }

  async function ready(): Promise<Worker> {
    input.signal.throwIfAborted();
    // After a cancelled request the old worker is being killed: wait for it to
    // release the GPU, then load a fresh one for the next task.
    if (current && !current.alive && readyPromise) {
      await current.exited;
      readyPromise = undefined;
    }
    readyPromise ??= (async () => {
      const worker = start();
      current = worker;
      const status = JSON.parse(await nextLine(worker, LOAD_TIMEOUT_MS, "tuning-eval-load-timeout")) as { ready?: unknown; contextTokens?: unknown };
      if (status.ready !== true || typeof status.contextTokens !== "number" || !Number.isSafeInteger(status.contextTokens) || status.contextTokens < 4096) throw new Error("tuning-eval-worker-failed");
      window = status.contextTokens;
    })();
    await readyPromise;
    return current!;
  }

  async function generate(request: LLMChatRequest, signal?: AbortSignal) {
    input.signal.throwIfAborted();
    signal?.throwIfAborted();
    const worker = await ready();
    const dir = mkdtempSync(path.join(input.runs, "eval-"));
    const requestPath = path.join(dir, "request.json");
    const responsePath = path.join(dir, "response.json");
    writeFileSync(requestPath, JSON.stringify(request));
    worker.process.stdin.write(JSON.stringify({ request: requestPath, response: responsePath }) + "\n");
    const status = JSON.parse(await nextLine(worker, REQUEST_TIMEOUT_MS, "tuning-eval-timeout", signal)) as { ok?: unknown; error?: unknown };
    input.signal.throwIfAborted();
    signal?.throwIfAborted();
    if (status.ok !== true) throw new Error(typeof status.error === "string" && /^[a-z][a-z0-9-]{0,100}$/.test(status.error) ? status.error : "tuning-eval-worker-failed");
    const result = JSON.parse(readFileSync(responsePath, "utf8")) as { content?: unknown; doneReason?: unknown; promptTokens?: unknown; replyTokens?: unknown };
    if (typeof result.content !== "string" || (result.doneReason !== "stop" && result.doneReason !== "length")) throw new Error("tuning-eval-response-invalid");
    // The agent loop verifies prompt integrity from these counters; without
    // them every full agent prompt is refused before an answer is accepted.
    const count = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);
    const prompt = count(result.promptTokens);
    const reply = count(result.replyTokens);
    return { message: { role: "assistant" as const, content: result.content }, done: true, done_reason: result.doneReason, ...(prompt === undefined ? {} : { prompt_eval_count: prompt }), ...(reply === undefined ? {} : { eval_count: reply }) };
  }

  // The worker answers strictly in order, so requests never overlap.
  function serialized(request: LLMChatRequest, signal?: AbortSignal) {
    const next = queue.then(() => generate(request, signal));
    queue = next.catch(() => undefined);
    return next;
  }

  return {
    client: {
      async checkHealth() { return !input.signal.aborted; },
      async listModels() { return []; },
      async inspectContextWindow(model) {
        await ready();
        return { model, loadedContextTokens: window, maximumContextTokens: window, configuredContextTokens: window };
      },
      async *streamChat(request, signal) { yield await serialized(request, signal); },
    },
    async ready() { await ready(); },
    contextTokens() { return window; },
    async drain() { await queue; },
    async close() {
      await queue;
      const worker = current;
      if (!worker?.alive) { await worker?.exited; return; }
      worker.process.stdin.end();
      const timer = setTimeout(() => killTree(worker.process), 30000);
      await worker.exited;
      clearTimeout(timer);
    },
  };
}
