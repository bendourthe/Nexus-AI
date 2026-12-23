import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ipc } from "../../lib/ipc";
import { formatInferenceError } from "../../lib/inferenceRpcError";
import type {
  CodingSessionEventT,
  CodingApprovalRequestT,
  CodingRequestBudgetT,
  CodingSessionListResponseT,
  CodingSessionResumeResponseT,
  CodingSessionStartResponseT,
  CodingSessionSummaryT,
  CodingTraceSubscribeResponseT,
  MetricsInferenceResponseT,
  PerModelMetricSummaryT,
  TraceEventT,
} from "../../../sidecar/src/protocol";
import { RestartResult, CodingApprovalListResponse, CodingRequestBudget, CodingSessionEnvelope, CodingSessionSendMessageResponse } from "../../../sidecar/src/protocol";
import type { CSSProperties } from "react";
import { Button, Select } from "../../components/ui";
import { StudioInlineControl } from "../../shared/studio/StudioSettings";
import { ConfirmDialog } from "../../shared/ui/ConfirmDialog";
import { MemoryCompressionPanel } from "./panels/MemoryCompressionPanel";
import { CodingInput } from "./CodingInput";
import { foldModelId } from "../../../../core/registry/modelAliases";
import { estimateTokens, type SessionContextUsage } from "../../../../core/chat/sessionContextUsage";
import {
  estimatedMessageUsage,
  type MessageTokenUsageV1,
  type RequestTokenUsageV1,
} from "../../../../core/chat/tokenUsage";
import { applyEvent, applyEvents, emptyTurn, type RenderedTurn } from "./toolCallCard";
import { MemoryPanel } from "./panels/MemoryPanel";
import { useMemoryForget } from "./useMemoryForget";
import { TraceDashboardPanel } from "./panels/TraceDashboardPanel";
import {
  ComposerContextRow,
  MessageList,
  composerSessionUsage,
  useStickToBottom,
  type ChatMessage,
} from "../../shared/chat";
import {
  FolderTree,
  type FolderTreeCopy,
  type SelectedNode,
} from "../chat/FolderTree";
import type { Chat } from "../chat/types";
import {
  SidebarHistorySlot,
  useSidebarCompact,
} from "../../components/SidebarHistoryHost";
import {
  createCodingSessionsAsChatExplorer,
  createIpcCodingExplorerBackend,
} from "../../shared/explorer/codingSessionsAsChatExplorer";
import { QuickModelSwitcher } from "../../shared/models/QuickModelSwitcher";
import {
  installedForTask,
  ownedIdSet,
  recommendOrderForTask,
  resolveDefaultId,
  type SelectionSnapshot,
} from "../../shared/models/selectionPolicy";
import { createIpcModelsClient } from "../../pages/settings/ipcModelsClient";
import type { ListedModelDto } from "../../pages/settings/modelsTypes";
import { SidecarDownBanner } from "../../components/SidecarDownBanner";
import {
  useSidecarStatus,
  type UseSidecarStatusOptions,
} from "../../lib/sidecarStatus";
import {
  createIpcDocumentClient,
  parsedDocumentHeader,
  type DocumentClient,
} from "../chat/documentClient";
import type { AgentActivity } from "../../components/agentState/mapping";
import { useModelResidency } from "../../shared/models/useModelResidency";
import { useModelLoadWatch } from "../../shared/models/modelLoadWatch";
import { estimateModelLoadSeconds } from "../../shared/chat/generationProgress";
import { ModelSwitchDialog } from "../../shared/models/ModelSwitchDialog";
import {
  busyContextFromScheduler,
  modelVramEstimate,
  residentModelsForSwitch,
  type ResidencySessionMemory,
  type SchedulerActiveJob,
} from "../../shared/models/schedulerResidency";
import {
  normalizeCodingWorkspaceSelection,
  readCodingWorkspaceSelection,
  writeCodingWorkspaceSelection,
  type CodingWorkspaceSelection,
} from "../../lib/persistence";
import { getDefaultWorkspaceRoot } from "../../lib/workspacePicker";
import { WorkspaceSelector } from "./WorkspaceSelector";
import {
  applyImmediateFallbackTitle,
  DEFAULT_SESSION_TITLE,
  refineGeneratedTitle,
} from "../../shared/explorer/scheduleFirstPromptTitle";

type Tab = "chat" | "memory" | "activity";

export function normalizeCodingTab(value: string | null | undefined): Tab {
  if (value === "memory") return "memory";
  if (value === "activity" || value === "trace") return "activity";
  return "chat";
}

/** v2.17.0 T118: shown when a turn stops at the agent's step limit, which used to end silently. */
export const STEP_LIMIT_NOTICE =
  "Stopped at the step limit before the task finished. Send a follow-up to continue, or narrow the task.";

export const STOPPED_NOTICE = "Stopped.";

/** How a finished turn is drawn: errors red, a step-limit stop amber with a notice, a Stop plainly. */
export function finishPresentation(
  finishReason: string | undefined,
  text: string,
): Partial<Pick<ChatMessage, "tone" | "content">> {
  if (finishReason === "error") return { tone: "error" };
  if (finishReason === "max-iterations") {
    return { tone: "warning", content: text ? `${text}\n\n${STEP_LIMIT_NOTICE}` : STEP_LIMIT_NOTICE };
  }
  // A user's Stop is not a warning; it is said plainly so the turn does not look unfinished.
  if (finishReason === "aborted") return { content: text ? `${text}\n\n${STOPPED_NOTICE}` : STOPPED_NOTICE };
  return {};
}

/** Announced to assistive technology without taking a row of the footer. */
const VISUALLY_HIDDEN: CSSProperties = {
  position: "absolute", width: 1, height: 1, margin: -1, padding: 0,
  overflow: "hidden", clip: "rect(0 0 0 0)", whiteSpace: "nowrap", border: 0,
};
/** Footer controls sit on one compact row under the composer. */
const COMPACT_CONTROL: CSSProperties = {
  padding: "var(--space-1) var(--space-2)", paddingRight: "1.5rem", fontSize: "var(--text-xs)",
};
const COMPACT_BUTTON: CSSProperties = {
  padding: "var(--space-1) var(--space-2)", fontSize: "var(--text-xs)", whiteSpace: "nowrap",
  backgroundColor: "color-mix(in srgb, var(--bg-1) 70%, transparent)",
  border: "1px solid", borderColor: "color-mix(in srgb, var(--fg-0) 14%, transparent)",
  borderRadius: "var(--radius-md)", cursor: "pointer",
};

const CODING_FOLDER_TREE_COPY: FolderTreeCopy = {
  paneTitle: "Sessions",
  newItem: "New session",
  emptyCta: "Start a new session",
  treeAria: "Agent sessions",
  loadError: "Could not load sessions",
  emptyHint: "No sessions yet.",
  itemNoun: "session",
};

