import { createHash } from "node:crypto";

import { InMemoryBrowser } from "./InMemoryBrowser.js";
import { PlaywrightBrowser } from "./PlaywrightBrowser.js";
import type { BrowserDriver, BrowserPageState } from "./types.js";

export interface BrowserSessionOptions {
  readonly driver?: BrowserDriver;
  readonly homeDirFn?: () => string;
  readonly sessionId?: string;
}

/**
 * Prefer InMemory under Vitest so CI never launches Chromium.
 * Production uses Playwright when the optional library is installed.
 */
export function createDefaultBrowserDriver(opts?: BrowserSessionOptions): BrowserDriver {
  if (opts?.driver) return opts.driver;
  const vitest = process.env.VITEST === "true";
  const forcePlaywright = process.env.NEXUS_BROWSER_PLAYWRIGHT === "1";
  if (vitest && !forcePlaywright) {
    return new InMemoryBrowser(opts?.homeDirFn, opts?.sessionId ?? "vitest");
  }
  return new PlaywrightBrowser({
    homeDirFn: opts?.homeDirFn,
    sessionId: opts?.sessionId,
  });
}

export class BrowserSession {
  private _driver: BrowserDriver;
  private _closed = false;

  constructor(driver: BrowserDriver) {
    this._driver = driver;
  }

  get userDataDir(): string {
    return this._driver.userDataDir;
  }

  get closed(): boolean {
    return this._closed;
  }

  async navigate(url: string): Promise<BrowserPageState> {
    this._closed = false;
    return this._driver.navigate(url);
  }

  async click(selector: string): Promise<BrowserPageState> {
    return this._driver.click(selector);
  }

  async type(selector: string, text: string): Promise<BrowserPageState> {
    return this._driver.type(selector, text);
  }

  async snapshot(): Promise<BrowserPageState> {
    return this._driver.snapshot();
  }

  async close(): Promise<void> {
    this._closed = true;
    await this._driver.close();
  }
}

/**
 * v2.17.0 T007 (DF-113 browser ownership) -- who owns a browser session. A
 * session belongs to exactly one project and one run; tools resolve the owner
 * of every call and can only reach that owner's session, and teardown closes
 * only sessions that match the caller's own run or project.
 */
export interface BrowserOwner {
  /** Stable project identity (workspace id, else the resolved project root). */
  readonly projectId: string;
  /** The agent run (or tool registry) that opened the session. */
  readonly runId: string;
}

export type BrowserDriverFactory = (owner: BrowserOwner) => BrowserDriver;

const _sessions = new Map<string, { readonly owner: BrowserOwner; session: BrowserSession }>();

function ownerKey(owner: BrowserOwner): string {
  return JSON.stringify([owner.projectId, owner.runId]);
}

/** Refuse a missing or blank owner before any browser is created. */
export function assertBrowserOwner(owner: Partial<BrowserOwner> | undefined): BrowserOwner {
  const projectId = typeof owner?.projectId === "string" ? owner.projectId.trim() : "";
  const runId = typeof owner?.runId === "string" ? owner.runId.trim() : "";
  if (!projectId || !runId) {
    throw new Error(
      "Browser session refused: the call has no project and run owner. " +
        "Start browser tools from an agent run with a workspace so sessions stay isolated.",
    );
  }
  return { projectId, runId };
}

/** Isolated profile id per project, so two projects never share cookies or pages. */
export function browserProfileId(projectId: string): string {
  return `p-${createHash("sha256").update(projectId, "utf8").digest("hex").slice(0, 16)}`;
}

/** Default driver for an owner: its own isolated per-project profile. */
export function defaultBrowserDriverFactory(opts?: Omit<BrowserSessionOptions, "sessionId" | "driver">): BrowserDriverFactory {
  return (owner) => createDefaultBrowserDriver({ ...opts, sessionId: browserProfileId(owner.projectId) });
}

/** The live session of exactly this owner, created on first use. */
export function acquireBrowserSession(
  owner: Partial<BrowserOwner> | undefined,
  factory: BrowserDriverFactory = defaultBrowserDriverFactory(),
): BrowserSession {
  const checked = assertBrowserOwner(owner);
  const key = ownerKey(checked);
  const existing = _sessions.get(key);
  if (existing && !existing.session.closed) return existing.session;
  const session = new BrowserSession(factory(checked));
  _sessions.set(key, { owner: checked, session });
  return session;
}

/**
 * Close the sessions whose owner matches every given field. An empty filter
 * closes nothing (a caller must name what it owns). Returns how many closed.
 */
export async function closeBrowserSessions(filter: Partial<BrowserOwner>): Promise<number> {
  if (filter.runId === undefined && filter.projectId === undefined) return 0;
  let closed = 0;
  for (const [key, entry] of [..._sessions]) {
    if (filter.runId !== undefined && entry.owner.runId !== filter.runId) continue;
    if (filter.projectId !== undefined && entry.owner.projectId !== filter.projectId) continue;
    _sessions.delete(key);
    try {
      await entry.session.close();
    } catch {
      // Closing a missing Chromium context must not fail the agent-loop teardown.
    }
    closed += 1;
  }
  return closed;
}

/** Owners with an open session (diagnostics and tests). */
export function openBrowserOwners(): BrowserOwner[] {
  return [..._sessions.values()].filter((entry) => !entry.session.closed).map((entry) => entry.owner);
}

// Legacy single-session helpers, kept for callers outside the agent runtime.
// They use one fixed legacy owner, so they can never reach a run's session.
const LEGACY_OWNER: BrowserOwner = { projectId: "legacy-shared", runId: "legacy-shared" };

export function installSharedBrowserSession(session: BrowserSession): BrowserSession {
  _sessions.set(ownerKey(LEGACY_OWNER), { owner: LEGACY_OWNER, session });
  return session;
}

export function getSharedBrowserSession(opts?: BrowserSessionOptions): BrowserSession {
  return acquireBrowserSession(LEGACY_OWNER, () => createDefaultBrowserDriver(opts));
}

export async function closeSharedBrowserSession(): Promise<void> {
  await closeBrowserSessions(LEGACY_OWNER);
}

/** Test-only: close every session so the next acquire rebuilds. */
export async function resetSharedBrowserSessionForTests(): Promise<void> {
  for (const owner of [..._sessions.values()].map((entry) => entry.owner)) await closeBrowserSessions(owner);
}
