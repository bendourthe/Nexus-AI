/**
 * v2.17.0 T088 (DF-119): a video turn that failed because the media runtime
 * needs repair keeps its prompt and attached image through a cancelled repair
 * and an interrupted repair, and is retried once, unchanged, when a repair
 * finally reports ready.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { VideoLabPage } from "../src/modules/video/VideoLabPage";
import { InMemoryVideoClient } from "../src/modules/video/videoClient";
import type { ListedModelDto } from "../src/pages/settings/modelsTypes";

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => vi.useRealTimers());

const LOG = "C:\\logs\\media-runtime-repair.log";
type State = "ready" | "repairable" | "repairing" | "failed";
const runtimeState = (state: State, code: string, retryable = true) => ({
  state, code, message: `${code} message`, retryable, progress: state === "ready" ? 1 : 0.3, logPath: LOG,
});

function models() {
  const list: ListedModelDto[] = [
    { id: "wan2.1-t2v-1.3b", displayName: "Wan 2.1 T2V 1.3B", type: "video", installed: true, source: "registry", vramGB: 5.5, visualTokenBudget: { maxVideoFrames: 4 } },
  ];
  return {
    lastSelection: { schemaVersion: 1 as const, orderedIds: list.map((m) => m.id), recommendedByTask: { video: list[0]!.id }, downloadedSinceInstall: [] },
    list: async () => list,
  };
}

async function tick(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("Video Lab repair keeps the failed turn (T088, DF-119)", () => {
  it("retries the same prompt and image once after a cancelled and an interrupted repair", async () => {
    const client = new InMemoryVideoClient();
    const image2video = client.image2video.bind(client);
    const spy = vi.spyOn(client, "image2video")
      .mockRejectedValueOnce(new Error("runtime-unavailable: The installed PyTorch is older than 2.4"))
      .mockImplementation(image2video);
    client.scriptEvents("mem-video-1", [
      { kind: "complete", jobId: "mem-video-1", outputPath: "/tmp/retried.mp4", outputId: "mem-video-1", outputHash: "c".repeat(64) },
    ]);
    const statuses: ReturnType<typeof runtimeState>[] = [];
    const mediaRuntimeClient = {
      status: vi.fn(async () => statuses.shift() ?? runtimeState("repairable", "TORCH_TOO_OLD")),
      repair: vi.fn(async () => runtimeState("repairing", "REPAIRING")),
      cancelRepair: vi.fn(async () => runtimeState("repairable", "TORCH_TOO_OLD")),
      openLogLocation: vi.fn(async () => true),
    };
    render(
      <VideoLabPage client={client} modelsClient={models()} mediaRuntimeClient={mediaRuntimeClient}
        drainIntervalMs={20} resolveMp4Url={(p) => `mock://${p}`} />,
    );
    const png = new File(["source-pixels"], "house.png", { type: "image/png" });
    await act(async () => {
      fireEvent.change(screen.getByTestId("media-composer-file"), { target: { files: [png] } });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId("media-composer-thumb-0")).toBeInTheDocument());
    fireEvent.change(screen.getByTestId("media-composer-textarea"), { target: { value: "push in on the house" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await waitFor(() => expect(screen.getByTestId("media-runtime-repair")).toBeInTheDocument());
    const first = spy.mock.calls[0]![0] as { prompt: string; sourceImage: string };
    expect(first.sourceImage).toContain("data:image/png");

    // 1. Repair, then cancel it while it runs.
    statuses.push(runtimeState("repairing", "REPAIRING"), runtimeState("repairable", "TORCH_TOO_OLD"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-runtime-repair"));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId("media-runtime-cancel")).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-runtime-cancel"));
      await Promise.resolve();
    });
    await tick(2_000);
    expect(mediaRuntimeClient.cancelRepair).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledTimes(1);

    // 2. Repair again; the repair process is interrupted.
    statuses.length = 0;
    statuses.push(runtimeState("failed", "REPAIR_INTERRUPTED"));
    await waitFor(() => expect(screen.getByTestId("media-runtime-repair")).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-runtime-repair"));
      await Promise.resolve();
    });
    await tick(2_000);
    expect(spy).toHaveBeenCalledTimes(1);

    // 3. Repair once more; it succeeds and the same turn is retried once.
    mediaRuntimeClient.repair.mockResolvedValueOnce(runtimeState("ready", "READY", false));
    await waitFor(() => expect(screen.getByTestId("media-runtime-repair")).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-runtime-repair"));
      await Promise.resolve();
    });
    await tick(500);
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    const retried = spy.mock.calls[1]![0] as { prompt: string; sourceImage: string };
    expect(retried.prompt).toBe(first.prompt);
    expect(retried.prompt).toContain("push in on the house");
    expect(retried.sourceImage).toBe(first.sourceImage);
    await tick(200);
    const page = screen.getByTestId("video-lab-page");
    expect(page.querySelectorAll('[data-testid^="message-shell-vuser-"]')).toHaveLength(1);
  });
});