interface Turn {
  id: string;
  prompt: string;
  rendered: RenderedTurn;
  pending?: boolean;
  activity?: AgentActivity;
  inputTokens?: number | null;
  reasoningTokens?: number | null;
  reasoningText?: string | null;
  outputTokens?: number | null;
  tokensEstimated?: boolean;
  requestUsage?: RequestTokenUsageV1;
  userMessageUsage?: MessageTokenUsageV1;
  assistantMessageUsage?: MessageTokenUsageV1;
  createdAt?: string;
  /**
   * v2.4.9: measured wall-clock cost of the agent turn, rendered as the
   * bracketed HH:MM:SS after the timestamp -- the same treatment Chat, Images
   * and Videos use, so "all modes" means all modes.
   */
  generationSeconds?: number;
}

/**
 * v2.4.8 follow-up (2026-09-08): Agents gets the same two-phase pending state
 * as Chat. While the model is not yet resident, the pending row carries the
 * loading stage so the bubble shows the centered "Loading model" panel with a
 * bar and a load estimate; once it is resident the row falls back to the
 * rotating-caption pill that means the agent is working.
 */
function turnsToMessages(
  turns: readonly Turn[],
  busy: boolean,
  modelLoad?: { readonly progress: ChatMessage["progress"]; readonly estimateSeconds: number },
): readonly ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const turn of turns) {
    messages.push({
      id: `${turn.id}-user`,
      role: "user",
      content: turn.prompt,
      timestamp: turn.createdAt,
      inputTokens: turn.inputTokens ?? null,
      tokensEstimated: turn.tokensEstimated,
      messageUsage: turn.userMessageUsage,
    });
    const hasAssistant =
      Boolean(turn.pending) ||
      turn.rendered.text.length > 0 ||
      turn.rendered.cards.length > 0 ||
      turn.rendered.finishReason === "max-iterations" ||
      turn.rendered.finishReason === "aborted";
    if (hasAssistant) {
      messages.push({
        id: `${turn.id}-assistant`,
        role: "assistant",
        content: turn.rendered.text,
        // finishPresentation (spread below) may replace content with a notice and set a tone.
        timestamp: turn.createdAt,
        toolCards: turn.rendered.cards.map((card) => ({
          callId: card.callId,
          name: card.name,
          args: card.args,
          result: card.result,
          // v2.17.0 T118: a call still "running" when its turn ended (Stop run, error) never
          // ran to a result; show it as interrupted, as the stored history already does.
          status: !turn.pending && card.status === "running" ? "interrupted" : card.status,
          ...(card.progress ? { progress: card.progress } : {}),
        })),
        pending: turn.pending,
        activity: turn.activity,
        ...finishPresentation(turn.pending ? undefined : turn.rendered.finishReason, turn.rendered.text),
        ...(turn.pending && modelLoad?.progress
          ? {
              progress: modelLoad.progress,
              loadEstimateSeconds: modelLoad.estimateSeconds,
            }
          : {}),
        reasoningTokens: turn.reasoningTokens ?? null,
        reasoningText: turn.reasoningText ?? null,
        outputTokens: turn.outputTokens ?? null,
        tokensEstimated: turn.tokensEstimated,
        ...(turn.generationSeconds !== undefined
          ? { generationSeconds: turn.generationSeconds }
          : {}),
        requestUsage: turn.requestUsage,
        messageUsage: turn.assistantMessageUsage,
      });
    }
  }
  if (busy && !turns.some((turn) => turn.pending)) {
    messages.push({
      id: "coding-pending",
      role: "assistant",
      content: "",
      pending: true,
      activity: "coding-tool-use",
      ...(modelLoad?.progress
        ? {
            progress: modelLoad.progress,
            loadEstimateSeconds: modelLoad.estimateSeconds,
          }
        : {}),
    });
  }
  return messages;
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

function reasoningFromCodingEvents(
  events: readonly CodingSessionEventT[],
): string | null {
  const text = events
    .filter((event) => event.kind === "reasoning_delta")
    .map((event) => event.text)
    .join("")
    .slice(0, 65_536);
  return text || null;
}

export interface CodingPageProps {
  initialModelId?: string;
  initialTab?: string;
  /** v1.16.0 Phase 5 (A4) -- installed-model feed; tests inject a fake. */
  modelsClient?: {
    list(): Promise<readonly ListedModelDto[]>;
    lastSelection?: SelectionSnapshot | null;
  };
  onGetMoreModels?: () => void;
  /**
   * v1.20.0 Phase 3 -- document-parse client. Tests inject the in-memory one;
   * production talks to sidecar `ocr.*` IPC. This is the Chat parse action,
   * not a silent `parse_document` tool call.
   */
  documentClient?: DocumentClient;
  /** v2.2.2 -- test seam for the backend-down banner. */
  sidecarStatus?: UseSidecarStatusOptions;
  /** v2.2.3 Phase 5 -- submit-time GPU occupancy inputs. */
  hostVramFreeGB?: number | null;
  /** Host VRAM total so the picker uses installer recommend order. */
  hostVramGB?: number | null;
  activeSchedulerJob?: SchedulerActiveJob | null;
  residencyMemory?: ResidencySessionMemory;
  /** v2.2.3 Phase 6 -- test/bootstrap seam for the persisted workspace field. */
  initialWorkspacePath?: string;
}

