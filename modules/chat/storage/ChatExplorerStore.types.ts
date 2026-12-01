/**
 * Shared types for the Local Chatbot Explorer storage layer (v1.0.0 Phase 4).
 *
 * Lives outside the SQLite-backed `ChatExplorerStore` so that the desktop
 * frontend can import the type surface without dragging the `better-sqlite3`
 * native module into the Vite bundle. The frontend talks to the store via
 * IPC (sidecar) but renders rows shaped by the types declared here.
 */

import type {
  MessageTokenUsageV1,
  RequestTokenUsageV1,
} from "../../../core/chat/tokenUsage.js";
import type { TurnStreamStateV1 } from "../../../core/chat/turnStreamState.js";
import type { TranscriptNativeMessage, TranscriptOwner } from "../../../core/chat/transcript.js";

/** Identifier used for the synthetic root folder (parentId === null). */
export const ROOT_FOLDER_ID = null;

export interface Folder {
  id: string;
  /** `null` for top-level (root-rooted) folders. */
  parentId: string | null;
  name: string;
  /** ISO timestamp (ms since epoch). */
  createdAt: number;
  updatedAt: number;
  color?: string | null;
  icon?: string | null;
}

export interface Chat {
  id: string;
  /** Folders are required: a chat with `folderId === null` lives at the root. */
  folderId: string | null;
  title: string;
  modelId: string;
  /**
   * Memory scope that retrieval is constrained to (see MemoryHub.retrieve).
   * Defaults to the parent `folderId`; the root scope is `null`.
   */
  contextScopeId: string | null;
  createdAt: number;
  updatedAt: number;
  /** Mirrored from ChatHistoryStore; updated by `bumpMessageCount`. */
  messageCount: number;
  /**
   * v2.2.0 Phase 5: per-chat system prompt. Previously unpersisted React
   * state, so it silently vanished on reload.
   */
  persona?: string | null;
  /**
   * v2.2.0 Phase 5: true once the USER renamed this chat by hand. Auto-titling
   * must never overwrite a title the user chose.
   */
  userRenamed?: boolean;
  /** Set only while the chat is archived; active listings exclude these rows. */
  archivedAt?: number | null;
  /** Former folder retained while archived, without keeping a cascading foreign key alive. */
  archivedFolderId?: string | null;
  /** Chat this one was branched from. Null on a root thread. */
  forkedFromChatId?: string | null;
  /** Message in the parent chat that this branch split from. */
  forkedFromMessageId?: string | null;
  /** Continuation currently open for this family. Stored on the root chat. */
  activeLeafChatId?: string | null;
  /** True when the parent id is set and that chat row is gone. */
  parentUnresolved?: boolean;
}

export interface ArchivedChat extends Chat {
  archivedAt: number;
}

/** v2.2.0 Phase 5: one persisted message turn. */
export interface ChatMessageRecord {
  id: string;
  chatId: string;
  role: "user" | "assistant";
  content: string;
  attachments: readonly string[];
  createdAt: number;
  /** v2.2.7 Phase 2 -- null when the backend did not report usage. Never invent 0. */
  inputTokens?: number | null;
  reasoningTokens?: number | null;
  reasoningText?: string | null;
  outputTokens?: number | null;
  tokensEstimated?: boolean;
  requestUsage?: RequestTokenUsageV1;
  messageUsage?: MessageTokenUsageV1;
  turnState?: TurnStreamStateV1;
  /** Complete validated native groups; never an orphaned partial tool batch. */
  nativeHistory?: readonly TranscriptNativeMessage[];
}

export interface AppendMessageInput {
  chatId: string;
  expectedOwner?: TranscriptOwner;
  role: "user" | "assistant";
  content: string;
  attachments?: readonly string[];
  /** Injected in tests for deterministic ordering. */
  id?: string;
  createdAt?: number;
  inputTokens?: number | null;
  reasoningTokens?: number | null;
  reasoningText?: string | null;
  outputTokens?: number | null;
  tokensEstimated?: boolean;
  requestUsage?: RequestTokenUsageV1;
  messageUsage?: MessageTokenUsageV1;
  turnState?: TurnStreamStateV1;
  nativeHistory?: readonly TranscriptNativeMessage[];
}

export interface DurableTranscript {
  readonly owner: TranscriptOwner;
  readonly messages: readonly ChatMessageRecord[];
  readonly undoSnapshotId?: string;
}

export type TranscriptMutationResult =
  | { readonly state: "committed"; readonly transcript: DurableTranscript; readonly snapshotId?: string }
  | { readonly state: "conflict"; readonly transcript: DurableTranscript };

/** Construction port reused by the session manager and later compaction UI. */
export interface DurableTranscriptPort {
  readTranscript(chatId: string): DurableTranscript;
  appendTranscript(owner: TranscriptOwner, messages: readonly AppendMessageInput[]): TranscriptMutationResult;
  replaceTranscript(owner: TranscriptOwner, messages: readonly AppendMessageInput[]): TranscriptMutationResult;
  undoTranscript(owner: TranscriptOwner, snapshotId: string): TranscriptMutationResult;
}

/** Tree node returned by `listTree()`; children are folders, with chats as a sibling list. */
export interface FolderTreeNode {
  folder: Folder | null;
  /** Folders nested directly under this node. */
  children: FolderTreeNode[];
  /** Chats that live directly inside this folder. */
  chats: Chat[];
}

export interface ChatExplorerSearchHit {
  /** v2.17.0 T060: "message" is a hit inside a chat's transcript. */
  kind: "folder" | "chat" | "message";
  /** The folder id, or the chat (continuation) id for chat and message hits. */
  id: string;
  /** The folder name, or the chat title. */
  name: string;
  /** For chats and messages: the chat's `folderId`; for folders: their `parentId`. */
  parentId: string | null;
  /** Chat and message hits: the parent chat when this continuation is a branch. */
  forkedFromChatId?: string | null;
  /** Chat and message hits: that parent's title, for the branch label. */
  parentTitle?: string | null;
  /** Message hits: the matching message. */
  messageId?: string;
  role?: "user" | "assistant";
  /** Message hits: the matched text with a little context. */
  snippet?: string;
}

/** v2.17.0 T060: limit a search to one folder and its subfolders. */
export interface ChatExplorerSearchScope {
  folderId: string;
}

export interface CreateFolderInput {
  parentId: string | null;
  name: string;
  color?: string | null;
  icon?: string | null;
}

export interface CreateChatInput {
  folderId: string | null;
  title: string;
  modelId: string;
  /**
   * Optional scope override. When omitted, the store derives the scope from
   * the parent folder (root chats get `null`).
   */
  contextScopeId?: string | null;
}
