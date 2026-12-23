// v1.5.0 Phase 5 (adoption-ecosystem-2026-06 T018) -- persistent session store.
//
// Adopts report item 26 (`re-partial`, Hermes Desktop S5): cross-surface
// session resume. Sessions were previously held only in the in-memory
// `CodingSessionManager`, so a session started in one surface (CLI) could not
// resume in another (desktop). This store persists each session's summary +
// full message history to `<nexusHome>/sessions.json`, the daemon's shared
// `SessionStore` the `core/coding/SessionList` docstring anticipates. A second
// manager instance constructed over the same file observes sessions the first
// created, which is the cross-surface resume handshake.
//
// Local-only: a single JSON file under the per-user data root. No network, no
// new dependency.
//
// v1.6.0 Phase 3 (adoption-aisuite-harness A1 / AS005): large message fields
// are dehydrated out-of-line to a content-addressed `ArtifactStore` on the
// disk-write path and rehydrated on load. The dehydration is purely an on-disk
// representation detail -- the in-memory `_sessions` map and the public
// `PersistedSession` surface always carry full message text, so neither
// `CodingSessionManager` nor the IPC contract changes. A file persisted before
// this change (schema v1, all inline strings) loads unchanged because
// `hydrateMessages` passes plain strings through verbatim.

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { nexusHome } from "../../../../core/storage/paths.js";
import { ArtifactStore } from "../../../../core/memory/ArtifactStore.js";
import {
  DEFAULT_DEHYDRATION_THRESHOLD_BYTES,
  dehydrateMessages,
  hydrateMessages,
  type PersistedMessage,
} from "../../../../core/memory/sessionArtifacts.js";
import { parseCodingToolHistory, type CodingToolHistory } from "../../../../core/chat/codingToolHistory.js";
import type { SidecarModelEntry } from "./models.js";
import type {
  MessageTokenUsageV1,
  RequestTokenUsageV1,
} from "../../../../core/chat/tokenUsage.js";

/** One persisted user prompt plus the assistant text that exists for that turn. */
export interface PersistedTurn {
  readonly toolHistory?: CodingToolHistory;
  readonly prompt: string;
  readonly assistantText: string;
  readonly turnId?: string;
  readonly runId?: string;
  readonly status?: "running" | "complete" | "interrupted" | "error";
  readonly finishReason?: string;
  readonly inputTokens?: number | null;
  readonly reasoningTokens?: number | null;
  readonly reasoningText?: string | null;
  readonly outputTokens?: number | null;
  readonly tokensEstimated?: boolean;
  readonly requestUsage?: RequestTokenUsageV1;
  readonly userMessageUsage?: MessageTokenUsageV1;
  readonly assistantMessageUsage?: MessageTokenUsageV1;
  /** v2.2.7 Phase 4 -- ISO time for transcript chrome. Optional on older files. */
  readonly createdAt?: string;
}

/** A session as persisted to disk: summary + the full message history. */
export interface PersistedSession {
  /** A confirmed restart, valid until the parent conversation continues. */
  readonly restartFrom?: { readonly sessionId: string; readonly turnCount: number };
  readonly id: string;
  /** The full model projection so a session resumes even if the model list changed. */
  readonly model: SidecarModelEntry;
  readonly title: string;
  readonly createdAt: string;
  readonly messages: readonly string[];
  /** v2.2.6 Phase 4 -- optional because files written before this field omit it. */
  readonly turns?: readonly PersistedTurn[];
  /** ISO timestamp while archived. Missing/null records are active. */
  readonly archivedAt?: string | null;
  /** v2.4.1 -- immutable workspace snapshot. workspacePath is one-cycle compatibility. */
  readonly workspacePath?: string;
  readonly workspaceId?: string;
  readonly workspaceRoots?: readonly string[];
  readonly identityRoots?: readonly string[];
  readonly primaryRoot?: string;
  readonly workspaceLabel?: string;
  readonly workspaceCreatedAt?: string;
  readonly workspaceLastUsedAt?: string;
}

