import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AudioStreamError,
  ChildProcessAudioRuntime,
  InMemoryAudioRuntime,
  SPEAK_STREAM_MAX_SEGMENTS,
  type AudioSpeakSegment,
} from "../../../../core/audio/AudioRuntimeClient.js";

interface Req {
  id: number;
  method: string;
  params: { jobId?: string; text?: string };
}

/** A scripted audio runtime: `onRequest` decides what each request emits. */
function scriptedChild(onRequest: (req: Req, send: (msg: unknown) => void, child: FakeChild) => void) {
  const child = new EventEmitter() as FakeChild;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.requests = [];
  child.kills = 0;
  child.kill = () => {
    child.kills += 1;
    return true;
  };
  const send = (msg: unknown) => child.stdout.write(`${JSON.stringify(msg)}\n`);
  let buffered = "";
  child.stdin.on("data", (buf: Buffer) => {
    buffered += String(buf);
    let i: number;
    while ((i = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, i).trim();
      buffered = buffered.slice(i + 1);
      if (!line) continue;
      const req = JSON.parse(line) as Req;
      child.requests.push(req);
      onRequest(req, send, child);
    }
  });
  return child;
}

type FakeChild = EventEmitter & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: () => boolean;
  kills: number;
  requests: Req[];
};

/** A runtime that spawns the next child of `children` each time it starts one. */
function runtimeOver(
  children: FakeChild[],
  streamIdleTimeoutMs = 2000,
  requestTimeoutMs = 2000,
  streamLoadTimeoutMs = streamIdleTimeoutMs,
) {
  let next = 0;
  return new ChildProcessAudioRuntime({
    spawnFn: (() => children[next++]) as unknown as typeof import("node:child_process").spawn,
    requestTimeoutMs,
    streamIdleTimeoutMs,
    streamLoadTimeoutMs,
  });
}

const started = (jobId: string) => ({ jsonrpc: "2.0", method: "speak.started", params: { jobId } });

const segment = (jobId: string, seq: number, audio = "UklGRg==") => ({
  jsonrpc: "2.0",
  method: "speak.segment",
  params: { jobId, seq, audioBase64: audio, mimeType: "audio/wav" },
});

