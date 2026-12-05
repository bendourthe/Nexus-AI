/**
 * v2.17.0 T080 (MT-2): Video Lab's stop, cancel and failure paths, which the
 * page tests did not reach. A user stop cancels that exact queue job and ends
 * the bubble; a `cancelled` event from elsewhere ends it as cancelled; a drain
 * that fails mid-job ends it with a failure instead of a bubble that waits
 * forever. Each outcome is also what the session transcript keeps.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { VideoLabPage } from "../src/modules/video/VideoLabPage";
import { InMemoryVideoClient, type VideoProgressEvent } from "../src/modules/video/videoClient";
import { InMemoryVideoEnhancementClient } from "../src/modules/video/videoEnhancementClient";
import { InMemoryStudioExplorerClient } from "../src/shared/explorer/studioExplorerClient";
import { InMemoryGenerationQueueClient } from "../src/shared/studio/generationQueueClient";
import type { ListedModelDto } from "../src/pages/settings/modelsTypes";
import { describeGenerationFailure, failureTranscriptText } from "../src/shared/studio/generationError";

const LOST = new Error("sidecar-unavailable: the backend stopped answering");

function videoModels() {
  const row: ListedModelDto = {
    id: "wan2.1-t2v-1.3b", displayName: "Wan 2.1 T2V 1.3B", type: "video", installed: true, source: "registry", vramGB: 5.5,
    visualTokenBudget: { maxVideoFrames: 4 },
  };
  return {
    lastSelection: { schemaVersion: 1 as const, orderedIds: [row.id], recommendedByTask: { video: row.id }, downloadedSinceInstall: [] },
    list: async () => [row],
  };
}

function mount(client: InMemoryVideoClient, queueClient = new InMemoryGenerationQueueClient()) {
  const explorer = new InMemoryStudioExplorerClient("video");
  const session = explorer.createSession({ folderId: null, title: "Fox", modelId: "wan2.1-t2v-1.3b" });
  render(
    <VideoLabPage
      client={client}
      modelsClient={videoModels()}
      explorerClient={explorer}
      initialSessionId={session.id}
      queueClient={queueClient}
      enhancementClient={new InMemoryVideoEnhancementClient()}
      outputExists={() => true}
      drainIntervalMs={20}
      resolveMp4Url={(path) => `asset://localhost/${encodeURIComponent(path)}`}
    />,
  );
  const assistantTurns = () =>
    explorer.listTurns(session.id).filter((turn) => turn.role === "assistant").map((turn) => turn.content);
  return { assistantTurns };
}

async function submit(text: string): Promise<void> {
  await screen.findByTestId("video-model-select");
  fireEvent.change(screen.getByTestId("media-composer-textarea"), { target: { value: text } });
  await act(async () => {
    fireEvent.click(screen.getByTestId("media-composer-submit"));
    await vi.advanceTimersByTimeAsync(40);
  });
}

async function tick(ms = 60): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("Video Lab stop, cancel and failure (T080 MT-2)", () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());

  it("stops the running clip: cancels that exact queue job and keeps 'Stopped.' in the transcript", async () => {
    const client = new InMemoryVideoClient();
    const queue = new InMemoryGenerationQueueClient();
    const cancel = vi.spyOn(queue, "cancel");
    const { assistantTurns } = mount(client, queue);
    await submit("a fox in the snow");
    await waitFor(() => expect(client.lastRequest?.mode).toBe("text2video"));
    fireEvent.click(await screen.findByTestId("media-composer-stop"));
    expect(cancel).toHaveBeenCalledWith("mem-video-1");
    expect(await screen.findByText("Stopped.")).toBeInTheDocument();
    expect(screen.queryByTestId("media-composer-stop")).toBeNull();
    await waitFor(() => expect(assistantTurns()).toContain("Stopped."));
    // A late event for the stopped job never revives the bubble.
    client.scriptEvents("mem-video-1", [{ kind: "complete", jobId: "mem-video-1", outputPath: "C:/late.mp4" }]);
    await tick();
    expect(screen.queryByTestId(/^message-media-/)).toBeNull();
  });

  it("ends the bubble as cancelled when the job is cancelled elsewhere", async () => {
    const client = new InMemoryVideoClient();
    const { assistantTurns } = mount(client);
    await submit("a heron at dawn");
    await waitFor(() => expect(client.lastRequest?.mode).toBe("text2video"));
    client.scriptEvents("mem-video-1", [
      { kind: "progress", jobId: "mem-video-1", step: 2, totalSteps: 8 },
      { kind: "cancelled", jobId: "mem-video-1", message: "Cancelled from the queue" },
    ]);
    await tick();
    expect(await screen.findByText("Generation cancelled.")).toBeInTheDocument();
    expect(screen.queryByTestId("media-composer-stop")).toBeNull();
    await waitFor(() => expect(assistantTurns()).toContain("Generation cancelled."));
  });

  it("ends the bubble with a failure when the backend is lost mid-job", async () => {
    class LostBackendClient extends InMemoryVideoClient {
      override async drainEvents(): Promise<readonly VideoProgressEvent[]> {
        throw LOST;
      }
    }
    const client = new LostBackendClient();
    const { assistantTurns } = mount(client);
    await submit("a lighthouse in fog");
    await waitFor(() => expect(client.lastRequest?.mode).toBe("text2video"));
    await tick();
    await waitFor(() => expect(screen.queryByTestId("media-composer-stop")).toBeNull());
    const failure = describeGenerationFailure(LOST, { surface: "video" });
    await waitFor(() => expect(assistantTurns()).toEqual([failureTranscriptText(failure)]));
    expect(screen.getByText(failure.headline)).toBeInTheDocument();
  });
});
