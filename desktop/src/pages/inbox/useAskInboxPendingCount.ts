import { useCallback, useSyncExternalStore } from "react";

import type { AskInboxClient } from "./askInboxTypes";

const POLL_MS = 4000;

/** What the chrome bells show for one inbox client. */
export interface AskInboxStatus {
  readonly count: number;
  /** The last read failed; the count is not known. */
  readonly unavailable: boolean;
}

const EMPTY: AskInboxStatus = Object.freeze({ count: 0, unavailable: false });

interface PollEntry {
  snapshot: AskInboxStatus;
  readonly listeners: Set<() => void>;
  timer: ReturnType<typeof setInterval> | null;
  issued: number;
  applied: number;
}

// v2.17.0 T059: one poll per client however many bells read it (the Sidebar
// and the Dashboard used to run two intervals against the same inbox).
const entries = new WeakMap<AskInboxClient, PollEntry>();

function entryFor(client: AskInboxClient): PollEntry {
  let entry = entries.get(client);
  if (!entry) {
    entry = { snapshot: EMPTY, listeners: new Set(), timer: null, issued: 0, applied: 0 };
    entries.set(client, entry);
  }
  return entry;
}

async function poll(client: AskInboxClient, entry: PollEntry): Promise<void> {
  const sequence = ++entry.issued;
  let next: AskInboxStatus;
  try {
    next = { count: await client.pendingCount(), unavailable: false };
  } catch {
    next = { count: 0, unavailable: true };
  }
  // A slow earlier read must not overwrite a newer one.
  if (sequence < entry.applied) return;
  entry.applied = sequence;
  if (
    next.count === entry.snapshot.count &&
    next.unavailable === entry.snapshot.unavailable
  ) {
    return;
  }
  entry.snapshot = next;
  for (const listener of entry.listeners) listener();
}

function subscribeTo(
  client: AskInboxClient,
  pollMs: number,
  listener: () => void,
): () => void {
  const entry = entryFor(client);
  entry.listeners.add(listener);
  if (entry.timer === null) {
    void poll(client, entry);
    entry.timer = setInterval(() => void poll(client, entry), pollMs);
  }
  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size === 0 && entry.timer !== null) {
      clearInterval(entry.timer);
      entry.timer = null;
    }
  };
}

export function useAskInboxStatus(
  client?: AskInboxClient,
  pollMs = POLL_MS,
): AskInboxStatus {
  const subscribe = useCallback(
    (listener: () => void) =>
      client ? subscribeTo(client, pollMs, listener) : () => undefined,
    [client, pollMs],
  );
  const read = useCallback(
    () => (client ? (entries.get(client)?.snapshot ?? EMPTY) : EMPTY),
    [client],
  );
  return useSyncExternalStore(subscribe, read, read);
}

export function useAskInboxPendingCount(client?: AskInboxClient, pollMs = POLL_MS): number {
  return useAskInboxStatus(client, pollMs).count;
}
