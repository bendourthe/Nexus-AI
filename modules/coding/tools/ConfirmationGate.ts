import type { PostMessageFn } from "../chat/StreamingPipeline.js";
import type { ToolCallSource } from "./types.js";
import type { ApprovalSnapshot } from "./approvalIntegrity.js";

export const CONFIRMATION_TIMEOUT_MS = 60_000;

/**
 * Outcome of a numbered permission prompt (Phase 4.3). Decoupled from the
 * legacy boolean ConfirmationGate.request() so callers can branch on
 * "yes-for-all" (persist override) or "freeform" (treat as new user turn).
 */
export interface PermissionPromptResult {
  value: "yes" | "yes-for-all" | "no" | "freeform";
  freeformText?: string;
}

/**
 * v0.8.0 Phase 7.B -- option-builder callback contract. The shape mirrors
 * `PermissionPromptOption` in `src/panels/webview/render/permissionPrompt.ts`
 * but lives here so the gate has no `panels/` import (dep-cruiser
 * no-panels-from-tools).
 */
export interface PermissionPromptOptionSpec {
  key: "1" | "2" | "3" | "4";
  label: string;
  value: "yes" | "yes-for-all" | "no" | "freeform";
  aliases: string[];
}

/** Builder injected by the call site so the tool layer never reaches into panels. */
export type PermissionOptionsBuilder = (toolName: string) => PermissionPromptOptionSpec[];

/**
 * v1.18.0 Phase 4 (OW-A1) -- unattended host. When a ConfirmationGate is
 * constructed with this, request() parks instead of the 60s webview timeout.
 */
export interface ConfirmationParkHost {
  parkAndWait(input: {
    readonly toolName: string;
    readonly summary: string;
    readonly detail?: string;
    readonly args?: Readonly<Record<string, unknown>>;
    readonly runMode: "headless" | "scheduled";
    readonly runId: string;
    readonly sessionId?: string;
  }): Promise<"approved" | "denied" | "expired">;
}

export interface ConfirmationParkContext {
  readonly host: ConfirmationParkHost;
  readonly runMode: "headless" | "scheduled";
  readonly runId: string;
  readonly sessionId?: string;
  readonly toolName?: string;
  readonly args?: Readonly<Record<string, unknown>>;
}

/** Fallback used when the call site does not inject a builder (test seams only). */
const fallbackPermissionOptions: PermissionOptionsBuilder = (toolName) => [
  { key: "1", label: "Yes", value: "yes", aliases: ["y"] },
  {
    key: "2",
    label: `Yes, allow ${toolName} for all projects`,
    value: "yes-for-all",
    aliases: ["a"],
  },
  { key: "3", label: "No", value: "no", aliases: ["n"] },
  {
    key: "4",
    label: "Tell Gemma what to do instead",
    value: "freeform",
    aliases: ["t"],
  },
];

/**
 * Prefix the confirmation description with the originating peer so the user
 * can distinguish a local-agent request from an external MCP client request
 * or a verification sub-agent request. Pen-test F-004.
 */
function attributeDescription(
  description: string,
  source: ToolCallSource | undefined,
): string {
  switch (source) {
    case "mcp":
      return `External MCP client wants to: ${description}`;
    case "sub-agent":
      return `The verification sub-agent wants to: ${description}`;
    case "local-agent":
    case undefined:
    default:
      return description;
  }
}

/**
 * Bridges the webview confirmation UI to a Promise-based API.
 *
 * Usage:
 *   1. `await gate.request(id, description, detail, source?)` -- posts a
 *      confirmationRequest to the webview and resolves when the user
 *      approves or rejects (or times out). When `source` is provided, the
 *      description is prefixed with peer attribution so the user can tell a
 *      local-agent request from an MCP-driven request.
 *   2. `gate.resolve(id, approved)` -- called by NexusCodingPanel when it
 *      receives a confirmationResponse message from the webview.
 */
interface PendingConfirmation {
  readonly resolve: (approved: boolean) => void;
  readonly expiresAt: number;
  readonly sessionId?: string;
  readonly snapshot?: ApprovalSnapshot;
}

export interface ResolveDecisionOptions {
  readonly sessionId?: string;
  readonly snapshotDigest?: string;
}

export interface RequestConfirmationOptions {
  readonly snapshot?: ApprovalSnapshot;
  readonly sessionId?: string;
  readonly timeoutMs?: number;
}

export class ConfirmationGate {
  private readonly _pending = new Map<string, PendingConfirmation>();
  private readonly _pendingPrompts = new Map<
    string,
    (result: PermissionPromptResult) => void
  >();
  private readonly _consumedIds = new Set<string>();

  private readonly _optionsBuilder: PermissionOptionsBuilder;

  /**
   * v1.18.0 Phase 4 -- when set, request() parks in the ask inbox instead of
   * posting a 60s webview prompt. Interactive gates omit this.
   */
  constructor(
    private readonly _postMessage: PostMessageFn,
    optionsBuilder?: PermissionOptionsBuilder,
    private readonly _park?: ConfirmationParkContext,
  ) {
    this._optionsBuilder = optionsBuilder ?? fallbackPermissionOptions;
  }

