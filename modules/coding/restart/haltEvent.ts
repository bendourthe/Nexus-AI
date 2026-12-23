import type { LifecycleLoopHaltedEvent } from "../../../core/lifecycle/HookBus.js";
import { getLogger } from "../utils/logger.js";
import type { LoopGuardVerdict } from "../guardrails/LoopGuards.js";

export function haltEvent(sessionId: string | undefined, verdict: LoopGuardVerdict): LifecycleLoopHaltedEvent | undefined {
  if (!sessionId?.trim() || !verdict.guard) {
    getLogger().warn("Skipping lifecycle.loop.halted without a session ID or guard.");
    return undefined;
  }
  return {
    kind: "lifecycle.loop.halted", sessionId, guard: verdict.guard,
    message: verdict.message ?? "Loop stopped", at: Date.now(),
  };
}
