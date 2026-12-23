/**
 * v2.21.6 Phase 2 -- immutable approval snapshots, canonical digests, and
 * per-target async serialization for checked file mutations.
 *
 * Kept vscode-free so both the interactive VS Code path (`ConfirmationGate`,
 * `ToolRegistry`, `filesystem.ts`) and the headless/autonomy path (`AskInbox`,
 * `replayAsk`, `headlessTools.ts`) share one identical integrity contract.
 */

import { createHash } from "node:crypto";
import * as path from "node:path";

export type ExpectedFileState =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly sha256: string; readonly size: number };

export interface TerminalApprovalContext {
  readonly command: string;
  readonly cwd: string;
  readonly sandboxEnabled: boolean;
  readonly envScrubEnabled: boolean;
}

export interface ApprovalSnapshot {
  readonly snapshotVersion: 1;
  readonly requestId: string;
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly argsDigest: string;
  readonly cwd?: string;
  readonly resolvedTarget?: string;
  readonly expectedFileState?: ExpectedFileState;
  readonly terminalContext?: TerminalApprovalContext;
  readonly sessionId?: string;
  readonly projectId?: string;
  readonly policyContext?: string;
  readonly expiresAt: number;
  readonly snapshotDigest: string;
}

/**
 * Recursively clone and freeze plain objects and arrays so mutating a nested
 * argument object after approval capture can never alter what gets dispatched.
 */
export function deepFreezeClone<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    const cloned = value.map((entry) => deepFreezeClone(entry));
    return Object.freeze(cloned) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    out[key] = deepFreezeClone((value as Record<string, unknown>)[key]);
  }
  return Object.freeze(out) as T;
}

/** Deterministic sorted-key JSON serialization for digesting arguments. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const pairs: string[] = [];
  for (const key of keys) {
    const v = record[key];
    if (v === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
  }
  return `{${pairs.join(",")}}`;
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function computeArgsDigest(args: Readonly<Record<string, unknown>>): string {
  return sha256Hex(canonicalJson(args));
}

export function buildApprovalSnapshot(input: {
  readonly requestId: string;
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly cwd?: string;
  readonly resolvedTarget?: string;
  readonly expectedFileState?: ExpectedFileState;
  readonly terminalContext?: TerminalApprovalContext;
  readonly sessionId?: string;
  readonly projectId?: string;
  readonly policyContext?: string;
  readonly expiresAt: number;
}): ApprovalSnapshot {
  const frozenArgs = deepFreezeClone(input.args);
  const argsDigest = computeArgsDigest(frozenArgs);
  const core = {
    snapshotVersion: 1 as const,
    requestId: input.requestId,
    toolName: input.toolName,
    argsDigest,
    cwd: input.cwd,
    resolvedTarget: input.resolvedTarget,
    expectedFileState: input.expectedFileState,
    terminalContext: input.terminalContext,
    sessionId: input.sessionId,
    projectId: input.projectId,
    policyContext: input.policyContext,
    expiresAt: input.expiresAt,
  };
  const snapshotDigest = sha256Hex(canonicalJson(core));
  return Object.freeze({
    ...core,
    args: frozenArgs,
    snapshotDigest,
  });
}

const targetLocks = new Map<string, Promise<void>>();

/**
 * Serialize in-process mutations targeting the same resolved path so two
 * concurrent approvals cannot race past the pre-write byte-identity check.
 */
export async function withTargetLock<T>(
  targetPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const normalized = path.resolve(targetPath);
  const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
  const previous = targetLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.catch(() => undefined).then(() => gate);
  targetLocks.set(key, chained);
  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (targetLocks.get(key) === chained) {
      targetLocks.delete(key);
    }
  }
}