export function CodingPage({
  initialModelId,
  initialTab,
  modelsClient: modelsClientOverride,
  onGetMoreModels,
  documentClient: documentClientOverride,
  sidecarStatus: sidecarStatusOptions,
  hostVramFreeGB = null,
  hostVramGB = null,
  activeSchedulerJob = null,
  residencyMemory,
  initialWorkspacePath,
}: CodingPageProps = {}): JSX.Element {
  const [tab, setTab] = useState<Tab>(() => normalizeCodingTab(initialTab));
  const [modelId, setModelId] = useState<string>(initialModelId ?? "");
  const [listedModels, setListedModels] = useState<readonly ListedModelDto[]>(
    [],
  );
  const [modelsLoaded, setModelsLoaded] = useState(false);
  const [selection, setSelection] = useState<SelectionSnapshot | null>(null);
  const [documentClient] = useState<DocumentClient>(
    () => documentClientOverride ?? createIpcDocumentClient(),
  );
  const [review, setReview] = useState<ReturnType<typeof RestartResult.parse> | null>(null);
  const [restartPending, setRestartPending] = useState(false);
  const [restartOffer, setRestartOffer] = useState(false);
  const [lastRestart, setLastRestart] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [workspace, setWorkspace] = useState<CodingWorkspaceSelection | null>(
    () =>
      initialWorkspacePath
        ? normalizeCodingWorkspaceSelection(
            [initialWorkspacePath],
            initialWorkspacePath,
          )
        : readCodingWorkspaceSelection(),
  );
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const workspaceHydrationRequest = useRef(0);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [busy, setBusy] = useState(false);
  const [contextWindowChoice, setContextWindowChoice] = useState("auto");
  const [budgetReport, setBudgetReport] = useState<{ sessionId: string; budget: CodingRequestBudgetT } | null>(null);
  const requestBudget = budgetReport?.sessionId === sessionId ? budgetReport.budget : null;
  const lastTurn = turns[turns.length - 1];
  const { scrollRef, onScroll, stickNow } = useStickToBottom(
    `${turns.length}:${lastTurn?.id ?? ""}:${lastTurn?.rendered.text.length ?? 0}:${lastTurn?.pending ? 1 : 0}:${busy ? 1 : 0}`,
  );
  const [error, setError] = useState<string | null>(null);

  const [toolApproval, setToolApproval] = useState<CodingApprovalRequestT | null>(null);
  const answeredApproval = useRef<string | null>(null);
  const approvalDecisionBusy = useRef(false);
  const approvalRunBusy = useRef(busy);
  approvalRunBusy.current = busy;

  useEffect(() => {
    if (!busy || !sessionId) {
      setToolApproval(null);
      answeredApproval.current = null;
      return;
    }
    let active = true;
    let polling = false;
    const poll = async () => {
      if (polling || !active) return;
      polling = true;
      try {
        const reply = await ipc.call("coding.session.approvals", { sessionId });
        if (!active) return;
        const parsed = reply.ok ? CodingApprovalListResponse.safeParse(reply.value) : null;
        if (!parsed?.success) {
          setError("Tool approvals are unavailable. The run is stopping; reconnect and retry.");
          void ipc.call("coding.session.cancel", { sessionId });
          return;
        }
        const next = parsed.data.requests.find((request) => request.sessionId === sessionId &&
          request.expiresAt > Date.now() && request.requestId !== answeredApproval.current) ?? null;
        setToolApproval((previous) => previous?.requestId === next?.requestId ? previous : next);
      } finally {
        polling = false;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 250);
    return () => {
      active = false;
      clearInterval(timer);
      if (approvalRunBusy.current) void ipc.call("coding.session.cancel", { sessionId });
    };
  }, [busy, sessionId]);

  const answerToolApproval = useCallback(async (approved: boolean) => {
    if (!toolApproval || approvalDecisionBusy.current) return;
    approvalDecisionBusy.current = true;
    answeredApproval.current = toolApproval.requestId;
    setToolApproval(null);
    try {
      const reply = await ipc.call<{ accepted: boolean }>("coding.session.approve", {
        sessionId: toolApproval.sessionId, requestId: toolApproval.requestId,
        runId: toolApproval.runId, argumentHash: toolApproval.argumentHash, approved,
      });
      if (!reply.ok || reply.value.accepted !== true) {
        setError("This approval is no longer available. The run is stopping; retry the request.");
        void ipc.call("coding.session.cancel", { sessionId: toolApproval.sessionId });
      }
    } finally {
      approvalDecisionBusy.current = false;
    }
  }, [toolApproval]);
  const approveTool = useCallback(() => { void answerToolApproval(true); }, [answerToolApproval]);
  const rejectTool = useCallback(() => { void answerToolApproval(false); }, [answerToolApproval]);

  const memory = useMemoryForget(sessionId, tab === "memory");
  const [traceEvents, setTraceEvents] = useState<readonly TraceEventT[]>([]);
  const [sessions, setSessions] = useState<readonly CodingSessionSummaryT[]>(
    [],
  );
  const [historyEpoch, setHistoryEpoch] = useState(0);
  const [historySelected, setHistorySelected] = useState<SelectedNode | null>(
    null,
  );
  const historyCollapsed = useSidebarCompact();
  // v1.16.0 Phase 2.2 -- per-model inference analytics for the Trace tab.
  const [modelMetrics, setModelMetrics] = useState<
    readonly PerModelMetricSummaryT[]
  >([]);
  // v1.1.0 Phase 7 -- session-replay state: the active session selected from
  // the trace dashboard's left rail, and the optional second session being
  // compared against it (with its own pre-fetched event list).
  const [replaySessionId, setReplaySessionId] = useState<string | null>(null);
  const [compareSessionId, setCompareSessionId] = useState<string | null>(null);
  const [compareEvents, setCompareEvents] = useState<readonly TraceEventT[]>(
    [],
  );
  const sidecar = useSidecarStatus(sidecarStatusOptions);
  const residency = useModelResidency({ rememberedPairs: residencyMemory });
  const pendingPromptRef = useRef<{
    text: string;
    attachments: readonly string[];
  }>({
    text: "",
    attachments: [],
  });
  const modelIdRef = useRef(modelId);
  modelIdRef.current = modelId;
  const userChangedModelRef = useRef(false);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const activeTurn = useRef<{ id: string; sessionId: string | null } | null>(null);
  const turnSequence = useRef(0);
  const resumeSequence = useRef(0);
  const retireTurn = useCallback((): void => {
    const active = activeTurn.current;
    activeTurn.current = null;
    if (!active) return;
    setTurns((previous) => previous.map((turn) => turn.id === active.id ? {
      ...turn, pending: false, rendered: { ...turn.rendered, done: true, finishReason: "aborted" },
    } : turn));
    setBusy(false);
    if (active.sessionId) void ipc.call("coding.session.cancel", { sessionId: active.sessionId });
  }, []);
  useEffect(() => () => {
    resumeSequence.current += 1;
    const active = activeTurn.current;
    activeTurn.current = null;
    if (active?.sessionId) void ipc.call("coding.session.cancel", { sessionId: active.sessionId });
  }, []);
  useEffect(() => {
    const active = activeTurn.current;
    if (active?.sessionId && active.sessionId !== sessionId) retireTurn();
  }, [sessionId, retireTurn]);
  const explorer = useMemo(() => {
    const ipcBackend = createIpcCodingExplorerBackend();
    return createCodingSessionsAsChatExplorer({
      backend: {
        ...ipcBackend,
      },
      getWorkspaceSelection: () => workspaceRef.current,
      getModelId: () => modelIdRef.current,
      onSessionCreated: (session) => {
        setSessionId(session.sessionId);
        setTab("chat");
        setHistorySelected({ kind: "chat", id: session.sessionId });
        setHistoryEpoch((n) => n + 1);
      },
    });
  }, []);

  useEffect(() => {
    if (workspace) return;
    const requestId = ++workspaceHydrationRequest.current;
    void getDefaultWorkspaceRoot().then(
      (home) => {
        if (requestId !== workspaceHydrationRequest.current) return;
        const next = normalizeCodingWorkspaceSelection([home], home);
        if (!next) return;
        setWorkspace(next);
        writeCodingWorkspaceSelection(next);
      },
      (reason) => {
        if (requestId !== workspaceHydrationRequest.current) return;
        setError(
          `Could not load the home workspace: ${reason instanceof Error ? reason.message : String(reason)}`,
        );
      },
    );
  }, [workspace]);

  useEffect(() => {
    let cancelled = false;
    setModelsLoaded(false);
    const source = modelsClientOverride ?? createIpcModelsClient();
    void source.list().then(
      (all) => {
        if (cancelled) return;
        const snap = source.lastSelection ?? null;
        setListedModels(all);
        setSelection(snap);
        const ready = installedForTask(all, "agentic", snap);
        const explicit =
          initialModelId &&
          ready.some((candidate) => candidate.id === initialModelId)
            ? initialModelId
            : null;
        const next =
          explicit ??
          resolveDefaultId(ready, {
            recommended: snap?.recommendedByTask.agentic ?? null,
          });
        if (!userChangedModelRef.current) setModelId(next);
        setModelsLoaded(true);
      },
      () => {
        if (cancelled) return;
        setListedModels([]);
        setSelection(null);
        if (!userChangedModelRef.current) setModelId("");
        setModelsLoaded(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [initialModelId, modelsClientOverride]);

  const ensureSession = useCallback(async (): Promise<string | null> => {
    if (sessionId) return sessionId;
    if (!modelId) {
      setError(
        modelsLoaded
          ? "No installed agent model is ready. Install one in Settings > Models."
          : "Installed models are still loading. Try again in a moment.",
      );
      return null;
    }
    const selectedWorkspace = workspace;
    if (!selectedWorkspace) {
      setError("The home workspace is still loading. Try again in a moment.");
      return null;
    }
    const reply = await ipc.call<CodingSessionStartResponseT>(
      "coding.session.start",
      {
        modelId: foldModelId(modelId),
        title: DEFAULT_SESSION_TITLE,
        workspacePath: selectedWorkspace.primaryRoot,
        workspaceRoots: selectedWorkspace.roots,
        primaryRoot: selectedWorkspace.primaryRoot,
      },
    );
    if (!reply.ok) {
      setError(`Could not start session: ${reply.message}`);
      return null;
    }
    setSessionId(reply.value.sessionId);
    setHistoryEpoch((n) => n + 1);
    return reply.value.sessionId;
  }, [modelId, modelsLoaded, sessionId, workspace]);

  const handleParseDocument = useCallback(
    async (text: string, attachment: string): Promise<void> => {
      const turnId = `parse-${Date.now()}`;
      const userContent = `${text || "(document)"}\n\n[1 attachment]`;
      setTurns((prev) => [
        ...prev,
        {
          id: turnId,
          prompt: userContent,
          createdAt: new Date().toISOString(),
          rendered: { text: "Reading document...", cards: [], done: false },
          pending: true,
          activity: "document-parse",
        },
      ]);
      setBusy(true);
      const patch = (content: string, pending: boolean): void => {
        setTurns((prev) =>
          prev.map((turn) =>
            turn.id === turnId
              ? {
                  ...turn,
                  rendered: { ...turn.rendered, text: content, done: !pending },
                  pending,
                }
              : turn,
          ),
        );
      };
      try {
        const handle = documentClient.parse(
          attachment,
          ({ page, totalPages }) => {
            patch(
              totalPages > 0
                ? `Reading document... page ${page} of ${totalPages}`
                : "Reading document...",
              true,
            );
          },
        );
        const result = await handle.done;
        const body = (result.markdown ?? result.text).trim();
        const header = parsedDocumentHeader(result);
        const parsed =
          body.length > 0
            ? `${header}\n\n${body}`
            : `${header}\n\n(no text found)`;
        const followUp =
          text.trim().length > 0
            ? `\n\nAsk a follow-up question about the parsed text above to send it to the model.`
            : "";
        patch(`${parsed}${followUp}`, false);
      } catch (err) {
        patch(
          `Could not parse the document: ${
            err instanceof Error ? err.message : String(err)
          }`,
          false,
        );
      } finally {
        setBusy(false);
      }
    },
    [documentClient],
  );

  const handleSubmit = useCallback(
    async (
      text: string,
      attachments: readonly string[] = [],
      residencyApproved = false,
    ): Promise<void> => {
      stickNow();
      setError(null);
      if (!residencyApproved) {
        const selectedModel = listedModels.find(
          (candidate) => candidate.id === modelId,
        );
        const verdict = residency.request({
          targetModelId: modelId,
          targetVramGB: modelVramEstimate(selectedModel?.vramGB),
          requestingModule: "coding",
          resident: await residentModelsForSwitch(activeSchedulerJob, modelId),
          freeVramGB: hostVramFreeGB,
          activeJob: busyContextFromScheduler(activeSchedulerJob),
          installed: Boolean(selectedModel?.installed),
        });
        if (verdict.kind === "confirm") {
          pendingPromptRef.current = { text, attachments };
          return;
        }
        if (verdict.kind === "not-installed" || verdict.kind === "defer") {
          const notice =
            verdict.kind === "not-installed"
              ? `${modelId} is not installed. Install it in Settings > Models.`
              : `Cannot load ${modelId} right now: ${verdict.reason}`;
          if (text.trim().length > 0 && attachments.length === 0) {
            setTurns((prev) => [
              ...prev,
              {
                id: `local-${Date.now()}`,
                prompt: text,
                createdAt: new Date().toISOString(),
                rendered: { text: notice, cards: [], done: true },
              },
            ]);
          }
          setError(notice);
          return;
        }
      }
      if (attachments.length > 0) {
        const first = attachments[0];
        if (first !== undefined) {
          await handleParseDocument(text, first);
        }
        return;
      }
      setBusy(true);
      setBudgetReport(null);
      const createdNew = !sessionId;
      // v2.4.9: measured, not estimated. `coding.session.sendMessage` is a
      // single awaited round trip, so the wall clock around it IS the turn.
      const turnStartedAtMs = Date.now();
      const active = { id: `coding-${turnStartedAtMs}-${++turnSequence.current}`, sessionId: null as string | null };
      activeTurn.current = active;
      const ownsTurn = (): boolean => activeTurn.current === active;
      try {
        const id = await ensureSession();
        if (!id) return;
        if (!ownsTurn()) { void ipc.call("coding.session.cancel", { sessionId: id }); return; }
        active.sessionId = id;
        setTurns((previous) => [...previous, { id: active.id, prompt: text, createdAt: new Date().toISOString(), rendered: emptyTurn(), pending: true, activity: "coding-tool-use" }]);
        if (createdNew && text.trim().length > 0) {
          void applyImmediateFallbackTitle({
            sessionId: id,
            prompt: text,
            currentTitle: DEFAULT_SESSION_TITLE,
            rename: (session, title) =>
              explorer.renameChat(session, title, false),
          }).then(
            () => setHistoryEpoch((n) => n + 1),
            () => undefined,
          );
        }
        const received: CodingSessionEventT[] = [];
        let owner: { turnId: string; runId: string } | undefined;
        let terminal = false;
        let streamInvalid = false;
        const reply = await ipc.stream<{
          sessionId: string;
          events: CodingSessionEventT[];
        }>("coding.session.sendMessage", { sessionId: id, message: text,
          ...(contextWindowChoice !== "auto" ? { contextWindowTokens: Number(contextWindowChoice) } : {}),
        }, (raw) => {
          if (!ownsTurn() || terminal || streamInvalid) return;
          const parsed = CodingSessionEnvelope.safeParse(raw);
          if (!parsed.success || parsed.data.sessionId !== id || parsed.data.sequence !== received.length ||
            (owner && (owner.turnId !== parsed.data.turnId || owner.runId !== parsed.data.runId))) {
            streamInvalid = true;
            setError("The coding stream lost its turn identity or order. The run stopped; resume the session before retrying.");
            retireTurn();
            return;
          }
          const frame = parsed.data;
          owner ??= { turnId: frame.turnId, runId: frame.runId };
          received.push(frame.event);
          terminal = frame.event.kind === "done";
          if (terminal) setBusy(false);
          if (frame.event.kind === "requestBudget") setBudgetReport({ sessionId: id, budget: frame.event.budget });
          setTurns((previous) => previous.map((turn) => turn.id === active.id ? {
            ...turn, rendered: applyEvent(turn.rendered, frame.event), pending: !terminal,
            ...(frame.event.kind === "reasoning_delta" ? { reasoningText: reasoningFromCodingEvents(received) } : {}),
          } : turn));
        });
        if (!ownsTurn()) return;
        if (!reply.ok) {
          setError(
            `sendMessage failed: ${formatInferenceError(reply.message)}`,
          );
          return;
        }
        const response = CodingSessionSendMessageResponse.safeParse(reply.value);
        if (!response.success || response.data.sessionId !== id || received.some((event, index) => JSON.stringify(event) !== JSON.stringify(response.data.events[index]))) {
          setError("The coding response did not match its stream. Resume the session before retrying.");
          return;
        }
        const allocation = reply.value.events.filter((event) => event.kind === "requestBudget").at(-1);
        if (allocation?.kind === "requestBudget") {
          const parsed = CodingRequestBudget.safeParse(allocation.budget);
          if (parsed.success) setBudgetReport({ sessionId: id, budget: parsed.data });
          else setError("Nexus could not validate the request budget report. Refresh the session before retrying.");
        }
        const rendered = applyEvents(reply.value.events);
        const usage = usageFromCodingEvents(reply.value.events);
        const reasoningText = reasoningFromCodingEvents(reply.value.events);
        const estimated =
          usage.inputTokens == null &&
          usage.reasoningTokens == null &&
          usage.outputTokens == null;
        const requestUsage: RequestTokenUsageV1 | undefined = estimated
          ? undefined
          : {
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
            };
        setTurns((prev) => prev.map((turn) => turn.id === active.id ? {
            ...turn,
            prompt: text,
            createdAt: new Date().toISOString(),
            rendered,
            pending: false,
            inputTokens: estimated ? estimateTokens(text) : usage.inputTokens,
            reasoningTokens: usage.reasoningTokens,
            reasoningText,
            outputTokens: estimated
              ? estimateTokens(rendered.text)
              : usage.outputTokens,
            tokensEstimated: estimated,
            requestUsage,
            userMessageUsage: estimatedMessageUsage("user", text),
            assistantMessageUsage: estimatedMessageUsage(
              "assistant",
              rendered.text,
              reasoningText,
            ),
            generationSeconds: Math.max(0, (Date.now() - turnStartedAtMs) / 1000),
          } : turn));
        if (createdNew) {
          void refineGeneratedTitle({
            sessionId: id,
            prompt: text,
            rename: (session, title) =>
              explorer.renameChat(session, title, false),
            isStillAutoTitle: async () => {
              const chat = await Promise.resolve(explorer.getChat(id));
              return chat?.userRenamed !== true;
            },
          }).then(
            () => setHistoryEpoch((n) => n + 1),
            () => undefined,
          );
        }
      } finally {
        if (ownsTurn()) {
          activeTurn.current = null;
          setBusy(false);
          setTurns((previous) => previous.map((turn) => turn.id === active.id && turn.pending ? {
            ...turn, pending: false, rendered: { ...turn.rendered, done: true, finishReason: "error" },
          } : turn));
        }
      }
    },
    [
      activeSchedulerJob,
      contextWindowChoice,
      ensureSession,
      explorer,
      handleParseDocument,
      hostVramFreeGB,
      listedModels,
      modelId,
      residency,
      retireTurn,
      sessionId,
      stickNow,
    ],
  );

  const handleCancel = useCallback(async (): Promise<void> => {
    retireTurn();
  }, [retireTurn]);

  const handleNewSession = useCallback(async (): Promise<void> => {
    retireTurn();
    resumeSequence.current += 1;
    if (sessionId) {
      await ipc.call("coding.session.cancel", { sessionId });
    }
    setSessionId(null);
    setTurns([]);
    setBusy(false);
    setError(null);
  }, [sessionId, retireTurn]);

  const prepareWorkspaceChange = useCallback(async (): Promise<boolean> => {
    if (!sessionId) return true;
    if (
      busy &&
      !window.confirm(
        "This session is still running with its current folders. Stop it and switch to the new workspace?",
      )
    ) {
      return false;
    }
    await handleNewSession();
    setHistorySelected(null);
    return true;
  }, [busy, handleNewSession, sessionId]);

  const persistWorkspace = useCallback(
    (next: CodingWorkspaceSelection): void => {
      workspaceHydrationRequest.current += 1;
      workspaceRef.current = next;
      setWorkspace(next);
      writeCodingWorkspaceSelection(next);
    },
    [],
  );

  const handleReplacePrimary = useCallback(
    async (paths: readonly string[]): Promise<void> => {
      if (!(await prepareWorkspaceChange())) return;
      const current = workspaceRef.current;
      const oldPrimary = current?.primaryRoot;
      const tail = current?.roots.filter((root) => root !== oldPrimary) ?? [];
      const next = normalizeCodingWorkspaceSelection(
        [...paths, ...tail],
        paths[0],
      );
      if (next) persistWorkspace(next);
    },
    [persistWorkspace, prepareWorkspaceChange],
  );

  const handleAddRoots = useCallback(
    async (paths: readonly string[]): Promise<void> => {
      if (!(await prepareWorkspaceChange())) return;
      const current = workspaceRef.current;
      const next = normalizeCodingWorkspaceSelection(
        [...(current?.roots ?? []), ...paths],
        current?.primaryRoot ?? paths[0],
      );
      if (next) persistWorkspace(next);
    },
    [persistWorkspace, prepareWorkspaceChange],
  );

  const handleRemoveRoot = useCallback(
    async (path: string): Promise<void> => {
      const current = workspaceRef.current;
      if (!current || current.roots.length <= 1 || path === current.primaryRoot)
        return;
      if (!(await prepareWorkspaceChange())) return;
      const next = normalizeCodingWorkspaceSelection(
        current.roots.filter((root) => root !== path),
        current.primaryRoot,
      );
      if (next) persistWorkspace(next);
    },
    [persistWorkspace, prepareWorkspaceChange],
  );

  const reloadSessions = useCallback(async (): Promise<void> => {
    const reply = await ipc.call<CodingSessionListResponseT>(
      "coding.sessions.list",
      {},
    );
    if (reply.ok) setSessions(reply.value.sessions);
  }, []);

  const handleResume = useCallback(
    async (id: string): Promise<void> => {
      retireTurn();
      const selection = ++resumeSequence.current;
      setError(null);
      const reply = await ipc.call<CodingSessionResumeResponseT>(
        "coding.session.resume",
        {
          sessionId: id,
        },
      );
      if (selection !== resumeSequence.current) return;
      if (!reply.ok) {
        setSessionId(null);
        setTurns([]);
        setTab("chat");
        setError(`Could not resume session: ${reply.message}`);
        return;
      }
      setSessionId(id);
      if (reply.value.session.modelId) setModelId(reply.value.session.modelId);
      const resumedWorkspace = normalizeCodingWorkspaceSelection(
        reply.value.session.workspaceRoots ?? [],
        reply.value.session.primaryRoot,
      );
      if (resumedWorkspace) persistWorkspace(resumedWorkspace);
      setHistorySelected({ kind: "chat", id });
      const restored = reply.value.turns ?? [];
      if (restored.length > 0) {
        setTurns(
          restored.map((turn, index) => ({
            id: `${id}-${index}`,
            prompt: turn.prompt,
            rendered: { text: turn.assistantText, cards: turn.toolHistory?.cards.map(card => ({ ...card })) ?? [], done: true, finishReason: turn.finishReason },
            inputTokens: turn.inputTokens ?? null,
            reasoningTokens: turn.reasoningTokens ?? null,
            reasoningText: turn.reasoningText ?? null,
            outputTokens: turn.outputTokens ?? null,
            tokensEstimated: turn.tokensEstimated,
            requestUsage: turn.requestUsage,
            userMessageUsage: turn.userMessageUsage,
            assistantMessageUsage: turn.assistantMessageUsage,
            createdAt: turn.createdAt,
          })),
        );
      } else {
        setTurns(
          reply.value.messages.map((prompt, index) => ({
            id: `${id}-${index}`,
            prompt,
            rendered: { text: "", cards: [], done: true },
          })),
        );
      }
      setTab("chat");
    },
    [persistWorkspace, retireTurn],
  );

  useEffect(() => {
    if (tab !== "activity") return;
    let retired = false;
    const selected = replaySessionId ?? sessionId;
    setTraceEvents([]);
    const refresh = async (): Promise<void> => {
      const reply = await ipc.call<CodingTraceSubscribeResponseT>("coding.trace.subscribe", selected ? { sessionId: selected } : {});
      if (retired) return;
      if (reply.ok) setTraceEvents(reply.value.events);
      else setError("Could not load activity: " + reply.message);
    };
    void refresh();
    const timer = setInterval(() => { void refresh(); }, 2_000);
    return () => { retired = true; clearInterval(timer); };
  }, [tab, replaySessionId, sessionId]);

  useEffect(() => {
    if (tab !== "activity" || !compareSessionId) return;
    let retired = false;
    setCompareEvents([]);
    const refresh = async (): Promise<void> => {
      const reply = await ipc.call<CodingTraceSubscribeResponseT>("coding.trace.subscribe", { sessionId: compareSessionId });
      if (retired) return;
      if (reply.ok) setCompareEvents(reply.value.events);
      else setError("Could not load comparison activity: " + reply.message);
    };
    void refresh();
    const timer = setInterval(() => { void refresh(); }, 2_000);
    return () => { retired = true; clearInterval(timer); };
  }, [tab, compareSessionId]);

  // v1.16.0 Phase 2.2 (adoption item A2) -- the Activity tab also loads per-model
  // inference analytics (tokens/sec, TTFT, memory). Read on tab activation like
  // the other trace data; the registry is in-process in the sidecar, so this is
  // a cheap local read with no disk or network access.
  useEffect(() => {
    if (tab !== "activity") return;
    void ipc
      .call<MetricsInferenceResponseT>("metrics.inference", {})
      .then((r) => {
        if (r.ok) setModelMetrics(r.value.perModel);
      });
  }, [tab]);

  // v1.1.0 Phase 7.1 -- the Trace tab also needs the session list so the
  // user can pick a session to replay or compare. Reload it whenever the
  // Trace tab becomes active.
  useEffect(() => {
    if (tab !== "activity") return;
    void ipc
      .call<CodingSessionListResponseT>("coding.sessions.list", {})
      .then((r) => {
        if (r.ok) setSessions(r.value.sessions);
      });
  }, [tab]);

  // v1.1.0 Phase 7.1 -- selecting a session in the trace dashboard loads
  // that session's events into the scrubber.
  const handleReplaySelect = useCallback((id: string): void => {
    setReplaySessionId(id);
    setCompareSessionId(null);
    setCompareEvents([]);
  }, []);

  const handleCompareSelect = useCallback((id: string): void => {
    setCompareSessionId(id);
  }, []);

  const handleCloseCompare = useCallback((): void => {
    setCompareSessionId(null);
    setCompareEvents([]);
  }, []);

  const compareSummary = useMemo<CodingSessionSummaryT | null>(() => {
    if (!compareSessionId) return null;
    return sessions.find((s) => s.sessionId === compareSessionId) ?? null;
  }, [sessions, compareSessionId]);

  const tabButtonStyle = useMemo(
    () =>
      (active: boolean): React.CSSProperties => ({
        padding: "var(--space-2) var(--space-3)",
        background: active ? "var(--bg-1)" : "transparent",
        color: active ? "var(--fg-0)" : "var(--fg-muted)",
        border: "1px solid var(--border-1)",
        borderBottom: active
          ? "1px solid var(--bg-1)"
          : "1px solid var(--border-1)",
        cursor: "pointer",
      }),
    [],
  );

  const pickerModel = useMemo(
    () => listedModels.find((candidate) => candidate.id === modelId),
    [listedModels, modelId],
  );
  // Ollama loads a model on its first request and reports no progress, so the
  // watch infers it from residency plus the VRAM claimed since it began.
  const modelLoadState = useModelLoadWatch({
    active: busy,
    modelId: modelId || null,
    modelVramGB: pickerModel?.vramGB ?? null,
  });
  const codingModelLoad = useMemo(
    () =>
      modelLoadState.loading
        ? {
            progress: {
              step: 0,
              total: 0,
              stage: "loading",
              ...(modelLoadState.pct !== null
                ? { loadedBytes: modelLoadState.pct, totalBytes: 100 }
                : {}),
            } satisfies ChatMessage["progress"],
            estimateSeconds: estimateModelLoadSeconds(pickerModel?.vramGB ?? null),
          }
        : undefined,
    [modelLoadState.loading, modelLoadState.pct, pickerModel?.vramGB],
  );
  const transcriptMessages = useMemo(
    () => turnsToMessages(turns, busy, codingModelLoad),
    [turns, busy, codingModelLoad],
  );

  const contextUsage = useMemo(
    () => composerSessionUsage(transcriptMessages, pickerModel),
    [transcriptMessages, pickerModel],
  );
  // v2.17.0 T063 (DF-98): once the sidecar has accounted a request, the meter
  // shows that complete request (input, reply reserve, framing) against the
  // window it was sized for, with what fills it on hover.
  const budgetUsage = useMemo<SessionContextUsage | null>(() => {
    if (!requestBudget) return null;
    const percent = (requestBudget.totalReservedTokens / requestBudget.contextWindowTokens) * 100;
    return {
      usedTokens: requestBudget.totalReservedTokens,
      percent,
      atOrAbove80: percent >= 80,
      estimated: true,
      denominatorKind: "llm",
    };
  }, [requestBudget]);
  const composerUsage = budgetUsage ?? contextUsage;
  const budgetBreakdown = useMemo(() => {
    const parts = requestBudget?.categoryTokens;
    if (!requestBudget || !parts) return undefined;
    return [
      { label: "System policy", tokens: parts.policy },
      { label: "Selected skill", tokens: parts.skill },
      { label: "Memory", tokens: parts.memory },
      { label: "History", tokens: parts.history },
      { label: "Tool schemas", tokens: parts.tools },
      { label: "Task and turns", tokens: parts.task },
      { label: "Reply reserve", tokens: requestBudget.reservedOutputTokens },
      { label: "Framing", tokens: requestBudget.framingReserveTokens },
    ];
  }, [requestBudget]);

  useEffect(() => {
    setReview(null);
    setRestartOffer(false);
    setLastRestart(null);
    if (!sessionId || busy) return;
    let retired = false;
    void ipc.call("coding.session.restartFresh", { sessionId, statusOnly: true }).then(reply => {
      if (retired || !reply.ok) return;
      const status = RestartResult.safeParse(reply.value);
      if (!status.success || status.data.sessionId !== sessionId) return;
      setRestartOffer(status.data.offer === true);
      setLastRestart(status.data.created ?? null);
    });
    return () => { retired = true; };
  }, [sessionId, busy]);

  async function restartFresh(confirm: boolean) {
    if (!sessionId || busy || restartPending || (confirm && !review?.key)) return;
    setRestartPending(true);
    try {
      const reply = await ipc.call("coding.session.restartFresh", {
        sessionId, ...(confirm ? { key: review?.key, text: review?.text } : {}),
      });
      if (sessionIdRef.current !== sessionId) return;
      if (!reply.ok) { setError(reply.message); return; }
      const result = RestartResult.parse(reply.value);
      if (result.sessionId !== sessionId) throw new Error("Restart session changed.");
      if (result.created) {
        setReview(null);
        await handleResume(result.created);
      } else setReview(result);
    } catch (error) { setError(String(error)); }
    finally { setRestartPending(false); }
  }

  return (
    <section
      data-testid="coding-page"
      style={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
        color: "var(--fg-0)",
      }}
    >
      {sessionId && tab === "chat" && <details key={sessionId} open={restartOffer || !!lastRestart}>
        <summary>Session actions</summary>
        <button type="button" disabled={busy || restartPending} onClick={() => void restartFresh(false)}
          style={restartOffer ? { fontWeight: 700, borderColor: "currentColor" } : undefined}>
          Restart fresh
        </button>
        {lastRestart && <button type="button" disabled={busy} onClick={() => void handleResume(lastRestart)}>Open restarted session</button>}
      </details>}
      {review && review.sessionId === sessionId && !busy && (
        <dialog aria-label="Restart fresh" ref={node => { if (node && !node.open) { if (node.showModal) node.showModal(); else node.open = true; } }}
          style={{ width: "min(38rem, calc(100vw - 2rem))", boxSizing: "border-box", margin: "auto", padding: "1rem", overflowWrap: "anywhere" }}
          onCancel={event => { event.preventDefault(); if (!restartPending) setReview(null); }}>
          <h2>Restart fresh</h2>
          <textarea aria-label="Reviewed lessons" rows={16} value={review.text ?? ""}
            style={{ display: "block", width: "100%", boxSizing: "border-box", resize: "vertical", marginBlock: "0.75rem" }}
            onChange={event => setReview({ ...review, text: event.target.value })} />
          {review.removed?.map((line,i) => <p key={i}>Removed: {line}</p>)}
          {review.files?.map(path => <p key={path}>{path} not reverted (discard them in git if needed)</p>)}
          {review.terminal && <p>Changes made by terminal commands are not listed.</p>}
          <button type="button" disabled={restartPending || !review.text?.trim()} onClick={() => void restartFresh(true)}>Confirm</button>
          <button type="button" disabled={restartPending} onClick={() => setReview(null)}>Cancel</button>
        </dialog>
      )}
      {toolApproval ? (
        <ConfirmDialog
          testId="coding-tool-approval"
          title="Tool Approval"
          confirmLabel="Approve once"
          cancelLabel="Reject"
          onConfirm={approveTool}
          onCancel={rejectTool}
          body={<><p>{toolApproval.summary}</p><p>{toolApproval.detail}</p><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "16rem", overflow: "auto" }}>{toolApproval.argumentsJson}</pre><Button variant="ghost" onClick={() => void handleCancel()}>Stop run</Button></>}
        />
      ) : null}
      {memory.approval && !toolApproval ? (
        <ConfirmDialog
          testId="coding-memory-forget"
          title="Forget Memory"
          confirmLabel="Forget"
          cancelLabel="Cancel"
          onConfirm={() => void memory.decide("approve")}
          onCancel={() => void memory.decide("cancel")}
          body={<><p>{memory.approval.description}</p><p>{memory.approval.detail}</p><Button variant="ghost" onClick={() => void memory.decide("reject")}>Reject</Button></>}
        />
      ) : null}
      <SidebarHistorySlot>
        <div
          data-testid="coding-history-pane"
          aria-label="Agent sessions"
          data-history-collapsed={historyCollapsed ? "true" : "false"}
          style={{
            flex: 1,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
          }}
        >
          {sidecar.isDown ? (
            <p
              data-testid="coding-history-empty"
              style={{
                margin: 0,
                padding: "var(--space-3)",
                color: "var(--fg-muted)",
              }}
            >
              {CODING_FOLDER_TREE_COPY.emptyHint}
            </p>
          ) : (
            <FolderTree
              client={explorer}
              selected={historySelected}
              onSelect={setHistorySelected}
              onOpenChat={(chat: Chat) => void handleResume(chat.id)}
              onChange={() => void reloadSessions()}
              defaultModelId={modelId}
              copy={CODING_FOLDER_TREE_COPY}
              storageKey="nexus.coding.expanded"
              refreshToken={historyEpoch}
              collapsed={historyCollapsed}
              readOnlyFolders={true}
              expandTopLevelOnLoad={true}
              retryLoadError={true}
              getFolderTitle={(folder) => folder.icon?.trim() || folder.name}
              onBeforeSessionDisposition={async (id) => {
                if (sessionIdRef.current === id && busy) {
                  const reply = await ipc.call("coding.session.cancel", {
                    sessionId: id,
                  });
                  if (!reply.ok) throw new Error(reply.message);
                }
              }}
              onSessionDisposition={(id) => {
                if (sessionIdRef.current !== id) return;
                sessionIdRef.current = null;
                setSessionId(null);
                setTurns([]);
                setHistorySelected(null);
                setBusy(false);
                setError(null);
                pendingPromptRef.current = { text: "", attachments: [] };
              }}
            />
          )}
        </div>
      </SidebarHistorySlot>
      <div
        style={{
          flex: 1,
          display: "flex",
          flexDirection: "column",
          minWidth: 0,
          minHeight: 0,
          padding: "var(--space-4)",
          gap: "var(--space-3)",
        }}
      >
        <header
          data-testid="coding-workspace-header"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "var(--space-2)",
          }}
        >
          <div
            data-testid="coding-workspace-controls"
            style={{ flex: "1 1 28rem", minWidth: 0 }}
          >
            <WorkspaceSelector
              selection={workspace}
              onReplacePrimary={handleReplacePrimary}
              onAdd={handleAddRoots}
              onRemove={handleRemoveRoot}
              onError={(message) =>
                setError(`Could not select workspace folder: ${message}`)
              }
            />
          </div>
          <div
            data-testid="coding-tabs"
            role="tablist"
            aria-label="Agent workspace views"
            style={{ display: "flex", gap: 0, marginLeft: "auto" }}
          >
            {(["chat", "memory", "activity"] as const).map((t) => (
              <button
                key={t}
                type="button"
                role="tab"
                data-testid={`coding-tab-${t}`}
                aria-selected={tab === t}
                title={
                  t === "chat"
                    ? "Conversation and agent output"
                    : t === "memory"
                      ? "Knowledge saved or indexed for these workspace folders"
                      : "Tools, approvals, and runtime events for this workspace"
                }
                onClick={() => setTab(t)}
                style={tabButtonStyle(tab === t)}
              >
                {t[0]?.toUpperCase()}
                {t.slice(1)}
              </button>
            ))}
          </div>
        </header>

        {error && (
          <p
            data-testid="coding-error"
            role="alert"
            style={{ color: "var(--accent-danger, #f55)" }}
          >
            {error}
          </p>
        )}

        {residency.pending ? (
          <ModelSwitchDialog
            pending={residency.pending}
            testId="coding-model-switch-dialog"
            onResolve={(resolution) => {
              const resolved = residency.resolvePending(resolution);
              if (resolved && resolved.kind !== "confirm") {
                const resumed = pendingPromptRef.current;
                pendingPromptRef.current = { text: "", attachments: [] };
                void handleSubmit(resumed.text, resumed.attachments, true);
              }
            }}
            onExpire={() => residency.dismissPending()}
          />
        ) : null}

        {sidecar.isDown && (
          <SidecarDownBanner
            status={sidecar.status}
            restarting={sidecar.restarting}
            restartError={sidecar.restartError}
            onRestart={() => void sidecar.restart()}
            context="Coding cannot reach the local backend."
            testId="coding-sidecar-down"
          />
        )}

        <div
          data-testid="transcript-scroll"
          ref={scrollRef}
          onScroll={onScroll}
          style={{ flex: 1, overflow: "auto" }}
        >
          {tab === "chat" && (
            <div data-testid="coding-chat">
              <MessageList
                messages={transcriptMessages}
                enableTools={true}
                emptyMessage={
                  "Start by asking a question, attaching a document, or typing / for commands."
                }
              />
            </div>
          )}
          {tab === "memory" && (
            <section data-testid="coding-memory" aria-label="Workspace memory">
              <p style={{ color: "var(--fg-muted)", marginTop: 0 }}>
                Knowledge saved or indexed for these workspace folders.
              </p>
              <MemoryCompressionPanel onCompress={path => handleSubmit("/memory-compress " + path)} />
              <MemoryPanel snapshot={memory.snapshot} error={memory.error} busy={memory.busy} onForget={sessionId ? memory.forget : undefined} />
            </section>
          )}
          {tab === "activity" && (
            <section data-testid="coding-activity" aria-label="Agent activity">
              <p style={{ color: "var(--fg-muted)", marginTop: 0 }}>
                Tools, approvals, and runtime events for this workspace.
              </p>
              <TraceDashboardPanel
                events={traceEvents}
                sessions={sessions}
                modelMetrics={modelMetrics}
                activeSessionId={replaySessionId}
                onSelectSession={(id) => void handleReplaySelect(id)}
                compareSession={compareSummary}
                compareEvents={compareEvents}
                onPickCompareSession={(id) => void handleCompareSelect(id)}
                onCloseCompare={handleCloseCompare}
              />
            </section>
          )}
        </div>

        {tab === "chat" && (
          <footer
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "var(--space-2)",
            }}
          >
            <CodingInput
              disabled={busy}
              streaming={busy}
              onSubmit={handleSubmit}
              onStop={() => void handleCancel()}
            />
            {/*
              v2.17.0: one compact control row under the composer (operator ask:
              "use less space, be better structured"). The estimate sentence is
              announced, not drawn: the meter and its breakdown already show it,
              and Auto names the window it resolved to.
            */}
            {requestBudget ? (
              <div data-testid="coding-request-budget" role="status" style={VISUALLY_HIDDEN}>
                Estimated request: {(requestBudget.estimatedInputTokens + requestBudget.framingReserveTokens).toLocaleString()} input + {requestBudget.reservedOutputTokens.toLocaleString()} reply, window {requestBudget.contextWindowTokens.toLocaleString()} tokens ({requestBudget.contextSource === "loaded" ? "active" : "requested"})
              </div>
            ) : null}
            {requestBudget?.memoryNotice && <div role="status">{requestBudget.memoryNotice}</div>}
            <ComposerContextRow
              usage={composerUsage}
              {...(budgetBreakdown ? { breakdown: budgetBreakdown } : {})}
              quickControls={
                <StudioInlineControl label="Window" width="8.5rem">
                  <Select label="Context window" value={contextWindowChoice} disabled={busy || !modelId}
                    title="Applies to the next request. Nexus checks the supported model limit."
                    style={COMPACT_CONTROL}
                    onChange={(event) => { setContextWindowChoice(event.target.value); setBudgetReport(null); }}>
                    <option value="auto">{requestBudget && contextWindowChoice === "auto" ? `Auto (${requestBudget.contextWindowTokens.toLocaleString()})` : "Auto"}</option>
                    {[4_096, 8_192, 16_384, 32_768].filter((value) => {
                      const limit = pickerModel?.contextWindowIn ?? pickerModel?.contextWindow;
                      return typeof limit !== "number" || limit <= 0 || value <= limit;
                    }).map((value) => <option key={value} value={value}>{value.toLocaleString()} tokens</option>)}
                  </Select>
                </StudioInlineControl>
              }
              {...(sessionId ? {
                trailing: (
                  <div style={{ display: "flex", alignItems: "center", gap: "var(--space-1)" }}>
                    <button
                      type="button"
                      data-testid="coding-new-session"
                      onClick={() => void handleNewSession()}
                      title={composerUsage.atOrAbove80
                        ? `This session is at ${Math.floor(Math.max(0, composerUsage.percent ?? 0) + 1e-9)}% of context. A new session keeps this transcript.`
                        : "Start a new session; this transcript is kept."}
                      style={{ ...COMPACT_BUTTON, color: "var(--fg-0)", borderColor: composerUsage.atOrAbove80 ? "var(--status-warn)" : COMPACT_BUTTON.borderColor }}
                    >
                      New session
                    </button>
                    <button
                      type="button"
                      data-testid="coding-cancel"
                      onClick={() => void handleCancel()}
                      title="Stop the running turn in this session."
                      style={{ ...COMPACT_BUTTON, background: "transparent", color: "var(--fg-muted)" }}
                    >
                      Cancel
                    </button>
                  </div>
                ),
              } : {})}
            >
              {!modelsLoaded ? (
                <span
                  data-testid="coding-model-loading"
                  style={{ color: "var(--fg-muted)" }}
                >
                  Loading models...
                </span>
              ) : (
                <QuickModelSwitcher
                  testId="coding-model-select"
                  models={listedModels}
                  taskType="llm"
                  catalogTab="agentic"
                  ownedIds={ownedIdSet(selection)}
                  hostVramGB={hostVramGB}
                  recommendOrder={recommendOrderForTask(selection, "agentic")}
                  value={modelId}
                  onChange={(nextModelId) => {
                    userChangedModelRef.current = true;
                    setModelId(nextModelId);
                  }}
                  onGetMoreModels={onGetMoreModels}
                  disabled={Boolean(sessionId)}
                />
              )}
            </ComposerContextRow>
          </footer>
        )}
      </div>
    </section>
  );
}
