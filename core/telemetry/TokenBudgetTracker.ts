/**
 * v2.21.11 Phase 3 (T012) -- Opt-in rolling local token-budget ceilings.
 *
 * Tracks token usage across rolling daily (24h), weekly (7d), and monthly (30d)
 * windows with configurable ceilings that are ALL OFF (null) by default.
 * Pure, zero `modules/` imports, deterministic clock injection for tests.
 */

export type TokenBudgetWindow = "daily" | "weekly" | "monthly";

export const WINDOW_DURATION_MS: Readonly<Record<TokenBudgetWindow, number>> = Object.freeze({
  daily: 24 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
  monthly: 30 * 24 * 60 * 60 * 1000,
});

export interface TokenBudgetCeilings {
  /** Max tokens per rolling 24h window (`null` = disabled). */
  readonly daily?: number | null;
  /** Max tokens per rolling 7d window (`null` = disabled). */
  readonly weekly?: number | null;
  /** Max tokens per rolling 30d window (`null` = disabled). */
  readonly monthly?: number | null;
}

export interface TokenUsageSample {
  readonly tokens: number;
  readonly timestampMs: number;
}

export interface TokenBudgetStoragePort {
  load(): readonly TokenUsageSample[];
  save(samples: readonly TokenUsageSample[]): void;
}

export interface TokenBudgetCheckResult {
  readonly allowed: boolean;
  readonly exceededWindow?: TokenBudgetWindow;
  readonly used: number;
  readonly limit: number | null;
}

export interface TokenBudgetWindowSnapshot {
  readonly window: TokenBudgetWindow;
  readonly used: number;
  readonly limit: number | null;
  readonly exceeded: boolean;
}

export interface TokenBudgetSnapshot {
  readonly daily: TokenBudgetWindowSnapshot;
  readonly weekly: TokenBudgetWindowSnapshot;
  readonly monthly: TokenBudgetWindowSnapshot;
}

function validateCeiling(name: TokenBudgetWindow, value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`TokenBudgetTracker: ${name} ceiling must be a positive finite number or null.`);
  }
  return Math.floor(value);
}

export class TokenBudgetTracker {
  private readonly _limits: Record<TokenBudgetWindow, number | null>;
  private readonly _storage: TokenBudgetStoragePort | null;
  private _samples: TokenUsageSample[];

  constructor(
    ceilings: TokenBudgetCeilings = {},
    storage: TokenBudgetStoragePort | null = null,
  ) {
    this._limits = {
      daily: validateCeiling("daily", ceilings.daily),
      weekly: validateCeiling("weekly", ceilings.weekly),
      monthly: validateCeiling("monthly", ceilings.monthly),
    };
    this._storage = storage;
    this._samples = storage ? [...storage.load()] : [];
  }

  /** Record completed token usage at `nowMs` and prune samples older than 30d. */
  recordUsage(tokens: number, nowMs: number = Date.now()): void {
    if (!Number.isFinite(tokens) || tokens < 0) {
      throw new RangeError("TokenBudgetTracker: tokens must be a non-negative finite number.");
    }
    this._prune(nowMs);
    if (tokens > 0) {
      this._samples.push(Object.freeze({ tokens: Math.floor(tokens), timestampMs: nowMs }));
    }
    this._storage?.save(Object.freeze([...this._samples]));
  }

  /** Check whether another request is allowed under configured rolling ceilings. */
  checkBudget(nowMs: number = Date.now()): TokenBudgetCheckResult {
    this._prune(nowMs);
    for (const window of ["daily", "weekly", "monthly"] as const) {
      const limit = this._limits[window];
      if (limit === null) continue;
      const used = this._sumWindow(window, nowMs);
      if (used >= limit) {
        return Object.freeze({
          allowed: false,
          exceededWindow: window,
          used,
          limit,
        });
      }
    }
    return Object.freeze({
      allowed: true,
      used: this._sumWindow("daily", nowMs),
      limit: this._limits.daily,
    });
  }

  /** Return current usage and ceiling status for Settings/telemetry display. */
  snapshot(nowMs: number = Date.now()): TokenBudgetSnapshot {
    this._prune(nowMs);
    const build = (window: TokenBudgetWindow): TokenBudgetWindowSnapshot => {
      const used = this._sumWindow(window, nowMs);
      const limit = this._limits[window];
      return Object.freeze({
        window,
        used,
        limit,
        exceeded: limit !== null && used >= limit,
      });
    };
    return Object.freeze({
      daily: build("daily"),
      weekly: build("weekly"),
      monthly: build("monthly"),
    });
  }

  private _prune(nowMs: number): void {
    const cutoff = nowMs - WINDOW_DURATION_MS.monthly;
    this._samples = this._samples.filter((s) => s.timestampMs > cutoff);
  }

  private _sumWindow(window: TokenBudgetWindow, nowMs: number): number {
    const cutoff = nowMs - WINDOW_DURATION_MS[window];
    let total = 0;
    for (const s of this._samples) {
      if (s.timestampMs > cutoff) total += s.tokens;
    }
    return total;
  }
}
