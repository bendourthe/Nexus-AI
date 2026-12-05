import { mkdirSync } from "node:fs";
import * as path from "node:path";

import { redactSecrets } from "../../../../core/observability/redactSecrets.js";
import { nexusHome } from "../../../../core/storage/paths.js";
import { EpisodicMemory } from "../../../../modules/coding/storage/EpisodicMemory.js";
import { MemorySubsystem } from "../../../../modules/coding/storage/MemorySubsystem.js";
import type { Embedder } from "../../../../core/memory/LocalEmbedder.js";
import { RrfFuser } from "../../../../core/memory/RrfFuser.js";
import { settingsRuntime } from "../runtime/settingsRuntime.js";
import { MemoryRetrieveResponse } from "../../../../core/memory/search.js";
import { normalizeMemoryScopeId, visibleMemoryScopes } from "../../../../core/memory/scope.js";
import { chatExplorerRuntime } from "./explorerRuntime.js";

export interface ChatMemoryRecordInput {
  readonly id: string;
  readonly content: string;
  readonly source?: string;
  readonly scopeId?: string | null;
  readonly sourceSessionId?: string;
}

export interface ChatMemorySearchInput {
  readonly query: string;
  readonly limit?: number;
  readonly scopeId?: string | null;
}

export interface ChatMemoryHit {
  readonly id: string;
  readonly content: string;
  readonly source?: string;
  readonly capturedAt: string;
  readonly scopeId?: string | null;
}

export interface ChatMemoryOps {
  record(input: ChatMemoryRecordInput): Promise<{ ok: true }>;
  search(input: ChatMemorySearchInput): Promise<{ hits: readonly ChatMemoryHit[] }>;
  retrieve?(input: ChatMemorySearchInput): Promise<{ hits: readonly MemoryHubSearchHit[] }>;
}

export interface MemoryHubSearchHit extends ChatMemoryHit {
  readonly layer: "semantic" | "episodic";
  readonly score: number;
  readonly origin: {
    readonly source: string;
    readonly confidence: number | null;
    readonly sourceSessionId: string | null;
    readonly sourceMessageId: string | null;
  };
}

const MEMORY_DB_FILENAME = "memory.db";
let runtime: ChatMemoryRuntime | null = null;

export function resolveChatMemoryDbPath(homeDirFn?: () => string): string {
  return path.join(nexusHome(homeDirFn), MEMORY_DB_FILENAME);
}

export class ChatMemoryRuntime implements ChatMemoryOps {
  private readonly store: EpisodicMemory;
  private readonly subsystem: MemorySubsystem;

