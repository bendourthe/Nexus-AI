/**
 * v2.17.0 T080 (MT-47): the Image Studio IPC client over the real ipc.ts.
 *
 * - Every method sends its exact sidecar method and params, and unwraps the
 *   reply; a typed segment refusal stays a value; a failed or unavailable
 *   bridge is a thrown error naming the reason.
 * - A cancelled job ends through the native stream as a `cancelled` event;
 *   frames for another job, or after unsubscribe, never reach the page.
 * - The native boundary: with the Tauri globals present and no test override,
 *   ipc.ts imports `@tauri-apps/api/core` and routes calls and streams through
 *   its `invoke` and `Channel` (the module is replaced at its import boundary,
 *   since jsdom has no Tauri runtime).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearInvokeOverride, ipcCall, ipcStream, setInvokeOverride } from "../src/lib/ipc";
import { createIpcDiffusionClient, type ProgressEvent } from "../src/modules/image/diffusionClient";

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

const native = vi.hoisted(() => {
  class FakeChannel {
    static created: FakeChannel[] = [];
    onmessage: (frame: unknown) => void;
    constructor(onmessage: (frame: unknown) => void) {
      this.onmessage = onmessage;
      FakeChannel.created.push(this);
    }
  }
  return { invoke: undefined as unknown, Channel: FakeChannel };
});

vi.mock("@tauri-apps/api/core", () => ({
  get invoke() {
    return native.invoke;
  },
  get Channel() {
    return native.Channel;
  },
}));

const REQ = {
  modelId: "sdxl-turbo", prompt: "fox", width: 512, height: 512, steps: 4, cfgScale: 1.5, sampler: "euler_a", seed: 1,
};

function recordingInvoke(answer: (method: string, params: Record<string, unknown>) => unknown) {
  const calls: { cmd: string; method: string; params: Record<string, unknown> }[] = [];
  const fn: Invoke = async (cmd, args = {}) => {
    const method = String(args.method);
    const params = (args.params ?? {}) as Record<string, unknown>;
    calls.push({ cmd, method, params });
    return answer(method, params);
  };
  return { fn, calls };
}

afterEach(() => {
  clearInvokeOverride();
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  native.invoke = undefined;
  native.Channel.created = [];
});

describe("createIpcDiffusionClient over ipc.ts (MT-47)", () => {
  it("sends each request to its exact sidecar method with its params and unwraps the reply", async () => {
    const { fn, calls } = recordingInvoke((method) => {
      if (method === "diffusion.job.drainEvents") return { events: [{ kind: "complete", jobId: "j9", outputPath: "C:/o.png" }] };
      if (method === "diffusion.workflow.extract") return { workflow: { mode: "txt2img" } };
      return { jobId: `job-for-${method}`, mode: method.split(".")[1] };
    });
    setInvokeOverride(fn);
    const client = createIpcDiffusionClient();
    const source = "data:image/png;base64,AAA";

    expect(await client.txt2img(REQ)).toEqual({ jobId: "job-for-diffusion.txt2img", mode: "txt2img" });
    await client.img2img({ ...REQ, sourceImage: source, strength: 0.4 } as never);
    await client.inpaint({ ...REQ, sourceImage: source, mask: source } as never);
    await client.outpaint({ ...REQ, sourceImage: source, direction: "top", pixels: 128 });
    expect(await client.drainEvents("j9")).toEqual([{ kind: "complete", jobId: "j9", outputPath: "C:/o.png" }]);
    expect(await client.extractWorkflow("QUJD")).toEqual({ mode: "txt2img" });

    expect(calls.every((c) => c.cmd === "ipc_call")).toBe(true);
    expect(calls.map((c) => c.method)).toEqual([
      "diffusion.txt2img", "diffusion.img2img", "diffusion.inpaint", "diffusion.outpaint",
      "diffusion.job.drainEvents", "diffusion.workflow.extract",
    ]);
    expect(calls[0]?.params).toEqual(REQ);
    expect(calls[1]?.params).toMatchObject({ sourceImage: source, strength: 0.4 });
    expect(calls[2]?.params).toMatchObject({ sourceImage: source, mask: source });
    expect(calls[3]?.params).toMatchObject({ direction: "top", pixels: 128 });
    expect(calls[4]?.params).toEqual({ jobId: "j9" });
    expect(calls[5]?.params).toEqual({ pngBase64: "QUJD" });
  });

  it("returns a typed segment refusal as a value, not an exception", async () => {
    setInvokeOverride(recordingInvoke(() => ({ ok: false, code: "segmenter-missing", message: "Install the segmenter" })).fn);
    const result = await createIpcDiffusionClient().segment({ sourceImage: "data:image/png;base64,AAA", phrase: "the cat" });
    expect(result).toEqual({ ok: false, code: "segmenter-missing", message: "Install the segmenter" });
  });

  it("throws the bridge's reason when the sidecar rejects, and ipc-unavailable outside Tauri", async () => {
    setInvokeOverride(async () => {
      throw new Error("generation-busy: another job holds the GPU");
    });
    await expect(createIpcDiffusionClient().txt2img(REQ)).rejects.toThrow("generation-busy: another job holds the GPU");
    clearInvokeOverride();
    await expect(createIpcDiffusionClient().drainEvents("j1")).rejects.toThrow("ipc-unavailable");
  });

  it("ends a cancelled job through the native stream and drops foreign or late frames", async () => {
    let deliver: (frame: unknown) => void = () => undefined;
    let settle: (value: unknown) => void = () => undefined;
    const unsubscribes: Record<string, unknown>[] = [];
    let streamParams: Record<string, unknown> = {};
    setInvokeOverride(async (cmd, args = {}) => {
      if (cmd === "ipc_stream") {
        streamParams = args.params as Record<string, unknown>;
        deliver = (args.onEvent as { onmessage: (f: unknown) => void }).onmessage;
        return await new Promise((resolve) => (settle = resolve));
      }
      unsubscribes.push(args.params as Record<string, unknown>);
      return null;
    });
    const seen: [number, ProgressEvent][] = [];
    const subscription = createIpcDiffusionClient().streamEvents!("job-7", 2, (seq, event) => seen.push([seq, event]));
    await vi.waitFor(() => expect(streamParams).toMatchObject({ jobId: "job-7", afterSeq: 2 }));

    deliver({ jobId: "job-7", seq: 3, event: { kind: "progress", jobId: "job-7", step: 1, totalSteps: 4 } });
    deliver({ jobId: "job-other", seq: 4, event: { kind: "complete", jobId: "job-other" } });
    deliver({ jobId: "job-7", seq: 4, event: { kind: "cancelled", jobId: "job-7", message: "Cancelled by you" } });
    subscription.unsubscribe();
    deliver({ jobId: "job-7", seq: 5, event: { kind: "complete", jobId: "job-7" } });
    settle({ lastSeq: 4 });

    expect(seen).toEqual([
      [3, { kind: "progress", jobId: "job-7", step: 1, totalSteps: 4 }],
      [4, { kind: "cancelled", jobId: "job-7", message: "Cancelled by you" }],
    ]);
    // unsubscribe() sends its IPC call without awaiting it.
    await vi.waitFor(() => expect(unsubscribes).toEqual([{ subscriptionId: streamParams.subscriptionId }]));
    expect(streamParams.subscriptionId).toMatch(/^media-/);
    await expect(subscription.done).resolves.toEqual({ lastSeq: 4 });
  });

  it("rejects the stream's done promise with the bridge's reason", async () => {
    setInvokeOverride(async () => {
      throw new Error("job-unknown: no such job");
    });
    const subscription = createIpcDiffusionClient().streamEvents!("job-x", 0, () => undefined);
    await expect(subscription.done).rejects.toThrow("job-unknown: no such job");
  });
});

describe("ipc.ts native Tauri boundary (MT-47)", () => {
  beforeEach(() => {
    (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
  });

  it("routes a call through @tauri-apps/api/core invoke when no override is set", async () => {
    const { fn, calls } = recordingInvoke(() => ({ jobId: "native-1", mode: "txt2img" }));
    native.invoke = fn;
    expect(await createIpcDiffusionClient().txt2img(REQ)).toEqual({ jobId: "native-1", mode: "txt2img" });
    expect(calls).toEqual([{ cmd: "ipc_call", method: "diffusion.txt2img", params: REQ }]);
  });

  it("streams through a native Channel and retires it when the response settles", async () => {
    const frames: unknown[] = [];
    native.invoke = (async (cmd: string, args: Record<string, unknown> = {}) => {
      expect(cmd).toBe("ipc_stream");
      expect(args.onEvent).toBe(native.Channel.created[0]);
      (args.onEvent as { onmessage: (f: unknown) => void }).onmessage({ n: 1 });
      return { lastSeq: 1 };
    }) satisfies Invoke;
    const reply = await ipcStream("diffusion.job.stream", { jobId: "j" }, (frame) => frames.push(frame));
    expect(reply).toEqual({ ok: true, value: { lastSeq: 1 } });
    expect(frames).toEqual([{ n: 1 }]);
    expect(native.Channel.created).toHaveLength(1);
    // A frame the runtime delivers after settlement is dropped.
    native.Channel.created[0]!.onmessage({ n: 2 });
    expect(frames).toEqual([{ n: 1 }]);
  });

  it("surfaces a native rejection as the call's failure reason", async () => {
    native.invoke = (async () => {
      throw "sidecar not running";
    }) satisfies Invoke;
    expect(await ipcCall("diffusion.txt2img", REQ)).toEqual({ ok: false, message: "sidecar not running" });
  });

  it("reports ipc-unavailable when the native module has no invoke", async () => {
    native.invoke = undefined;
    expect(await ipcCall("diffusion.txt2img", REQ)).toEqual({ ok: false, message: "ipc-unavailable" });
    await expect(createIpcDiffusionClient().txt2img(REQ)).rejects.toThrow("ipc-unavailable");
  });
});
