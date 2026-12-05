/**
 * v2.17.0 T093 -- a Python runtime that writes a lot to stderr must not block.
 *
 * Unlimited-OCR streams its whole output to stderr (the runtime keeps stdout for
 * JSON-RPC). The clients used to leave stderr unread, so once the pipe buffer
 * filled the child blocked mid-parse and the request never answered. These run
 * a real Python child that writes 2 MB to stderr before it replies.
 */

import { describe, expect, it } from "vitest";

import { ChildProcessAudioRuntime } from "../../../core/audio/AudioRuntimeClient.js";
import { ChildProcessOcrRuntime } from "../../../core/documents/OcrRuntimeClient.js";

const PYTHON = process.env.NEXUS_TEST_PYTHON ?? "python";
const CHATTY = [
  "import json, sys",
  "sys.stderr.write('x' * (2 * 1024 * 1024) + '\\nlast line of the model log\\n')",
  "sys.stderr.flush()",
  "for line in sys.stdin:",
  "    req = json.loads(line)",
  "    sys.stdout.write(json.dumps({'jsonrpc': '2.0', 'id': req['id'], 'result': {'ok': True}}) + '\\n')",
  "    sys.stdout.flush()",
].join("\n");

describe("runtime clients drain the child's stderr", () => {
  it("the OCR client still gets its answer and keeps a bounded stderr tail", async () => {
    const client = new ChildProcessOcrRuntime({ command: PYTHON, args: ["-c", CHATTY], requestTimeoutMs: 20_000 });
    try {
      await expect(client.call("health", {})).resolves.toEqual({ ok: true });
      expect(client.stderrTail).toContain("last line of the model log");
      expect(client.stderrTail.length).toBeLessThanOrEqual(8192);
    } finally {
      await client.shutdown();
    }
  }, 30_000);

  it("the audio client still gets its answer", async () => {
    const client = new ChildProcessAudioRuntime({ command: PYTHON, args: ["-c", CHATTY], requestTimeoutMs: 20_000 });
    try {
      await expect(client.health()).resolves.toEqual({ ok: true });
    } finally {
      await client.shutdown();
    }
  }, 30_000);
});
