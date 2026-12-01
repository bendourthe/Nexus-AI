import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { ImageStudioPage } from "../src/modules/image/ImageStudioPage";
import { InMemoryDiffusionClient } from "../src/modules/image/diffusionClient";
import { VideoLabPage } from "../src/modules/video/VideoLabPage";
import { InMemoryVideoClient } from "../src/modules/video/videoClient";
import { videoTierDefaults } from "../src/shared/studio/tierDefaults";

const modelsClient = {
  list: async () => [{ id: "sana-1.6b-1024", displayName: "SANA", type: "image" as const, installed: true, source: "registry" as const }],
  lastSelection: { schemaVersion: 1 as const, orderedIds: ["sana-1.6b-1024"], recommendedByTask: { image: "sana-1.6b-1024" }, downloadedSinceInstall: [] },
};

it("applies new telemetry defaults before editing and preserves a user edit afterward", async () => {
  const client = new InMemoryDiffusionClient();
  const view = render(<ImageStudioPage client={client} modelsClient={modelsClient} diffusionTier="diffusion-low" />);
  fireEvent.click(screen.getByTestId("image-advanced-settings"));
  await waitFor(() => expect(screen.getByTestId("image-width")).toHaveValue(512));
  view.rerender(<ImageStudioPage client={client} modelsClient={modelsClient} diffusionTier="diffusion-high" />);
  await waitFor(() => expect(screen.getByTestId("image-width")).toHaveValue(1024));
  fireEvent.change(screen.getByTestId("image-width"), { target: { value: "768" } });
  view.rerender(<ImageStudioPage client={client} modelsClient={modelsClient} diffusionTier="diffusion-low" />);
  await waitFor(() => expect(screen.getByTestId("image-width")).toHaveValue(768));
});

it("explains and disables video generation on the low hardware tier", () => {
  render(<VideoLabPage client={new InMemoryVideoClient()} diffusionTier="diffusion-low" />);
  expect(screen.getByText(/Video generation is unavailable on this hardware tier/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Generate" })).toBeDisabled();
});

it("chooses a single viable default clip for each admitted video family", () => {
  expect(videoTierDefaults("diffusion-mid", "wan2.1-t2v-1.3b")).toMatchObject({ fps: 16, durationSeconds: 4, clipSeconds: 4 });
  expect(videoTierDefaults("diffusion-high", "wan2.2-ti2v-5b")).toMatchObject({ fps: 24, clipSeconds: 5 });
  expect(videoTierDefaults("diffusion-high", "sana-video-2b-720p")).toMatchObject({ fps: 24, clipSeconds: 4 });
});