function runtimeWith(child: FakeChild, streamIdleTimeoutMs = 2000) {
  return new ChildProcessAudioRuntime({
    spawnFn: (() => child) as unknown as typeof import("node:child_process").spawn,
    requestTimeoutMs: 2000,
    streamIdleTimeoutMs,
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ChildProcessAudioRuntime.speakStream", () => {
  it.each(["rejected", "unacknowledged"] as const)("reports a %s cancellation while the runtime is still alive", async (failure) => {
    const child = scriptedChild((req, send) => {
      if (req.method === "speak.cancel") send(failure === "rejected"
        ? { jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "cancel refused" } }
        : { jsonrpc: "2.0", id: req.id, result: { ok: false } });
    });
    const runtime = runtimeWith(child);
    const open = runtime.speakStream({ jobId: "owned", text: "hello" }, () => {}).catch(() => undefined);
    try {
      await expect(runtime.cancelSpeak("owned")).rejects.toThrow(failure === "rejected" ? /cancel refused/ : /not acknowledged/);
    } finally { await runtime.shutdown(); await open; }
  });

  it("an observed runtime exit settles cancellation without claiming an RPC acknowledgment", async () => {
    const child = scriptedChild((req, _send, runtimeChild) => {
      if (req.method === "speak.cancel") runtimeChild.emit("exit", 1);
    });
    const runtime = runtimeWith(child);
    const open = runtime.speakStream({ jobId: "owned", text: "hello" }, () => {}).catch(() => undefined);
    await expect(runtime.cancelSpeak("owned")).resolves.toBeUndefined();
    await open; await runtime.shutdown();
  });

  it("delivers segments in order, then resolves once with the terminal state", async () => {
    const child = scriptedChild((req, send) => {
      if (req.method !== "speak.stream") return;
      const jobId = req.params.jobId!;
      send(segment(jobId, 0));
      send(segment(jobId, 1));
      send(segment(jobId, 2));
      send({ jsonrpc: "2.0", id: req.id, result: { jobId, status: "completed", segments: 3 } });
    });
    const runtime = runtimeWith(child);
    const seen: AudioSpeakSegment[] = [];
    const result = await runtime.speakStream({ jobId: "j1", text: "One. Two. Three." }, (s) => seen.push(s));
    expect(seen.map((s) => s.seq)).toEqual([0, 1, 2]);
    expect(result).toEqual({ status: "completed", segments: 3 });
    expect(child.requests[0]).toMatchObject({ method: "speak.stream", params: { jobId: "j1", text: "One. Two. Three." } });
    await runtime.shutdown();
  });

  it("drops and counts notifications for unknown jobs", async () => {
    const child = scriptedChild((req, send) => {
      if (req.method !== "speak.stream") return;
      send(segment("someone-else", 0));
      send({ jsonrpc: "2.0", method: "speak.segment", params: { jobId: "j1" } });
      send(segment("j1", 0));
      send({ jsonrpc: "2.0", id: req.id, result: { status: "completed", segments: 1 } });
    });
    const runtime = runtimeWith(child);
    const seen: number[] = [];
    await runtime.speakStream({ jobId: "j1", text: "Hi." }, (s) => seen.push(s.seq));
    expect(seen).toEqual([0]);
    expect(runtime.droppedNotifications).toBe(2);
    await runtime.shutdown();
  });

  it("ends an idle stream with a typed timeout reset by each segment, and retires the hung child", async () => {
    const child = scriptedChild((req, send) => {
      if (req.method === "speak.stream") {
        setTimeout(() => send(segment(req.params.jobId!, 0)), 30);
        setTimeout(() => send(segment(req.params.jobId!, 1)), 60);
        // ...then silence: no further segment and no terminal message.
      }
    });
    const runtime = runtimeWith(child, 50);
    const seen: number[] = [];
    const err = await runtime.speakStream({ jobId: "j1", text: "Hi." }, (s) => seen.push(s.seq)).catch((e) => e);
    expect(err).toBeInstanceOf(AudioStreamError);
    expect((err as AudioStreamError).code).toBe("idle-timeout");
    // Both segments arrived within 50 ms of the previous one, so the timer was reset.
    expect(seen).toEqual([0, 1]);
    // Cancelling cannot free a lane blocked inside synthesis: the child is ended instead.
    expect(child.kills).toBe(1);
    expect(runtime.runtimeRestarts).toBe(1);
    expect(child.requests.some((r) => r.method === "speak.cancel")).toBe(false);
    await runtime.shutdown();
  });

  // v2.17.0 T092 (WN-13): bounded, reclaimed, and the next synthesis succeeds.
  it("settles every job of a hung child once, ignores its late output and serves the next stream from a fresh child", async () => {
    const hung = scriptedChild(() => undefined); // never sends a segment or a terminal message
    const fresh = scriptedChild((req, send) => {
      if (req.method !== "speak.stream") return;
      send(segment(req.params.jobId!, 0));
      send({ jsonrpc: "2.0", id: req.id, result: { status: "completed", segments: 1 } });
    });
    const runtime = runtimeOver([hung, fresh], 50);
    const outcomes: string[] = [];
    const seen: string[] = [];
    const settle = (jobId: string) =>
      runtime.speakStream({ jobId, text: `${jobId}.` }, (s) => seen.push(`${jobId}:${s.seq}`)).then(
        (r) => outcomes.push(`${jobId}:${r.status}`),
        (e: AudioStreamError) => outcomes.push(`${jobId}:${e.code}`),
      );
    const a = settle("a");
    const b = settle("b"); // queued behind "a" in the same hung lane
    const transcription = runtime.transcribe({ audioBase64: "AAAA" }).then(
      () => outcomes.push("t:resolved"),
      (e: Error) => outcomes.push(`t:${e.message.split(":")[0]}`),
    );
    await Promise.all([a, b, transcription]);
    // "a" timed out; "b" and the transcription were retired with its child.
    expect(outcomes.sort()).toEqual(["a:idle-timeout", "b:runtime-exited", "t:audio-runtime-restarted"]);
    expect(hung.kills).toBe(1);

    // Whatever the retired child prints now must reach no job.
    const streamReq = hung.requests.find((r) => r.params.jobId === "a")!;
    hung.stdout.write(`${JSON.stringify(segment("c", 0))}\n`);
    hung.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: streamReq.id, result: { status: "completed" } })}\n`);
    hung.emit("exit", 1);

    const result = await runtime.speakStream({ jobId: "c", text: "Next reply." }, (s) => seen.push(`c:${s.seq}`));
    expect(result).toEqual({ status: "completed", segments: 1 });
    expect(seen).toEqual(["c:0"]);
    expect(fresh.requests.map((r) => r.method)).toEqual(["speak.stream"]);
    expect(runtime.runtimeRestarts).toBe(1);
    await runtime.shutdown();
  });

  it("does not count a slow engine load against the per-segment bound", async () => {
    const child = scriptedChild((req, send) => {
      if (req.method !== "speak.stream") return;
      const jobId = req.params.jobId!;
      // Loading takes 120 ms, well past the 50 ms per-segment bound.
      setTimeout(() => send(started(jobId)), 120);
      setTimeout(() => send(segment(jobId, 0)), 140);
      setTimeout(() => send({ jsonrpc: "2.0", id: req.id, result: { status: "completed", segments: 1 } }), 150);
    });
    const runtime = runtimeOver([child], 50, 2000, 1000);
    expect(await runtime.speakStream({ jobId: "cold", text: "Hi." }, () => undefined)).toEqual({
      status: "completed",
      segments: 1,
    });
    expect(child.kills).toBe(0);
    await runtime.shutdown();
  });

  it("bounds the per-segment wait from the started notice, and the load itself", async () => {
    const silentAfterStart = scriptedChild((req, send) => {
      if (req.method === "speak.stream") send(started(req.params.jobId!));
    });
    const neverLoads = scriptedChild(() => undefined);
    const runtime = runtimeOver([silentAfterStart, neverLoads], 50, 2000, 300);
    const t0 = Date.now();
    const idle = await runtime.speakStream({ jobId: "a", text: "Hi." }, () => undefined).catch((e) => e);
    expect((idle as AudioStreamError).code).toBe("idle-timeout");
    expect((idle as Error).message).toMatch(/no segment for 50ms/);
    expect(Date.now() - t0).toBeLessThan(250);
    const load = await runtime.speakStream({ jobId: "b", text: "Hi." }, () => undefined).catch((e) => e);
    expect((load as Error).message).toMatch(/engine not ready after 300ms/);
    expect([silentAfterStart.kills, neverLoads.kills]).toEqual([1, 1]);
    expect(runtime.runtimeRestarts).toBe(2);
    await runtime.shutdown();
  });

  it("retires the child when a one-shot speak never returns, then speaks again", async () => {
    const hung = scriptedChild(() => undefined);
    const fresh = scriptedChild((req, send) => {
      if (req.method === "speak") send({ jsonrpc: "2.0", id: req.id, result: { audioBase64: "UklGRg==", mimeType: "audio/wav" } });
    });
    const runtime = runtimeOver([hung, fresh], 2000, 50);
    await expect(runtime.speak({ text: "Hi." })).rejects.toThrow(/timeout after 50ms/);
    expect(hung.kills).toBe(1);
    expect(await runtime.speak({ text: "Again." })).toEqual({ audioBase64: "UklGRg==", mimeType: "audio/wav" });
    await runtime.shutdown();
  });

  it("keeps the child when a transcription request times out (its lane is separate)", async () => {
    const child = scriptedChild(() => undefined);
    const runtime = runtimeOver([child], 2000, 50);
    await expect(runtime.transcribe({ audioBase64: "AAAA" })).rejects.toThrow(/timeout after 50ms/);
    expect(child.kills).toBe(0);
    expect(runtime.runtimeRestarts).toBe(0);
    await runtime.shutdown();
  });

  it("rejects every open stream once when the child exits", async () => {
    const child = scriptedChild(() => undefined);
    const runtime = runtimeWith(child);
    const settled: string[] = [];
    const a = runtime
      .speakStream({ jobId: "a", text: "A." }, () => undefined)
      .then(
        () => settled.push("a:resolved"),
        (e: AudioStreamError) => settled.push(`a:${e.code}`),
      );
    const b = runtime
      .speakStream({ jobId: "b", text: "B." }, () => undefined)
      .then(
        () => settled.push("b:resolved"),
        (e: AudioStreamError) => settled.push(`b:${e.code}`),
      );
    await vi.waitFor(() => expect(child.requests.length).toBe(2));
    child.emit("exit", 1);
    child.emit("exit", 1);
    await Promise.all([a, b]);
    expect(settled.sort()).toEqual(["a:runtime-exited", "b:runtime-exited"]);
  });

  it("ends a job that exceeds the segment bound with an error and cancels it", async () => {
    const child = scriptedChild((req, send) => {
      if (req.method === "speak.stream") {
        for (let i = 0; i <= SPEAK_STREAM_MAX_SEGMENTS; i++) send(segment(req.params.jobId!, i));
      }
      if (req.method === "speak.cancel") send({ jsonrpc: "2.0", id: req.id, result: { ok: true } });
    });
    const runtime = runtimeWith(child);
    let delivered = 0;
    const err = await runtime.speakStream({ jobId: "j1", text: "x" }, () => delivered++).catch((e) => e);
    expect((err as AudioStreamError).code).toBe("overflow");
    expect(delivered).toBe(SPEAK_STREAM_MAX_SEGMENTS);
    await vi.waitFor(() => expect(child.requests.some((r) => r.method === "speak.cancel")).toBe(true));
    await runtime.shutdown();
  });

  it("turns a runtime error into a typed rejection and clears the job", async () => {
    const child = scriptedChild((req, send) => {
      if (req.method === "speak.stream") send({ jsonrpc: "2.0", id: req.id, error: { message: "TTS weights are not installed." } });
    });
    const runtime = runtimeWith(child);
    const err = await runtime.speakStream({ jobId: "j1", text: "x" }, () => undefined).catch((e) => e);
    expect((err as AudioStreamError).code).toBe("runtime-error");
    expect((err as Error).message).toMatch(/not installed/);
    // The id is free again once the job is cleared.
    const again = runtime.speakStream({ jobId: "j1", text: "x" }, () => undefined).catch((e) => e);
    expect(((await again) as AudioStreamError).message).toMatch(/not installed/);
    await runtime.shutdown();
  });

  it("refuses a second open stream with the same job id", async () => {
    const child = scriptedChild(() => undefined);
    const runtime = runtimeWith(child);
    const first = runtime.speakStream({ jobId: "dup", text: "x" }, () => undefined).catch(() => undefined);
    await expect(runtime.speakStream({ jobId: "dup", text: "y" }, () => undefined)).rejects.toThrow(/already open/);
    await runtime.shutdown();
    await first;
  });

  it("settles each racing outcome exactly once: cancel then terminal then exit", async () => {
    const child = scriptedChild((req, send) => {
      if (req.method === "speak.cancel") {
        send({ jsonrpc: "2.0", id: req.id, result: { ok: true } });
        const stream = child.requests.find((r) => r.method === "speak.stream")!;
        send({ jsonrpc: "2.0", id: stream.id, result: { status: "cancelled", segments: 0 } });
        child.emit("exit", 0);
      }
    });
    const runtime = runtimeWith(child);
    const outcomes: string[] = [];
    const done = runtime.speakStream({ jobId: "j1", text: "x" }, () => undefined).then(
      (r) => outcomes.push(r.status),
      (e: AudioStreamError) => outcomes.push(e.code),
    );
    await vi.waitFor(() => expect(child.requests.length).toBe(1));
    await runtime.cancelSpeak("j1");
    await done;
    expect(outcomes).toEqual(["cancelled"]);
  });

  it("rejects open streams on shutdown and leaves request/response calls unchanged", async () => {
    const child = scriptedChild((req, send) => {
      if (req.method === "transcribe") send({ jsonrpc: "2.0", id: req.id, result: { transcript: "hello" } });
    });
    const runtime = runtimeWith(child);
    const open = runtime.speakStream({ jobId: "j1", text: "x" }, () => undefined).catch((e: AudioStreamError) => e.code);
    expect((await runtime.transcribe({ audioBase64: "AAAA" })).transcript).toContain("hello");
    await runtime.shutdown();
    expect(await open).toBe("shutdown");
  });
});

describe("InMemoryAudioRuntime.speakStream", () => {
  it("emits one segment and honors a cancel issued right after the call", async () => {
    const runtime = new InMemoryAudioRuntime();
    const seen: number[] = [];
    expect(await runtime.speakStream({ jobId: "a", text: "Hi." }, (s) => seen.push(s.seq))).toEqual({
      status: "completed",
      segments: 1,
    });
    const pending = runtime.speakStream({ jobId: "b", text: "Bye." }, (s) => seen.push(s.seq));
    await runtime.cancelSpeak("b");
    expect(await pending).toEqual({ status: "cancelled", segments: 0 });
    expect(seen).toEqual([0]);
    expect(runtime.streamed).toEqual(["Hi.", "Bye."]);
  });
});
