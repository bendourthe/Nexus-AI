import { execFile, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

import { runGoldenRun } from "../../../bin/nexus.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const RUNNER_ARTIFACT = path.join(REPO_ROOT, "out", "modules", "coding", "evaluation", "GoldenTaskRunner.js");

// The CLI loads compiled `out/` artifacts (like `nexus trace export`); build
// once if they are missing so the suite works from a clean checkout.
beforeAll(() => {
  if (!fs.existsSync(RUNNER_ARTIFACT)) {
    const build = spawnSync("npm", ["run", "build"], {
      windowsHide: true,
      cwd: REPO_ROOT,
      shell: process.platform === "win32",
      stdio: "ignore",
      timeout: 300_000,
    });
    if (build.status !== 0) {
      throw new Error("golden-run-cli.test: `npm run build` failed; cannot exercise the CLI.");
    }
  }
}, 320_000);

function captureStream(): { write(chunk: string): boolean; readonly text: string } {
  let text = "";
  return {
    write(chunk: string) {
      text += chunk;
      return true;
    },
    get text() {
      return text;
    },
  };
}

describe("nexus golden run (SO001.P1.B)", () => {
  it.each([
    { mode: "dry", solve: false },
    { mode: "live", solve: false },
    { mode: "live", solve: true },
  ])("preserves JSON Lines and reports $mode measurements (solve=$solve)", async ({ mode, solve }) => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "golden-cli-"));
    const output = path.join(dir, "metrics.json");
    const model = "gemma4:e4b";
    const requests: string[] = [];
    const chatBodies: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url ?? "");
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => { body += chunk; });
      request.on("end", () => {
        if (request.url === "/api/chat") chatBodies.push(body);
      });
      response.setHeader("Content-Type", "application/json");
      if (request.url === "/api/show") {
        response.end(JSON.stringify({ model_info: { "general.architecture": "gemma4", "gemma4.context_length": 131072 } }));
      } else if (request.url === "/api/chat") {
        const edit = solve && requests.filter(url => url === "/api/chat").length === 1;
        const message = edit ? {
          role: "assistant", content: "",
          tool_calls: [{ function: { name: "edit_file", arguments: {
            path: "src/process.ts", old_text: "i <= arr.length; i++", new_text: "i < arr.length; i++",
          } } }],
        } : { role: "assistant", content: "Finished." };
        response.end(JSON.stringify({ model, message, done: true }) + "\n");
      } else {
        response.end(JSON.stringify({ models: [{ name: model, context_length: 32768, size: 32, size_vram: 16 }] }));
      }
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string" || address.address !== "127.0.0.1") throw new Error("Unexpected listener");
      const env = { ...process.env, NEXUS_OLLAMA_URL: "http://127.0.0.1:" + address.port };
      for (const key of Object.keys(env)) if (/proxy$/i.test(key)) Reflect.deleteProperty(env, key);
      const result = await new Promise<{ code: unknown; stdout: string }>((resolve) => {
        execFile(process.execPath, [
          "bin/nexus.mjs", "golden", "run", "--mode", mode, "--task", "bugfix-off-by-one-01",
          "--model", model, "--metrics", output, "--json",
        ], { cwd: REPO_ROOT, env, windowsHide: true, timeout: 25000, encoding: "utf8" },
        (error, stdout) => resolve({ code: error?.code ?? 0, stdout }));
      });
      expect(JSON.parse(result.stdout.trim())).toMatchObject({ id: "bugfix-off-by-one-01", passed: solve });
      expect(result.code).toBe(solve ? 0 : 1);
      const report = JSON.parse(fs.readFileSync(output, "utf8"));
      if (mode === "dry") {
        expect(requests).toEqual([]);
        expect(report).toMatchObject({ status: "not_measured", tasks: [] });
        expect(report).not.toHaveProperty("budget");
      } else {
        expect(requests).toContain("/api/chat");
        expect(chatBodies).toHaveLength(solve ? 2 : 1);
        const request = JSON.parse(chatBodies[0]!);
        expect(request.model).toBe(model);
        expect(request.options.num_predict).toBeGreaterThan(0);
        expect(request.options.num_predict).toBeLessThan(32768);
        expect(requests).toContain("/api/ps");
        const credit = solve ? 1 : 0;
        expect(report.budget).toMatchObject({
          expected: 1, observed: 1, complete: true, passed: credit, failed: 1 - credit, timedOut: 0, unmeasured: 0,
          verifiedWithinSeconds: { 30: credit, 60: credit, 120: credit },
        });
      }
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
  it("errors with exit 1 on an unknown task id", async () => {
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await runGoldenRun({ task: "no-such-task-xyz" }, stdout, stderr);
    expect(code).toBe(1);
    expect(stderr.text).toContain('no task with id "no-such-task-xyz"');
  });

  it("runs the golden corpus in dry mode and prints a summary", async () => {
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await runGoldenRun({ mode: "dry" }, stdout, stderr);

    // Dry mode evaluates untouched snapshots (no agent), so some tasks fail;
    // assert the run completed with a well-formed summary rather than a count.
    expect(stdout.text).toMatch(/nexus golden run: \d+\/\d+ passed \(dry mode\)/);
    expect(stdout.text).toMatch(/^(PASS|FAIL) /m);
    expect([0, 1]).toContain(code);
  }, 120_000);
});
