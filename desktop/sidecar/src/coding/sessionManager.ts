// v1.0.0 Phase 3.1 -- CodingSessionManager.
//
// In-memory implementation of the Coding-module session surface that the
// JSON-RPC handlers route into. The real runtime (`NexusCodingRuntime`,
// formerly `GemmaCodingRuntime`) still lives under `src/runtime/`; Phase 3
// wires the IPC contract against this lightweight manager so the desktop
// shell, sidecar tests, and frontend can all develop against a stable
// surface. Phase 3 follow-on work (tracked in v1.0.0 known-gaps) replaces
// the canned event responder with a real `NexusCodingRuntime` instance once
// the engine completes its physical move from `src/` to `modules/coding/`.

import { createHash, randomUUID } from "node:crypto";
import {
  CodingSessionCancelResponseT,
  type CodingApprovalRequestT,
  type CodingApprovalDecisionRequestT,
  type CodingSessionSendMessageRequestT,
  CodingSessionDeleteResponseT,
  CodingSessionEventT,
  CodingSessionEvent,
  type CodingSessionEnvelopeT,
  CodingSessionListResponseT,
  CodingSessionRenameResponseT,
  CodingSessionResumeResponseT,
  CodingSessionStartRequestT,
  CodingSessionStartResponseT,
  CodingSessionSummaryT,
  IpcMethodError,
} from "../protocol.js";
import { parseCodingToolHistory, type CodingToolHistory, type CodingToolCard } from "../../../../core/chat/codingToolHistory.js";
import { estimateTokens } from "../../../../core/chat/sessionContextUsage.js";
import {
  estimatedMessageUsage,
  type MessageTokenUsageV1,
  type RequestTokenUsageV1,
} from "../../../../core/chat/tokenUsage.js";
import { redactSecrets } from "../../../../core/observability/redactSecrets.js";
import { requireModel, type SidecarModelEntry } from "./models.js";
import { DEFAULT_SESSION_TITLE } from "../chat/titleGenerator.js";
import type { LLMMessage } from "../../../../modules/coding/llm/types.js";
import type { HeadlessConfirmFn } from "../../../../modules/coding/runtime/headlessGuards.js";
import type { AgentRunner } from "./headlessAgentRunner.js";
import type {
  PersistedSession,
  PersistedTurn,
  SessionStore,
} from "./sessionStore.js";
import {
  workspaceScopeFromPersisted,
  type WorkspaceScope,
} from "../../../../core/project/WorkspaceScope.js";

interface SessionTurn {
  toolHistory?: CodingToolHistory;
  prompt: string;
  assistantText: string;
  turnId?: string;
  runId?: string;
  status?: PersistedTurn["status"];
  finishReason?: string;
  inputTokens?: number | null;
  reasoningTokens?: number | null;
  reasoningText?: string | null;
  outputTokens?: number | null;
  tokensEstimated?: boolean;
  requestUsage?: RequestTokenUsageV1;
  userMessageUsage?: MessageTokenUsageV1;
  assistantMessageUsage?: MessageTokenUsageV1;
  createdAt?: string;
}

interface SessionRecord {
  restartFrom?: PersistedSession["restartFrom"];
  id: string;
  model: SidecarModelEntry;
  title: string;
  createdAt: string;
  messages: string[];
  turns: SessionTurn[];
  cancelRequested: boolean;
  /** v2.4.1 -- immutable roots captured when the session starts. */
  workspaceScope?: WorkspaceScope;
}

function scopeFromSession(
  session: PersistedSession,
): WorkspaceScope | undefined {
  if (!session.workspaceRoots?.length && !session.workspacePath)
    return undefined;
  return workspaceScopeFromPersisted({
    workspaceRoots: session.workspaceRoots,
    workspacePath: session.workspacePath,
    primaryRoot: session.primaryRoot,
    workspaceId: session.workspaceId,
    createdAt: session.workspaceCreatedAt,
    lastUsedAt: session.workspaceLastUsedAt,
  });
}

function tokenTextFromEvents(events: readonly CodingSessionEventT[]): string {
  let text = "";
  for (const event of events) {
    if (event.kind === "token") text += event.text;
  }
  return text;
}

