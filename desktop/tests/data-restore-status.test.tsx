/**
 * v2.17.0 T090 (DF-89): Settings > Data says when a restore waits for a
 * restart, and how the last restore ended after one.
 */

import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { DataSettings, type DataSettingsClient, type RestoreStatusDto } from "../src/pages/settings/DataSettings";

const ARCHIVE = "C:\\Users\\me\\Downloads\\nexus-export.tar.gz";

function client(status: RestoreStatusDto): DataSettingsClient {
  return {
    categories: vi.fn(async () => []),
    export: vi.fn(async () => ({ path: "C:\\x.tar.gz", bytes: 1, empty: [] })),
    importDryRun: vi.fn(async () => ({ applied: ["chats"], skipped: [] })),
    importApply: vi.fn(async () => ({ applied: ["chats", "preferences"], backupPath: "C:\\Users\\me\\.nexus\\backups\\pre-import.tar.gz", restartRequired: true })),
    restoreStatus: vi.fn(async () => status),
  };
}

describe("Settings > Data restore status (T090)", () => {
  it("asks for a restart after an import that staged store files", async () => {
    const user = userEvent.setup();
    render(<DataSettings client={client({ pending: false, last: null })} />);
    await user.type(screen.getByTestId("data-import-path"), ARCHIVE);
    await user.click(screen.getByTestId("data-import-apply"));
    expect(await screen.findByTestId("data-status")).toHaveTextContent("Restart Nexus to finish restoring");
    expect(screen.getByTestId("data-restore-status")).toHaveTextContent("restart Nexus to finish it");
  });

  it("reports a restore that was rolled back at startup", async () => {
    render(<DataSettings client={client({ pending: false, last: { status: "rolled-back", categories: ["chats"], finishedAt: "2026-11-26T00:00:00Z", error: "disk full" } })} />);
    await waitFor(() => expect(screen.getByTestId("data-restore-status")).toHaveTextContent("was not applied (chats)"));
    expect(screen.getByTestId("data-restore-status")).toHaveTextContent("disk full");
  });

  it("reports a finished restore", async () => {
    render(<DataSettings client={client({ pending: false, last: { status: "restored", categories: ["chats", "agentic"], finishedAt: "2026-11-26T00:00:00Z" } })} />);
    await waitFor(() => expect(screen.getByTestId("data-restore-status")).toHaveTextContent("Last restore finished: chats, agentic."));
  });
});
