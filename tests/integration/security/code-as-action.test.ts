import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runCodeAsAction } from "../../../core/project/codeAsAction.js";
import { createGuardedCodeActionPort, runHeadlessCodeAsAction } from "../../../modules/coding/runtime/codeAsAction.js";

let workdir: string;
let target: string;
let scratchRoot: string;
beforeEach(async () => {
  scratchRoot = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-code-action-"));
  workdir = path.join(scratchRoot, "project");
  await fs.mkdir(workdir);
  target = path.join(workdir, "file.txt");
  await fs.writeFile(target, "original");
});
afterEach(async () => { await fs.rm(scratchRoot, { recursive: true, force: true }); });
const revision = async (): Promise<string> => createHash("sha256").update(await fs.readFile(target)).digest("hex");
const source = '({actions:[{tool:"write_file",args:{path:"file.txt",content:"approved"}}],value:42})';

describe("real isolated code execution (T010)", () => {
  it("runs permitted source against a copied input snapshot", async () => {
    const data = { values: [1, 2, 3] };
    const result = await runCodeAsAction({ enabled: true, source: "input.values.push(4); input.values.reduce((a,b)=>a+b,0)", data });
    expect(result).toEqual({ ok: true, output: "10" });
    expect(data.values).toEqual([1, 2, 3]);
  });

  it("runs scoped Query DSL with literal filters, projection and a limit", async () => {
    const result = await runCodeAsAction({ enabled: true, language: "query",
      source: JSON.stringify({ from: "files", where: { type: "ts" }, select: ["path"], limit: 1 }),
      data: { files: [{ path: "a.ts", type: "ts" }, { path: "b.py", type: "py" }, { path: "c.ts", type: "ts" }] },
    });
    expect(result).toEqual({ ok: true, output: '[{"path":"a.ts"}]' });
  });

  it("keeps the validated source when the caller changes its request during revision loading", async () => {
    const request = { enabled: true, source: "42" };
    const result = await runCodeAsAction(request, { revision: () => { request.source = "while(true){}"; return "original"; },
      execute: async () => { throw new Error("No action should execute."); },
    });
    expect(result).toEqual({ ok: true, output: "42" });
  });

  it.each(["process", "require('node:fs')", "fetch('https://example.com')", "WebAssembly", "Function('return process')()", "import('node:fs')"])("denies host access through %s", async (program) => {
    const result = await runCodeAsAction({ enabled: true, source: program });
    expect(result.ok).toBe(false);
    expect(await fs.readFile(target, "utf8")).toBe("original");
  });

  it.each(["const =", "throw new Error('bad source')", "Promise.resolve(42)"])("rejects malformed or unsupported execution %s", async (program) => {
    expect((await runCodeAsAction({ enabled: true, source: program })).ok).toBe(false);
  });

  it.each(["{", '{"from":"missing"}', '{"from":"files","where":{"constructor":1}}', '{"from":"files","limit":1001}', '{"from":"files","eval":"process"}'])("rejects malformed queries %s", async (program) => {
    expect((await runCodeAsAction({ enabled: true, language: "query", source: program, data: { files: [] } })).ok).toBe(false);
  });

  it("bounds infinite computation and allows a following run", async () => {
    expect((await runCodeAsAction({ enabled: true, source: "while(true){}", timeoutMs: 100 })).deny).toBe("timeout");
    expect(await runCodeAsAction({ enabled: true, source: "40+2" })).toEqual({ ok: true, output: "42" });
  });

  it("bounds concurrent runs and releases capacity after termination", async () => {
    const first = runCodeAsAction({ enabled: true, source: "while(true){}", timeoutMs: 200 });
    const second = runCodeAsAction({ enabled: true, source: "while(true){}", timeoutMs: 200 });
    expect((await runCodeAsAction({ enabled: true, source: "42" })).deny).toBe("resource");
    await Promise.all([first, second]);
    expect(await runCodeAsAction({ enabled: true, source: "42" })).toEqual({ ok: true, output: "42" });
  });

  it.each(["Array(1000000000).fill(1)", "'x'.repeat(70000)"])("bounds guest allocation and returned output: %s", async (program) => {
    expect((await runCodeAsAction({ enabled: true, source: program })).deny).toBe("resource");
  });

  it("cancels a running worker without dispatching an action", async () => {
    const controller = new AbortController();
    const pending = runCodeAsAction({ enabled: true, source: "while(true){}", signal: controller.signal });
    controller.abort();
    expect((await pending).deny).toBe("cancelled");
    expect(await fs.readFile(target, "utf8")).toBe("original");
  });

  it("requires a guarded host for declared file effects", async () => {
    expect((await runCodeAsAction({ enabled: true, source })).deny).toBe("permission");
    expect(await fs.readFile(target, "utf8")).toBe("original");
  });

  it.each([undefined, false, true])("uses real file-tool confirmation (approval=%s)", async (approved) => {
    let asks = 0;
    const port = createGuardedCodeActionPort({ context: { workdir }, revision,
      ...(approved === undefined ? {} : { confirm: async () => { asks++; return approved; } }),
    });
    const result = await runHeadlessCodeAsAction({ enabled: true, source }, port);
    expect(result.ok).toBe(approved === true);
    expect(asks).toBe(approved === undefined ? 0 : 1);
    expect(await fs.readFile(target, "utf8")).toBe(approved === true ? "approved" : "original");
  });

  it("keeps a user edit made while approval is pending", async () => {
    const port = createGuardedCodeActionPort({ context: { workdir }, revision,
      confirm: async () => { await fs.writeFile(target, "user edit"); return true; },
    });
    expect((await runHeadlessCodeAsAction({ enabled: true, source }, port)).ok).toBe(false);
    expect(await fs.readFile(target, "utf8")).toBe("user edit");
  });

  it("serializes competing batches and refuses the stale writer", async () => {
    let asks = 0;
    const port = createGuardedCodeActionPort({ context: { workdir }, revision, confirm: async () => { asks++; return true; } });
    const results = await Promise.all(["first", "second"].map((content) => runHeadlessCodeAsAction({ enabled: true,
      source: "(" + JSON.stringify({ actions: [{ tool: "write_file", args: { path: "file.txt", content } }] }) + ")",
    }, port)));
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => result.deny === "conflict")).toHaveLength(1);
    expect(asks).toBe(1);
    expect(["first", "second"]).toContain(await fs.readFile(target, "utf8"));
  });

  it("prevents the pending write when cancellation wins during approval", async () => {
    const controller = new AbortController();
    let markAsked!: () => void;
    let decide!: (approved: boolean) => void;
    const asked = new Promise<void>((resolve) => { markAsked = resolve; });
    const decision = new Promise<boolean>((resolve) => { decide = resolve; });
    const port = createGuardedCodeActionPort({ context: { workdir }, revision, confirm: async () => { markAsked(); return decision; } });
    const pending = runHeadlessCodeAsAction({ enabled: true, source, signal: controller.signal }, port);
    await asked;
    controller.abort();
    expect((await pending).deny).toBe("cancelled");
    decide(true); // a late approval cannot revive the cancelled operation
    await Promise.resolve();
    expect(await fs.readFile(target, "utf8")).toBe("original");
  });

  it("keeps admission slots occupied while file approvals are pending", async () => {
    let markAsked!: () => void;
    let decide!: (approved: boolean) => void;
    const asked = new Promise<void>((resolve) => { markAsked = resolve; });
    const decision = new Promise<boolean>((resolve) => { decide = resolve; });
    const port = createGuardedCodeActionPort({ context: { workdir }, revision, confirm: async () => { markAsked(); return decision; } });
    const first = runHeadlessCodeAsAction({ enabled: true, source }, port);
    const second = runHeadlessCodeAsAction({ enabled: true, source }, port);
    await asked;
    expect((await runCodeAsAction({ enabled: true, source: "42" })).deny).toBe("resource");
    decide(false);
    await Promise.all([first, second]);
    expect(await fs.readFile(target, "utf8")).toBe("original");
    expect(await runCodeAsAction({ enabled: true, source: "42" })).toEqual({ ok: true, output: "42" });
  });

  it("refuses a stale compute snapshot before prompting", async () => {
    let reads = 0;
    let asks = 0;
    const port = createGuardedCodeActionPort({ context: { workdir },
      revision: async () => { if (++reads === 2) await fs.writeFile(target, "newer revision"); return revision(); },
      confirm: async () => { asks++; return true; },
    });
    expect((await runHeadlessCodeAsAction({ enabled: true, source }, port)).deny).toBe("conflict");
    expect(asks).toBe(0);
    expect(await fs.readFile(target, "utf8")).toBe("newer revision");
  });

  it("reports the completed action when a later approval is denied", async () => {
    let asks = 0;
    const port = createGuardedCodeActionPort({ context: { workdir }, revision, confirm: async () => ++asks === 1 });
    const actions = ["first", "second"].map((content) => ({ tool: "write_file", args: { path: "file.txt", content } }));
    const result = await runHeadlessCodeAsAction({ enabled: true, source: "(" + JSON.stringify({ actions }) + ")" }, port);
    expect(result.ok).toBe(false);
    expect(result.completedActions).toBe(1);
    expect(await fs.readFile(target, "utf8")).toBe("first");
  });

  it("stops after an acknowledged write when its new revision is unavailable", async () => {
    let reads = 0;
    const port = createGuardedCodeActionPort({ context: { workdir },
      revision: async () => { if (++reads === 5) throw new Error("revision unavailable"); return revision(); },
      confirm: async () => true,
    });
    const result = await runHeadlessCodeAsAction({ enabled: true, source }, port);
    expect(result.deny).toBe("conflict");
    expect(result.completedActions).toBe(1);
    expect(result.output).toContain("Inspect the project before retrying");
    expect(await fs.readFile(target, "utf8")).toBe("approved");
  });

  it("rejects hidden host execution and out-of-root actions", async () => {
    const port = createGuardedCodeActionPort({ context: { workdir }, revision, confirm: async () => true });
    const forbidden = '({actions:[{tool:"run_terminal",args:{command:"node --version"}}]})';
    expect((await runHeadlessCodeAsAction({ enabled: true, source: forbidden }, port)).deny).toBe("invalid");
    const outsidePath = path.join(scratchRoot, "outside.txt");
    await fs.writeFile(outsidePath, "outside canary");
    const outside = JSON.stringify({ actions: [{ tool: "write_file", args: { path: outsidePath, content: "no" } }] });
    expect((await runHeadlessCodeAsAction({ enabled: true, source: "(" + outside + ")" }, port)).ok).toBe(false);
    expect(await fs.readFile(outsidePath, "utf8")).toBe("outside canary");
  });
});
