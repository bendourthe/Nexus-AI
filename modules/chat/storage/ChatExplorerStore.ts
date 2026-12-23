/**
 * v1.0.0 Phase 4.1 -- ChatExplorerStore.
 *
 * SQLite-backed store for nested chat folders and chats, with FTS5 search
 * over folder names and chat titles. Backed by the migration in
 * `core/memory/migrations/0001_chat_explorer.sql`. The actual chat message
 * persistence is delegated to the existing `ChatHistoryStore` and is keyed
 * on `Chat.id`; this store only owns the folder/chat hierarchy and the
 * per-chat metadata used by the explorer UI.
 *
 * The store is constructed against an arbitrary `dbPath` (including the
 * `:memory:` sentinel for tests). It is safe to construct multiple stores
 * against different paths in the same process.
 */

import Database from "better-sqlite3";
import { randomUUID } from "crypto";
import { z } from "zod";
import {
  assertCanBranch,
  BranchCycleError,
  BranchDepthError,
  describeChain,
  installBranchDeleteGuards,
  NewerSchemaError,
} from "../../../core/chat/branchPolicy.js";
import {
  assertNotHalfMigrated,
  clearMigrationPending,
  databaseFilePath,
  markMigrationPending,
  snapshotBeforeMigration,
  userVersion,
} from "../../../core/storage/preMigrationSnapshot.js";
import { redactSecrets } from "../../../core/observability/redactSecrets.js";
import { parseTurnStreamState } from "../../../core/chat/turnStreamState.js";
import { parseTranscriptNativeHistory, sameTranscriptOwner, TranscriptOwnerSchema, TranscriptStorageError, TranscriptConflictError, type TranscriptOwner } from "../../../core/chat/transcript.js";
import { sanitizeFtsQuery } from "../../../core/storage/embeddingUtils.js";
import { createFtsTableAndTriggers } from "../../../core/storage/sqliteFts.js";
import { secureDbPermissions } from "../../../core/storage/dbPermissions.js";
import type {
  AppendMessageInput,
  Chat,
  ChatExplorerSearchHit,
  ChatExplorerSearchScope,
  ChatMessageRecord,
  CreateChatInput,
  CreateFolderInput,
  Folder,
  FolderTreeNode,
  DurableTranscript,
  TranscriptMutationResult,
} from "./ChatExplorerStore.types.js";

const SCHEMA_VERSION = 5;

export { NewerSchemaError };

interface FolderRow {
  id: string;
  parent_id: string | null;
  name: string;
  color: string | null;
  icon: string | null;
  created_at: number;
  updated_at: number;
}

interface ChatRow {
  id: string;
  folder_id: string | null;
  title: string;
  model_id: string;
  context_scope_id: string | null;
  created_at: number;
  updated_at: number;
  message_count: number;
  // v2.2.0 Phase 5: added by the v2 migration; older databases return
  // undefined for these until the ALTER runs, hence the optional types.
  persona?: string | null;
  user_renamed?: number;
  archived_at?: number | null;
  archived_folder_id?: string | null;
  forked_from_chat_id?: string | null;
  forked_from_message_id?: string | null;
  active_leaf_chat_id?: string | null;
  transcript_revision?: number;
  continuation_id?: string | null;
  family_revision?: number;
}

interface MessageRow {
  id: string;
  chat_id: string;
  role: string;
  content: string;
  attachments: string | null;
  created_at: number;
  input_tokens?: number | null;
  reasoning_tokens?: number | null;
  reasoning_text?: string | null;
  output_tokens?: number | null;
  tokens_estimated?: number | null;
  request_usage?: string | null;
  message_usage?: string | null;
  turn_state?: string | null;
  native_history?: string | null;
}

const SnapshotRowsSchema = z.array(z.object({
  id: z.string().min(1), chat_id: z.string().min(1), role: z.enum(["user", "assistant"]), content: z.string(),
  attachments: z.string().nullable(), created_at: z.number().int().nonnegative(),
  input_tokens: z.number().nullable(), reasoning_tokens: z.number().nullable(), reasoning_text: z.string().nullable(),
  output_tokens: z.number().nullable(), tokens_estimated: z.number(), request_usage: z.string().nullable(),
  message_usage: z.string().nullable(), turn_state: z.string().nullable(), native_history: z.string().nullable(),
}).strict()).max(100_000);

function rowToFolder(row: FolderRow): Folder {
  return {
    id: row.id,
    parentId: row.parent_id,
    name: row.name,
    color: row.color,
    icon: row.icon,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToChat(row: ChatRow): Chat {
  return {
    id: row.id,
    folderId: row.folder_id,
    title: row.title,
    modelId: row.model_id,
    contextScopeId: row.context_scope_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    messageCount: row.message_count,
    persona: row.persona ?? null,
    // SQLite has no boolean; 1 means the user renamed this chat by hand and
    // auto-titling must never overwrite it.
    userRenamed: row.user_renamed === 1,
    archivedAt: row.archived_at ?? null,
    archivedFolderId: row.archived_folder_id ?? null,
    forkedFromChatId: row.forked_from_chat_id ?? null,
    forkedFromMessageId: row.forked_from_message_id ?? null,
    activeLeafChatId: row.active_leaf_chat_id ?? null,
    parentUnresolved: false,
  };
}

function nullableInt(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseUsageJson<T extends { version: 1 }>(value: string | null | undefined): T | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed === "object" && parsed !== null && (parsed as { version?: unknown }).version === 1) {
      return parsed as T;
    }
  } catch {
    // Corrupt optional telemetry must not make the message unreadable.
  }
  return undefined;
}

function rowToMessage(row: MessageRow): ChatMessageRecord {
  const turnState = parseTurnStreamState(row.turn_state);
  let attachments: string[] = [];
  if (row.attachments) {
    try {
      const parsed: unknown = JSON.parse(row.attachments);
      if (Array.isArray(parsed)) attachments = parsed.filter((a): a is string => typeof a === "string");
    } catch {
      // A corrupt attachments blob must not make the whole message unreadable.
      attachments = [];
    }
  }
  return {
    id: row.id,
    chatId: row.chat_id,
    role: row.role === "assistant" ? "assistant" : "user",
    content: row.content,
    attachments,
    createdAt: row.created_at,
    inputTokens: nullableInt(row.input_tokens),
    reasoningTokens: nullableInt(row.reasoning_tokens),
    reasoningText: row.reasoning_text ?? null,
    outputTokens: nullableInt(row.output_tokens),
    tokensEstimated: row.tokens_estimated === 1,
    requestUsage: parseUsageJson<NonNullable<ChatMessageRecord["requestUsage"]>>(row.request_usage),
    messageUsage: parseUsageJson<NonNullable<ChatMessageRecord["messageUsage"]>>(row.message_usage),
    ...(turnState ? { turnState } : {}),
    ...(row.native_history ? { nativeHistory: parseTranscriptNativeHistory(JSON.parse(row.native_history)) } : {}),
  };
}

