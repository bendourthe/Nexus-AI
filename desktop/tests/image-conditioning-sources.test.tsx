/**
 * v2.17.0 T075 (NI-6): Image Studio's LoRA and ControlNet pickers list what
 * is installed and compatible, and say so honestly when nothing is.
 */

import { afterEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { ImagePromptForm } from "../src/modules/image/ImagePromptForm";
import { ImageStudioPage } from "../src/modules/image/ImageStudioPage";
import { InMemoryDiffusionClient } from "../src/modules/image/diffusionClient";
import {
  compatibleControlNets,
  controlNetNotice,
  loraNotice,
} from "../src/modules/image/conditioningSources";
import { clearInvokeOverride, setInvokeOverride } from "../src/lib/ipc";
import type { ListedModelDto } from "../src/pages/settings/modelsTypes";

const REALVIS: ListedModelDto = {
  id: "realvisxl-v5",
  displayName: "RealVisXL V5.0",
  family: "sdxl",
  type: "image",
  installed: true,
  source: "registry",
  vramGB: 10,
};
const SANA: ListedModelDto = {
  id: "sana-1.6b-2k",
  displayName: "SANA 1.6B 2K",
  family: "sana",
  type: "image",
  installed: true,
  source: "registry",
  vramGB: 6,
};
const CANNY: ListedModelDto = {
  id: "sdxl-controlnet-canny",
  displayName: "SDXL ControlNet Canny",
  family: "sdxl",
  type: "controlnet",
  installed: true,
  source: "registry",
};
const OTHER_FAMILY: ListedModelDto = { ...CANNY, id: "sana-cn", displayName: "SANA CN", family: "sana" };
const NOT_INSTALLED: ListedModelDto = {
  ...CANNY,
  id: "sdxl-cn-depth",
  displayName: "SDXL Depth",
  installed: false,
  source: "catalog-only",
};

afterEach(() => clearInvokeOverride());

describe("compatibleControlNets", () => {
  it("keeps only installed ControlNets of the selected model's family", () => {
    const all = [REALVIS, SANA, CANNY, OTHER_FAMILY, NOT_INSTALLED];
    expect(compatibleControlNets(all, REALVIS)).toEqual([
      { id: "sdxl-controlnet-canny", displayName: "SDXL ControlNet Canny" },
    ]);
    expect(compatibleControlNets([REALVIS, CANNY], SANA)).toEqual([]);
    expect(compatibleControlNets(all, undefined)).toEqual([]);
  });
});

describe("notices", () => {
  it("names the loras folder when none is installed, and errors verbatim", () => {
    expect(loraNotice({ status: "ready", root: "D:/m/loras", loras: [] })).toBe(
      "No LoRAs installed. Add .safetensors files to D:/m/loras.",
    );
    expect(loraNotice({ status: "error", message: "EACCES" })).toBe(
      "Installed LoRAs could not be listed: EACCES",
    );
    expect(loraNotice({ status: "ready", root: "r", loras: [{ id: "lora:a", displayName: "a" }] })).toBeNull();
  });

  it("prefers the list failure over an empty ControlNet list", () => {
    expect(controlNetNotice([], "sidecar down", "RealVisXL")).toBe(
      "Installed ControlNets could not be listed: sidecar down",
    );
    expect(controlNetNotice([], null, "SANA 1.6B 2K")).toBe(
      "No ControlNet installed for SANA 1.6B 2K. Install one from Settings > Models.",
    );
  });
});

describe("ImagePromptForm with nothing installed", () => {
  it("disables + LoRA and the ControlNet switch and shows why", () => {
    render(
      <ImagePromptForm
        initial={{ modelId: "realvisxl-v5" }}
        availableModels={[{ id: "realvisxl-v5", displayName: "RealVisXL V5.0" }]}
        availableLoras={[]}
        availableControlNets={[]}
        loraNotice="No LoRAs installed. Add .safetensors files to D:/m/loras."
        controlNetNotice="No ControlNet installed for RealVisXL V5.0. Install one from Settings > Models."
        diffusionTier="diffusion-high"
      />,
    );
    expect(screen.getByTestId("image-add-lora")).toBeDisabled();
    expect(screen.getByTestId("image-lora-notice")).toHaveTextContent("D:/m/loras");
    expect(screen.getByTestId("image-controlnet-toggle")).toBeDisabled();
    expect(screen.getByTestId("image-controlnet-notice")).toHaveTextContent("Settings > Models");
  });
});

describe("ImageStudioPage conditioning sources", () => {
  function models(selected: string) {
    return {
      lastSelection: {
        schemaVersion: 1 as const,
        orderedIds: ["realvisxl-v5", "sana-1.6b-2k"],
        recommendedByTask: { image: selected },
        downloadedSinceInstall: [],
      },
      list: async () => [REALVIS, SANA, CANNY, OTHER_FAMILY, NOT_INSTALLED],
    };
  }

  it("offers the installed LoRAs and only the compatible installed ControlNet", async () => {
    const methods: string[] = [];
    setInvokeOverride(async (_cmd, args) => {
      const method = (args as { method: string }).method;
      methods.push(method);
      if (method === "image.loras") {
        return {
          root: "D:/m/loras",
          loras: [{ id: "lora:film-grain", displayName: "film-grain", sizeBytes: 2 }],
        };
      }
      throw new Error("not under test");
    });
    render(
      <ImageStudioPage
        client={new InMemoryDiffusionClient()}
        modelsClient={models("realvisxl-v5")}
        drainIntervalMs={20}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("image-model-select")).toHaveTextContent("RealVisXL"),
    );
    fireEvent.click(screen.getByTestId("image-advanced-settings"));
    await waitFor(() => expect(screen.getByTestId("image-add-lora")).toBeEnabled());
    expect(methods).toContain("image.loras");
    fireEvent.click(screen.getByTestId("image-add-lora"));
    const loraOptions = within(screen.getByTestId("image-lora-id-0")).getAllByRole("option");
    expect(loraOptions.map((o) => o.textContent)).toEqual(["film-grain"]);
    fireEvent.click(screen.getByTestId("image-controlnet-toggle"));
    const cnOptions = within(screen.getByTestId("image-controlnet-model")).getAllByRole("option");
    expect(cnOptions.map((o) => (o as HTMLOptionElement).value)).toEqual(["sdxl-controlnet-canny"]);
    expect(screen.queryByTestId("image-controlnet-notice")).toBeNull();
  });

  it("says when the loras folder cannot be listed", async () => {
    setInvokeOverride(async (_cmd, args) => {
      if ((args as { method: string }).method === "image.loras") throw new Error("EACCES: loras");
      throw new Error("not under test");
    });
    render(
      <ImageStudioPage
        client={new InMemoryDiffusionClient()}
        modelsClient={models("realvisxl-v5")}
        drainIntervalMs={20}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("image-model-select")).toHaveTextContent("RealVisXL"),
    );
    fireEvent.click(screen.getByTestId("image-advanced-settings"));
    await waitFor(() =>
      expect(screen.getByTestId("image-lora-notice")).toHaveTextContent(
        "Installed LoRAs could not be listed: EACCES: loras",
      ),
    );
    expect(screen.getByTestId("image-add-lora")).toBeDisabled();
  });
});
