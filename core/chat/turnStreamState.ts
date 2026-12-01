/** Owned stream identity retained with a visible or persisted Chat reply. */
export interface TurnStreamStateV1 {
  readonly version: 1;
  readonly sessionId: string;
  readonly runId: string;
  readonly turnId: string;
  readonly sequence: number;
  readonly status: "running" | "complete" | "interrupted" | "error";
  readonly finishReason?: string;
}

/** Corrupt optional state must not make an older transcript unreadable. */
export function parseTurnStreamState(json: string | null | undefined): TurnStreamStateV1 | undefined {
  if (!json) return undefined;
  try {
    const value: unknown = JSON.parse(json);
    if (!value || typeof value !== "object") return undefined;
    const state = value as Record<string, unknown>;
    if (state["version"] !== 1 || !["sessionId", "runId", "turnId"].every((key) => typeof state[key] === "string" && state[key].length > 0) ||
      !Number.isSafeInteger(state["sequence"]) || (state["sequence"] as number) < 0 ||
      !["running", "complete", "interrupted", "error"].includes(String(state["status"])) ||
      (state["finishReason"] !== undefined && typeof state["finishReason"] !== "string")) return undefined;
    return state as unknown as TurnStreamStateV1;
  } catch { return undefined; }
}
