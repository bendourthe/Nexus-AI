/**
 * v2.4.11 -- the studio poll loop, with one guarantee: a drained batch is
 * never thrown away.
 *
 * Operator report: an image job sat on its last sampling step for 51 minutes
 * and never produced a picture. `drainEvents` REMOVES the events it returns
 * from the sidecar queue, so the batch in hand is the only copy there will
 * ever be. Both studios polled with an effect that re-checked a `cancelled`
 * flag AFTER the await and returned early -- so any teardown between the call
 * and its answer discarded that copy. A teardown needs nothing dramatic: the
 * effect listed callbacks in its dependencies, and those change identity
 * whenever an unrelated piece of page state does (the backend-health flag, for
 * instance). A batch carrying `complete` was then gone for good, and the
 * bubble waited for an event that no longer existed.
 *
 * Two rules follow, and they are the whole point of this hook:
 *
 *   1. Whatever `drain` returns is passed to `apply`, always. Stopping only
 *      cancels the NEXT poll.
 *   2. `apply` / `onError` are held in refs, so re-renders cannot restart the
 *      interval at all. Only the job, the client, and the interval do.
 */

import { useEffect, useRef } from "react";
import type { MediaJobStreamFn, MediaJobSubscription } from "./mediaJobStream";

/** One job's stream, already bound to that job's id. */
export type JobStream<TEvent> = (
  afterSeq: number,
  onFrame: (seq: number, event: TEvent) => void,
) => MediaJobSubscription;

/** Bind a client's stream function to one job, when the client has one. */
export function bindJobStream<TEvent>(
  streamEvents: MediaJobStreamFn<TEvent> | undefined,
  jobId: string,
): JobStream<TEvent> | undefined {
  return streamEvents ? (afterSeq, onFrame) => streamEvents(jobId, afterSeq, onFrame) : undefined;
}

/** What one batch told us about the job it belongs to. */
export interface DrainOutcome<TJob> {
  /** The job finished: stop polling. */
  readonly done?: boolean;
  /** Continue with a different job (a chained video segment). */
  readonly nextJob?: TJob | null;
}

export interface JobDrainOptions<TJob, TEvent> {
  /** The job to poll, or null when nothing is running. */
  readonly job: TJob | null;
  readonly intervalMs: number;
  /** Takes the queued events, emptying the queue. */
  drain(job: TJob): Promise<readonly TEvent[]>;
  /** Applies one batch. Runs even when the loop has been stopped. */
  apply(events: readonly TEvent[], job: TJob): DrainOutcome<TJob> | Promise<DrainOutcome<TJob>>;
  /** The drain or the apply threw: the job is over either way. */
  onError(error: unknown, job: TJob): void;
  /** Called with the next job (or null) when polling should move or stop. */
  onSettled(next: TJob | null): void;
  /**
   * v2.17.0 T076: the client's native-channel stream, when it has one. With
   * it, events arrive as numbered frames over the channel and no timer runs;
   * without it (tests, older clients) the poll above is used.
   */
  readonly stream?: (job: TJob) => JobStream<TEvent> | undefined;
  /** Whether an event ends the job (used only by the stream path). */
  readonly isTerminal?: (event: TEvent) => boolean;
}

/**
 * v2.17.0 T076: follow one job over the native channel. Frames are applied one
 * at a time in sequence order; a repeated or older sequence is ignored. When
 * the sidecar ends a stream window before the job is over, it re-subscribes
 * from the last applied sequence, so nothing is skipped or applied twice.
 */
function followStream<TJob, TEvent>(
  job: TJob,
  stream: JobStream<TEvent>,
  handlers: { readonly current: JobDrainOptions<TJob, TEvent> },
): () => void {
  let stopped = false;
  let lastSeq = 0;
  let subscription: { unsubscribe(): void } | null = null;
  let chain: Promise<void> = Promise.resolve();
  const settle = (next: TJob | null): void => {
    if (stopped) return;
    stopped = true;
    subscription?.unsubscribe();
    handlers.current.onSettled(next);
  };
  const fail = (error: unknown): void => {
    if (stopped) return;
    stopped = true;
    subscription?.unsubscribe();
    handlers.current.onError(error, job);
    handlers.current.onSettled(null);
  };
  const onFrame = (seq: number, event: TEvent): void => {
    if (seq <= lastSeq) return;
    lastSeq = seq;
    chain = chain.then(async () => {
      if (stopped) return;
      try {
        const outcome = await handlers.current.apply([event], job);
        if (outcome.nextJob) settle(outcome.nextJob);
        else if (outcome.done || handlers.current.isTerminal?.(event)) settle(null);
      } catch (error) {
        fail(error);
      }
    });
  };
  const open = (): void => {
    if (stopped) return;
    const current = stream(lastSeq, onFrame);
    subscription = current;
    current.done.then(
      (result) => {
        void chain.then(async () => {
          if (stopped) return;
          // A window end, or a stream the shell ended while we still follow
          // the job, resumes from the last applied frame.
          if (!result.terminal) {
            open();
            return;
          }
          // v2.17.0 T114 (DF-313): Tauri delivers a large channel message (a
          // finished image's PNG) through a separate fetch that can land after
          // the stream call's reply; the subscription stops listening at the
          // reply, so the terminal frame was lost and the bubble waited for
          // ever. When the reply names frames we never applied, take them from
          // the drain, whose payload rides in its own reply.
          if (lastSeq < result.lastSeq) {
            try {
              const outcome = await handlers.current.apply(await handlers.current.drain(job), job);
              if (outcome.nextJob) {
                settle(outcome.nextJob);
                return;
              }
            } catch (error) {
              fail(error);
              return;
            }
          }
          settle(null);
        });
      },
      (error: unknown) => {
        void chain.then(() => fail(error));
      },
    );
  };
  open();
  return () => {
    stopped = true;
    subscription?.unsubscribe();
  };
}

export function useJobDrain<TJob, TEvent>(options: JobDrainOptions<TJob, TEvent>): void {
  const { job, intervalMs } = options;
  const handlers = useRef(options);
  handlers.current = options;

  useEffect(() => {
    if (job === null) return;
    const stream = handlers.current.stream?.(job);
    if (stream) return followStream(job, stream, handlers);
    let stopped = false;
    // One poll at a time: a slow drain used to let the next tick start a
    // second one, so a failing sidecar reported the same error three times
    // over and a busy one queued up overlapping reads.
    let inFlight = false;
    const timer = setInterval(() => {
      void (async () => {
        if (stopped || inFlight) return;
        inFlight = true;
        try {
          const events = await handlers.current.drain(job);
          // Rule 1: the queue has already given these up. Apply them even if
          // the loop was stopped while they were in flight.
          const outcome = await handlers.current.apply(events, job);
          if (outcome.nextJob) {
            stopped = true;
            clearInterval(timer);
            handlers.current.onSettled(outcome.nextJob);
            return;
          }
          if (outcome.done) {
            stopped = true;
            clearInterval(timer);
            handlers.current.onSettled(null);
          }
        } catch (error) {
          stopped = true;
          clearInterval(timer);
          handlers.current.onError(error, job);
          handlers.current.onSettled(null);
        } finally {
          inFlight = false;
        }
      })();
    }, intervalMs);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [job, intervalMs]);
}
