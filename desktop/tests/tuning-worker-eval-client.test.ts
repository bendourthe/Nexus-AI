import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { describe, expect, it, vi } from "vitest";

const worker = vi.hoisted(() => ({ bodies: [] as Array<Record<string, unknown> | string>, spawned: 0, banner: true }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  // A fake `evaluate --serve`: banner noise, ready line, one status per request.
  const spawn = () => {
    worker.spawned += 1;
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout, stderr: new PassThrough(), kill: vi.fn(() => { stdout.end(); child.emit("close", null); return true; }) });
    queueMicrotask(() => {
      if (worker.banner) stdout.write("Unsloth: patching\n");
      stdout.write(JSON.stringify({ ready: true, contextTokens: 32768 }) + "\n");
    });
    createInterface({ input: child.stdin }).on("line", (line) => {
      const job = JSON.parse(line) as { response: string };
      const body = worker.bodies.shift() ?? {};
      if (body === "hang") return;
      if (typeof body === "string") { stdout.write(JSON.stringify({ ok: false, error: body }) + "\n"); return; }
      writeFileSync(job.response, JSON.stringify(body));
      stdout.write(JSON.stringify({ ok: true }) + "\n");
    });
    child.stdin.on("finish", () => { stdout.end(); child.emit("close", 0); });
    return child;
  };
  return { ...actual, default: { ...actual, spawn }, spawn };
});

import { createWorkerEvalClient } from "../sidecar/src/tuning/workerEvalClient";

function evaluator() {
  const runs = mkdtempSync(join(tmpdir(), "worker-eval-"));
  return createWorkerEvalClient({ python: "python", cwd: runs, base: "base", runs, signal: new AbortController().signal });
}

async function ask(client: ReturnType<typeof evaluator>["client"]) {
  const chunks = [];
  for await (const chunk of client.streamChat({ model: "base", messages: [{ role: "user", content: "hi" }] } as never)) chunks.push(chunk);
  return chunks[0];
}

describe("worker eval client", () => {
  it("answers every turn from one resident worker and reports its measured counts", async () => {
    worker.spawned = 0;
    worker.bodies = [{ content: "a", doneReason: "stop", promptTokens: 4096, replyTokens: 12 }, { content: "b", doneReason: "length", promptTokens: 1.5 }];
    const eva = evaluator();
    await eva.ready();
    expect(eva.contextTokens()).toBe(32768);
    expect(await eva.client.inspectContextWindow?.("base")).toMatchObject({ maximumContextTokens: 32768, configuredContextTokens: 32768 });
    expect(await ask(eva.client)).toMatchObject({ done: true, done_reason: "stop", prompt_eval_count: 4096, eval_count: 12 });
    const second = await ask(eva.client);
    expect(second).not.toHaveProperty("prompt_eval_count");
    expect(second).not.toHaveProperty("eval_count");
    expect(worker.spawned).toBe(1);
    await eva.close();
  });

  it("gives the next task a fresh worker after a task timeout cancels a request", async () => {
    worker.spawned = 0;
    worker.bodies = ["hang", { content: "ok", doneReason: "stop", promptTokens: 9, replyTokens: 1 }];
    const eva = evaluator();
    const task = new AbortController();
    const pending = (async () => { for await (const _ of eva.client.streamChat({ model: "base", messages: [{ role: "user", content: "hi" }] } as never, task.signal)) { /* drain */ } })();
    await new Promise((resolve) => setTimeout(resolve, 20));
    task.abort();
    await expect(pending).rejects.toThrow("cancelled");
    expect(await ask(eva.client)).toMatchObject({ prompt_eval_count: 9 });
    expect(worker.spawned).toBe(2);
    await eva.close();
  });

  it("surfaces a typed per-request worker error and still ends cleanly", async () => {
    worker.bodies = ["tuning-eval-context-exceeded"];
    const eva = evaluator();
    await expect(ask(eva.client)).rejects.toThrow("tuning-eval-context-exceeded");
    await expect(eva.close()).resolves.toBeUndefined();
  });
});
