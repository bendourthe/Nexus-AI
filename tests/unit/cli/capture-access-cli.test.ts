/**
 * v2.17.0 T078 (WN-15 a) -- `nexus screenshot` and `nexus capture` name a
 * human-approved capture grant, and `nexus capture access|status|release`
 * manage it. The sidecar side is covered in desktop/tests/json-cli-routes.test.ts.
 */
import { describe, expect, it } from "vitest";

import { parseArgs, runJsonCli } from "../../../bin/nexus.mjs";

function sink() {
  let text = "";
  return { write: (chunk: string) => { text += chunk; return true; }, get text() { return text; } };
}

async function run(argv: string[]) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const fetchImpl = async (url: string, init: { method?: string; body?: string }) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const stdout = sink();
  const stderr = sink();
  const code = await runJsonCli(parseArgs([...argv, "--token", "t", "--port", "1"]), stdout, stderr, { fetchImpl });
  return { code, calls, stderr: stderr.text };
}

const GRANT = ["--caller", "agent-a", "--run", "run-1", "--grant", "g-1"];

describe("nexus capture access and grant flags", () => {
  it("refuses a screenshot or capture without a grant, before any request", async () => {
    for (const argv of [["screenshot"], ["capture", "--route", "/coding"], ["screenshot", "--caller", "a", "--run", "r"]]) {
      const result = await run(argv);
      expect(result.code).toBe(2);
      expect(result.calls).toEqual([]);
      expect(result.stderr).toMatch(/is required; get a grant with `nexus capture access`/);
    }
  });

  it("sends the grant with a screenshot and a capture", async () => {
    const shot = await run(["screenshot", ...GRANT]);
    expect(shot.code).toBe(0);
    expect(shot.calls).toEqual([{
      url: "http://127.0.0.1:1/nexus/screenshot", method: "POST", body: { callerId: "agent-a", runId: "run-1", grantId: "g-1" },
    }]);
    const capture = await run(["capture", "--route", "/coding", ...GRANT]);
    expect(capture.calls[0]).toEqual({
      url: "http://127.0.0.1:1/nexus/capture", method: "POST", body: { route: "/coding", callerId: "agent-a", runId: "run-1", grantId: "g-1" },
    });
  });

  it("asks for, checks and releases capture access", async () => {
    expect((await run(["capture", "access", "--caller", "agent-a", "--run", "run-1"])).calls[0]).toEqual({
      url: "http://127.0.0.1:1/nexus/capture/access", method: "POST", body: { callerId: "agent-a", runId: "run-1" },
    });
    expect((await run(["capture", "status", "--request", "q-1", "--caller", "agent-a", "--run", "run-1"])).calls[0]).toEqual({
      url: "http://127.0.0.1:1/nexus/capture/access/status", method: "POST", body: { requestId: "q-1", callerId: "agent-a", runId: "run-1" },
    });
    expect((await run(["capture", "release", ...GRANT])).calls[0]).toEqual({
      url: "http://127.0.0.1:1/nexus/capture/release", method: "POST", body: { callerId: "agent-a", runId: "run-1", grantId: "g-1" },
    });
    const missing = await run(["capture", "status", "--caller", "agent-a", "--run", "run-1"]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("--request is required");
    expect(missing.calls).toEqual([]);
  });
});
