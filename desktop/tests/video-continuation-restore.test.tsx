/**
 * v2.17.0 T079 (DF-46, DF-103): a restored Video Lab clip gets its job id,
 * output id and hash back from the generation store (verified against its
 * bytes by the sidecar), so Enhance is offered again and a follow-up prompt
 * continues the clip instead of silently starting a fresh one. A changed clip
 * offers neither and says why. The sidecar side (verification, last-frame
 * conditioning) is covered in sidecar-node/video-continuation.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { VideoLabPage } from "../src/modules/video/VideoLabPage";
import { InMemoryVideoClient } from "../src/modules/video/videoClient";
import { InMemoryVideoEnhancementClient } from "../src/modules/video/videoEnhancementClient";
import { InMemoryStudioExplorerClient } from "../src/shared/explorer/studioExplorerClient";
import type { ListedModelDto } from "../src/pages/settings/modelsTypes";

const CLIP = "C:\\Users\\me\\.nexus\\outputs\\videos\\job-17.mp4";
const HASH = "a".repeat(64);

// v2.17.0 T114 (DF-320): continuing a clip conditions on its last frame, so the
// restored session uses an image-to-video model; Wan 2.1 T2V cannot continue.
function videoModels() {
  const row: ListedModelDto = {
    id: "wan2.2-ti2v-5b", displayName: "Wan 2.2 TI2V 5B", type: "video", installed: true, source: "registry", vramGB: 10,
    visualTokenBudget: { maxVideoFrames: 4 },
  };
  return {
    lastSelection: { schemaVersion: 1 as const, orderedIds: [row.id], recommendedByTask: { video: row.id }, downloadedSinceInstall: [] },
    list: async () => [row],
  };
}

function restoredSession(clip = CLIP) {
  const explorer = new InMemoryStudioExplorerClient("video");
  const session = explorer.createSession({ folderId: null, title: "Fox", modelId: "wan2.2-ti2v-5b" });
  explorer.appendTurn({ sessionId: session.id, role: "user", content: "a fox" });
  explorer.appendTurn({ sessionId: session.id, role: "assistant", content: "", mediaRef: clip });
  return { explorer, session };
}

function mount(client: InMemoryVideoClient, explorer: InMemoryStudioExplorerClient, sessionId: string) {
  return render(
    <VideoLabPage
      client={client}
      modelsClient={videoModels()}
      explorerClient={explorer}
      initialSessionId={sessionId}
      enhancementClient={new InMemoryVideoEnhancementClient()}
      outputExists={() => true}
      drainIntervalMs={20}
      resolveMp4Url={(path) => `asset://localhost/${encodeURIComponent(path)}`}
    />,
  );
}

async function followUp(text: string): Promise<void> {
  fireEvent.change(screen.getByTestId("media-composer-textarea"), { target: { value: text } });
  await act(async () => {
    fireEvent.click(screen.getByTestId("media-composer-submit"));
    vi.advanceTimersByTime(40);
    await Promise.resolve();
  });
}

describe("Video Lab restored clips (T079)", () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());

  it("restores Enhance and continues the verified clip after a remount", async () => {
    const { explorer, session } = restoredSession();
    const client = new InMemoryVideoClient();
    client.outputIdentities.set(CLIP, {
      state: "ok", jobId: "job-17", outputId: "job-17", outputHash: HASH, width: 1280, height: 720, fps: 24,
    });
    mount(client, explorer, session.id);
    expect(await screen.findByRole("button", { name: /^Enhance video /i })).toBeInTheDocument();
    await followUp("now it starts to snow");
    await waitFor(() => expect(client.lastRequest?.mode).toBe("text2video"));
    expect((client.lastRequest?.request as { continueFrom?: unknown }).continueFrom).toEqual({
      priorJobId: "job-17", segmentIndex: 1, segmentCount: 2,
    });
  });

  it("offers neither Enhance nor continuation for a clip whose bytes changed, and says why", async () => {
    const { explorer, session } = restoredSession();
    const client = new InMemoryVideoClient();
    client.outputIdentities.set(CLIP, {
      state: "mismatch", message: "This clip changed after it was generated, so Enhance and continuation are unavailable for it.",
    });
    mount(client, explorer, session.id);
    expect(await screen.findByText(/changed after it was generated/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Enhance video /i })).toBeNull();
    await followUp("now it starts to snow");
    await waitFor(() => expect(client.lastRequest?.mode).toBe("text2video"));
    expect((client.lastRequest?.request as { continueFrom?: unknown }).continueFrom).toBeUndefined();
  });

  it("keeps a clip unknown to the generation history without Enhance", async () => {
    const { explorer, session } = restoredSession();
    const client = new InMemoryVideoClient();
    mount(client, explorer, session.id);
    await screen.findByTestId(/^message-media-/);
    await act(async () => {
      vi.advanceTimersByTime(40);
      await Promise.resolve();
    });
    expect(screen.queryByRole("button", { name: /^Enhance video /i })).toBeNull();
  });

  it("never applies a slower lookup from a session that is no longer shown", async () => {
    const first = restoredSession();
    const second = first.explorer.createSession({ folderId: null, title: "Other", modelId: "wan2.1-t2v-1.3b" });
    first.explorer.appendTurn({ sessionId: second.id, role: "user", content: "a heron" });
    first.explorer.appendTurn({ sessionId: second.id, role: "assistant", content: "", mediaRef: "C:\\x\\other.mp4" });
    const client = new InMemoryVideoClient();
    let release: () => void = () => undefined;
    client.resolveOutput = (mp4Path: string) =>
      mp4Path === CLIP
        ? new Promise((resolve) => {
            release = () => resolve({ state: "ok", jobId: "job-17", outputId: "job-17", outputHash: HASH, width: 1280, height: 720, fps: 24 });
          })
        : Promise.resolve({ state: "unknown", message: "not in the generation history" });
    const view = mount(client, first.explorer, first.session.id);
    await screen.findByText("a fox");
    view.unmount();
    mount(client, first.explorer, second.id);
    await screen.findByText("a heron");
    await act(async () => {
      release();
      await Promise.resolve();
    });
    expect(screen.queryByRole("button", { name: /^Enhance video /i })).toBeNull();
  });
});
