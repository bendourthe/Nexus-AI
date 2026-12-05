/**
 * v2.17.0 T092 (WN-13) -- a synthesis call that never returns, in a real
 * Python audio runtime process.
 *
 * The fixture runs the real `runtimes.audio.main` with only the Kokoro segment
 * source replaced, so the hang sits inside the synthesis lane where a cancel
 * flag cannot reach it. The client must bound the call, end the owned process,
 * and serve the next reply from a fresh process with no stray or repeated
 * segment.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { AudioStreamError, ChildProcessAudioRuntime } from "../../../core/audio/AudioRuntimeClient.js";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const FIXTURE = resolve(REPO_ROOT, "tests/fixtures/voice/hanging_audio_runtime.py");
const PYTHON = process.env.NEXUS_TEST_PYTHON ?? "python";

const exited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

describe("hung synthesis recovery (real runtime process)", () => {
  it("bounds a never-returning call, ends its process and speaks the next reply from a fresh one", async () => {
    const children: ChildProcess[] = [];
    const env = { ...process.env, PYTHONUNBUFFERED: "1" };
    delete env.NEXUS_AUDIO_STUB;
    const runtime = new ChildProcessAudioRuntime({
      command: PYTHON,
      args: [FIXTURE],
      cwd: REPO_ROOT,
      env,
      requestTimeoutMs: 20_000,
      streamIdleTimeoutMs: 1_500,
      spawnFn: ((command: string, args: readonly string[], options: object) => {
        const child = spawn(command, args, { ...options, windowsHide: true });
        children.push(child);
        return child;
      }) as unknown as typeof spawn,
    });
    const seen: string[] = [];
    const onSegment = (jobId: string) => (s: { seq: number }) => seen.push(`${jobId}:${s.seq}`);
    try {
      expect(await runtime.speakStream({ jobId: "warm", text: "Hello there." }, onSegment("warm"))).toEqual({
        status: "completed",
        segments: 1,
      });

      const startedAt = Date.now();
      const err = await runtime
        .speakStream({ jobId: "hang", text: "HANG-FOREVER, please." }, onSegment("hang"))
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AudioStreamError);
      expect((err as AudioStreamError).code).toBe("idle-timeout");
      expect(Date.now() - startedAt).toBeLessThan(10_000);

      // The owned process that held the blocked lane is gone.
      await vi.waitFor(() => expect(exited(children[0]!)).toBe(true), { timeout: 10_000 });
      expect(runtime.runtimeRestarts).toBe(1);

      expect(await runtime.speakStream({ jobId: "next", text: "Next reply." }, onSegment("next"))).toEqual({
        status: "completed",
        segments: 1,
      });
      expect(children).toHaveLength(2);
      expect(children[1]!.pid).not.toBe(children[0]!.pid);
      expect(seen).toEqual(["warm:0", "next:0"]);
      expect(runtime.droppedNotifications).toBe(0);
    } finally {
      await runtime.shutdown();
      for (const child of children) if (!exited(child)) child.kill();
    }
  }, 60_000);
});