  constructor(dbPath = resolveChatMemoryDbPath(), private readonly scopes: {
    ancestors?: (scopeId: string | null) => readonly (string | null)[];
    chatScope?: (chatId: string) => string | null;
  } = {}, searchOptions: { embedder?: Embedder; minCorpus?: number } = {}) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.subsystem = new MemorySubsystem({ dbPath, embeddingModel: null, localEmbedder: searchOptions.embedder, hybridMinCorpus: searchOptions.minCorpus });
    if (!this.subsystem.isReady || !this.subsystem.episodicMemory) throw new Error(this.subsystem.failureReason ?? "Persistent memory storage is unavailable.");
    this.store = this.subsystem.episodicMemory;
    this.store.migrateLegacyChatScopes();
  }

  async record(input: ChatMemoryRecordInput): Promise<{ ok: true }> {
    const timestamp = Date.now();
    const requestedScope = normalizeMemoryScopeId(input.scopeId);
    const scopeId = input.sourceSessionId && this.scopes.chatScope ? normalizeMemoryScopeId(this.scopes.chatScope(input.sourceSessionId)) : requestedScope;
    if (input.scopeId !== undefined && scopeId !== requestedScope) throw new Error("Chat memory scope changed; reload the chat before recording.");
    await this.store.record({
      sessionId: input.sourceSessionId ?? "chat-global",
      action: input.source ?? "chat-turn",
      context: redactSecrets(input.content),
      outcome: null,
      timestamp,
      provenance: {
        source: "llm_extracted",
        sourceSessionId: input.sourceSessionId ?? null,
        sourceMessageId: input.id,
        timestamp,
        confidence: 0.5,
      },
      tags: ["chat"],
      scopeId,
    });
    return { ok: true };
  }

  async search(input: ChatMemorySearchInput): Promise<{ hits: readonly ChatMemoryHit[] }> {
    const limit = input.limit ?? 5;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new TypeError("Chat memory limit must be an integer from 1 to 20.");
    const scopeId = normalizeMemoryScopeId(input.scopeId);
    const candidates = this.store.searchKeyword(redactSecrets(input.query), limit, { scopeId, visibleScopes: this.scopes.ancestors?.(scopeId) });
    const rows = candidates
      .map((entry): ChatMemoryHit => ({
        id: entry.provenance.sourceMessageId ?? entry.id,
        content: entry.context,
        source: entry.action,
        capturedAt: new Date(entry.timestamp).toISOString(),
        scopeId: entry.scopeId,
      }));
    return { hits: rows };
  }

  searchForChat(input: { query: string; limit: number; chatId?: string; sessionId: string }): Promise<{ hits: readonly ChatMemoryHit[] }> {
    if (input.chatId && !this.scopes.chatScope) throw new Error("Chat scope resolver is unavailable.");
    const scopeId = input.chatId ? this.scopes.chatScope!(input.chatId) : `chat-session:${input.sessionId}`;
    return this.retrieve({ query: input.query, limit: input.limit, scopeId }).then(result => {
      if (input.chatId && normalizeMemoryScopeId(this.scopes.chatScope!(input.chatId)) !== normalizeMemoryScopeId(scopeId)) throw new Error("Chat memory scope changed during search; reload the chat and retry.");
      return { hits: result.hits.map(hit => ({ ...hit, id: hit.layer === "episodic" ? hit.origin.sourceMessageId ?? hit.id : hit.id })) };
    });
  }

  async retrieve(input: ChatMemorySearchInput): Promise<{ hits: readonly MemoryHubSearchHit[] }> {
    const limit = input.limit ?? 10;
    if (typeof input.query !== "string" || input.query.length > 32_768) throw new TypeError("Memory search query is invalid.");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new TypeError("Memory search limit must be from 1 to 20.");
    const scopeId = normalizeMemoryScopeId(input.scopeId);
    const retriever = this.subsystem.unifiedRetriever;
    if (!retriever) throw new Error("Persistent memory retrieval is unavailable.");
    const query = redactSecrets(input.query);
    if (!query.trim()) return { hits: [] };
    for (let attempt = 0; attempt < 3; attempt++) {
      const scope = { scopeId, visibleScopes: this.scopes.ancestors?.(scopeId) };
      const hierarchy = JSON.stringify(visibleMemoryScopes(scope));
      const revision = this.subsystem.readSearchRevision(scope);
      const semantic = await retriever.searchSemanticMemory(query, limit, scope);
      const episodic = this.store.searchKeyword(query, limit, scope);
      const rows = new Map<string, MemoryHubSearchHit>();
      const semanticRank = new Map<string, number>();
      const episodicRank = new Map<string, number>();
      for (const result of semantic) {
        const row = result.entry, key = `semantic:${row.id}`;
        semanticRank.set(key, result.score);
        rows.set(key, { id: row.id, layer: "semantic", content: row.content, source: row.type, capturedAt: new Date(row.createdAt).toISOString(), scopeId: row.scopeId, score: result.score,
          origin: { source: row.provenance?.source ?? "legacy", confidence: row.provenance?.confidence ?? null, sourceSessionId: row.provenance?.sourceSessionId ?? row.sessionId, sourceMessageId: row.provenance?.sourceMessageId ?? null } });
      }
      for (const row of episodic) {
        const key = `episodic:${row.id}`;
        episodicRank.set(key, 1);
        rows.set(key, { id: row.id, layer: "episodic", content: row.context, source: row.action, capturedAt: new Date(row.timestamp).toISOString(), scopeId: row.scopeId, score: 1,
          origin: { source: row.provenance.source, confidence: row.provenance.confidence, sourceSessionId: row.provenance.sourceSessionId ?? null, sourceMessageId: row.provenance.sourceMessageId ?? null } });
      }
      if (this.subsystem.readSearchRevision(scope) !== revision) continue;
      if (JSON.stringify(visibleMemoryScopes({ scopeId, visibleScopes: this.scopes.ancestors?.(scopeId) })) !== hierarchy) continue;
      const hits: MemoryHubSearchHit[] = [];
      for (const [id, score] of new RrfFuser().fuse([semanticRank, episodicRank])) {
        const row = rows.get(id);
        if (!row) throw new Error("Memory search returned an unowned row.");
        hits.push({ ...row, score });
        if (hits.length >= limit) break;
      }
      return MemoryRetrieveResponse.parse({ hits });
    }
    throw new Error("Memory changed during search; retry against the current revision.");
  }

  close(): void {
    this.subsystem.close();
  }

  /** Composition access to the existing four-layer owner, without another DB connection. */
  get memoryStorage(): MemorySubsystem { return this.subsystem; }
}

export function sharedMemoryStorage(): MemorySubsystem { return chatMemoryRuntime().memoryStorage; }

export function chatMemoryRuntime(): ChatMemoryRuntime {
  if (!runtime) {
    const configured = settingsRuntime().port.get("nexus.memory.hybridMinCorpus");
    if (configured !== undefined && (typeof configured !== "number" || !Number.isSafeInteger(configured) || configured < 0)) throw new TypeError("nexus.memory.hybridMinCorpus must be a nonnegative integer.");
    runtime = new ChatMemoryRuntime(resolveChatMemoryDbPath(), {
    ancestors: scopeId => chatExplorerRuntime().store.ancestors(scopeId).map(folder => folder.id),
    chatScope: chatId => {
      const chat = chatExplorerRuntime().store.getChat(chatId);
      if (!chat) throw new Error("Chat memory origin no longer exists.");
      return chat.contextScopeId;
    },
    }, { minCorpus: configured });
  }
  return runtime;
}

export function resetChatMemoryRuntime(): void {
  runtime?.close();
  runtime = null;
}