function turnsFromRecord(rec: SessionRecord): PersistedTurn[] {
  return rec.messages.map(
    (prompt, index) => rec.turns[index] ?? { prompt, assistantText: "" },
  );
}

function copyTurn(turn: PersistedTurn | SessionTurn): SessionTurn {
  return {
    ...(turn.toolHistory ? { toolHistory: parseCodingToolHistory({ ...turn.toolHistory, cards: turn.toolHistory.cards.map(card => ({ ...card, status: card.status === "running" ? "interrupted" : card.status })) }) } : {}),
    prompt: turn.prompt,
    assistantText: turn.assistantText,
    turnId: turn.turnId,
    runId: turn.runId,
    status: turn.status === "running" ? "interrupted" : turn.status,
    finishReason: turn.status === "running" ? "disconnected" : turn.finishReason,
    inputTokens: turn.inputTokens,
    reasoningTokens: turn.reasoningTokens,
    reasoningText: turn.reasoningText,
    outputTokens: turn.outputTokens,
    tokensEstimated: turn.tokensEstimated,
    requestUsage: turn.requestUsage,
    userMessageUsage: turn.userMessageUsage,
    assistantMessageUsage: turn.assistantMessageUsage,
    createdAt: turn.createdAt,
  };
}

function usageFromCodingEvents(events: readonly CodingSessionEventT[]): {
  inputTokens: number | null;
  reasoningTokens: number | null;
  outputTokens: number | null;
} {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event && event.kind === "done") {
      return {
        inputTokens: event.inputTokens ?? null,
        reasoningTokens: event.reasoningTokens ?? null,
        outputTokens: event.outputTokens ?? null,
      };
    }
  }
  return { inputTokens: null, reasoningTokens: null, outputTokens: null };
}

function persistedTurnFromEvents(
  prompt: string,
  events: readonly CodingSessionEventT[],
  now: Date,
): SessionTurn {
  const assistantText = tokenTextFromEvents(events);
  const reasoningText =
    redactSecrets(
      events
        .filter((event) => event.kind === "reasoning_delta")
        .map((event) => event.text)
        .join(""),
    ).slice(0, 65_536) || null;
  const usage = usageFromCodingEvents(events);
  const hasReported =
    usage.inputTokens != null ||
    usage.reasoningTokens != null ||
    usage.outputTokens != null;
  const createdAt = now.toISOString();
  const requestUsage: RequestTokenUsageV1 | undefined = hasReported
    ? {
        version: 1,
        inputTokens: usage.inputTokens,
        reasoningTokens: usage.reasoningTokens,
        outputTokens: usage.outputTokens,
        provenance: { accuracy: "exact", source: "provider" },
        raw: {
          inputTokens: usage.inputTokens,
          reasoningTokens: usage.reasoningTokens,
          outputTokens: usage.outputTokens,
        },
      }
    : undefined;
  const userMessageUsage = estimatedMessageUsage("user", prompt);
  const assistantMessageUsage = estimatedMessageUsage(
    "assistant",
    assistantText,
    reasoningText,
  );
  if (hasReported) {
    return {
      prompt,
      assistantText,
      inputTokens: usage.inputTokens,
      reasoningTokens: usage.reasoningTokens,
      ...(reasoningText ? { reasoningText } : {}),
      outputTokens: usage.outputTokens,
      tokensEstimated: false,
      requestUsage,
      userMessageUsage,
      assistantMessageUsage,
      createdAt,
    };
  }
  return {
    prompt,
    assistantText,
    inputTokens: estimateTokens(prompt),
    outputTokens: estimateTokens(assistantText),
    ...(reasoningText ? { reasoningText } : {}),
    tokensEstimated: true,
    userMessageUsage,
    assistantMessageUsage,
    createdAt,
  };
}

import { createHookBus } from "../../../../core/lifecycle/HookBus.js";
import { RestartService, type RestartRequest } from "../../../../modules/coding/restart/LessonsDraft.js";
import { createHeadlessOllamaClient } from "../../../../modules/coding/llm/headlessOllamaClient.js";

export class CodingSessionManager {
  private readonly restarts = new RestartService();
  private readonly haltBus = createHookBus();
  private readonly halted = new Map<string,string>();
  private readonly created = new Map<string,string>();