  /**
   * Phase 4.3 -- numbered permission prompt. Posts a `renderPermissionPrompt`
   * message with the canonical 4-option layout and resolves with the user's
   * choice. The legacy boolean `request()` API remains for callers that do
   * not yet branch on "yes-for-all"/"freeform" (they treat any non-"yes" as
   * a rejection). Auto-resolves to `{ value: "no" }` after TIMEOUT_MS.
   */
  requestPrompt(
    id: string,
    toolName: string,
    description: string,
    commandEcho: string | null,
    source?: ToolCallSource,
  ): Promise<PermissionPromptResult> {
    return new Promise<PermissionPromptResult>((resolve) => {
      this._pendingPrompts.set(id, resolve);

      this._postMessage({
        type: "renderPermissionPrompt",
        id,
        toolName,
        description: attributeDescription(description, source),
        commandEcho,
        options: this._optionsBuilder(toolName),
      });

      setTimeout(() => {
        if (this._pendingPrompts.has(id)) {
          this._pendingPrompts.delete(id);
          this._postExpired(id);
          resolve({ value: "no" });
        }
      }, CONFIRMATION_TIMEOUT_MS);
    });
  }

  /** Phase 4.3 -- called by the panel when a `permissionPromptResponse` arrives. */
  resolvePrompt(id: string, result: PermissionPromptResult): void {
    const resolver = this._pendingPrompts.get(id);
    if (resolver !== undefined) {
      this._pendingPrompts.delete(id);
      resolver(result);
    }
  }

  /**
   * Post a confirmation request to the webview and wait for the user's response.
   * Returns true if approved, false if rejected or the 60-second timeout expires.
   * When this gate was constructed with a park host (headless/scheduled), the
   * request is parked in the ask inbox instead of the 60s timeout.
   */
  request(
    id: string,
    description: string,
    detail?: string,
    source?: ToolCallSource,
    options?: RequestConfirmationOptions,
  ): Promise<boolean> {
    if (this._park) {
      return this._park.host
        .parkAndWait({
          toolName: this._park.toolName ?? id,
          summary: attributeDescription(description, source),
          detail,
          args: options?.snapshot?.args ?? this._park.args,
          runMode: this._park.runMode,
          runId: this._park.runId,
          sessionId: options?.sessionId ?? this._park.sessionId,
        })
        .then((state) => state === "approved");
    }
    if (this._pending.has(id) || this._consumedIds.has(id)) return Promise.resolve(false);
    const timeoutMs = options?.timeoutMs ?? CONFIRMATION_TIMEOUT_MS;
    const expiresAt = options?.snapshot?.expiresAt ?? (Date.now() + timeoutMs);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        const pending = this._pending.get(id);
        if (pending) {
          this._pending.delete(id);
          this._consumedIds.add(id);
          this._postExpired(id);
          pending.resolve(false);
        }
      }, timeoutMs);
      this._pending.set(id, {
        resolve: (approved) => {
          clearTimeout(timer);
          resolve(approved);
        },
        expiresAt,
        sessionId: options?.sessionId ?? options?.snapshot?.sessionId,
        snapshot: options?.snapshot,
      });
      try {
        this._postMessage({
          type: "confirmationRequest",
          id,
          description: attributeDescription(description, source),
          detail,
        });
      } catch {
        this.resolve(id, false);
      }
    });
  }

  /**
   * Post a diff-preview notification for "manual" edit mode — no confirmation is
   * needed, so this returns immediately after posting the message.
   */
  requestDiffPreview(callId: string, filePath: string, diff: string): Promise<void> {
    this._postMessage({
      type: "diffPreview",
      callId,
      filePath,
      diff,
      requiresConfirmation: false,
    });
    return Promise.resolve();
  }

  /**
   * Called by NexusCodingPanel when a `confirmationResponse` webview message arrives.
   * One-use: ignores unknown, already-consumed, expired, or session/digest-mismatched ids.
   */
  resolve(id: string, approved: boolean, options?: ResolveDecisionOptions): void {
    const pending = this._pending.get(id);
    if (pending === undefined) return;
    if (
      pending.sessionId !== undefined &&
      options?.sessionId !== undefined &&
      options.sessionId !== pending.sessionId
    ) {
      return;
    }
    if (
      pending.snapshot !== undefined &&
      options?.snapshotDigest !== undefined &&
      options.snapshotDigest !== pending.snapshot.snapshotDigest
    ) {
      return;
    }
    this._pending.delete(id);
    this._consumedIds.add(id);
    if (approved && Date.now() > pending.expiresAt) {
      this._postExpired(id);
      pending.resolve(false);
      return;
    }
    pending.resolve(approved);
  }

  /**
   * v2.17.0 T138 (DF-298): the user pressed Stop. Every waiting confirmation and
   * prompt is skipped at once, so the agent loop is not left blocked on a card
   * until its 60-second timeout; each card says it was stopped.
   */
  cancelPending(): void {
    for (const [id, pending] of [...this._pending]) {
      this._pending.delete(id);
      this._consumedIds.add(id);
      this._postExpired(id, "cancelled");
      pending.resolve(false);
    }
    for (const [id, resolver] of [...this._pendingPrompts]) {
      this._pendingPrompts.delete(id);
      this._postExpired(id, "cancelled");
      resolver({ value: "no" });
    }
  }

  /**
   * v2.17.0 T138: tell the webview a timed-out card was skipped. Without this
   * its buttons stay live but answer nothing, and the agent's retry stacks a
   * second unanswerable card under it. A closed webview must not block the skip.
   */
  private _postExpired(id: string, reason: "timeout" | "cancelled" = "timeout"): void {
    try {
      this._postMessage({ type: "confirmationExpired", id, reason });
    } catch {
      // The panel is gone; the request still resolves as skipped.
    }
  }
}
