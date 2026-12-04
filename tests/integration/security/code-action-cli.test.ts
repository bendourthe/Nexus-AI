import { describe, expect, it } from "vitest";
import { runCodeAction } from "../../../bin/nexus.mjs";

describe("compiled code-action CLI boundary", () => {
  async function run(flags: Record<string, string | boolean>): Promise<{ code: number; stdout: string; stderr: string }> {
    let output = "";
    let error = "";
    const code = await runCodeAction(flags, { write: (chunk: string) => { output += chunk; } }, { write: (chunk: string) => { error += chunk; } });
    return { code, stdout: output, stderr: error };
  }

  it("keeps execution disabled without an explicit per-call opt-in", async () => {
    expect(await run({ source: "42" })).toEqual({ code: 2, stdout: "", stderr: expect.stringContaining("--enabled") });
  });

  it("runs the real compiled isolate", async () => {
    const result = await run({ enabled: true, source: "6*7", json: true });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, output: "42" });
    expect(result.stderr).toBe("");
  });

  it("prints only the result in the default human-readable mode", async () => {
    expect(await run({ enabled: true, source: "6*7" })).toEqual({ code: 0, stdout: "42" + String.fromCharCode(10), stderr: "" });
  });

  it("runs Query DSL on the supplied JSON snapshot", async () => {
    const result = await run({ enabled: true, language: "query", source: JSON.stringify({ from: "files", select: ["path"] }), data: JSON.stringify({ files: [{ path: "a.ts", private: "excluded" }] }), json: true });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, output: '[{"path":"a.ts"}]' });
    expect(result.stderr).toBe("");
  });

  it.each(["{", "[]", "null"])("refuses malformed or non-object input %s", async (data) => {
    expect(await run({ enabled: true, source: "42", data })).toEqual({ code: 2, stdout: "", stderr: expect.stringContaining("--data") });
  });

  it("provides no file dispatcher to a CLI program", async () => {
    const result = await run({ enabled: true, source: '({actions:[{tool:"write_file",args:{path:"must-not-exist.txt",content:"no"}}]})' });
    expect(result).toEqual({ code: 1, stdout: "", stderr: expect.stringContaining("guarded tool dispatcher") });
  });
});
