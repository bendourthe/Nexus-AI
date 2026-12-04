import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { HardwareSettings } from "../src/pages/settings/HardwareSettings";
import { SettingsPage } from "../src/pages/settings/SettingsPage";
import { createHardwareSettingsClient, type HardwareTierSetting } from "../src/pages/settings/hardwareSettingsClient";
import { clearInvokeOverride, setInvokeOverride } from "../src/lib/ipc";

afterEach(clearInvokeOverride);

function controls() {
  let setting: HardwareTierSetting = { override: null, revision: 0 };
  const pins = new Set<string>();
  const client = {
    read: vi.fn(async () => setting),
    save: vi.fn(async (override: HardwareTierSetting["override"], revision: number) => {
      if (revision !== setting.revision) throw new Error("stale revision");
      setting = { override, revision: revision + 1 };
      return setting;
    }),
  };
  const modelsClient = {
    list: vi.fn(async () => [
      { id: "gemma4", displayName: "Gemma 4", type: "llm" as const, installed: true, source: "registry" as const },
      { id: "image-model", displayName: "Image", type: "image" as const, installed: true, source: "registry" as const },
      { id: "missing", displayName: "Missing", type: "llm" as const, installed: false, source: "catalog-only" as const },
    ]),
    pin: vi.fn(async (id: string, pinned: boolean) => { if (pinned) pins.add(id); else pins.delete(id); }),
    isPinned: vi.fn(async (id: string) => pins.has(id)),
    install: vi.fn(), remove: vi.fn(), diskUsage: vi.fn(),
  };
  return { client, modelsClient };
}

it("saves and clears the override with revisions and restores it on remount", async () => {
  const props = controls();
  const view = render(<HardwareSettings {...props} hostVramGB={16} />);
  const select = screen.getByLabelText("Image and video hardware tier");
  await waitFor(() => expect(select).toBeEnabled());
  fireEvent.change(select, { target: { value: "diffusion-low" } });
  await waitFor(() => expect(select).toHaveValue("diffusion-low"));
  expect(props.client.save).toHaveBeenCalledWith("diffusion-low", 0);
  expect(screen.getByText(/Video generation is disabled/)).toBeInTheDocument();
  view.unmount();
  render(<HardwareSettings {...props} hostVramGB={24} />);
  const restored = screen.getByLabelText("Image and video hardware tier");
  await waitFor(() => expect(restored).toHaveValue("diffusion-low"));
  fireEvent.change(restored, { target: { value: "auto" } });
  await waitFor(() => expect(restored).toHaveValue("auto"));
  expect(props.client.save).toHaveBeenLastCalledWith(null, 1);
  expect(screen.getByText(/Parallel work is eligible/)).toBeInTheDocument();
});

it("pins only installed LLMs and reads the actual stored pin after writing", async () => {
  const props = controls();
  const view = render(<HardwareSettings {...props} hostVramGB={16} />);
  const checkbox = await screen.findByRole("checkbox", { name: "Keep Gemma 4 loaded in VRAM" });
  expect(screen.getAllByRole("checkbox")).toHaveLength(1);
  fireEvent.click(checkbox);
  await waitFor(() => expect(checkbox).toBeChecked());
  expect(props.modelsClient.pin).toHaveBeenCalledWith("gemma4", true);
  expect(props.modelsClient.isPinned).toHaveBeenLastCalledWith("gemma4");
  view.unmount();
  render(<HardwareSettings {...props} />);
  await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
});

it("keeps the old pin state and shows a failed save", async () => {
  const props = controls();
  props.modelsClient.pin.mockRejectedValueOnce(new Error("disk unavailable"));
  render(<HardwareSettings {...props} />);
  const checkbox = await screen.findByRole("checkbox");
  fireEvent.click(checkbox);
  expect(await screen.findByRole("alert")).toHaveTextContent("disk unavailable");
  expect(checkbox).not.toBeChecked();
});

it("refreshes the shared settings revision after its own pin write", async () => {
  const props = controls();
  const originalPin = props.modelsClient.pin.getMockImplementation();
  props.modelsClient.pin.mockImplementation(async (id, pinned) => {
    await originalPin?.(id, pinned);
    await props.client.save(null, 0);
  });
  render(<HardwareSettings {...props} />);
  const checkbox = await screen.findByRole("checkbox");
  fireEvent.click(checkbox);
  const select = screen.getByLabelText("Image and video hardware tier");
  await waitFor(() => expect(checkbox).toBeChecked());
  await waitFor(() => expect(select).toBeEnabled());
  fireEvent.change(select, { target: { value: "diffusion-low" } });
  await waitFor(() => expect(props.client.save).toHaveBeenLastCalledWith("diffusion-low", 1));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("opens Hardware through the actual Settings route", async () => {
  const { client, modelsClient } = controls();
  render(<MemoryRouter initialEntries={["/settings?tab=hardware"]}><SettingsPage hardwareClient={client} modelsClient={modelsClient} payloadIdentity={null} /></MemoryRouter>);
  expect(await screen.findByRole("heading", { name: "Hardware" })).toBeInTheDocument();
  expect(screen.getByRole("tab", { name: "Hardware", selected: true })).toBeInTheDocument();
});

it("uses canonical settings IPC and refuses a conflicting write", async () => {
  const key = "nexus.diffusion.tierOverride";
  const calls: unknown[] = [];
  setInvokeOverride(async (_command, args) => {
    calls.push(args);
    const current = { key, exists: true, value: "diffusion-mid", revision: 7 };
    if (args?.method === "settings.get") return current;
    return { state: "conflict", current, message: "changed" };
  });
  const client = createHardwareSettingsClient();
  expect(await client.read()).toEqual({ override: "diffusion-mid", revision: 7 });
  await expect(client.save("diffusion-low", 7)).rejects.toThrow("Reload before saving again");
  expect(calls[1]).toEqual({ method: "settings.set", params: { key, value: "diffusion-low", expectedRevision: 7 } });
});
