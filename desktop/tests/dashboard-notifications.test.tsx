/**
 * v2.17.0 T059 (DF-173) -- the Dashboard bell follows the real Ask inbox.
 *
 * Asks are parked by the production parking confirm (the path scheduled and
 * headless runs use) into a file-backed AskInbox in a temporary folder; a
 * "restart" is a new AskInbox over the same file. Nothing is seeded.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AskInbox } from "../../modules/coding/autonomy/AskInbox";
import { createParkingConfirm } from "../../modules/coding/autonomy/parkingConfirm";
import { Dashboard } from "../src/pages/Dashboard";
import type { AskInboxClient } from "../src/pages/inbox/askInboxTypes";
import { useAskInboxPendingCount } from "../src/pages/inbox/useAskInboxPendingCount";

function clientOver(inbox: AskInbox): AskInboxClient & { reads: number } {
  const client = {
    reads: 0,
    list: (state?: Parameters<AskInboxClient["list"]>[0]) => inbox.list(state) as never,
    approve: (id: string) => inbox.approve(id) as never,
    deny: (id: string) => inbox.deny(id),
    pendingCount: async () => {
      client.reads += 1;
      return inbox.pendingCount();
    },
    listSchedules: async () => [],
    setScheduleEnabled: async () => ({ ok: true }),
  };
  return client;
}

function renderBell(client: AskInboxClient) {
  return render(
    <MemoryRouter>
      <Dashboard telemetryStream={null} askInboxClient={client} />
    </MemoryRouter>,
  );
}

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

/** Wait until the parks have reached the inbox (they persist asynchronously). */
async function untilPending(inbox: AskInbox, n: number): Promise<void> {
  for (let i = 0; i < 200 && (await inbox.pendingCount()) !== n; i += 1) {
    await advance(5);
  }
  expect(await inbox.pendingCount()).toBe(n);
}

/** Decide every pending ask and let the parked confirms finish their writes. */
async function settle(inbox: AskInbox, waits: readonly Promise<boolean>[]): Promise<void> {
  for (const ask of await inbox.list("pending")) await inbox.deny(ask.id);
  await Promise.all(waits);
}

describe("Dashboard bell (T059)", () => {
  let dir: string;
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    dir = mkdtempSync(join(tmpdir(), "nexus-t059-"));
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it("shows no badge on an empty inbox, then the count once a run parks an ask", async () => {
    const inbox = new AskInbox({ filePath: join(dir, "ask-inbox.json") });
    const client = clientOver(inbox);
    renderBell(client);
    await advance(10);
    expect(screen.queryByTestId("dashboard-bell-badge")).toBeNull();
    expect(screen.getByTestId("dashboard-bell")).toHaveAttribute("aria-label", "Ask inbox");

    const confirm = createParkingConfirm({ inbox, runMode: "scheduled", runId: "t059:1" });
    const waits = [
      confirm("run_terminal", "Run git status", "git status", { command: "git status" }),
      confirm("write_file", "Write notes.md", "notes.md", { path: "notes.md", content: "x" }),
    ];
    await untilPending(inbox, 2);
    await advance(4000);
    expect(screen.getByTestId("dashboard-bell-badge")).toHaveTextContent("2");
    expect(screen.getByTestId("dashboard-bell")).toHaveAttribute("aria-label", "Ask inbox, 2 pending");
    await settle(inbox, waits);
  });

  it("drops to the remaining count after a decision and keeps pending asks across a restart", async () => {
    const file = join(dir, "ask-inbox.json");
    const inbox = new AskInbox({ filePath: file });
    const confirm = createParkingConfirm({ inbox, runMode: "headless", runId: "t059:2" });
    const denied = confirm("run_terminal", "Run tests", "npm test", { command: "npm test" });
    const kept = confirm("run_terminal", "Run lint", "npm run lint", { command: "npm run lint" });
    await untilPending(inbox, 2);
    const view = renderBell(clientOver(inbox));
    await advance(10);
    expect(screen.getByTestId("dashboard-bell-badge")).toHaveTextContent("2");

    const [first] = await inbox.list("pending");
    await inbox.deny(first!.id);
    await expect(denied).resolves.toBe(false);
    await advance(4000);
    expect(screen.getByTestId("dashboard-bell-badge")).toHaveTextContent("1");
    view.unmount();

    // Restart: a new inbox instance reads the same durable file.
    const restarted = new AskInbox({ filePath: file });
    await untilPending(restarted, 1);
    renderBell(clientOver(restarted));
    await advance(10);
    expect(screen.getByTestId("dashboard-bell-badge")).toHaveTextContent("1");
    await settle(inbox, [kept]);
  });

  it("polls once per interval however many bells read the same inbox", async () => {
    const inbox = new AskInbox({ filePath: join(dir, "ask-inbox.json") });
    const client = clientOver(inbox);
    function SecondBell(): JSX.Element {
      return <span data-testid="second-bell">{useAskInboxPendingCount(client)}</span>;
    }
    render(
      <MemoryRouter>
        <Dashboard telemetryStream={null} askInboxClient={client} />
        <SecondBell />
        <SecondBell />
      </MemoryRouter>,
    );
    await advance(10);
    const afterFirst = client.reads;
    await advance(4000);
    expect(afterFirst).toBe(1);
    expect(client.reads).toBe(2);
  });

  it("names an unreadable inbox on the bell instead of showing zero silently", async () => {
    const client = clientOver(new AskInbox());
    client.pendingCount = async () => {
      throw new Error("inbox file locked");
    };
    renderBell(client);
    await advance(10);
    expect(screen.queryByTestId("dashboard-bell-badge")).toBeNull();
    expect(screen.getByTestId("dashboard-bell")).toHaveAttribute(
      "aria-label",
      "Ask inbox (unavailable)",
    );
  });
});
