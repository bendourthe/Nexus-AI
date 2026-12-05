/**
 * v2.17.0 T076: the renderer side of the native media job stream.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";

import { clearInvokeOverride, setInvokeOverride } from "../src/lib/ipc";
import { streamMediaJob, type MediaJobStreamResult } from "../src/shared/studio/mediaJobStream";
import { useJobDrain, type JobStream } from "../src/shared/studio/useJobDrain";
import {
  MEDIA_RUNTIME_REPAIR_KINDS,
  needsMediaRuntimeRepair,
} from "../src/shared/studio/mediaRuntimeClient";

afterEach(() => clearInvokeOverride());

interface Ev {
  readonly kind: "progress" | "complete" | "error" | "cancelled";
  readonly step?: number;
}

describe("streamMediaJob", () => {
  it("opens the native stream, keeps only its job's frames, and unsubscribes by id", async () => {
    const calls: { cmd: string; method?: string; params?: Record<string, unknown> }[] = [];
    let channel: { onmessage: (frame: unknown) => void } | undefined;
    let finish!: (value: MediaJobStreamResult) => void;
    setInvokeOverride(async (cmd, args) => {
      const { method, params, onEvent } = (args ?? {}) as {
        method?: string;
        params?: Record<string, unknown>;
        onEvent?: { onmessage: (frame: unknown) => void };
      };
      calls.push({ cmd, method, params });
      if (cmd === "ipc_stream") {
        channel = onEvent;
        return new Promise((resolve) => (finish = resolve));
      }
      return { ok: true, active: true };
    });
    const received: [number, Ev][] = [];
    const subscription = streamMediaJob<Ev>("job-a", 3, (seq, event) => received.push([seq, event]));
    await waitFor(() => expect(channel).toBeDefined());
    expect(calls[0]).toMatchObject({ cmd: "ipc_stream", method: "diffusion.job.stream", params: { jobId: "job-a", afterSeq: 3 } });
    channel!.onmessage({ jobId: "job-a", seq: 4, event: { kind: "progress", step: 1 } });
    channel!.onmessage({ jobId: "job-b", seq: 5, event: { kind: "progress", step: 9 } });
    channel!.onmessage({ jobId: "job-a", seq: "x", event: { kind: "progress" } });
    expect(received).toEqual([[4, { kind: "progress", step: 1 }]]);
    subscription.unsubscribe();
    channel!.onmessage({ jobId: "job-a", seq: 6, event: { kind: "progress", step: 2 } });
    expect(received).toHaveLength(1);
    const subscriptionId = calls[0]!.params!.subscriptionId;
    await waitFor(() =>
      expect(calls.some((c) => c.method === "diffusion.job.unsubscribe" && c.params?.subscriptionId === subscriptionId)).toBe(true),
    );
    finish({ jobId: "job-a", lastSeq: 4, terminal: false, reason: "unsubscribed" });
    await expect(subscription.done).resolves.toMatchObject({ reason: "unsubscribed" });
  });

  it("rejects when the shell refuses the stream", async () => {
    setInvokeOverride(async () => {
      throw new Error("sidecar-not-running");
    });
    await expect(streamMediaJob("job-a", 0, () => undefined).done).rejects.toThrow("sidecar-not-running");
  });
});

/** A scripted stream: each subscription gets the frames after its `afterSeq`. */
function scriptedStream(windows: readonly { frames: [number, Ev][]; result: Omit<MediaJobStreamResult, "jobId"> }[]) {
  const opened: number[] = [];
  const unsubscribed: number[] = [];
  let index = 0;
  const stream: JobStream<Ev> = (afterSeq, onFrame) => {
    opened.push(afterSeq);
    const window = windows[Math.min(index, windows.length - 1)]!;
    index += 1;
    const me = opened.length;
    const done = (async () => {
      await Promise.resolve();
      for (const [seq, event] of window.frames) onFrame(seq, event);
      return { jobId: "j", ...window.result };
    })();
    return { done, unsubscribe: () => unsubscribed.push(me) };
  };
  return { stream, opened, unsubscribed };
}

