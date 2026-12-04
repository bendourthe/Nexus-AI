/**
 * v2.17.0 T044 (DF-163, MT-49) -- the idle scheduler is the only production
 * entry for the curator worker.
 *
 * The agent loop's edit-count curator fallback was removed earlier; nothing
 * registered the idle task in production, so the curator never ran. This
 * module registers it once per extension host, gated by the declared
 * `nexus.curator.enabled` setting (default true). Registering again (a panel
 * restart, a settings change) disposes the previous scheduler first, so the
 * worker can never be scheduled twice.
 *
 * The worker itself is the existing `curator-worker` sub-agent, which runs
 * `CurationLoop.dryRun()` and writes a proposal manifest under
 * `~/.nexus/curator/`; it applies nothing.
 */

import { IdleTimeScheduler, type IdleActivitySource, type IdleTimeSchedulerOptions } from "./IdleTimeScheduler.js";
import type { SubAgentConfig, SubAgentResult } from "./types.js";
import type { PostMessageFn } from "../chat/StreamingPipeline.js";

export const CURATOR_IDLE_TASK_ID = "curator-worker";
/** Five minutes without edits before the curator may run. */
export const CURATOR_IDLE_THRESHOLD_MS = 5 * 60_000;
/** At most one successful curator pass every 12 hours. */
export const CURATOR_CADENCE_MS = 12 * 60 * 60_000;

export interface CuratorIdleTaskOptions {
  readonly enabled: boolean;
  readonly subAgentManager: { run(config: SubAgentConfig, postMessage: PostMessageFn): Promise<SubAgentResult> };
  readonly activitySource?: IdleActivitySource | null;
  /** Clock and timer injection for tests. */
  readonly schedulerOptions?: Omit<IdleTimeSchedulerOptions, "activitySource">;
}

let active: IdleTimeScheduler | null = null;

/**
 * Register the curator on a fresh idle scheduler and start it; returns the
 * scheduler, or null when the setting disables the curator. Any scheduler a
 * previous call created is stopped first.
 */
export function registerCuratorIdleTask(opts: CuratorIdleTaskOptions): IdleTimeScheduler | null {
  stopCuratorIdleTask();
  if (!opts.enabled) return null;
  const scheduler = new IdleTimeScheduler({ ...opts.schedulerOptions, activitySource: opts.activitySource ?? null });
  scheduler.register({
    id: CURATOR_IDLE_TASK_ID,
    idleThresholdMs: CURATOR_IDLE_THRESHOLD_MS,
    cadenceMs: CURATOR_CADENCE_MS,
    run: async () => {
      const result = await opts.subAgentManager.run(
        {
          type: "curator-worker",
          maxIterations: 1,
          userRequest: "Idle curator pass: propose stale-skill archives, memory deduplication and frontmatter patches.",
          modifiedFiles: [],
          recentToolResults: [],
        },
        () => undefined,
      );
      // A failed pass leaves the cadence cursor unchanged, so it retries.
      if (!result.success) throw new Error(result.error ?? "curator worker failed");
    },
  });
  scheduler.start();
  active = scheduler;
  return scheduler;
}

/** Stop the registered curator scheduler, if any. */
export function stopCuratorIdleTask(): void {
  active?.stop();
  active = null;
}