  async restartFresh(req: RestartRequest & { statusOnly?: boolean }) {
    const { sessionId } = req;
    const source = this._requireSession(sessionId, "coding.session.restartFresh");
    const guard = this.halted.get(sessionId);
    if (req.statusOnly) return { sessionId, offer: guard === "error-burst" || guard === "identical-call", created: this.created.get(sessionId) };
    return this.restarts.handle(req, () => {
      if (this._activeRuns.has(sessionId) || this._locks.has(sessionId) || this._sessions.get(sessionId) !== source) {
        throw new Error("Wait for the session to stop.");
      }
      const tools = source.turns.flatMap(t => t.toolHistory?.cards ?? []);
      const files = new Set<string>();
      for (const tool of tools) {
        if (tool.status !== "complete" || !["edit_file","write_file","create_file"].includes(tool.name)) continue;
        try {
          const args = JSON.parse(tool.args);
          const path = args.path ?? args.file_path;
          if (typeof path === "string") files.add(path);
        } catch { /* Some historical cards omit arguments. */ }
      }
      return {
        sessionId, haltGuard: guard, filesWritten: [...files],
        userTurns: source.turns.map(t => t.prompt), assistantTurns: source.turns.map(t => t.assistantText),
        terminalCommandsRan: tools.some(t => t.name === "run_terminal"),
        toolEvents: tools.map(t => ({ name: t.name, ok: t.status === "complete" })),
      };
    }, seed => {
      const id = this.startWithScope(
        { modelId: source.model.id, title: "Restart fresh" },
        source.workspaceScope,
        { message: seed.firstUserMessage, sessionId: seed.parentSessionId, turnCount: source.turns.length },
      ).sessionId;
      this.created.set(sessionId,id);
      this.halted.delete(sessionId);
      return id;
    }, async text => {
      let result = "";
      for await (const chunk of createHeadlessOllamaClient().streamChat({
        model: source.model.id, stream: true,
        messages: [{ role: "user", content: "Summarize these notes under the same five Markdown headings. Keep under 400 words.\n" + text }],
      }, AbortSignal.timeout(30000))) result += chunk.message.content;
      return result;
    });
  }

  get hasActiveRuns(): boolean { return this._activeRuns.size > 0; }
  private readonly _activeRuns = new Map<string, { id: string; controller: AbortController }>();
  private readonly _pendingApprovals = new Map<string, { request: CodingApprovalRequestT; finish(approved: boolean): void }>();
  private readonly _approvalTimeoutMs: number;
  private readonly _sessions = new Map<string, SessionRecord>();
  private readonly _locks = new Map<string, Promise<void>>();
  private readonly _cancelEpoch = new Map<string, number>();
  private readonly _now: () => Date;
  private readonly _idFactory: () => string;
  private readonly _store: SessionStore | undefined;
  private readonly _agentRunner: AgentRunner | undefined;

  constructor(
    opts: {
      now?: () => Date;
      approvalTimeoutMs?: number;
      idFactory?: () => string;
      store?: SessionStore;
      /**
       * v1.7.0 -- production agent runner over the headless runtime. When
       * injected, `sendMessage` drives a real agent turn; when omitted (tests,
       * bare dev), it falls back to the deterministic placeholder event stream.
       */
      agentRunner?: AgentRunner;
    } = {},
  ) {
    this._approvalTimeoutMs = Number.isFinite(opts.approvalTimeoutMs) && opts.approvalTimeoutMs! > 0
      ? Math.min(opts.approvalTimeoutMs!, 60_000) : 60_000;
    this._now = opts.now ?? (() => new Date());
    this._idFactory = opts.idFactory ?? (() => randomUUID());
    this.haltBus.on("lifecycle.loop.halted", event => this.halted.set(event.sessionId,event.guard));
    this._store = opts.store;
    this._agentRunner = opts.agentRunner;
    // v1.5.0 Phase 5 (item 26): hydrate from the shared store so a session
    // started in another surface (e.g. the CLI) is visible + resumable here.
    if (this._store) {
      for (const s of this._store.list()) {
        if (s.archivedAt) continue;
        this._sessions.set(s.id, {
          id: s.id,
          model: s.model,
          title: s.title,
          createdAt: s.createdAt,
          messages: [...s.messages],
          turns: (
            s.turns ??
            s.messages.map((prompt) => ({ prompt, assistantText: "" }))
          ).map(copyTurn),
          cancelRequested: false,
          workspaceScope: scopeFromSession(s),
          restartFrom: s.restartFrom,
        });
      }
      for (const child of this._sessions.values()) {
        const parent = child.restartFrom;
        if (parent && Number.isSafeInteger(parent.turnCount) &&
            this._sessions.get(parent.sessionId)?.turns.length === parent.turnCount) {
          this.created.set(parent.sessionId, child.id);
        }
      }
    }
  }