export class ChatExplorerStore {
  private readonly _db: Database.Database;

  /** Group synchronous store mutations into one atomic operation. */
  transaction<T>(work: () => T): T {
    return this._db.transaction(work).immediate();
  }

  constructor(dbPath: string) {
    this._db = new Database(dbPath);
    try {
      if (dbPath !== ":memory:") {
        secureDbPermissions(dbPath);
      }
      this._db.pragma("journal_mode = WAL");
      this._db.pragma("busy_timeout = 0");
      this._db.pragma("foreign_keys = ON");
      this._initSchema();
    } catch (err) {
      this._db.close();
      throw err;
    }
  }

  private _initSchema(): void {
    const filePath = databaseFilePath(this._db);
    assertNotHalfMigrated(filePath);
    const openingVersion = userVersion(this._db);
    if (openingVersion > SCHEMA_VERSION) {
      throw new NewerSchemaError(
        `Database ${filePath ?? "(memory)"} was written by a newer version (user_version ${openingVersion}, this build expects ${SCHEMA_VERSION}). Refusing to open rather than downgrading.`,
      );
    }
    const pending = openingVersion < SCHEMA_VERSION;
    if (pending) {
      snapshotBeforeMigration(this._db, SCHEMA_VERSION);
      markMigrationPending(filePath);
    }
    this._db.exec(`
      CREATE TABLE IF NOT EXISTS chat_folders (
        id          TEXT    PRIMARY KEY,
        parent_id   TEXT             REFERENCES chat_folders(id) ON DELETE CASCADE,
        name        TEXT    NOT NULL,
        color       TEXT,
        icon        TEXT,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chat_folders_parent ON chat_folders(parent_id);

      CREATE TABLE IF NOT EXISTS chat_chats (
        id                TEXT    PRIMARY KEY,
        folder_id         TEXT             REFERENCES chat_folders(id) ON DELETE CASCADE,
        title             TEXT    NOT NULL,
        model_id          TEXT    NOT NULL,
        context_scope_id  TEXT,
        created_at        INTEGER NOT NULL,
        updated_at        INTEGER NOT NULL,
        message_count     INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_chat_chats_folder ON chat_chats(folder_id);
      CREATE INDEX IF NOT EXISTS idx_chat_chats_scope  ON chat_chats(context_scope_id);

      -- v2.2.0 Phase 5: message turns. Before this the desktop chat held
      -- messages in a React Map, so every conversation was lost on reload.
      CREATE TABLE IF NOT EXISTS chat_chat_messages (
        id          TEXT    PRIMARY KEY,
        chat_id     TEXT    NOT NULL REFERENCES chat_chats(id) ON DELETE CASCADE,
        role        TEXT    NOT NULL,
        content     TEXT    NOT NULL,
        attachments TEXT,
        created_at  INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chat_messages_chat
        ON chat_chat_messages(chat_id, created_at);
    `);

    // v2.2.0 Phase 5: additive columns. SQLite has no `ADD COLUMN IF NOT
    // EXISTS`, so probe the table and add only what is missing -- this keeps
    // the constructor idempotent on an already-migrated database.
    this._addColumnIfMissing("chat_chats", "persona", "TEXT");
    this._addColumnIfMissing("chat_chats", "user_renamed", "INTEGER NOT NULL DEFAULT 0");
    this._addColumnIfMissing("chat_chats", "archived_at", "INTEGER");
    this._addColumnIfMissing("chat_chats", "archived_folder_id", "TEXT");
    this._addColumnIfMissing("chat_chat_messages", "input_tokens", "INTEGER");
    this._addColumnIfMissing("chat_chat_messages", "reasoning_tokens", "INTEGER");
    this._addColumnIfMissing("chat_chat_messages", "reasoning_text", "TEXT");
    this._addColumnIfMissing("chat_chat_messages", "output_tokens", "INTEGER");
    this._addColumnIfMissing("chat_chat_messages", "tokens_estimated", "INTEGER NOT NULL DEFAULT 0");
    this._addColumnIfMissing("chat_chat_messages", "request_usage", "TEXT");
    this._addColumnIfMissing("chat_chat_messages", "message_usage", "TEXT");
    this._addColumnIfMissing("chat_chat_messages", "turn_state", "TEXT");
    this._addColumnIfMissing("chat_chats", "forked_from_chat_id", "TEXT");
    this._addColumnIfMissing("chat_chats", "forked_from_message_id", "TEXT");
    this._addColumnIfMissing("chat_chats", "active_leaf_chat_id", "TEXT");
    this._addColumnIfMissing("chat_chats", "transcript_revision", "INTEGER NOT NULL DEFAULT 0");
    this._addColumnIfMissing("chat_chats", "continuation_id", "TEXT");
    this._addColumnIfMissing("chat_chats", "family_revision", "INTEGER NOT NULL DEFAULT 0");
    this._addColumnIfMissing("chat_chat_messages", "native_history", "TEXT");
    this._db.transaction(() => {
      const rows = this._db.prepare<[], { id: string }>("SELECT id FROM chat_chats WHERE continuation_id IS NULL").all();
      if (openingVersion >= 5 && rows.length) throw new Error("Transcript continuation identity is missing from a current database. No replacement identity was assigned.");
      const assign = this._db.prepare("UPDATE chat_chats SET continuation_id = ? WHERE id = ? AND continuation_id IS NULL");
      for (const row of rows) assign.run(randomUUID(), row.id);
      this._db.exec(`CREATE TABLE IF NOT EXISTS chat_transcript_snapshots (
        id TEXT PRIMARY KEY NOT NULL,
        chat_id TEXT NOT NULL REFERENCES chat_chats(id) ON DELETE CASCADE,
        continuation_id TEXT NOT NULL,
        owner_json TEXT NOT NULL CHECK(json_valid(owner_json)),
        rows_json TEXT NOT NULL CHECK(json_valid(rows_json)),
        applied_revision INTEGER NOT NULL,
        used_at INTEGER,
        created_at INTEGER NOT NULL
      )`);
    }).immediate();
    installBranchDeleteGuards(this._db, {
      sessionTable: "chat_chats",
      messageTable: "chat_chat_messages",
      parentSessionColumn: "forked_from_chat_id",
      parentMessageColumn: "forked_from_message_id",
    });

    createFtsTableAndTriggers(this._db, {
      ftsTable: "chat_folders_fts",
      contentTable: "chat_folders",
      columns: ["name"],
      triggerPrefix: "chat_folders_fts",
    });
    createFtsTableAndTriggers(this._db, {
      ftsTable: "chat_chats_fts",
      contentTable: "chat_chats",
      columns: ["title"],
      triggerPrefix: "chat_chats_fts",
    });
    // v2.17.0 T060 (DF-137): message contents are searchable too. The
    // triggers update the index inside the same transaction as every insert,
    // edit, compaction replace and delete (cascades included), so a committed
    // write and its index entry cannot disagree.
    const hadMessageIndex =
      this._db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'chat_messages_fts'")
        .get() !== undefined;
    createFtsTableAndTriggers(this._db, {
      ftsTable: "chat_messages_fts",
      contentTable: "chat_chat_messages",
      columns: ["content"],
      triggerPrefix: "chat_messages_fts",
    });
    this._ensureMessageIndex(!hadMessageIndex);

    const version = userVersion(this._db);
    if (version > SCHEMA_VERSION) {
      const filePath = databaseFilePath(this._db);
      throw new NewerSchemaError(
        `Database ${filePath ?? "(memory)"} was written by a newer version (user_version ${version}, this build expects ${SCHEMA_VERSION}). Refusing to open rather than downgrading.`,
      );
    }
    if (version < SCHEMA_VERSION) {
      try {
        this._db.exec("INSERT INTO chat_folders_fts(chat_folders_fts) VALUES('rebuild')");
        this._db.exec("INSERT INTO chat_chats_fts(chat_chats_fts) VALUES('rebuild')");
      } catch {
        // First-create path: tables are empty so rebuild may noop.
      }
      this._db.pragma(`user_version = ${SCHEMA_VERSION}`);
      clearMigrationPending(filePath);
    }
  }

