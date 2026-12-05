import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { loadCatalog } from "../../core/registry/catalog";
import { ModelsSettings, type ModelsClient } from "../src/pages/settings/ModelsSettings";
import type { ListedModelDto } from "../src/pages/settings/modelsTypes";
import path from "node:path";

afterEach(cleanup);

async function clientFor(hostRamGB: number, downloaded = false): Promise<ModelsClient> {
  const catalog = await loadCatalog(path.resolve("../core/registry/catalog.json"));
  const spec = catalog.models.find(model => model.id === "inkling-small");
  if (!spec) throw new Error("Current Inkling catalog entry missing");
  const row: ListedModelDto = { ...spec, installed: downloaded, source: downloaded ? "registry" : "catalog-only" };
  return {
    hostRamGB,
    list: async () => [row],
    install: vi.fn(() => ({ cancel() {}, done: Promise.resolve() })),
    remove: vi.fn(async () => {}),
    diskUsage: async () => ({ usedBytes: 0, modelBytes: 0, freeBytes: null, capacityBytes: null, measurementPath: "controlled-ui-port", measuredAt: new Date().toISOString() }),
  };
}

describe("current catalog RAM compatibility in Settings", () => {
  it("shows a catalog failure explicitly while retaining the actual list port rows", async () => {
    const client = await clientFor(32, true);
    client.catalogStatus = "catalog-load-failed: missing control catalog";
    render(<ModelsSettings client={client} hostVramGB={16} gpuVendor="nvidia" />);
    await screen.findByTestId("models-row-inkling-small");
    expect(screen.getByRole("alert")).toHaveTextContent("Model catalog unavailable");
    expect(screen.getByRole("alert")).toHaveTextContent("Repair the catalog");
    expect(screen.getByTestId("models-remove-inkling-small")).toBeEnabled();
  });

  it("does not restore an older model list after a newer removal refresh completes", async () => {
    const client = await clientFor(32, true), initial = await client.list();
    let releaseOld: ((rows: readonly ListedModelDto[]) => void) | undefined;
    const older = new Promise<readonly ListedModelDto[]>(resolve => { releaseOld = resolve; });
    let calls = 0;
    client.list = vi.fn(() => { calls++; return calls === 1 ? Promise.resolve(initial) : calls === 2 ? older : Promise.resolve([]); });
    render(<ModelsSettings client={client} hostVramGB={16} gpuVendor="nvidia" />);
    await screen.findByTestId("models-remove-inkling-small");
    fireEvent.click(screen.getByTestId("models-remove-inkling-small"));
    await waitFor(() => expect(calls).toBe(2));
    fireEvent.click(screen.getByTestId("models-remove-inkling-small"));
    await waitFor(() => expect(screen.queryByTestId("models-row-inkling-small")).toBeNull());
    await act(async () => { if (!releaseOld) throw new Error("Older refresh missing"); releaseOld(initial); await older; });
    expect(screen.queryByTestId("models-row-inkling-small")).toBeNull();
  });

  it("shows the real Inkling RAM requirement and offers no download on a 4 GB profile", async () => {
    const client = await clientFor(4);
    render(<ModelsSettings client={client} hostVramGB={16} gpuVendor="nvidia" />);
    const row = await screen.findByTestId("models-row-inkling-small");
    expect(row).toHaveAttribute("data-over-budget", "true");
    expect(row).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByTestId("models-row-inkling-small-incompatible")).toHaveTextContent("8 GB RAM");
    expect(screen.queryByTestId("models-install-inkling-small")).toBeNull();
    expect(client.install).not.toHaveBeenCalled();
  });

  it("offers the existing download action when the same RAM requirement fits", async () => {
    const client = await clientFor(8);
    render(<ModelsSettings client={client} hostVramGB={16} gpuVendor="nvidia" />);
    const row = await screen.findByTestId("models-row-inkling-small");
    expect(row).toHaveAttribute("data-over-budget", "false");
    expect(screen.getByTestId("models-install-inkling-small")).toBeEnabled();
    expect(client.install).not.toHaveBeenCalled();
  });

  it("keeps an already-downloaded model removable under the lower RAM profile", async () => {
    const client = await clientFor(4, true);
    render(<ModelsSettings client={client} hostVramGB={16} gpuVendor="nvidia" />);
    const row = await screen.findByTestId("models-row-inkling-small");
    expect(row).toHaveAttribute("data-over-budget", "true");
    expect(row).not.toHaveAttribute("aria-disabled", "true");
    expect(row.style.pointerEvents).not.toBe("none");
    fireEvent.click(screen.getByTestId("models-remove-inkling-small"));
    await waitFor(() => expect(client.remove).toHaveBeenCalledWith("inkling-small"));
  });
});