/** Persistence seam for `CodingSessionManager`. Synchronous to match the manager. */
export interface SessionStore {
  /** All persisted sessions (insertion order). */
  list(): readonly PersistedSession[];
  /** A single session by id, or undefined. */
  get(id: string): PersistedSession | undefined;
  /** Store (or overwrite) a session. */
  upsert(session: PersistedSession): void;
  /** Remove a session. Missing ids are a no-op. */
  delete(id: string): void;
  archive(id: string, archivedAt?: string): PersistedSession;
  restore(id: string): PersistedSession;
  listArchived(): readonly PersistedSession[];
}

/** A session as persisted to disk, where messages may be dehydration markers. */
interface DiskSession extends Omit<PersistedSession, "messages"> {
  readonly messages: readonly PersistedMessage[];
}

interface SessionsFile {
  /** Schema version: 1 = inline-only; 2 = dehydration; 3 = reasoning; 4 = workspace scope; 5 = usage provenance; 6 = bounded tool history. */
  readonly version: number;
  readonly sessions: readonly DiskSession[];
}

/** Older schemas remain readable because every added turn field is optional. */
const SCHEMA_VERSION = 6;

/** Default path for the shared session store: `<nexusHome>/sessions.json`. */
export function defaultSessionStorePath(homeDirFn?: () => string): string {
  return path.join(nexusHome(homeDirFn), "sessions.json");
}

/** Options for {@link JsonFileSessionStore}. */
export interface JsonFileSessionStoreOptions {
  /**
   * Artifact store for out-of-line message dehydration. Defaults to a
   * `session-artifacts` directory next to the sessions file, which keeps
   * artifacts under the same per-user data root (`<nexusHome>/`).
   */
  readonly artifactStore?: ArtifactStore;
  /** Byte threshold above which a message is dehydrated. Defaults to 20KB. */
  readonly thresholdBytes?: number;
}

/**
 * A {@link SessionStore} backed by a single JSON file. The file is loaded once
 * on construction and rewritten atomically (temp + rename) on every upsert. A
 * missing or corrupt file degrades to an empty store rather than throwing, so a
 * first launch (or a hand-mangled file) never breaks session start.
 *
 * Large message fields are dehydrated to {@link ArtifactStore} on write and
 * rehydrated on read (v1.6.0 Phase 3 / A1), so the persisted JSON stays small
 * while the in-memory and public surfaces always carry full message text.
 */
export class JsonFileSessionStore implements SessionStore {
  private readonly _filePath: string;
  private readonly _sessions = new Map<string, PersistedSession>();
  private readonly _artifacts: ArtifactStore;
  private readonly _thresholdBytes: number;
  private _diskSource: string | null = null;

  constructor(
    filePath: string = defaultSessionStorePath(),
    opts: JsonFileSessionStoreOptions = {},
  ) {
    this._filePath = filePath;
    this._artifacts =
      opts.artifactStore ??
      new ArtifactStore(path.join(path.dirname(filePath), "session-artifacts"));
    this._thresholdBytes = opts.thresholdBytes ?? DEFAULT_DEHYDRATION_THRESHOLD_BYTES;
    this._load();
  }

  private _load(): void {
    if (!existsSync(this._filePath)) return;
    try {
      const raw = readFileSync(this._filePath, "utf8");
      const parsed = JSON.parse(raw) as SessionsFile;
      if (!parsed || !Number.isInteger(parsed.version) || parsed.version < 1 || parsed.version > SCHEMA_VERSION || !Array.isArray(parsed.sessions)) throw new Error("Unsupported session-file schema");
      for (const s of parsed.sessions) {
        if (!s || typeof s.id !== "string" || !s.id || !Array.isArray(s.messages)) throw new Error("Invalid persisted session identity or messages");
        // Rehydrate dehydration markers back to full text. Plain strings (a
        // pre-v2 file) pass through unchanged -- the tolerant read path.
        const messages = hydrateMessages(
          Array.isArray(s.messages) ? s.messages : [],
          this._artifacts,
        );
        const turns = s.turns?.map((turn: PersistedTurn) => ({ ...turn, ...(turn.toolHistory ? { toolHistory: parseCodingToolHistory(turn.toolHistory) } : {}) }));
        this._sessions.set(s.id, { ...s, messages, ...(turns ? { turns } : {}) });
      }
      this._diskSource = raw;
    } catch (error) {
      throw new Error("Session storage could not be read. Existing data was retained; restore a supported session file before retrying.", { cause: error });
    }
  }

