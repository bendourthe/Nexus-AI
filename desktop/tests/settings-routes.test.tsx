/**
 * v2.17.0 T085 (DF-55, DF-65, DF-72, DF-90): Settings tabs are addressed by
 * `/settings?tab=<id>` from one declarative registry. A deep link opens the tab
 * on a fresh or an already-mounted page, back and forward move between tabs,
 * an unknown id falls back to the default without leaving a stale tab or an
 * extra history entry, `/profile` lands on Preferences, and only the active
 * tab body is mounted.
 */

import { describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate, type NavigateFunction } from "react-router-dom";

import { App } from "../src/App";
import { SETTINGS_TAB_REGISTRY, SettingsPage } from "../src/pages/settings/SettingsPage";

let navigate: NavigateFunction = () => undefined;
let location = { pathname: "", search: "", key: "" };

function Probe(): null {
  navigate = useNavigate();
  const current = useLocation();
  location = { pathname: current.pathname, search: current.search, key: current.key };
  return null;
}

function renderAt(entry: string) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Probe />
      <SettingsPage payloadIdentity={null} />
    </MemoryRouter>,
  );
}

// Scoped to the Settings strip: the Models page has its own inner tabs.
const strip = () => within(screen.getByRole("tablist", { name: "Settings sections" }));
const selected = () => strip().getByRole("tab", { selected: true });
const tabNamed = (name: string) => strip().getByRole("tab", { name });

describe("Settings routes (T085)", () => {
  it("renders the strip from the registry, in order, with one selected tab", () => {
    renderAt("/settings");
    expect(strip().getAllByRole("tab").map((tab) => tab.textContent)).toEqual(SETTINGS_TAB_REGISTRY.map((entry) => entry.label));
    expect(screen.getByRole("tablist", { name: "Settings sections" })).toBeInTheDocument();
    expect(selected()).toHaveTextContent("Preferences");
  });

  it("opens a deep-linked tab on a fresh page and on an already-mounted page", async () => {
    renderAt("/settings?tab=models");
    expect(selected()).toHaveTextContent("Models");
    expect(await screen.findByTestId("settings-models")).toBeInTheDocument();
    act(() => navigate("/settings?tab=data"));
    expect(selected()).toHaveTextContent("Data");
    expect(screen.getByTestId("settings-data")).toBeInTheDocument();
  });

  it("moves between tabs with back and forward", () => {
    renderAt("/settings");
    fireEvent.click(tabNamed("Models"));
    fireEvent.click(tabNamed("Data"));
    expect(location.search).toBe("?tab=data");
    act(() => navigate(-1));
    expect(selected()).toHaveTextContent("Models");
    act(() => navigate(-1));
    expect(selected()).toHaveTextContent("Preferences");
    act(() => navigate(1));
    expect(selected()).toHaveTextContent("Models");
    expect(location.search).toBe("?tab=models");
  });

  it("falls back to the default for an unknown tab and corrects the URL without a new history entry", () => {
    renderAt("/settings?tab=bogus");
    expect(selected()).toHaveTextContent("Preferences");
    expect(location.search).toBe("?tab=preferences");
    fireEvent.click(tabNamed("Models"));
    act(() => navigate(-1));
    // Back returns to the corrected entry, not to the unknown id.
    expect(location.search).toBe("?tab=preferences");
  });

  it("keeps the retired archives link working", () => {
    renderAt("/settings?tab=archives");
    expect(selected()).toHaveTextContent("Data");
    expect(location.search).toBe("?tab=data");
  });

  it("mounts only the active tab body", async () => {
    renderAt("/settings?tab=models");
    await screen.findByTestId("settings-models");
    expect(screen.queryByTestId("settings-data")).toBeNull();
    expect(screen.queryByTestId("settings-preferences")).toBeNull();
    fireEvent.click(tabNamed("Data"));
    expect(screen.getByTestId("settings-data")).toBeInTheDocument();
    expect(screen.queryByTestId("settings-models")).toBeNull();
  });

  it("redirects /profile to the Preferences tab through the app routes", async () => {
    render(
      <MemoryRouter initialEntries={["/profile"]}>
        <Probe />
        <App telemetryStream={null} />
      </MemoryRouter>,
    );
    expect(await screen.findByRole("tab", { name: "Preferences", selected: true })).toBeInTheDocument();
    expect(location.pathname).toBe("/settings");
    expect(location.search).toBe("?tab=preferences");
  });
});