  /** Project a live record to its persisted shape and write it through. */
  private _persist(rec: SessionRecord): void {
    if (!this._store) return;
    const persisted: PersistedSession = {
      ...(rec.restartFrom ? { restartFrom: rec.restartFrom } : {}),
      id: rec.id,
      model: rec.model,
      title: rec.title,
      createdAt: rec.createdAt,
      messages: [...rec.messages],
      turns: turnsFromRecord(rec),
      ...(rec.workspaceScope
        ? {
            workspacePath: rec.workspaceScope.primaryRoot,
            workspaceId: rec.workspaceScope.workspaceId,
            workspaceRoots: [...rec.workspaceScope.workspaceRoots],
            identityRoots: [...rec.workspaceScope.identityRoots],
            primaryRoot: rec.workspaceScope.primaryRoot,
            workspaceLabel: rec.workspaceScope.displayLabel,
            workspaceCreatedAt: rec.workspaceScope.createdAt,
            workspaceLastUsedAt: rec.workspaceScope.lastUsedAt,
          }
        : {}),
    };
    this._store.upsert(persisted);
  }

  start(req: CodingSessionStartRequestT): CodingSessionStartResponseT {
    const scope =
      req.workspaceRoots?.length || req.workspacePath
        ? workspaceScopeFromPersisted({
            workspaceRoots: req.workspaceRoots,
            workspacePath: req.workspacePath,
            primaryRoot: req.primaryRoot,
            workspaceId: req.workspaceId,
          })
        : undefined;
    return this.startWithScope(req, scope);
  }

  startWithScope(
    req: CodingSessionStartRequestT,
    workspaceScope: WorkspaceScope | undefined,
    restart?: { message: string; sessionId: string; turnCount: number },
  ): CodingSessionStartResponseT {
    const model = requireModel(req.modelId);
    const id = this._idFactory();
    const createdAt = this._now().toISOString();
    const title = req.title?.trim() || DEFAULT_SESSION_TITLE;
    const rec: SessionRecord = {
      id,
      model,
      title,
      createdAt,
      messages: restart ? [restart.message] : [],
      turns: restart ? [{ prompt: restart.message, assistantText: "" }] : [],
      restartFrom: restart && { sessionId: restart.sessionId, turnCount: restart.turnCount },
      cancelRequested: false,
      workspaceScope,
    };
    this._persist(rec);
    this._sessions.set(id, rec);
    return {
      sessionId: id,
      modelId: model.id,
      family: model.family,
      createdAt,
      ...(workspaceScope
        ? {
            workspaceId: workspaceScope.workspaceId,
            workspaceRoots: [...workspaceScope.workspaceRoots],
            primaryRoot: workspaceScope.primaryRoot,
          }
        : {}),
    };
  }


  async pendingApprovals(sessionId: string): Promise<readonly CodingApprovalRequestT[]> {
    this._requireSession(sessionId, "coding.session.approvals");
    return [...this._pendingApprovals.values()]
      .filter(({ request }) => request.sessionId === sessionId)
      .map(({ request }) => ({ ...request }));
  }

  resolveApproval(decision: CodingApprovalDecisionRequestT): { accepted: boolean } {
    const pending = this._pendingApprovals.get(decision.requestId);
    if (!pending || typeof decision.approved !== "boolean") return { accepted: false };
    const { request } = pending;
    const active = this._activeRuns.get(request.sessionId);
    if (request.expiresAt <= Date.now() || !active || active.controller.signal.aborted) {
      pending.finish(false);
      return { accepted: false };
    }
    if (request.sessionId !== decision.sessionId || request.runId !== decision.runId ||
      request.runId !== active.id || request.argumentHash !== decision.argumentHash) {
      return { accepted: false };
    }
    pending.finish(decision.approved);
    return { accepted: true };
  }