  private _persist(next: ReadonlyMap<string, PersistedSession>): void {
    mkdirSync(path.dirname(this._filePath), { recursive: true });
    const lockPath = this._filePath + ".write-lock";
    let lock: number;
    try { lock = openSync(lockPath, "wx", 0o600); }
    catch (error) { throw new Error("Session storage is busy or a previous write was interrupted. Existing data was retained. Close other Nexus windows and retry; inspect " + lockPath + " before recovering an interrupted write.", { cause: error }); }
    try {
      writeFileSync(lock, String(process.pid));
    const current = existsSync(this._filePath) ? readFileSync(this._filePath, "utf8") : null;
    if (current !== this._diskSource) throw new Error("Session storage changed outside this owner. Reload before retrying; existing sessions were retained.");

    const sessions: DiskSession[] = Array.from(next.values()).map((s) => ({
      ...s,
      messages: dehydrateMessages(s.messages, this._artifacts, {
        thresholdBytes: this._thresholdBytes,
      }),
    }));
    const payload: SessionsFile = { version: SCHEMA_VERSION, sessions };
    const tmp = `${this._filePath}.${process.pid}.tmp`;
    const serialized = JSON.stringify(payload, null, 2);
    let staged = false;
    try {
      const descriptor = openSync(tmp, "wx", 0o600);
      staged = true;
      try { writeFileSync(descriptor, serialized, { encoding: "utf8" }); }
      finally { closeSync(descriptor); }
      renameSync(tmp, this._filePath);
      staged = false;
    } finally { if (staged) unlinkSync(tmp); }
    this._diskSource = serialized;
    this._sessions.clear();
    for (const [id, session] of next) this._sessions.set(id, session);

    } finally { closeSync(lock); unlinkSync(lockPath); }
  }

  list(): readonly PersistedSession[] {
    return Array.from(this._sessions.values());
  }

  get(id: string): PersistedSession | undefined {
    return this._sessions.get(id);
  }

  upsert(session: PersistedSession): void {
    const prepared = { ...session, ...(session.turns ? { turns: session.turns.map(turn => ({ ...turn, ...(turn.toolHistory ? { toolHistory: parseCodingToolHistory(turn.toolHistory) } : {}) })) } : {}) };
    const next = new Map(this._sessions); next.set(session.id, prepared);
    this._persist(next);
  }

  delete(id: string): void {
    if (!this._sessions.has(id)) return;
    const next = new Map(this._sessions); next.delete(id);
    this._persist(next);
  }

  archive(id: string, archivedAt = new Date().toISOString()): PersistedSession {
    const existing = this._sessions.get(id);
    if (!existing) throw new Error(`session not found: ${id}`);
    const archived = { ...existing, archivedAt };
    const next = new Map(this._sessions); next.set(id, archived);
    this._persist(next);
    return archived;
  }

  restore(id: string): PersistedSession {
    const existing = this._sessions.get(id);
    if (!existing || !existing.archivedAt) throw new Error(`archived session not found: ${id}`);
    const restored = { ...existing, archivedAt: null };
    const next = new Map(this._sessions); next.set(id, restored);
    this._persist(next);
    return restored;
  }

  listArchived(): readonly PersistedSession[] {
    return Array.from(this._sessions.values()).filter((session) => Boolean(session.archivedAt));
  }
}
