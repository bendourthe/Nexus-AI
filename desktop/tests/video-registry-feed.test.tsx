import { render, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { VideoLabPage } from "../src/modules/video/VideoLabPage";
import { InMemoryVideoClient } from "../src/modules/video/videoClient";
import type { ListedModelDto } from "../src/pages/settings/modelsTypes";

it("renders an owned installed registry entry without a page model constant", async () => {
  const row: ListedModelDto = {
    id: "registry-feed-control",
    displayName: "Registry feed control",
    type: "video",
    installed: true,
    source: "registry",
  };
  const modelsClient = {
    list: async () => [row],
    lastSelection: {
      schemaVersion: 1 as const,
      orderedIds: [row.id],
      recommendedByTask: { video: row.id },
      downloadedSinceInstall: [],
    },
  };
  const client = new InMemoryVideoClient();
  const { rerender } = render(
    <VideoLabPage client={client} modelsClient={modelsClient} />,
  );
  await waitFor(() => expect(screen.getAllByText(row.displayName).length).toBeGreaterThan(0));
  const next = { ...row, id: "registry-feed-control-2", displayName: "New registry entry" };
  rerender(
    <VideoLabPage client={client} modelsClient={{
      list: async () => [next],
      lastSelection: { ...modelsClient.lastSelection, orderedIds: [next.id], recommendedByTask: { video: next.id } },
    }} />,
  );
  await waitFor(() => expect(screen.getAllByText(next.displayName).length).toBeGreaterThan(0));
  expect(screen.queryByText(row.displayName)).toBeNull();
});