  disconnectApprovals(): void {
    for (const sessionId of this._sessions.keys()) this.cancel(sessionId);
    for (const pending of [...this._pendingApprovals.values()]) pending.finish(false);
  }

  private _confirmForRun(sessionId: string, runId: string, signal: AbortSignal): HeadlessConfirmFn {
    return async (toolName, summary, detail, args = {}) => {
      if (signal.aborted || this._activeRuns.get(sessionId)?.id !== runId) return false;
      let argumentsJson: string;
      try {
        argumentsJson = JSON.stringify(args);
      } catch {
        return false;
      }
      if (argumentsJson.length > 65_536 || toolName.length > 256) return false;
      const request: CodingApprovalRequestT = {
        requestId: randomUUID(), sessionId, runId, toolName,
        summary: summary.slice(0, 4096), detail: detail.slice(0, 4096), argumentsJson,
        argumentHash: createHash("sha256").update(argumentsJson).digest("hex"),
        expiresAt: Date.now() + this._approvalTimeoutMs,
      };
      return new Promise<boolean>((resolve) => {
        const finish = (approved: boolean) => {
          if (!this._pendingApprovals.delete(request.requestId)) return;
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          let argumentsUnchanged = false;
          try { argumentsUnchanged = JSON.stringify(args) === argumentsJson; } catch { /* Invalidated arguments refuse access. */ }
          resolve(approved === true && !signal.aborted && this._activeRuns.get(sessionId)?.id === runId && argumentsUnchanged);
        };
        const onAbort = () => finish(false);
        const timer = setTimeout(() => finish(false), this._approvalTimeoutMs);
        this._pendingApprovals.set(request.requestId, { request, finish });
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) finish(false);
      });
    };
  }

  peekModelId(sessionId: string): string | undefined {
    return this._sessions.get(sessionId)?.model.id;
  }

  memoryContext(sessionId: string): { scopeId: string | null; workspaceLabel: string } {
    const record = this._requireSession(sessionId, "coding.memory.snapshot");
    return { scopeId: record.workspaceScope?.workspaceId ?? null, workspaceLabel: record.workspaceScope?.displayLabel ?? "Root memory" };
  }

  async sendMessage(
    sessionId: string,
    message: string,
    configuration: Pick<CodingSessionSendMessageRequestT, "contextWindowTokens" | "replyTokenLimit"> = {},
    stream: { onEvent?: (frame: CodingSessionEnvelopeT) => void; signal?: AbortSignal } = {},
  ): Promise<readonly CodingSessionEventT[]> {
    const selected = { ...configuration };
    const epoch = this._cancelEpoch.get(sessionId) ?? 0;
    return this._withSessionLock(sessionId, () => {
      if (stream.signal?.aborted || epoch !== (this._cancelEpoch.get(sessionId) ?? 0)) {
        return Promise.resolve([{ kind: "done", finishReason: "aborted" }] as const);
      }
      return this._sendMessageUnlocked(sessionId, message, selected, stream);
    });
  }

  private async _sendMessageUnlocked(
    sessionId: string,
    message: string,
    configuration: Pick<CodingSessionSendMessageRequestT, "contextWindowTokens" | "replyTokenLimit">,
    stream: { onEvent?: (frame: CodingSessionEnvelopeT) => void; signal?: AbortSignal },
  ): Promise<readonly CodingSessionEventT[]> {
    const rec = this._requireSession(sessionId, "coding.session.sendMessage");
    this.restarts.invalidate(sessionId);
    this.halted.delete(sessionId);
    this.created.delete(sessionId);
    const priorMessages: LLMMessage[] = rec.turns.flatMap(turn => [
      { role: "user" as const, content: turn.prompt },
      ...(turn.toolHistory?.messages.length ? parseCodingToolHistory(turn.toolHistory).messages : turn.assistantText || !turn.prompt.startsWith("[LESSONS from session ") ? [{ role: "assistant" as const, content: turn.assistantText }] : []),
    ]);
    rec.cancelRequested = false;
    const active = { id: randomUUID(), controller: new AbortController() };
    const turnId = randomUUID();
    const index = rec.turns.length;
    rec.messages.push(message);
    rec.turns.push({ prompt: message, assistantText: "", turnId, runId: active.id, status: "running" });
    try { this._persist(rec); } catch (error) { rec.turns.pop(); rec.messages.pop(); throw error; }
    this._activeRuns.set(sessionId, active);
    const events: CodingSessionEventT[] = [];
    const calls = new Map<string, boolean>();
    const cards = new Map<string, CodingToolCard>();
    let historyMessages: CodingToolHistory["messages"] = [];
    let bytes = 0;
    let terminal = false;
    let streamed = false;
    let persistenceFailed = false;
    let settle!: () => void;
    const finished = new Promise<void>((resolve) => { settle = resolve; });
    const owned = (): boolean => this._sessions.get(sessionId) === rec && this._activeRuns.get(sessionId) === active;
    const publish = (event: CodingSessionEventT): void => {
      events.push(event);
      try { stream.onEvent?.({ version: 1, sessionId, turnId, runId: active.id, sequence: events.length - 1, event }); }
      catch { active.controller.abort(); }
    };
    const history = (finished = false): CodingToolHistory => parseCodingToolHistory({
      version: 1, messages: historyMessages,
      cards: [...cards.values()].map(card => ({ ...card, status: finished && card.status === "running" ? "interrupted" : card.status })),
    });
    const persistHistory = (): void => {
      const turn = rec.turns[index];
      if (!turn) throw new Error("The tool-history turn no longer exists.");
      const previous = turn.toolHistory;
      turn.toolHistory = history();
      try { this._persist(rec); } catch (error) { turn.toolHistory = previous; throw error; }
    };
    const finish = (event: Extract<CodingSessionEventT, { kind: "done" }>): void => {
      if (terminal) return;
      terminal = true;
      if (owned()) {
        const previous = rec.turns[index];
        try {
          if (!previous) throw new Error("The tool-history turn no longer exists.");
          rec.turns[index] = {
            ...persistedTurnFromEvents(message, [...events, event], this._now()),
            ...(cards.size || historyMessages.length ? { toolHistory: history(true) } : {}), turnId, runId: active.id,
            status: ["aborted", "cancelled", "max-iterations"].includes(event.finishReason ?? "") ? "interrupted" : event.finishReason === "error" ? "error" : "complete",
            finishReason: event.finishReason ?? "stop",
          };
          this._persist(rec);
        } catch { if (previous) rec.turns[index] = previous; persistenceFailed = true; }
      }
      if (persistenceFailed) publish({ kind: "token", text: "The turn could not be saved. Reload the session before retrying." });
      publish(persistenceFailed ? { ...event, finishReason: "error" } : event);
      settle();
      active.controller.abort();
    };
    const fail = (message: string): void => {
      if (terminal) return;
      publish({ kind: "token", text: message });
      finish({ kind: "done", finishReason: "error" });
    };
    const accept = (raw: CodingSessionEventT): void => {
      if (terminal || !owned() || active.controller.signal.aborted) return;
      const parsed = CodingSessionEvent.safeParse(raw);
      if (!parsed.success) { fail("The coding event was invalid. The run stopped."); return; }
      const event = parsed.data;
      const size = Buffer.byteLength(JSON.stringify(event), "utf8");
      if (events.length >= 10_000 || size > 262_144 || bytes + size > 4_194_304) {
        fail("The coding event limit was reached. The run stopped."); return;
      }
      bytes += size;
      const previousCards = new Map(cards), previousCalls = new Map(calls);
      if (event.kind === "toolCallHeader") {
        if (calls.size >= 64 || !event.callId || !event.name || calls.has(event.callId)) { fail("The coding tool event order was invalid. The run stopped."); return; }
        calls.set(event.callId, false);
        cards.set(event.callId, { callId: event.callId, name: event.name, args: "", result: null, status: "running" });
      } else if (event.kind === "toolCallArgDelta" || event.kind === "toolCallComplete") {
        if (calls.get(event.callId) !== false) { fail("The coding tool event order was invalid. The run stopped."); return; }
        const card = cards.get(event.callId)!;
        if (event.kind === "toolCallArgDelta") {
          if (card.args.length + event.delta.length > 16_384) { fail("Tool arguments exceeded the saved history limit. The run stopped."); return; }
          cards.set(event.callId, { ...card, args: card.args + event.delta });
        } else {
          if (event.result.length > 65_536) { fail("Tool result exceeded the saved history limit. The run stopped."); return; }
          calls.set(event.callId, true);
          cards.set(event.callId, { ...card, result: event.result, status: event.success === false ? "error" : "complete" });
        }
      }
      if (["toolCallHeader", "toolCallArgDelta", "toolCallComplete"].includes(event.kind)) {
        try { persistHistory(); } catch {
          cards.clear(); calls.clear();
          for (const [id, card] of previousCards) cards.set(id, card);
          for (const [id, done] of previousCalls) calls.set(id, done);
          fail("Tool history could not be saved. The run stopped; reload the session before retrying."); return;
        }
      }
      if (event.kind === "done") {
        if (["stop", "done"].includes(event.finishReason ?? "stop") && [...calls.values()].includes(false)) fail("A coding tool result was missing. The run stopped.");
        else finish(event);
      } else publish(event);
    };
    const abort = (): void => { finish({ kind: "done", finishReason: "aborted" }); };
    active.controller.signal.addEventListener("abort", abort, { once: true });
    const externalAbort = (): void => active.controller.abort();
    stream.signal?.addEventListener("abort", externalAbort, { once: true });
    if (stream.signal?.aborted) externalAbort();
    try {
      if (!terminal) {
        const run = this._agentRunner
          ? this._agentRunner({
          sessionId: rec.id,
          runId: active.id,
          hookBus: this.haltBus,
          priorMessages,
          onHistory: (messages) => {
            if (!owned() || terminal || active.controller.signal.aborted) return;
            historyMessages = parseCodingToolHistory({ version: 1, cards: [...cards.values()], messages }).messages;
            persistHistory();
          },
          llmOptions: {
            ...(configuration.contextWindowTokens !== undefined ? { num_ctx: configuration.contextWindowTokens } : {}),
            ...(configuration.replyTokenLimit !== undefined ? { num_predict: configuration.replyTokenLimit } : {}),
          },
          signal: active.controller.signal,
          onEvent: (event) => { streamed = true; accept(event); },
          confirm: this._confirmForRun(sessionId, active.id, active.controller.signal),
          message,
          model: rec.model,
          workspacePath: rec.workspaceScope?.primaryRoot,
          workspaceScope: rec.workspaceScope,
        })
      : Promise.resolve([
          { kind: "token", text: `Acknowledged: ${message.slice(0, 80)}` },
          {
            kind: "toolCallHeader",
            callId: `${active.id}:tc-1`,
            name: "noop_echo",
          },
          {
            kind: "toolCallArgDelta",
            callId: `${active.id}:tc-1`,
            delta: JSON.stringify({ echo: message.slice(0, 32) }),
          },
          {
            kind: "toolCallComplete",
            callId: `${active.id}:tc-1`,
            result: `engine=${rec.model.family}`,
          },
          {
            kind: "done",
            finishReason: rec.cancelRequested ? "cancelled" : "stop",
          },
        ] as CodingSessionEventT[]);
        void run.then((returned) => {
          if (terminal) return;
          if (!streamed) returned.forEach(accept);
          if (!terminal) fail("The coding stream ended without a terminal event.");
        }, () => fail("The coding run failed. Retry the request."));
      }
      await finished;
      if (persistenceFailed) throw new Error("The coding turn could not be saved. Keep the visible text before retrying.");
    } catch (error) {
      if (!terminal) fail("The coding run failed. Retry the request.");
      if (persistenceFailed) throw error;
    } finally {
      stream.signal?.removeEventListener("abort", externalAbort);
      active.controller.signal.removeEventListener("abort", abort);
      active.controller.abort();
      if (this._activeRuns.get(sessionId) === active) this._activeRuns.delete(sessionId);
    }
    return events;
  }

  cancel(sessionId: string): CodingSessionCancelResponseT {
    const rec = this._requireSession(sessionId, "coding.session.cancel");
    const alreadyCancelled = rec.cancelRequested;
    rec.cancelRequested = true;
    this._cancelEpoch.set(sessionId, (this._cancelEpoch.get(sessionId) ?? 0) + 1);
    this._activeRuns.get(sessionId)?.controller.abort();
    return { sessionId, cancelled: !alreadyCancelled };
  }

  list(): CodingSessionListResponseT {
    const sessions: CodingSessionSummaryT[] = Array.from(
      this._sessions.values(),
    ).map((rec) => this._summary(rec));
    return { sessions };
  }

  resume(sessionId: string): CodingSessionResumeResponseT {
    const rec = this._requireSession(sessionId, "coding.session.resume");
    return {
      session: this._summary(rec),
      // v1.5.0 Phase 5 (item 26): the full message history so the resuming
      // surface restores intact state, not just the summary.
      messages: [...rec.messages],
      turns: turnsFromRecord(rec),
    };
  }

  rename(sessionId: string, title: string): CodingSessionRenameResponseT {
    const rec = this._requireSession(sessionId, "coding.session.rename");
    const next = title.trim();
    if (!next) {
      throw new IpcMethodError(
        "coding.session.rename",
        "title must be non-empty",
      );
    }
    rec.title = next;
    this._persist(rec);
    return { session: this._summary(rec) };
  }

  delete(sessionId: string): CodingSessionDeleteResponseT {
    this._requireSession(sessionId, "coding.session.delete");
    this.cancel(sessionId);
    this._sessions.delete(sessionId);
    this._store?.delete(sessionId);
    return { sessionId, deleted: true };
  }

  archive(sessionId: string): { sessionId: string; archivedAt: string } {
    this._requireSession(sessionId, "sessions.archive");
    if (!this._store)
      throw new IpcMethodError(
        "sessions.archive",
        "session storage is unavailable",
      );
    const archivedAt = this._now().toISOString();
    this.cancel(sessionId);
    this._store.archive(sessionId, archivedAt);
    this._sessions.delete(sessionId);
    return { sessionId, archivedAt };
  }

  listArchived(): readonly PersistedSession[] {
    return this._store?.listArchived() ?? [];
  }

  restore(sessionId: string): {
    session: CodingSessionSummaryT;
    parentFallback: false;
  } {
    if (!this._store)
      throw new IpcMethodError(
        "sessions.restore",
        "session storage is unavailable",
      );
    if (this._activeRuns.has(sessionId)) throw new IpcMethodError("sessions.restore", "Cancel the active coding run before restoring this session.");
    const s = this._store.restore(sessionId);
    const rec: SessionRecord = {
      id: s.id,
      model: s.model,
      title: s.title,
      createdAt: s.createdAt,
      messages: [...s.messages],
      turns: (
        s.turns ?? s.messages.map((prompt) => ({ prompt, assistantText: "" }))
      ).map(copyTurn),
      cancelRequested: false,
      workspaceScope: scopeFromSession(s),
    };
    this._sessions.set(rec.id, rec);
    return { session: this._summary(rec), parentFallback: false };
  }

  private _summary(rec: SessionRecord): CodingSessionSummaryT {
    return {
      sessionId: rec.id,
      modelId: rec.model.id,
      family: rec.model.family,
      title: rec.title,
      createdAt: rec.createdAt,
      messageCount: rec.messages.length,
      ...(rec.workspaceScope
        ? {
            workspaceId: rec.workspaceScope.workspaceId,
            workspaceRoots: [...rec.workspaceScope.workspaceRoots],
            primaryRoot: rec.workspaceScope.primaryRoot,
          }
        : {}),
    };
  }

  /** Test surface: count of live sessions. */
  size(): number {
    return this._sessions.size;
  }

  private async _withSessionLock<T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this._locks.get(sessionId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.then(
        () => undefined,
        () => undefined,
      );
    this._locks.set(sessionId, settled);
    void settled.then(() => { if (this._locks.get(sessionId) === settled) this._locks.delete(sessionId); });
    return run;
  }

  private _requireSession(id: string, method: string): SessionRecord {
    const rec = this._sessions.get(id);
    if (!rec) {
      throw new IpcMethodError(method as never, `unknown sessionId: ${id}`);
    }
    return rec;
  }
}