  // ---- Folders ------------------------------------------------------------

  createFolder(input: CreateFolderInput): Folder {
    const name = input.name.trim();
    if (!name) throw new Error("folder name is required");
    if (input.parentId !== null) {
      const parent = this._getFolderRow(input.parentId);
      if (!parent) throw new Error(`parent folder not found: ${input.parentId}`);
    }
    const id = randomUUID();
    const now = Date.now();
    this._db
      .prepare(
        `INSERT INTO chat_folders
           (id, parent_id, name, color, icon, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.parentId, name, input.color ?? null, input.icon ?? null, now, now);
    return {
      id,
      parentId: input.parentId,
      name,
      color: input.color ?? null,
      icon: input.icon ?? null,
      createdAt: now,
      updatedAt: now,
    };
  }

  setFolderColor(id: string, color: string | null): Folder {
    if (color !== null && (typeof color !== "string" || !/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(color))) {
      throw new Error("folder color must be a three- or six-digit hex color or null");
    }
    const existing = this._getFolderRow(id);
    if (!existing) throw new Error(`folder not found: ${id}`);
    const now = Date.now();
    this._db
      .prepare(`UPDATE chat_folders SET color = ?, updated_at = ? WHERE id = ?`)
      .run(color, now, id);
    return { ...rowToFolder(existing), color, updatedAt: now };
  }

  renameFolder(id: string, name: string): Folder {
    const trimmed = name.trim();
    if (!trimmed) throw new Error("folder name is required");
    const existing = this._getFolderRow(id);
    if (!existing) throw new Error(`folder not found: ${id}`);
    const now = Date.now();
    this._db
      .prepare(`UPDATE chat_folders SET name = ?, updated_at = ? WHERE id = ?`)
      .run(trimmed, now, id);
    return { ...rowToFolder(existing), name: trimmed, updatedAt: now };
  }

  /**
   * Move a folder under a new parent. `newParentId === null` re-parents to
   * the root. Refuses to make a folder a descendant of itself.
   */
  moveFolder(id: string, newParentId: string | null): Folder {
    const existing = this._getFolderRow(id);
    if (!existing) throw new Error(`folder not found: ${id}`);
    if (newParentId === id) throw new Error("cannot move folder into itself");
    if (newParentId !== null) {
      const newParent = this._getFolderRow(newParentId);
      if (!newParent) throw new Error(`new parent folder not found: ${newParentId}`);
      if (this._isAncestor(id, newParentId)) {
        throw new Error("cannot move folder into its own descendant");
      }
    }
    const now = Date.now();
    this._db
      .prepare(`UPDATE chat_folders SET parent_id = ?, updated_at = ? WHERE id = ?`)
      .run(newParentId, now, id);
    return { ...rowToFolder(existing), parentId: newParentId, updatedAt: now };
  }

  /** Delete a folder and (via FK cascade) all descendant folders + chats. */
  deleteFolder(id: string): void {
    const existing = this._getFolderRow(id);
    if (!existing) return;
    this._db.prepare(`DELETE FROM chat_folders WHERE id = ?`).run(id);
  }

  getFolder(id: string): Folder | null {
    const row = this._getFolderRow(id);
    return row ? rowToFolder(row) : null;
  }

  // ---- Chats --------------------------------------------------------------

  createChat(input: CreateChatInput): Chat {
    const title = input.title.trim();
    if (!title) throw new Error("chat title is required");
    if (!input.modelId.trim()) throw new Error("chat modelId is required");
    if (input.folderId !== null) {
      const folder = this._getFolderRow(input.folderId);
      if (!folder) throw new Error(`folder not found: ${input.folderId}`);
    }
    const id = randomUUID();
    const now = Date.now();
    const contextScopeId =
      input.contextScopeId === undefined ? input.folderId : input.contextScopeId;
    this._db
      .prepare(
        `INSERT INTO chat_chats
           (id, folder_id, title, model_id, context_scope_id, created_at, updated_at, message_count, continuation_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(id, input.folderId, title, input.modelId, contextScopeId, now, now, randomUUID());
    return {
      id,
      folderId: input.folderId,
      title,
      modelId: input.modelId,
      contextScopeId,
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      forkedFromChatId: null,
      forkedFromMessageId: null,
      activeLeafChatId: id,
      parentUnresolved: false,
    };
  }

  /**
   * Branch `chatId` at `messageId`. The new chat keeps the prefix through
   * that message and becomes the family's active leaf.
   */
  forkFromMessage(chatId: string, messageId: string): Chat {
    return this._storage(() => this._db.transaction(() => this._forkFromMessage(chatId, messageId)).immediate());
  }

  private _forkFromMessage(chatId: string, messageId: string): Chat {
    const source = this.getChat(chatId);
    if (!source) throw new Error(`chat not found: ${chatId}`);
    const messages = this.listMessages(chatId, 10_000);
    const splitAt = messages.findIndex((message) => message.id === messageId);
    if (splitAt < 0) throw new Error(`message not found: ${messageId}`);
    const parentOf = (id: string): string | null => {
      const row = this._getChatRow(id);
      return row?.forked_from_chat_id ?? null;
    };
    assertCanBranch(chatId, parentOf);
    const rootId = describeChain(chatId, parentOf).rootId;
    const id = randomUUID();
    const now = Date.now();
    const title = `${source.title} (branch)`;
    const prefix = messages.slice(0, splitAt + 1);
    const tx = this._db.transaction(() => {
      this._db
        .prepare(
          `INSERT INTO chat_chats (
             id, folder_id, title, model_id, context_scope_id, created_at, updated_at, message_count,
             forked_from_chat_id, forked_from_message_id, continuation_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          source.folderId,
          title,
          source.modelId,
          source.contextScopeId,
          now,
          now,
          0,
          chatId,
          messageId,
          randomUUID(),
        );
      for (const message of prefix) {
        this._appendMessage({ ...message, id: randomUUID(), chatId: id });
      }
      const root = this._getChatRow(rootId);
      if (!root || !Number.isSafeInteger(root.family_revision) || root.family_revision === Number.MAX_SAFE_INTEGER) throw new Error("Transcript family revision is exhausted or invalid.");
      this._db
        .prepare("UPDATE chat_chats SET active_leaf_chat_id = ?, updated_at = ?, family_revision = family_revision + 1 WHERE id = ?")
        .run(id, now, rootId);
    });
    tx();
    const created = this.getChat(id);
    if (!created) throw new Error("branch was not persisted");
    return created;
  }

  setActiveLeaf(chatId: string, leafChatId: string): void {
    this._storage(() => this._db.transaction(() => this._setActiveLeaf(chatId, leafChatId)).immediate());
  }

  private _setActiveLeaf(chatId: string, leafChatId: string): void {
    const parentOf = (id: string): string | null => this._getChatRow(id)?.forked_from_chat_id ?? null;
    const rootId = describeChain(chatId, parentOf).rootId;
    const leafRoot = describeChain(leafChatId, parentOf).rootId;
    if (leafRoot !== rootId) throw new Error("active leaf is not in this thread family");
    if (!this._getChatRow(leafChatId)) throw new Error("active leaf does not exist");
    const root = this._getChatRow(rootId);
    if (!root || !Number.isSafeInteger(root.family_revision) || root.family_revision === Number.MAX_SAFE_INTEGER) throw new Error("Transcript family revision is exhausted or invalid.");
    this._db.prepare("UPDATE chat_chats SET active_leaf_chat_id = ?, family_revision = family_revision + 1 WHERE id = ? AND COALESCE(active_leaf_chat_id,id) != ?").run(leafChatId, rootId, leafChatId);
  }

  renameChat(id: string, title: string): Chat {
    const trimmed = title.trim();
    if (!trimmed) throw new Error("chat title is required");
    const existing = this._getChatRow(id);
    if (!existing) throw new Error(`chat not found: ${id}`);
    const now = Date.now();
    this._db
      .prepare(`UPDATE chat_chats SET title = ?, updated_at = ? WHERE id = ?`)
      .run(trimmed, now, id);
    return { ...rowToChat(existing), title: trimmed, updatedAt: now };
  }

  /**
   * Move a chat into a new folder. When `retagScope` is `true` (the default)
   * the chat's `contextScopeId` is updated to match the new folder; pass
   * `false` to preserve the existing scope (useful when scope tagging is
   * applied externally, e.g. by the MemoryHub adapter in 4.2).
   */
  moveChat(
    id: string,
    newFolderId: string | null,
    options: { retagScope?: boolean } = {},
  ): Chat {
    const existing = this._getChatRow(id);
    if (!existing) throw new Error(`chat not found: ${id}`);
    if (newFolderId !== null) {
      const folder = this._getFolderRow(newFolderId);
      if (!folder) throw new Error(`folder not found: ${newFolderId}`);
    }
    const retagScope = options.retagScope ?? true;
    const newScope = retagScope ? newFolderId : existing.context_scope_id;
    const now = Date.now();
    this._db
      .prepare(
        `UPDATE chat_chats
           SET folder_id = ?, context_scope_id = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(newFolderId, newScope, now, id);
    return {
      ...rowToChat(existing),
      folderId: newFolderId,
      contextScopeId: newScope,
      updatedAt: now,
    };
  }

  deleteChat(id: string): void {
    this._db.prepare(`DELETE FROM chat_chats WHERE id = ?`).run(id);
  }

  archiveChat(id: string, archivedAt = Date.now()): Chat {
    const tx = this._db.transaction(() => {
      const existing = this._getChatRow(id);
      if (!existing) throw new Error(`chat not found: ${id}`);
      if (existing.archived_at != null) return rowToChat(existing);
      this._db
        .prepare(
          `UPDATE chat_chats
              SET archived_folder_id = folder_id, folder_id = NULL, archived_at = ?, updated_at = ?
            WHERE id = ?`,
        )
        .run(archivedAt, archivedAt, id);
      return rowToChat({
        ...existing,
        folder_id: null,
        archived_folder_id: existing.folder_id,
        archived_at: archivedAt,
        updated_at: archivedAt,
      });
    });
    return tx();
  }

  restoreChat(id: string): { chat: Chat; parentFallback: boolean } {
    const tx = this._db.transaction(() => {
      const existing = this._db
        .prepare<[string], ChatRow>(`SELECT * FROM chat_chats WHERE id = ?`)
        .get(id);
      if (!existing || existing.archived_at == null) throw new Error(`archived chat not found: ${id}`);
      const archivedFolderId = existing.archived_folder_id ?? existing.folder_id;
      const parentFallback =
        archivedFolderId !== null && this._getFolderRow(archivedFolderId) === undefined;
      const folderId = parentFallback ? null : archivedFolderId;
      const now = Date.now();
      this._db
        .prepare(
          `UPDATE chat_chats
              SET folder_id = ?, archived_folder_id = NULL, archived_at = NULL, updated_at = ?
            WHERE id = ?`,
        )
        .run(folderId, now, id);
      return {
        chat: rowToChat({
          ...existing,
          folder_id: folderId,
          archived_folder_id: null,
          archived_at: null,
          updated_at: now,
        }),
        parentFallback,
      };
    });
    return tx();
  }

  listArchivedChats(): readonly import("./ChatExplorerStore.types.js").ArchivedChat[] {
    return this._db
      .prepare<unknown[], ChatRow>(
        `SELECT * FROM chat_chats WHERE archived_at IS NOT NULL ORDER BY archived_at DESC, title ASC`,
      )
      .all()
      .map(rowToChat)
      .filter((chat): chat is import("./ChatExplorerStore.types.js").ArchivedChat => chat.archivedAt != null);
  }

  getChat(id: string): Chat | null {
    const row = this._getChatRow(id);
    if (!row || row.archived_at != null) return null;
    return this._annotateChat(rowToChat(row));
  }

  bumpMessageCount(id: string, delta = 1): void {
    if (!Number.isFinite(delta)) throw new Error("delta must be finite");
    const now = Date.now();
    this._db
      .prepare(
        `UPDATE chat_chats
           SET message_count = MAX(0, message_count + ?), updated_at = ?
         WHERE id = ?`,
      )
      .run(delta, now, id);
  }

  // ---- Tree + search ------------------------------------------------------

  /**
   * Return the full nested tree. The synthetic root node has `folder = null`
   * and contains every top-level folder plus any chats whose `folderId` is
   * `null`.
   */
  listTree(): FolderTreeNode {
    const folders = this._db
      .prepare<unknown[], FolderRow>(`SELECT * FROM chat_folders ORDER BY name ASC`)
      .all();
    const chats = this._db
      .prepare<unknown[], ChatRow>(`SELECT * FROM chat_chats WHERE archived_at IS NULL ORDER BY created_at DESC, title ASC`)
      .all();
    const byParent = new Map<string | null, Folder[]>();
    for (const row of folders) {
      const parent = row.parent_id;
      const bucket = byParent.get(parent) ?? [];
      bucket.push(rowToFolder(row));
      byParent.set(parent, bucket);
    }
    const chatIds = new Set(chats.map((row) => row.id));
    const chatsByFolder = new Map<string | null, Chat[]>();
    for (const row of chats) {
      let chat = rowToChat(row);
      const parentMissing = Boolean(chat.forkedFromChatId && !chatIds.has(chat.forkedFromChatId));
      if (parentMissing) {
        chat = { ...chat, parentUnresolved: true, folderId: null };
      }
      const folderId = parentMissing ? null : row.folder_id;
      const bucket = chatsByFolder.get(folderId) ?? [];
      bucket.push(chat);
      chatsByFolder.set(folderId, bucket);
    }
    const buildNode = (folder: Folder | null): FolderTreeNode => {
      const parentKey = folder?.id ?? null;
      const childFolders = (byParent.get(parentKey) ?? []).map((child) => buildNode(child));
      return {
        folder,
        children: childFolders,
        chats: chatsByFolder.get(parentKey) ?? [],
      };
    };
    return buildNode(null);
  }

  /**
   * v2.17.0 T060: build the message index when it is new, and rebuild it when
   * its document count no longer matches the message table (an index left
   * behind by an interrupted write), so a search never answers from a stale
   * index.
   */
  private _ensureMessageIndex(created: boolean): void {
    const count = (sql: string): number =>
      (this._db.prepare<[], { n: number }>(sql).get()?.n ?? 0);
    const stale =
      created ||
      count("SELECT count(*) AS n FROM chat_messages_fts_docsize") !==
        count("SELECT count(*) AS n FROM chat_chat_messages");
    if (stale) this._db.exec("INSERT INTO chat_messages_fts(chat_messages_fts) VALUES('rebuild')");
  }

  /**
   * Search folder names, chat titles and message contents with FTS5.
   *
   * Folders, then chats, are ordered by name and capped at `limit` together;
   * message hits are ranked by relevance and capped at `limit` separately so a
   * phrase found only in a transcript is never crowded out by title hits.
   * Chat and message hits name the continuation they belong to (its parent
   * chat and title when it is a branch). With a scope, rows outside that
   * folder subtree are filtered before ranking. Archived chats are skipped.
   * Empty / whitespace queries return an empty list rather than every row.
   */
  search(
    query: string,
    limit = 25,
    scope?: ChatExplorerSearchScope,
  ): readonly ChatExplorerSearchHit[] {
    const sanitized = sanitizeFtsQuery(query);
    if (!sanitized) return [];
    const scoped = scope !== undefined;
    const inScope = (column: string): string =>
      scoped ? `AND ${column} IN (SELECT id FROM scope)` : "";
    const withScope = scoped
      ? `WITH RECURSIVE scope(id) AS (
           SELECT id FROM chat_folders WHERE id = @folderId
           UNION ALL
           SELECT chat_folders.id FROM chat_folders JOIN scope ON chat_folders.parent_id = scope.id
         ) `
      : "";
    const params = { q: sanitized, limit, folderId: scope?.folderId ?? null };
    const folderRows = this._db
      .prepare<
        typeof params,
        { id: string; name: string; parent_id: string | null }
      >(
        `${withScope}SELECT chat_folders.id, chat_folders.name, chat_folders.parent_id
           FROM chat_folders_fts
           JOIN chat_folders ON chat_folders.rowid = chat_folders_fts.rowid
          WHERE chat_folders_fts MATCH @q ${inScope("chat_folders.id")}
          ORDER BY chat_folders.name ASC
          LIMIT @limit`,
      )
      .all(params);
    type ChatHitRow = {
      id: string;
      title: string;
      folder_id: string | null;
      forked_from_chat_id: string | null;
      parent_title: string | null;
    };
    const chatRows = this._db
      .prepare<typeof params, ChatHitRow>(
        `${withScope}SELECT c.id, c.title, c.folder_id, c.forked_from_chat_id, p.title AS parent_title
           FROM chat_chats_fts
           JOIN chat_chats c ON c.rowid = chat_chats_fts.rowid
           LEFT JOIN chat_chats p ON p.id = c.forked_from_chat_id
          WHERE chat_chats_fts MATCH @q AND c.archived_at IS NULL ${inScope("c.folder_id")}
          ORDER BY c.title ASC
          LIMIT @limit`,
      )
      .all(params);
    const messageRows = this._db
      .prepare<
        typeof params,
        ChatHitRow & { message_id: string; role: string; snippet: string }
      >(
        `${withScope}SELECT c.id, c.title, c.folder_id, c.forked_from_chat_id, p.title AS parent_title,
                m.id AS message_id, m.role,
                snippet(chat_messages_fts, 0, '', '', '...', 16) AS snippet
           FROM chat_messages_fts
           JOIN chat_chat_messages m ON m.rowid = chat_messages_fts.rowid
           JOIN chat_chats c ON c.id = m.chat_id
           LEFT JOIN chat_chats p ON p.id = c.forked_from_chat_id
          WHERE chat_messages_fts MATCH @q AND c.archived_at IS NULL ${inScope("c.folder_id")}
          ORDER BY bm25(chat_messages_fts) ASC, m.created_at DESC, m.rowid DESC
          LIMIT @limit`,
      )
      .all(params);
    const titleHits: ChatExplorerSearchHit[] = [];
    for (const row of folderRows) {
      titleHits.push({
        kind: "folder",
        id: row.id,
        name: row.name,
        parentId: row.parent_id,
      });
    }
    const branch = (row: ChatHitRow): { forkedFromChatId: string | null; parentTitle: string | null } => ({
      forkedFromChatId: row.forked_from_chat_id ?? null,
      parentTitle: row.forked_from_chat_id ? (row.parent_title ?? null) : null,
    });
    for (const row of chatRows) {
      titleHits.push({
        kind: "chat",
        id: row.id,
        name: row.title,
        parentId: row.folder_id,
        ...branch(row),
      });
    }
    const messageHits: ChatExplorerSearchHit[] = messageRows.map((row) => ({
      kind: "message",
      id: row.id,
      name: row.title,
      parentId: row.folder_id,
      ...branch(row),
      messageId: row.message_id,
      role: row.role === "assistant" ? "assistant" : "user",
      snippet: row.snippet,
    }));
    return [...titleHits.slice(0, limit), ...messageHits];
  }

  /**
   * Walk the folder chain upwards. Returns the chain ordered root-first so
   * callers can render a breadcrumb without re-reversing. Returns an empty
   * array when `folderId` is `null` (root chat).
   */
  ancestors(folderId: string | null): readonly Folder[] {
    const chain: Folder[] = [];
    let cursor: string | null = folderId;
    const seen = new Set<string>();
    while (cursor !== null) {
      if (seen.has(cursor)) break; // defensive
      seen.add(cursor);
      const row = this._getFolderRow(cursor);
      if (!row) break;
      chain.push(rowToFolder(row));
      cursor = row.parent_id;
    }
    return chain.reverse();
  }

  /** Add a column when absent. Idempotent; safe on every construction. */
  private _addColumnIfMissing(table: string, column: string, definition: string): void {
    const columns = this._db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name: string;
    }>;
    if (columns.some((c) => c.name === column)) return;
    this._db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  // ---- Messages (v2.2.0 Phase 5) -----------------------------------------

  private _storage<T>(operation: () => T): T {
    try { return operation(); }
    catch (cause) {
      if (!this._db.open) throw new TranscriptStorageError(cause);
      if (cause instanceof TranscriptStorageError || cause instanceof TranscriptConflictError || cause instanceof BranchCycleError || cause instanceof BranchDepthError || cause instanceof z.ZodError || cause instanceof TypeError) throw cause;
      throw new TranscriptStorageError(cause);
    }
  }

  private _transcriptOwner(chatId: string): TranscriptOwner {
    const row = this._getChatRow(chatId);
    if (!row) throw new Error("Transcript continuation does not exist. Reload the chat.");
    const parentOf = (id: string): string | null => {
      const chat = this._getChatRow(id);
      if (!chat) throw new Error("Transcript parent is unresolved. Reload the thread family.");
      return chat.forked_from_chat_id ?? null;
    };
    const rootId = describeChain(chatId, parentOf).rootId;
    const root = this._getChatRow(rootId);
    if (!root) throw new Error("Transcript root is unresolved.");
    const leafId = root.active_leaf_chat_id ?? rootId;
    if (describeChain(leafId, parentOf).rootId !== rootId) throw new Error("Transcript active continuation belongs to another family.");
    if (row.forked_from_chat_id) {
      const split = this._db.prepare<[string], { chat_id: string }>("SELECT chat_id FROM chat_chat_messages WHERE id = ?").get(row.forked_from_message_id ?? "");
      if (split?.chat_id !== row.forked_from_chat_id) throw new Error("Transcript branch point does not belong to its parent.");
    } else if (row.forked_from_message_id) throw new Error("Transcript branch point has no parent.");
    return TranscriptOwnerSchema.parse({ rootChatId: rootId, chatId, parentChatId: row.forked_from_chat_id ?? null,
      parentMessageId: row.forked_from_message_id ?? null, continuationId: row.continuation_id,
      activeLeafChatId: leafId, familyRevision: root.family_revision, revision: row.transcript_revision });
  }

  private _transcriptRows(chatId: string): MessageRow[] {
    return SnapshotRowsSchema.parse(this._db.prepare("SELECT * FROM chat_chat_messages WHERE chat_id = ? ORDER BY created_at ASC,rowid ASC").all(chatId));
  }

  private _readTranscript(chatId: string): DurableTranscript {
    const messages = this._transcriptRows(chatId).map(rowToMessage);
    parseTranscriptNativeHistory(messages.flatMap(message => message.nativeHistory ?? []));
    const owner = this._transcriptOwner(chatId);
    const row = this._db.prepare("SELECT id,owner_json FROM chat_transcript_snapshots WHERE chat_id = ? AND continuation_id = ? AND applied_revision = ? AND used_at IS NULL ORDER BY created_at DESC,rowid DESC LIMIT 1").get(chatId, owner.continuationId, owner.revision);
    const snapshot = z.object({ id: z.string().min(1), owner_json: z.string() }).strict().optional().parse(row);
    const eligible = snapshot && sameTranscriptOwner({ ...TranscriptOwnerSchema.parse(JSON.parse(snapshot.owner_json)), revision: owner.revision }, owner);
    return { owner, messages, ...(eligible ? { undoSnapshotId: snapshot.id } : {}) };
  }

  readTranscript(chatId: string): DurableTranscript {
    return this._storage(() => this._db.transaction(() => this._readTranscript(chatId))());
  }

  private _entries(chatId: string, inputs: readonly AppendMessageInput[]): AppendMessageInput[] {
    // Retain the declared element type across Array.isArray's mutable any[] narrowing.
    const candidates: readonly AppendMessageInput[] = inputs;
    if (!Array.isArray(inputs) || inputs.length > 100_000) throw new TypeError("Transcript messages must be a bounded array.");
    const ids = new Set<string>();
    const entries = candidates.map(input => {
      if (!input || input.chatId !== chatId || (input.role !== "user" && input.role !== "assistant") || typeof input.content !== "string") throw new TypeError("Transcript message ownership or shape is invalid.");
      const id = input.id ?? randomUUID(), createdAt = input.createdAt ?? Date.now();
      if (typeof id !== "string" || !id || /[\u0000-\u001f]/.test(id) || ids.has(id) || !Number.isSafeInteger(createdAt) || createdAt < 0) throw new TypeError("Transcript message id or timestamp is invalid.");
      ids.add(id);
      for (const counter of [input.inputTokens, input.reasoningTokens, input.outputTokens]) {
        if (counter !== undefined && counter !== null && (!Number.isSafeInteger(counter) || counter < 0)) throw new TypeError("Transcript token counters must be nonnegative safe integers or null.");
      }
      if (input.reasoningText !== undefined && input.reasoningText !== null && typeof input.reasoningText !== "string") throw new TypeError("Transcript reasoning text is invalid.");
      if (input.tokensEstimated !== undefined && typeof input.tokensEstimated !== "boolean") throw new TypeError("Transcript token provenance is invalid.");
      if (input.turnState !== undefined && !parseTurnStreamState(JSON.stringify(input.turnState))) throw new TypeError("Transcript turn ownership is invalid.");
      if (input.requestUsage !== undefined) z.json().parse(input.requestUsage);
      if (input.messageUsage !== undefined) z.json().parse(input.messageUsage);
      const attachments = input.attachments === undefined ? undefined : z.array(z.string()).parse(input.attachments);
      const nativeHistory = input.nativeHistory === undefined ? undefined : parseTranscriptNativeHistory(input.nativeHistory);
      const foreign = this._db.prepare<[string], { chat_id: string }>("SELECT chat_id FROM chat_chat_messages WHERE id = ?").get(id);
      if (foreign && foreign.chat_id !== chatId) throw new TypeError("Transcript message id belongs to another continuation.");
      return { ...input, id, createdAt, ...(attachments ? { attachments } : {}), ...(nativeHistory ? { nativeHistory } : {}) };
    });
    parseTranscriptNativeHistory(entries.flatMap(entry => entry.nativeHistory ?? []));
    return entries;
  }

  private _advanceTranscript(owner: TranscriptOwner): void {
    if (owner.revision >= Number.MAX_SAFE_INTEGER) throw new Error("Transcript revision is exhausted.");
    this._db.prepare("UPDATE chat_chats SET transcript_revision = ?, updated_at = ? WHERE id = ?").run(owner.revision + 1, Date.now(), owner.chatId);
  }

  private _replaceTranscriptRows(chatId: string, entries: readonly AppendMessageInput[]): void {
    const anchors = this._db.prepare("SELECT message.* FROM chat_chat_messages AS message WHERE message.chat_id = ? AND EXISTS (SELECT 1 FROM chat_chats AS child WHERE child.forked_from_message_id = message.id)").all(chatId);
    const retained = SnapshotRowsSchema.parse(anchors).map(rowToMessage);
    for (const anchor of retained) {
      const entry = entries.find(message => message.id === anchor.id);
      if (!entry || entry.role !== anchor.role || entry.content !== anchor.content || entry.createdAt !== anchor.createdAt ||
        JSON.stringify(entry.attachments ?? []) !== JSON.stringify(anchor.attachments) ||
        JSON.stringify(entry.nativeHistory ?? []) !== JSON.stringify(anchor.nativeHistory ?? []) ||
        (entry.inputTokens ?? null) !== (anchor.inputTokens ?? null) || (entry.outputTokens ?? null) !== (anchor.outputTokens ?? null) ||
        (entry.reasoningTokens ?? null) !== (anchor.reasoningTokens ?? null) || (entry.reasoningText ?? null) !== (anchor.reasoningText ?? null) ||
        Boolean(entry.tokensEstimated) !== Boolean(anchor.tokensEstimated) || JSON.stringify(entry.requestUsage) !== JSON.stringify(anchor.requestUsage) ||
        JSON.stringify(entry.messageUsage) !== JSON.stringify(anchor.messageUsage) || JSON.stringify(entry.turnState) !== JSON.stringify(anchor.turnState)) throw new TypeError("Replacement must preserve each existing branch-point message unchanged.");
    }
    const ids = retained.map(message => message.id);
    this._db.prepare("DELETE FROM chat_chat_messages WHERE chat_id = ? AND id NOT IN (SELECT value FROM json_each(?))").run(chatId, JSON.stringify(ids));
    this._db.prepare("UPDATE chat_chats SET message_count = ? WHERE id = ?").run(retained.length, chatId);
    const retainedIds = new Set(ids);
    for (const entry of entries) if (!entry.id || !retainedIds.has(entry.id)) this._appendMessage(entry);
  }

  appendTranscript(expected: TranscriptOwner, inputs: readonly AppendMessageInput[]): TranscriptMutationResult {
    const owner = TranscriptOwnerSchema.parse(expected);
    return this._storage(() => this._db.transaction((): TranscriptMutationResult => {
      const current = this._readTranscript(owner.chatId);
      if (!sameTranscriptOwner(owner, current.owner)) return { state: "conflict", transcript: current };
      const entries = this._entries(owner.chatId, inputs);
      parseTranscriptNativeHistory([...current.messages, ...entries].flatMap(message => message.nativeHistory ?? []));
      if (entries.length) {
        for (const entry of entries) this._appendMessage(entry);
        this._advanceTranscript(owner);
      }
      return { state: "committed", transcript: this._readTranscript(owner.chatId) };
    }).immediate());
  }

  replaceTranscript(expected: TranscriptOwner, inputs: readonly AppendMessageInput[]): TranscriptMutationResult {
    const owner = TranscriptOwnerSchema.parse(expected);
    return this._storage(() => this._db.transaction((): TranscriptMutationResult => {
      const current = this._readTranscript(owner.chatId);
      if (!sameTranscriptOwner(owner, current.owner)) return { state: "conflict", transcript: current };
      const entries = this._entries(owner.chatId, inputs), snapshotId = randomUUID();
      this._db.prepare(`INSERT INTO chat_transcript_snapshots(id,chat_id,continuation_id,owner_json,rows_json,applied_revision,created_at)
        VALUES(?,?,?,?,?,?,?)`).run(snapshotId, owner.chatId, owner.continuationId, JSON.stringify(owner), JSON.stringify(this._transcriptRows(owner.chatId)), owner.revision + 1, Date.now());
      this._replaceTranscriptRows(owner.chatId, entries);
      this._advanceTranscript(owner);
      return { state: "committed", transcript: this._readTranscript(owner.chatId), snapshotId };
    }).immediate());
  }

  undoTranscript(expected: TranscriptOwner, snapshotId: string): TranscriptMutationResult {
    const owner = TranscriptOwnerSchema.parse(expected);
    return this._storage(() => this._db.transaction((): TranscriptMutationResult => {
      const current = this._readTranscript(owner.chatId);
      if (!sameTranscriptOwner(owner, current.owner)) return { state: "conflict", transcript: current };
      const snapshot = this._db.prepare("SELECT * FROM chat_transcript_snapshots WHERE id = ? AND chat_id = ? AND continuation_id = ?").get(snapshotId, owner.chatId, owner.continuationId);
      if (!snapshot || typeof snapshot !== "object" || !("rows_json" in snapshot) || typeof snapshot.rows_json !== "string" || !("owner_json" in snapshot) || typeof snapshot.owner_json !== "string") throw new TypeError("Transcript snapshot does not belong to this continuation.");
      const previousOwner = TranscriptOwnerSchema.parse(JSON.parse(snapshot.owner_json));
      if (!sameTranscriptOwner({ ...previousOwner, revision: owner.revision }, owner)) throw new TypeError("Transcript snapshot branch ownership changed.");
      if (!("applied_revision" in snapshot) || snapshot.applied_revision !== owner.revision || !("used_at" in snapshot) || snapshot.used_at !== null) return { state: "conflict", transcript: current };
      const rows = SnapshotRowsSchema.parse(JSON.parse(snapshot.rows_json));
      if (rows.some(row => row.chat_id !== owner.chatId)) throw new TypeError("Snapshot contains foreign transcript messages.");
      const entries = this._entries(owner.chatId, rows.map(rowToMessage));
      this._replaceTranscriptRows(owner.chatId, entries);
      this._advanceTranscript(owner);
      this._db.prepare("UPDATE chat_transcript_snapshots SET used_at = ? WHERE id = ?").run(Date.now(), snapshotId);
      return { state: "committed", transcript: this._readTranscript(owner.chatId) };
    }).immediate());
  }

  /** Append one message turn and bump the chat's counter in a single tx. */
  appendMessage(input: AppendMessageInput): ChatMessageRecord {
    if ((input.turnState !== undefined || input.nativeHistory !== undefined) && !input.expectedOwner) throw new TranscriptConflictError();
    if (input.expectedOwner) {
      if (!input.id) throw new TypeError("A revisioned message requires its stable message id.");
      const result = this.appendTranscript(input.expectedOwner, [input]);
      if (result.state === "conflict") throw new TranscriptConflictError();
      const message = result.transcript.messages.find(entry => entry.id === input.id);
      if (!message) throw new Error("Committed transcript message was not found.");
      return message;
    }
    return this._storage(() => this._db.transaction(() => {
      const owner = this._transcriptOwner(input.chatId);
      const entries = this._entries(input.chatId, [input]);
      const entry = entries[0];
      if (!entry) throw new TypeError("Transcript message is missing.");
      if (entry.nativeHistory?.length) parseTranscriptNativeHistory([...this._transcriptRows(input.chatId).map(rowToMessage), entry].flatMap(message => message.nativeHistory ?? []));
      const message = this._appendMessage(entry);
      this._advanceTranscript(owner);
      return message;
    }).immediate());
  }

  private _appendMessage(input: AppendMessageInput): ChatMessageRecord {
    const now = input.createdAt ?? Date.now();
    const id = input.id ?? `msg-${now}-${Math.random().toString(36).slice(2, 10)}`;
    const attachments =
      input.attachments && input.attachments.length > 0
        ? JSON.stringify(input.attachments)
        : null;
    const inputTokens = input.inputTokens ?? null;
    const reasoningTokens = input.reasoningTokens ?? null;
    const reasoningText = input.reasoningText
      ? redactSecrets(input.reasoningText).slice(0, 65_536)
      : null;
    const outputTokens = input.outputTokens ?? null;
    const tokensEstimated = input.tokensEstimated ? 1 : 0;
    const requestUsage = input.requestUsage ? JSON.stringify(input.requestUsage) : null;
    const messageUsage = input.messageUsage ? JSON.stringify(input.messageUsage) : null;
    const turnState = input.turnState ? JSON.stringify(input.turnState) : null;
    const nativeHistory = input.nativeHistory ? JSON.stringify(input.nativeHistory) : null;
    // One transaction: a message that is stored but not counted (or the
    // reverse) would make the rail disagree with the conversation.
    const tx = this._db.transaction(() => {
      this._db
        .prepare(
          `INSERT INTO chat_chat_messages
             (id, chat_id, role, content, attachments, created_at,
              input_tokens, reasoning_tokens, reasoning_text, output_tokens, tokens_estimated,
              request_usage, message_usage, turn_state, native_history)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.chatId,
          input.role,
          input.content,
          attachments,
          now,
          inputTokens,
          reasoningTokens,
          reasoningText,
          outputTokens,
          tokensEstimated,
          requestUsage,
          messageUsage,
          turnState,
          nativeHistory,
        );
      this._db
        .prepare(
          `UPDATE chat_chats SET message_count = message_count + 1, updated_at = ?
           WHERE id = ?`,
        )
        .run(now, input.chatId);
    });
    tx();
    return {
      id,
      chatId: input.chatId,
      role: input.role,
      content: input.content,
      attachments: [...(input.attachments ?? [])],
      createdAt: now,
      inputTokens,
      reasoningTokens,
      reasoningText,
      outputTokens,
      tokensEstimated: tokensEstimated === 1,
      requestUsage: input.requestUsage,
      messageUsage: input.messageUsage,
      ...(input.turnState ? { turnState: input.turnState } : {}),
      ...(input.nativeHistory ? { nativeHistory: input.nativeHistory } : {}),
    };
  }

  listMessages(chatId: string, limit = 500): readonly ChatMessageRecord[] {
    const rows = this._db
      .prepare(
        `SELECT * FROM chat_chat_messages WHERE chat_id = ?
         ORDER BY created_at ASC, rowid ASC LIMIT ?`,
      )
      .all(chatId, limit) as MessageRow[];
    return rows.map(rowToMessage);
  }

  /** Per-chat persona (system prompt). Persisted; previously React-only state. */
  setPersona(chatId: string, persona: string | null): void {
    this._db
      .prepare(`UPDATE chat_chats SET persona = ?, updated_at = ? WHERE id = ?`)
      .run(persona && persona.trim() ? persona : null, Date.now(), chatId);
  }

  /**
   * Rename by the USER, which pins the title against auto-titling.
   * `renameChat` stays the machine path so a generated title never sets it.
   */
  renameChatByUser(id: string, title: string): Chat {
    const chat = this.renameChat(id, title);
    this._db.prepare(`UPDATE chat_chats SET user_renamed = 1 WHERE id = ?`).run(id);
    return { ...chat, userRenamed: true };
  }

  close(): void {
    this._db.close();
  }

  // ---- internal -----------------------------------------------------------

  private _getFolderRow(id: string): FolderRow | undefined {
    return this._db
      .prepare<[string], FolderRow>(`SELECT * FROM chat_folders WHERE id = ?`)
      .get(id);
  }

  private _annotateChat(chat: Chat): Chat {
    const parentMissing = Boolean(chat.forkedFromChatId && !this._getChatRow(chat.forkedFromChatId));
    let active = chat.activeLeafChatId ?? chat.id;
    if (!chat.forkedFromChatId && !chat.activeLeafChatId) active = chat.id;
    if (chat.forkedFromChatId || chat.activeLeafChatId) {
      try {
        const rootId = describeChain(
          chat.id,
          (id) => this._getChatRow(id)?.forked_from_chat_id ?? null,
        ).rootId;
        active = this._getChatRow(rootId)?.active_leaf_chat_id ?? rootId;
      } catch {
        active = chat.activeLeafChatId ?? chat.id;
      }
    }
    return {
      ...chat,
      parentUnresolved: parentMissing,
      activeLeafChatId: active,
    };
  }

  private _getChatRow(id: string): ChatRow | undefined {
    return this._db
      .prepare<[string], ChatRow>(`SELECT * FROM chat_chats WHERE id = ?`)
      .get(id);
  }

  /**
   * Returns true when `maybeDescendantId` lies in the sub-tree rooted at
   * `ancestorId`. Used to prevent move cycles.
   */
  private _isAncestor(ancestorId: string, maybeDescendantId: string): boolean {
    let cursor: string | null = maybeDescendantId;
    const seen = new Set<string>();
    while (cursor !== null) {
      if (seen.has(cursor)) return false;
      seen.add(cursor);
      const row = this._getFolderRow(cursor);
      if (!row) return false;
      if (row.parent_id === ancestorId) return true;
      cursor = row.parent_id;
    }
    return false;
  }
}