describe("useJobDrain stream path", () => {
  it("applies frames once in order, re-subscribes after a window, and settles on the terminal frame", async () => {
    const script = scriptedStream([
      { frames: [[1, { kind: "progress", step: 1 }], [2, { kind: "progress", step: 2 }]], result: { lastSeq: 2, terminal: false, reason: "window" } },
      // The second window repeats seq 2 (a resend); it must not be applied twice.
      { frames: [[2, { kind: "progress", step: 2 }], [3, { kind: "complete" }]], result: { lastSeq: 3, terminal: true, reason: "terminal" } },
    ]);
    const applied: Ev[] = [];
    const settled: (string | null)[] = [];
    const drain = vi.fn(async () => [] as Ev[]);
    renderHook(() =>
      useJobDrain<string, Ev>({
        job: "j",
        intervalMs: 5,
        drain,
        stream: () => script.stream,
        isTerminal: (e) => e.kind !== "progress",
        apply: (events) => {
          applied.push(...events);
          return { done: events.some((e) => e.kind === "complete") };
        },
        onError: () => undefined,
        onSettled: (next) => settled.push(next),
      }),
    );
    await waitFor(() => expect(settled).toEqual([null]));
    expect(applied.map((e) => e.step ?? e.kind)).toEqual([1, 2, "complete"]);
    expect(script.opened).toEqual([0, 2]);
    // No renderer polling while the channel is in use.
    expect(drain).not.toHaveBeenCalled();
  });

  it("recovers a terminal frame that arrived after the stream reply through the drain (DF-313)", async () => {
    // The reply names seq 3 as last, but only frames 1-2 reached the renderer:
    // a large channel message (the PNG) landed after the reply and was dropped.
    const script = scriptedStream([
      { frames: [[1, { kind: "progress", step: 1 }], [2, { kind: "progress", step: 2 }]], result: { lastSeq: 3, terminal: true, reason: "terminal" } },
    ]);
    const applied: Ev[] = [];
    const settled: (string | null)[] = [];
    const drain = vi.fn(async () => [{ kind: "progress", step: 1 }, { kind: "progress", step: 2 }, { kind: "complete" }] as Ev[]);
    renderHook(() =>
      useJobDrain<string, Ev>({
        job: "j",
        intervalMs: 5,
        drain,
        stream: () => script.stream,
        isTerminal: (e) => e.kind !== "progress",
        apply: (events) => {
          applied.push(...events);
          return { done: events.some((e) => e.kind === "complete") };
        },
        onError: () => undefined,
        onSettled: (next) => settled.push(next),
      }),
    );
    await waitFor(() => expect(settled).toEqual([null]));
    expect(drain).toHaveBeenCalledTimes(1);
    expect(applied.at(-1)).toEqual({ kind: "complete" });
  });

  it("settles on a cancelled frame even when apply does not mark it done", async () => {
    const script = scriptedStream([
      { frames: [[1, { kind: "cancelled" }]], result: { lastSeq: 1, terminal: true, reason: "terminal" } },
    ]);
    const settled: (string | null)[] = [];
    renderHook(() =>
      useJobDrain<string, Ev>({
        job: "j",
        intervalMs: 5,
        drain: async () => [],
        stream: () => script.stream,
        isTerminal: (e) => e.kind !== "progress",
        apply: () => ({}),
        onError: () => undefined,
        onSettled: (next) => settled.push(next),
      }),
    );
    await waitFor(() => expect(settled).toEqual([null]));
  });

  it("unsubscribes on unmount and applies nothing afterwards", async () => {
    let deliver: ((seq: number, event: Ev) => void) | undefined;
    const unsubscribe = vi.fn();
    const stream: JobStream<Ev> = (_after, onFrame) => {
      deliver = onFrame;
      return { done: new Promise<MediaJobStreamResult>(() => undefined), unsubscribe };
    };
    const applied: Ev[] = [];
    const hook = renderHook(() =>
      useJobDrain<string, Ev>({
        job: "j",
        intervalMs: 5,
        drain: async () => [],
        stream: () => stream,
        apply: (events) => {
          applied.push(...events);
          return {};
        },
        onError: () => undefined,
        onSettled: () => undefined,
      }),
    );
    await waitFor(() => expect(deliver).toBeDefined());
    act(() => deliver!(1, { kind: "progress", step: 1 }));
    await waitFor(() => expect(applied).toHaveLength(1));
    hook.unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    act(() => deliver!(2, { kind: "progress", step: 2 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(applied).toHaveLength(1);
  });

  it("reports a failed stream as an error and settles", async () => {
    const stream: JobStream<Ev> = () => ({
      done: Promise.reject(new Error("sidecar-disconnected")),
      unsubscribe: () => undefined,
    });
    const errors: unknown[] = [];
    const settled: (string | null)[] = [];
    renderHook(() =>
      useJobDrain<string, Ev>({
        job: "j",
        intervalMs: 5,
        drain: async () => [],
        stream: () => stream,
        apply: () => ({}),
        onError: (error) => errors.push(error),
        onSettled: (next) => settled.push(next),
      }),
    );
    await waitFor(() => expect(settled).toEqual([null]));
    expect(String(errors[0])).toContain("sidecar-disconnected");
  });
});

describe("needsMediaRuntimeRepair (DF-92)", () => {
  it("branches on the typed kind when there is one", () => {
    const prose = "image runtime is not ready: controlnet-missing: ControlNet x is not installed";
    expect(needsMediaRuntimeRepair(prose, "controlnet-missing")).toBe(false);
    expect(needsMediaRuntimeRepair(prose, "preprocessor-unavailable")).toBe(false);
    expect(needsMediaRuntimeRepair("image runtime is not ready: CUDA torch missing", "cuda-torch-missing")).toBe(true);
    for (const kind of MEDIA_RUNTIME_REPAIR_KINDS) expect(needsMediaRuntimeRepair("x", kind)).toBe(true);
  });

  it("treats an unknown kind as not repairable and an absent kind by the legacy prose", () => {
    expect(needsMediaRuntimeRepair("image runtime is not ready: ???", "brand-new-kind")).toBe(false);
    expect(needsMediaRuntimeRepair("image runtime is not ready: GPU not available")).toBe(true);
    expect(needsMediaRuntimeRepair("Generation failed: disk full")).toBe(false);
  });
});
