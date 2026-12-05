/**
 * v2.17.0 T076 (DF-168 / DF-180 / DF-185): one ordered event log per media job.
 *
 * Image and video events come from two places that both empty on read: the
 * runtime client's notification buffer and the studio completion map. Before
 * this log, whichever reader drained first took the events for good, so a
 * second reader (a native stream next to the legacy drain, or a renderer that
 * re-subscribed after an unmount) silently lost them.
 *
 * Every event is now pulled into this log once and numbered. Readers keep
 * their own cursor: the legacy drain advances one per job, and a streaming
 * subscriber asks for "everything after sequence N", so a restart resumes
 * without a gap or a repeat. A terminal event (complete, error, cancelled)
 * closes the job; anything the runtime says after that is dropped, so a
 * cancelled job cannot produce late progress or output.
 */

import type { DiffusionEvent } from "./runtimeClient.js";

export interface MediaJobFrame {
  readonly seq: number;
  readonly event: DiffusionEvent;
}

const TERMINAL_KINDS: ReadonlySet<DiffusionEvent["kind"]> = new Set([
  "complete",
  "error",
  "cancelled",
]);

/** Progress frames kept per job; a terminal frame is always kept. */
export const MAX_FRAMES_PER_JOB = 5_000;
/** How long a finished job's log stays readable for a late re-subscribe. */
export const TERMINAL_RETENTION_MS = 10 * 60_000;

interface JobLog {
  readonly frames: MediaJobFrame[];
  nextSeq: number;
  terminal: boolean;
  closedAt: number | null;
  legacyCursor: number;
  queuedKey: string | null;
  droppedAfterTerminal: number;
  droppedOverCap: number;
}

export function isTerminalEvent(event: DiffusionEvent): boolean {
  return TERMINAL_KINDS.has(event.kind);
}

export class MediaJobEventLog {
  private readonly jobs = new Map<string, JobLog>();
  private readonly waiters = new Map<string, Set<() => void>>();

  constructor(private readonly now: () => number = Date.now) {}

  private log(jobId: string): JobLog {
    let entry = this.jobs.get(jobId);
    if (!entry) {
      entry = {
        frames: [],
        nextSeq: 1,
        terminal: false,
        closedAt: null,
        legacyCursor: 0,
        queuedKey: null,
        droppedAfterTerminal: 0,
        droppedOverCap: 0,
      };
      this.jobs.set(jobId, entry);
    }
    return entry;
  }

  /** Append events in arrival order; returns how many were kept. */
  append(jobId: string, events: readonly DiffusionEvent[]): number {
    if (events.length === 0) return 0;
    this.prune();
    const entry = this.log(jobId);
    let kept = 0;
    for (const event of events) {
      if (entry.terminal) {
        entry.droppedAfterTerminal += 1;
        continue;
      }
      const terminal = isTerminalEvent(event);
      if (!terminal && entry.frames.length >= MAX_FRAMES_PER_JOB) {
        entry.droppedOverCap += 1;
        continue;
      }
      entry.frames.push({ seq: entry.nextSeq, event });
      entry.nextSeq += 1;
      kept += 1;
      if (terminal) {
        entry.terminal = true;
        entry.closedAt = this.now();
      }
    }
    if (kept > 0) this.wake(jobId);
    return kept;
  }

  /** Close a job as cancelled, unless it already ended. */
  cancel(jobId: string): boolean {
    return this.append(jobId, [{ kind: "cancelled", jobId }]) > 0;
  }

  /**
   * Record the synthesized "queued behind X" stage, once per change, and only
   * while the runtime has said nothing yet for this job.
   */
  noteQueued(jobId: string, event: DiffusionEvent | null): void {
    if (!event) return;
    const entry = this.log(jobId);
    if (entry.terminal || entry.frames.some((f) => f.event.kind !== "progress" || f.event.stage !== "queued")) {
      return;
    }
    const key = JSON.stringify(event);
    if (key === entry.queuedKey) return;
    entry.queuedKey = key;
    this.append(jobId, [event]);
  }

  /** Frames with a sequence number above `afterSeq`, in order. */
  after(jobId: string, afterSeq: number): readonly MediaJobFrame[] {
    const entry = this.jobs.get(jobId);
    if (!entry) return [];
    return entry.frames.filter((frame) => frame.seq > afterSeq);
  }

  /** Legacy drain: everything since the previous drain of this job. */
  takeLegacy(jobId: string): DiffusionEvent[] {
    const entry = this.jobs.get(jobId);
    if (!entry) return [];
    const fresh = entry.frames.filter((frame) => frame.seq > entry.legacyCursor);
    if (fresh.length > 0) entry.legacyCursor = fresh[fresh.length - 1]!.seq;
    return fresh.map((frame) => frame.event);
  }

  has(jobId: string): boolean {
    return this.jobs.has(jobId);
  }

  isTerminal(jobId: string): boolean {
    return this.jobs.get(jobId)?.terminal ?? false;
  }

  lastSeq(jobId: string): number {
    const entry = this.jobs.get(jobId);
    return entry ? entry.nextSeq - 1 : 0;
  }

  dropped(jobId: string): { afterTerminal: number; overCap: number } {
    const entry = this.jobs.get(jobId);
    return {
      afterTerminal: entry?.droppedAfterTerminal ?? 0,
      overCap: entry?.droppedOverCap ?? 0,
    };
  }

  /** Resolve when this job gets a new frame, the timeout passes, or `signal` aborts. */
  wait(jobId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const set = this.waiters.get(jobId) ?? new Set<() => void>();
      this.waiters.set(jobId, set);
      const done = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        set.delete(done);
        if (set.size === 0 && this.waiters.get(jobId) === set) this.waiters.delete(jobId);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, timeoutMs));
      signal?.addEventListener("abort", done, { once: true });
      set.add(done);
    });
  }

  private wake(jobId: string): void {
    const set = this.waiters.get(jobId);
    if (!set) return;
    for (const done of [...set]) done();
  }

  /** Forget finished jobs whose retention window has passed. */
  prune(): void {
    const cutoff = this.now() - TERMINAL_RETENTION_MS;
    for (const [jobId, entry] of this.jobs) {
      if (entry.closedAt !== null && entry.closedAt < cutoff && !this.waiters.has(jobId)) {
        this.jobs.delete(jobId);
      }
    }
  }
}
