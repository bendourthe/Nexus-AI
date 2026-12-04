/**
 * v2.17.0 T077 (DF-184 / NI-8 / MT-24): Video Lab output actions on the page.
 * Save As goes through the native dialog and reports only a verified copy;
 * a cancelled dialog writes nothing; an unusable clip loses its media and
 * every action and keeps a written reason; Use Last Frame hands real PNG
 * bytes to Image Studio, which seeds them as its source image.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { VideoLabPage } from "../src/modules/video/VideoLabPage";
import { InMemoryVideoClient } from "../src/modules/video/videoClient";
import { ImageStudioPage } from "../src/modules/image/ImageStudioPage";
import { InMemoryDiffusionClient } from "../src/modules/image/diffusionClient";
import { InMemoryStudioExplorerClient } from "../src/shared/explorer/studioExplorerClient";
import type { NativeDialogResult } from "../src/lib/nativeDialogs";
import type { ListedModelDto } from "../src/pages/settings/modelsTypes";

const CLIP = "C:\\Users\\me\\.nexus\\outputs\\videos\\video-1.mp4";
const ONE_PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function models(type: "video" | "image"): {
  lastSelection: {
    schemaVersion: 1;
    orderedIds: string[];
    recommendedByTask: Record<string, string>;
    downloadedSinceInstall: string[];
  };
  list: () => Promise<ListedModelDto[]>;
} {
  const row: ListedModelDto =
    type === "video"
      ? { id: "wan2.1-t2v-1.3b", displayName: "Wan 2.1 T2V 1.3B", type: "video", installed: true, source: "registry", vramGB: 5.5, visualTokenBudget: { maxVideoFrames: 4 } }
      : { id: "sana-1.6b-1024", displayName: "SANA 1.5 1.6B", type: "image", installed: true, source: "registry", vramGB: 3.2, visualTokenBudget: { maxImages: 4 } };
  return {
    lastSelection: {
      schemaVersion: 1,
      orderedIds: [row.id],
      recommendedByTask: { [type]: row.id },
      downloadedSinceInstall: [],
    },
    list: async () => [row],
  };
}

const selected = (path: string): NativeDialogResult => ({
  requestId: 1,
  capability: "video-export",
  kind: "save-file",
  state: "selected",
  paths: [path],
});

async function generateClip(
  client: InMemoryVideoClient,
  props: Partial<Parameters<typeof VideoLabPage>[0]> = {},
): Promise<void> {
  render(
    <VideoLabPage
      client={client}
      modelsClient={models("video")}
      drainIntervalMs={20}
      resolveMp4Url={(path) => `asset://localhost/${encodeURIComponent(path)}`}
      {...props}
    />,
  );
  client.scriptEvents("mem-video-1", [
    { kind: "complete", jobId: "mem-video-1", outputPath: CLIP },
  ]);
  fireEvent.change(screen.getByTestId("media-composer-textarea"), {
    target: { value: "a fox" },
  });
  await act(async () => {
    fireEvent.click(screen.getByTestId("media-composer-submit"));
    vi.advanceTimersByTime(40);
    await Promise.resolve();
  });
  await screen.findByTestId(/^message-media-/);
}

describe("Video Lab output actions (T077)", () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());

  it("plays a fresh clip through the scoped asset URL", async () => {
    await generateClip(new InMemoryVideoClient());
    expect(screen.getByTestId(/^message-media-/)).toHaveAttribute(
      "src",
      `asset://localhost/${encodeURIComponent(CLIP)}`,
    );
  });

  it("Save As copies the disk file to the chosen path and says where it went", async () => {
    const client = new InMemoryVideoClient();
    client.saveResult = { path: "", bytes: 2_621_440, sha256: "a".repeat(64) };
    const choose = vi.fn(async () => selected("D:\\Clips\\fox.mp4"));
    await generateClip(client, { chooseVideoDestination: choose });
    await act(async () => {
      fireEvent.click(screen.getByTestId(/^video-saveas-/));
    });
    await waitFor(() => expect(client.saves).toHaveLength(1));
    expect(choose).toHaveBeenCalledWith(expect.stringMatching(/^nexus-video-original-.+\.mp4$/));
    // The disk path is copied, never the asset URL the player uses.
    expect(client.saves[0]).toEqual({ mp4Path: CLIP, destinationPath: "D:\\Clips\\fox.mp4" });
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Saved 2.5 MB to D:\\Clips\\fox.mp4.",
    );
  });

  it("a cancelled dialog writes nothing and says so", async () => {
    const client = new InMemoryVideoClient();
    await generateClip(client, {
      chooseVideoDestination: async () => ({ requestId: 1, capability: "video-export", kind: "save-file", state: "cancelled" }),
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId(/^video-saveas-/));
    });
    expect(await screen.findByRole("status")).toHaveTextContent("Save cancelled. Nothing was written.");
    expect(client.saves).toHaveLength(0);
    expect(screen.getByTestId(/^message-media-/)).toBeInTheDocument();
  });

  it("an unavailable dialog or a refused destination is a written error, not a success", async () => {
    const client = new InMemoryVideoClient();
    const choose = vi
      .fn<(name: string) => Promise<NativeDialogResult>>()
      .mockResolvedValueOnce({ requestId: 1, state: "unavailable", message: "Native file dialogs are unavailable. Open the installed Nexus desktop app and retry." })
      .mockResolvedValueOnce(selected("D:\\Clips\\fox.mp4"));
    await generateClip(client, { chooseVideoDestination: choose });
    await act(async () => {
      fireEvent.click(screen.getByTestId(/^video-saveas-/));
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(/Native file dialogs are unavailable/);
    expect(client.saves).toHaveLength(0);

    client.saveResult = new Error(
      "video-export-failed: The video could not be saved to the chosen location (EACCES). Nothing was written there; check the folder permissions and free space, then retry.",
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId(/^video-saveas-/));
    });
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(/^The video could not be saved .*Nothing was written there/),
    );
    expect(screen.queryByText(/^Saved /)).toBeNull();
    // The clip itself is still fine, so it keeps playing.
    expect(screen.getByTestId(/^message-media-/)).toBeInTheDocument();
  });

  it("a deleted clip loses its media and actions and keeps the reason", async () => {
    const client = new InMemoryVideoClient();
    client.saveResult = new Error(
      "video-asset-missing: The video file is no longer on disk; it was deleted or moved. Generate the video again.",
    );
    await generateClip(client, { chooseVideoDestination: async () => selected("D:\\Clips\\fox.mp4") });
    await act(async () => {
      fireEvent.click(screen.getByTestId(/^video-saveas-/));
    });
    await waitFor(() => expect(screen.queryByTestId(/^message-media-/)).toBeNull());
    expect(screen.queryByTestId(/^video-actions-/)).toBeNull();
    expect(screen.queryByTestId(/^video-copyworkflow-/)).toBeNull();
    expect(
      screen.getByText("Clip unavailable: The video file is no longer on disk; it was deleted or moved. Generate the video again."),
    ).toBeInTheDocument();
  });

  it("a playback failure writes why the clip cannot play", async () => {
    const client = new InMemoryVideoClient();
    client.inspection = {
      state: "video-asset-outside-scope",
      message: "The video is outside the Nexus video output folder, so it cannot be played or exported from Video Lab.",
    };
    await generateClip(client);
    fireEvent.error(screen.getByTestId(/^message-media-/));
    await waitFor(() =>
      expect(
        screen.getByText(/^Clip unavailable: The video is outside the Nexus video output folder/),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByTestId(/^video-actions-/)).toBeNull();
  });

  it("an undecodable clip that is on disk says so", async () => {
    const client = new InMemoryVideoClient();
    await generateClip(client);
    fireEvent.error(screen.getByTestId(/^message-media-/));
    await waitFor(() =>
      expect(screen.getByText(/could not be decoded here; generate the video again/)).toBeInTheDocument(),
    );
  });

  it("Use Last Frame hands real PNG bytes to Image Studio", async () => {
    const client = new InMemoryVideoClient();
    client.frameResult = { png: ONE_PIXEL_PNG, width: 1, height: 1, bytes: 70 };
    const handOff = vi.fn();
    await generateClip(client, { onUseLastFrameAsImage: handOff });
    await act(async () => {
      fireEvent.click(screen.getByTestId(/^video-lastframe-/));
    });
    await waitFor(() => expect(handOff).toHaveBeenCalledTimes(1));
    expect(client.frameRequests).toEqual([CLIP]);
    expect(handOff).toHaveBeenCalledWith(`data:image/png;base64,${ONE_PIXEL_PNG}`);
  });

  it("Use Last Frame is not offered without an Image Studio handoff", async () => {
    const client = new InMemoryVideoClient();
    await generateClip(client);
    expect(screen.queryByTestId(/^video-lastframe-/)).toBeNull();
  });

  it("a failed extraction hands nothing to Image Studio", async () => {
    const client = new InMemoryVideoClient();
    client.frameResult = new Error(
      "video-frame-unavailable: The bundled media tools (ffmpeg) are missing or unverified, so the last frame cannot be extracted. Run the Nexus installer again to restore them, then retry.",
    );
    const handOff = vi.fn();
    await generateClip(client, { onUseLastFrameAsImage: handOff });
    await act(async () => {
      fireEvent.click(screen.getByTestId(/^video-lastframe-/));
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(/Run the Nexus installer again/);
    expect(handOff).not.toHaveBeenCalled();
    expect(screen.getByTestId(/^message-media-/)).toBeInTheDocument();
  });

  it("a restored clip plays through the asset URL and keeps Save As and Copy Workflow", async () => {
    const explorer = new InMemoryStudioExplorerClient("video");
    const session = explorer.createSession({ folderId: null, title: "Fox", modelId: "wan2.1-t2v-1.3b" });
    explorer.appendTurn({ sessionId: session.id, role: "user", content: "a fox" });
    explorer.appendTurn({ sessionId: session.id, role: "assistant", content: "", mediaRef: CLIP });
    const client = new InMemoryVideoClient();
    client.extractResult = { prompt: "a fox", seed: 7 };
    const clipboard = { writeText: vi.fn(async (_value: string) => undefined) };
    render(
      <VideoLabPage
        client={client}
        modelsClient={models("video")}
        explorerClient={explorer}
        initialSessionId={session.id}
        resolveMp4Url={(path) => `asset://localhost/${encodeURIComponent(path)}`}
        clipboard={clipboard}
        chooseVideoDestination={async () => selected("D:\\Clips\\restored.mp4")}
      />,
    );
    const media = await screen.findByTestId(/^message-media-/);
    expect(media).toHaveAttribute("src", `asset://localhost/${encodeURIComponent(CLIP)}`);
    await act(async () => {
      fireEvent.click(screen.getByTestId(/^video-saveas-/));
    });
    await waitFor(() =>
      expect(client.saves).toEqual([{ mp4Path: CLIP, destinationPath: "D:\\Clips\\restored.mp4" }]),
    );
    // Open (clicking the clip) still shows the preview with Copy Workflow.
    fireEvent.click(screen.getByTestId(/^message-media-/));
    await act(async () => {
      fireEvent.click(await screen.findByTestId(/^video-copyworkflow-/));
    });
    await waitFor(() => expect(clipboard.writeText).toHaveBeenCalledTimes(1));
    expect(JSON.parse(clipboard.writeText.mock.calls[0]![0])).toEqual({ prompt: "a fox", seed: 7 });
    expect(client.lastExtractInput).toBe(CLIP);
  });
});

describe("Image Studio source handoff (T077)", () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());

  it("seeds the handed-over frame and sends it as the img2img source", async () => {
    const client = new InMemoryDiffusionClient();
    const dataUrl = `data:image/png;base64,${ONE_PIXEL_PNG}`;
    render(
      <ImageStudioPage
        client={client}
        modelsClient={models("image")}
        drainIntervalMs={20}
        initialSourceImage={dataUrl}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("media-composer-thumb-0")).toBeInTheDocument());
    client.scriptEvents("mem-job-1", [{ kind: "complete", jobId: "mem-job-1", png: ONE_PIXEL_PNG }]);
    fireEvent.change(screen.getByTestId("media-composer-textarea"), {
      target: { value: "make it night" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("media-composer-submit"));
    });
    await act(async () => {
      vi.advanceTimersByTime(40);
      await Promise.resolve();
    });
    await waitFor(() => expect(client.lastRequest?.mode).toBe("img2img"));
    expect((client.lastRequest?.request as { sourceImage: string }).sourceImage).toBe(dataUrl);
  });

  it("ignores a handoff that is not a PNG data URL", async () => {
    render(
      <ImageStudioPage
        client={new InMemoryDiffusionClient()}
        modelsClient={models("image")}
        drainIntervalMs={20}
        initialSourceImage="C:\\Users\\me\\secret.png"
      />,
    );
    await act(async () => {
      vi.advanceTimersByTime(40);
      await Promise.resolve();
    });
    expect(screen.queryByTestId("media-composer-thumb-0")).toBeNull();
  });
});
