/**
 * v2.17.0 T080 (MT-3): Image Studio and Video Lab tell "the backend is down"
 * apart from "you have no models". With the sidecar reported down the
 * backend-down banner replaces the "No ... models installed" button; with it
 * up and no models installed the button shows and the banner does not; and a
 * restart through the banner moves the page from one branch to the other.
 * The real useSidecarStatus hook runs; only its native status fetch and
 * restart call are injected, through the same seam Chat and Coding use.
 */

import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { ImageStudioPage } from "../src/modules/image/ImageStudioPage";
import { InMemoryDiffusionClient } from "../src/modules/image/diffusionClient";
import { VideoLabPage } from "../src/modules/video/VideoLabPage";
import { InMemoryVideoClient } from "../src/modules/video/videoClient";
import type { SidecarStatus, UseSidecarStatusOptions } from "../src/lib/sidecarStatus";
import type { ListedModelDto } from "../src/pages/settings/modelsTypes";

const NO_MODELS = { list: async (): Promise<ListedModelDto[]> => [] };

function status(running: boolean): SidecarStatus {
  return {
    running,
    nodePath: "C:/Nexus/runtime/node/node.exe",
    nodeSource: "runtime-config",
    scriptPath: "C:/Nexus/sidecar/dist/main.js",
    failure: running ? null : "sidecar-exited:-1073741510",
    stderrTail: [],
    candidatesRejected: [],
  };
}

function seam(running: boolean, restartFn?: UseSidecarStatusOptions["restartFn"]): UseSidecarStatusOptions {
  return { pollMs: 0, debounceMs: 1, fetchFn: async () => status(running), ...(restartFn ? { restartFn } : {}) };
}

const PAGES = [
  {
    name: "Image Studio",
    prefix: "image",
    mount: (sidecarStatus: UseSidecarStatusOptions, onGetMoreModels = vi.fn()) =>
      render(
        <ImageStudioPage
          client={new InMemoryDiffusionClient()}
          modelsClient={NO_MODELS}
          drainIntervalMs={20}
          onGetMoreModels={onGetMoreModels}
          sidecarStatus={sidecarStatus}
        />,
      ),
  },
  {
    name: "Video Lab",
    prefix: "video",
    mount: (sidecarStatus: UseSidecarStatusOptions, onGetMoreModels = vi.fn()) =>
      render(
        <VideoLabPage
          client={new InMemoryVideoClient()}
          modelsClient={NO_MODELS}
          drainIntervalMs={20}
          onGetMoreModels={onGetMoreModels}
          sidecarStatus={sidecarStatus}
        />,
      ),
  },
] as const;

describe.each(PAGES)("$name backend status (T080 MT-3)", ({ prefix, mount }) => {
  it("shows the backend-down banner instead of the no-models button when the sidecar is down", async () => {
    mount(seam(false));
    const banner = await screen.findByTestId(`${prefix}-sidecar-down`);
    expect(banner).toHaveTextContent(/cannot be listed/i);
    expect(screen.queryByTestId(`${prefix}-get-more-models`)).toBeNull();
  });

  it("shows the no-models button and no banner when the sidecar is up", async () => {
    const onGetMoreModels = vi.fn();
    mount(seam(true), onGetMoreModels);
    fireEvent.click(await screen.findByTestId(`${prefix}-get-more-models`));
    expect(onGetMoreModels).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId(`${prefix}-sidecar-down`)).toBeNull();
  });

  it("moves from the banner to the no-models button after a successful restart", async () => {
    const restartFn = vi.fn(async () => ({ ok: true as const, status: status(true) }));
    mount(seam(false, restartFn));
    fireEvent.click(await screen.findByTestId(`${prefix}-sidecar-down-restart`));
    await waitFor(() => expect(screen.queryByTestId(`${prefix}-sidecar-down`)).toBeNull());
    expect(restartFn).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId(`${prefix}-get-more-models`)).toBeInTheDocument();
  });

  it("keeps the banner and says why when the restart fails", async () => {
    const restartFn = vi.fn(async () => ({ ok: false as const, message: "node runtime missing" }));
    mount(seam(false, restartFn));
    fireEvent.click(await screen.findByTestId(`${prefix}-sidecar-down-restart`));
    expect(await screen.findByTestId(`${prefix}-sidecar-down-restart-error`)).toHaveTextContent(
      "Restart failed: node runtime missing",
    );
    expect(screen.getByTestId(`${prefix}-sidecar-down`)).toBeInTheDocument();
    expect(screen.queryByTestId(`${prefix}-get-more-models`)).toBeNull();
  });
});
