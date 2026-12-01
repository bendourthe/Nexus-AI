/**
 * v2.17.0 T076 (DF-168 / DF-180 / DF-185): a media job's events over the
 * native Tauri channel instead of a renderer poll.
 *
 * The sidecar's `diffusion.job.stream` sends `media.job.event` frames for one
 * job, each with a sequence number, starting after `afterSeq`. This helper
 * opens that stream with a renderer-chosen subscription id, so an unmount can
 * end it on the sidecar side with `diffusion.job.unsubscribe`, and it ignores
 * any frame that is not for its job.
 */

import { ipcCall, ipcStream } from "../../lib/ipc";

export interface MediaJobStreamResult {
  readonly jobId: string;
  readonly lastSeq: number;
  readonly terminal: boolean;
  readonly reason: "terminal" | "unsubscribed" | "window";
}

export interface MediaJobSubscription {
  /** Settles when the sidecar ends the stream; rejects if the stream failed. */
  readonly done: Promise<MediaJobStreamResult>;
  /** Stop delivery now and ask the sidecar to end the stream. */
  unsubscribe(): void;
}

export type MediaJobStreamFn<TEvent> = (
  jobId: string,
  afterSeq: number,
  onFrame: (seq: number, event: TEvent) => void,
) => MediaJobSubscription;

let subscriptionCounter = 0;

function newSubscriptionId(): string {
  subscriptionCounter += 1;
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2);
  return `media-${random}-${subscriptionCounter}`;
}

export function streamMediaJob<TEvent>(
  jobId: string,
  afterSeq: number,
  onFrame: (seq: number, event: TEvent) => void,
): MediaJobSubscription {
  const subscriptionId = newSubscriptionId();
  let active = true;
  const done = ipcStream<MediaJobStreamResult>(
    "diffusion.job.stream",
    { jobId, afterSeq, subscriptionId },
    (frame) => {
      if (!active || frame === null || typeof frame !== "object") return;
      const { jobId: frameJob, seq, event } = frame as {
        jobId?: unknown;
        seq?: unknown;
        event?: unknown;
      };
      if (frameJob !== jobId || typeof seq !== "number" || event === null || typeof event !== "object") {
        return;
      }
      onFrame(seq, event as TEvent);
    },
  ).then((reply) => {
    active = false;
    if (!reply.ok) throw new Error(reply.message);
    return reply.value;
  });
  return {
    done,
    unsubscribe() {
      if (!active) return;
      active = false;
      void ipcCall("diffusion.job.unsubscribe", { subscriptionId });
    },
  };
}
