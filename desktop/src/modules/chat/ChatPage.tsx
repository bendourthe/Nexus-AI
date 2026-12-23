import { formatVideoEvidence, spreadFrames, type VideoSample, type TimedFrame } from "../../../../core/chat/videoEvidenceText";
import { launchEnabled, markLaunch } from "../../lib/launchMarks";
/**
 * v1.0.0 Phase 4.4 -- Local Chatbot Explorer page.
 *
 * The Chat module's top-level page. Hosts:
 *   - sidebar-hosted `<FolderTree>` (drag-drop, context menu, keyboard nav)
 *   - main pane: shared chat shell (`<MessageList>`, `<MediaComposer>`)
 *   - compact model switcher under the composer (installed-and-ready LLMs + Get more models)
 *   - tools always on (confirmation and sandbox still gate execution)
 *
 * v2.2.0 Phase 5 (5.1): the page persists through the sidecar's SQLite store
 * when running inside Tauri, falling back to the in-memory client elsewhere.
 * Historically (Phase 4 stub):
 * the IPC-backed client lands once the sidecar shared-core build closes
 * known-gap 3.P1.N.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DurableTranscript, TranscriptMutationResult } from "../../../../modules/chat/storage/ChatExplorerStore.types";
import type { TranscriptOwner } from "../../../../core/chat/transcript";
import {
  addPersona,
  findPersona,
  loadPersonas,
  savePersonas,
  validatePersona,
  type Persona,
} from "../../shared/persona/personaLibrary";
import { useDismissOnOutside } from "../../shared/ui/useDismissOnOutside";
import {
  FolderTree,
  CHAT_FOLDER_TREE_COPY,
  type SelectedNode,
} from "./FolderTree";
import {
  SidebarHistorySlot,
  SIDEBAR_COMPACT_STORAGE_KEY,
  useSidebarCompact,
} from "../../components/SidebarHistoryHost";
import { InMemoryChatExplorerClient } from "./chatExplorerClient";
import {
  createIpcChatExplorerAdapter,
  tauriAvailable,
} from "./ipcChatExplorerClient";
import type { AsyncChatExplorerClient } from "./chatExplorerClient";
import {
  createChatIpcClient,
  joinChatReasoning,
  joinChatReply,
  usageFromChatEvents,
  type ChatSessionClient,
} from "./chatIpcClient";
import { formatChatTurnError } from "../../lib/inferenceRpcError";
import { estimateModelLoadSeconds } from "../../shared/chat/generationProgress";
import type { Chat, ChatMessageRecord } from "./types";
import { accountContext } from "../../../../core/chat/contextAccounting";
import { sharedCompactionLease } from "../../../../core/chat/compactionLease";
import { compactThread } from "../../../../core/chat/compactionSnapshot";
import {
  ComposerContextRow,
  CompactControl,
  ContextUsage,
  MediaComposer,
  MessageList,
  composerSessionUsage,
  isoTimestampFromMillis,
  useStickToBottom,
  withLiveTimestamp,
  type ChatMessage,
} from "../../shared/chat";
import {
  chatComposerAccept,
  imageAttachmentAffordance,
  audioAttachmentCopy,
} from "../../shared/chat/modalityGating";
import { partitionAttachments } from "../../shared/chat/classifyAttachment";
import { stripDataUrlPrefix, mimeFromDataUrl } from "../../shared/chat/dataUrl";
import {
  modelAcceptsVision,
  nonVisionAttachmentGuidance,
  resolveVisualTokenBudget,
} from "../../../../core/chat/vision";
import { estimateTokens } from "../../../../core/chat/sessionContextUsage";
import {
  enforceVisualBudget,
  capVideoFrames,
} from "../../../../core/chat/visualBudget";
import { recordMultimodalTurn } from "../../../../core/memory/multimodalSurrogate";
import type { EpisodicMemory } from "../../../../core/memory/MemoryHub";
import { redactSecrets } from "../../../../core/observability/redactSecrets";
import { estimatedMessageUsage } from "../../../../core/chat/tokenUsage";
import { foldModelId } from "../../../../core/registry/modelAliases";
import { DEFAULT_MODEL_ID, FRONTEND_MODELS } from "../coding/models";
import { createIpcDocumentClient, parsedDocumentHeader, type DocumentClient } from "./documentClient";
import { createIpcAudioClient, type AudioClient } from "./audioClient";
import { useSpokenReply } from "./useSpokenReply";
import {
  createBrowserMicRecorder,
  type MicRecorder,
} from "../../shared/chat/micRecorder";
import {
  fallbackTitle,
  DEFAULT_SESSION_TITLE,
} from "../../../sidecar/src/chat/titleGenerator";
import {
  labelSttTranscript,
  STT_TRANSCRIPT_ORIGIN,
} from "./transcriptProvenance";
import {
  INITIAL_VOICE_LOOP,
  reduceVoiceLoop,
  shouldStopTts,
  type VoiceCaptureMode,
  type VoiceLoopState,
} from "./voiceLoop";
import { QuickModelSwitcher } from "../../shared/models/QuickModelSwitcher";
import { SETTINGS_MODELS_PATH } from "../../shared/models/installedFeed";
import {
  installedForTask,
  ownedIdSet,
  recommendOrderForTask,
  resolveDefaultId,
  snapshotForOwnedIds,
  type SelectionSnapshot,
} from "../../shared/models/selectionPolicy";
import { createIpcModelsClient } from "../../pages/settings/ipcModelsClient";
import type { ListedModelDto } from "../../pages/settings/modelsTypes";
import { SidecarDownBanner } from "../../components/SidecarDownBanner";
import {
  useSidecarStatus,
  type UseSidecarStatusOptions,
} from "../../lib/sidecarStatus";
import { useModelResidency } from "../../shared/models/useModelResidency";
import * as chatTurns from "./chatTurns";
import { ConfirmDialog } from "../../shared/ui/ConfirmDialog";
import { Button } from "../../components/ui";
import { FolderMemoryDialog } from "./FolderMemoryDialog";
import { ChatSearchPanel } from "./ChatSearchPanel";
import { chatContextCeiling } from "../../../../core/chat/chatContextWindow";
import { gpuSwitchBody, gpuSwitchTitle } from "../../shared/models/gpuBusy";
import {
  askBeforeModelSwitch,
  setAskBeforeModelSwitch,
} from "../../shared/models/modelSwitchPreference";
import {
  useModelLoadWatch,
  warmModel,
} from "../../shared/models/modelLoadWatch";
import { ModelSwitchDialog } from "../../shared/models/ModelSwitchDialog";
import {
  busyContextFromScheduler,
  modelVramEstimate,
  residentModelsForSwitch,
  type ResidencySessionMemory,
  type SchedulerActiveJob,
} from "../../shared/models/schedulerResidency";

/** Not a picker feed. Placeholders until `models.list` + snapshot return. */
const FALLBACK_LLMS: readonly ListedModelDto[] = FRONTEND_MODELS.map((m) => ({
  id: m.id,
  displayName: m.displayName,
  type: "llm" as const,
  installed: false,
  source: "registry" as const,
  modalities: ["text"] as const,
}));

/** @deprecated v2.4.2: chat collapse is the sidebar compact toggle. */
export const CHATS_PANE_STORAGE_KEY = SIDEBAR_COMPACT_STORAGE_KEY;

export interface ChatPageProps {
  /** Optional client override (tests inject an InMemoryChatExplorerClient). */
  client?: AsyncChatExplorerClient;
  /** Optional chat-session client override (tests inject a fake; default: IPC). */
  chatSession?: ChatSessionClient;
  /** Default model id used when starting a fresh chat. */
  defaultModelId?: string;
  /**
   * v1.16.0 Phase 3 (adoption item A5) -- document-parse client. Tests inject
   * the in-memory one; production talks to the sidecar's `ocr.*` IPC.
   */
  documentClient?: DocumentClient;
  /** Deep-link out to Settings > Models when no document model is installed. */
  onGetMoreModels?: () => void;
  /**
   * v1.16.0 Phase 5 (A4) -- installed-model feed for the compact switcher.
   * Tests inject a fake; production talks to the sidecar `models.list` IPC.
   */
  modelsClient?: {
    list(): Promise<readonly ListedModelDto[]>;
    lastSelection?: SelectionSnapshot | null;
  };
  /**
   * v2.1.0 Phase 4 -- turn a video data URL into still frames. Tests inject
   * a stub; production can wire ffmpeg. Missing sampler skips the video
   * with a notice rather than sending container bytes to the model.
   */
  sampleVideoFrames?: (
    dataUrl: string,
  ) => Promise<VideoSample>;
  /**
   * v2.1.0 Phase 4 -- optional episodic hub so non-text turns are indexed by
   * a redacted caption surrogate. Tests inject InMemoryMemoryHub.
   */
  memoryHub?: { episodic: Pick<EpisodicMemory, "record"> };
  /**
   * v2.0.0 Phase 1 -- local STT/TTS client. Tests inject an in-memory fake;
   * production talks to sidecar `audio.*` IPC.
   */
  audioClient?: AudioClient;
  /** Optional TTS playback (tests inject a no-op). */
  playAudio?: (dataUrl: string, signal: AbortSignal) => Promise<void>;
  /** Tests inject a fake mic; production uses getUserMedia. */
  voiceMicRecorder?: import("../../shared/chat/micRecorder").MicRecorder;
  /** v2.2.2 -- test seam for the backend-down banner. */
  sidecarStatus?: UseSidecarStatusOptions;
  /** v2.2.3 Phase 5 -- submit-time GPU occupancy inputs. */
  hostVramFreeGB?: number | null;
  /** Host VRAM total so the picker uses installer recommend order. */
  hostVramGB?: number | null;
  activeSchedulerJob?: SchedulerActiveJob | null;
  residencyMemory?: ResidencySessionMemory;
  /** v2.17.0 T060: open this chat (continuation) on arrival, e.g. from a search hit. */
  openChatId?: string;
}

export function ChatPage({
  client: clientOverride,
  chatSession: chatSessionOverride,
  defaultModelId = DEFAULT_MODEL_ID,
  documentClient: documentClientOverride,
  onGetMoreModels,
  modelsClient: modelsClientOverride,
  audioClient: audioClientOverride,
  playAudio: playAudioOverride,
  voiceMicRecorder,
  sampleVideoFrames,
  memoryHub,
  sidecarStatus: sidecarStatusOptions,
  hostVramFreeGB = null,
  hostVramGB = null,
  activeSchedulerJob = null,
  residencyMemory,
  openChatId,
}: ChatPageProps = {}): JSX.Element {
  // The client survives re-renders but is recreated per ChatPage instance.
  // Tests can inject one via the prop so they observe state changes.
  const [internalClient] = useState<AsyncChatExplorerClient>(
    // v2.2.0 Phase 5 (5.1): the app now persists to SQLite through the sidecar
    // (closes 3.P1.N). The in-memory client remains the fallback for tests and
    // for running outside Tauri, where there is no sidecar to talk to.
    // v2.2.3 Phase 1 (1.1): the IPC client is wrapped in an adapter that
    // actually satisfies the contract FolderTree/ChatPage consume; the old
    // double cast onto the sync interface crashed on first paint (U7).
    () =>
      clientOverride ??
      (tauriAvailable()
        ? createIpcChatExplorerAdapter()
        : new InMemoryChatExplorerClient()),
  );
  const client = clientOverride ?? internalClient;
  const sidecar = useSidecarStatus(sidecarStatusOptions);
  const [chatSession] = useState<ChatSessionClient>(
    () => chatSessionOverride ?? createChatIpcClient(),
  );
  // Per-chat sidecar session id, lazily started on first message.
  const sessionIdsRef = useRef<Map<string, string>>(new Map());
  const pendingSavesRef = useRef<Map<string, Promise<void>>>(new Map());
  const messagesByChatRef = useRef<Map<string, ChatMessage[]>>(new Map());
  const hydrationPromisesRef = useRef<Map<string, Promise<void>>>(new Map());
  const hydrationVersionRef = useRef<Map<string, number>>(new Map());

  const [selected, setSelected] = useState<SelectedNode | null>(null);
  const chatsCollapsed = useSidebarCompact();
  const [activeChat, setActiveChat] = useState<Chat | null>(null);
  // Bumped when something outside the rail renames a chat (auto-titling).
  const [treeVersion, setTreeVersion] = useState(0);
  const [modelId, setModelId] = useState<string>(defaultModelId);
  const [messagesByChat, setMessagesByChat] = useState<
    Map<string, ChatMessage[]>
  >(() => new Map());
  const [transcriptError, setTranscriptError] = useState<string | null>(null);
  // v2.17.0 T112 (DF-304): the folder whose memory view is open.
  const [memoryFolder, setMemoryFolder] = useState<{ id: string; name: string } | null>(null);
  // v2.17.0 T112 (DF-302): chats that loaded with an unanswered last question
  // (the app closed mid-reply), keyed to that question's id.
  const [interruptedByChat, setInterruptedByChat] = useState<Record<string, string>>({});
  // v2.17.0 T117 (DF-306): chat and memory search, opened from the Sessions header or Ctrl+K.
  const [searchOpen, setSearchOpen] = useState(false);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") { event.preventDefault(); setSearchOpen(true); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const residency = useModelResidency({ rememberedPairs: residencyMemory });
  const pendingPromptRef = useRef<{
    text: string;
    attachments: readonly string[];
  }>({
    text: "",
    attachments: [],
  });
  // v1.16.0 Phase 3 (adoption item A5) -- document-parse state.
  const [documentClient] = useState<DocumentClient>(
    () => documentClientOverride ?? createIpcDocumentClient(),
  );
  const [audioClient] = useState<AudioClient>(
    () => audioClientOverride ?? createIpcAudioClient(),
  );
  const [personaByChat, setPersonaByChat] = useState<Record<string, string>>(
    {},
  );
  // v2.4.8 follow-up: the persona can be written before the first message
  // creates the chat; the draft moves onto the chat when it is created. The
  // ref mirrors state so a turn sent in the same tick sees the persona.
  const personaByChatRef = useRef<Record<string, string>>({});
  const [draftPersona, setDraftPersona] = useState("");
  const setChatPersona = useCallback(
    (chatId: string, value: string) => {
      personaByChatRef.current = { ...personaByChatRef.current, [chatId]: value };
      setPersonaByChat((prev) => ({ ...prev, [chatId]: value }));
      void client
        .setPersona?.(chatId, value.trim() ? value : null)
        .catch(() => undefined);
    },
    [client],
  );
  const adoptDraftPersona = useCallback(
    (chatId: string) => {
      const draft = draftPersona.trim();
      if (!draft) return;
      setChatPersona(chatId, draftPersona);
      setDraftPersona("");
    },
    [draftPersona, setChatPersona],
  );
  /*
   * v2.4.9 -- the saved-persona library.
   *
   * The per-chat persona stays a free-text field (a one-off instruction is a
   * normal thing to want). What is new is a NAMED library on top: pick one
   * from the dropdown to apply its text, or name the text you just wrote and
   * keep it. The chosen name is tracked per chat so the transcript can show
   * which persona is active -- an anonymous blob of text gave the user no way
   * to tell at a glance.
   */
  const [savedPersonas, setSavedPersonas] = useState<readonly Persona[]>([]);
  const [personaIdByChat, setPersonaIdByChat] = useState<Record<string, string>>({});
  const [personaSaveName, setPersonaSaveName] = useState("");
  const [personaSaveError, setPersonaSaveError] = useState<string | null>(null);
  useEffect(() => setSavedPersonas(loadPersonas()), []);

  const personaScopeKey = activeChat?.id ?? "__draft__";
  const activePersonaId = personaIdByChat[personaScopeKey] ?? null;
  const activePersonaName = useMemo(
    () => findPersona(savedPersonas, activePersonaId)?.name ?? null,
    [activePersonaId, savedPersonas],
  );

  const applySavedPersona = useCallback(
    (id: string | null): void => {
      setPersonaSaveError(null);
      setPersonaIdByChat((prev) => {
        const next = { ...prev };
        if (id) next[personaScopeKey] = id;
        else delete next[personaScopeKey];
        return next;
      });
      const persona = findPersona(savedPersonas, id);
      if (!persona) return;
      if (activeChat) setChatPersona(activeChat.id, persona.body);
      else setDraftPersona(persona.body);
    },
    [activeChat, personaScopeKey, savedPersonas, setChatPersona],
  );

  const saveCurrentPersona = useCallback((): void => {
    const body = activeChat ? (personaByChatRef.current[activeChat.id] ?? "") : draftPersona;
    const check = validatePersona({ name: personaSaveName, body }, savedPersonas);
    if (!check.ok) {
      setPersonaSaveError(check.error);
      return;
    }
    const next = addPersona(savedPersonas, { name: personaSaveName, body });
    setSavedPersonas(next);
    savePersonas(next);
    const created = next[next.length - 1];
    if (created) {
      setPersonaIdByChat((prev) => ({ ...prev, [personaScopeKey]: created.id }));
    }
    setPersonaSaveName("");
    setPersonaSaveError(null);
  }, [activeChat, draftPersona, personaSaveName, personaScopeKey, savedPersonas]);

  // v2.2.7 Phase 3: persona is a text control under the composer, not a header gear.
  const [personaOpen, setPersonaOpen] = useState(false);
  // v2.4.8 Phase 2 (T007): the popover closes on an outside pointer or Escape.
  const personaPopoverRef = useRef<HTMLDivElement>(null);
  // v2.4.8 follow-up: the toggle is part of the dismiss surface so a click on
  // it toggles instead of closing-then-reopening.
  const personaToggleRef = useRef<HTMLButtonElement>(null);
  const personaSurface = useMemo(
    () => [personaPopoverRef, personaToggleRef],
    [],
  );
  const closePersona = useCallback(() => setPersonaOpen(false), []);
  useDismissOnOutside(personaSurface, personaOpen, closePersona);
  const [voiceLoop, setVoiceLoop] =
    useState<VoiceLoopState>(INITIAL_VOICE_LOOP);
  const [voiceEnabled, setVoiceEnabled] = useState(false);
  const ttsAbortRef = useRef<AbortController | null>(null);
  // v2.4.8 follow-up: a chat may switch model mid-conversation. The override
  // wins over the chat's stored model for this app session; the sidecar
  // session restarts with the replayed history so no context is lost.
  const [modelOverrideByChat, setModelOverrideByChat] = useState<
    Record<string, string>
  >({});
  const [pendingModelSwitch, setPendingModelSwitch] = useState<string | null>(
    null,
  );
  const [warmingModelId, setWarmingModelId] = useState<string | null>(null);
  const [askDialog, setAskDialog] = useState(() => askBeforeModelSwitch());
  const voiceMicRef = useRef<MicRecorder | null>(voiceMicRecorder ?? null);
  const [documentModelInstalled, setDocumentModelInstalled] = useState<
    boolean | null
  >(null);
  // v1.16.0 Phase 5 (A4) -- compact switcher feed. Falls back to the catalog
  // projection when `models.list` is unavailable (tests, sidecar down).
  const [listedModels, setListedModels] =
    useState<readonly ListedModelDto[]>(FALLBACK_LLMS);
  const [selection, setSelection] = useState<SelectionSnapshot | null>(null);
  const userChangedModelRef = useRef(false);

  useEffect(() => {
    let active = true;
    void documentClient.installedDocumentModels().then(
      (models) => {
        if (active) setDocumentModelInstalled(models.length > 0);
      },
      () => {
        if (active) setDocumentModelInstalled(false);
      },
    );
    return () => {
      active = false;
    };
  }, [documentClient]);

  useEffect(() => {
    let cancelled = false;
    const source = modelsClientOverride ?? createIpcModelsClient();
    void source.list().then(
      (all) => {
        if (!cancelled && all.length > 0) {
          const snap = source.lastSelection ?? null;
          setListedModels(all);
          setSelection(snap);
          const ready = installedForTask(all, "chat", snap);
          const next = resolveDefaultId(ready, {
            recommended: snap?.recommendedByTask.chat ?? null,
          });
          if (next && !userChangedModelRef.current) {
            setModelId(next);
          }
        }
      },
      () => {
        if (cancelled) return;
        setSelection(
          snapshotForOwnedIds(
            FALLBACK_LLMS.filter((m) => m.installed).map((m) => m.id),
          ),
        );
      },
    );
    return () => {
      cancelled = true;
    };
  }, [modelsClientOverride]);

  // v2.4.8 follow-up: the model this session actually talks to.
  const effectiveModelId =
    (activeChat ? modelOverrideByChat[activeChat.id] : undefined) ??
    activeChat?.modelId ??
    modelId;
  const effectiveModel = useMemo(
    () => listedModels.find((m) => m.id === effectiveModelId),
    [listedModels, effectiveModelId],
  );
  const storedRows = activeChat ? messagesByChat.get(activeChat.id) : undefined;
  const hasPendingReply = Boolean(
    storedRows?.some(
      (m) => m.pending && m.role === "assistant" && m.activity === "chat-streaming",
    ),
  );
  const warmBubbleId = activeChat ? `${activeChat.id}-model-warm` : null;
  // Watch the model load while a reply is pending or a switch is warming up.
  const modelLoad = useModelLoadWatch({
    active: hasPendingReply || warmingModelId !== null,
    modelId: warmingModelId ?? effectiveModelId,
    modelVramGB: effectiveModel?.vramGB ?? null,
  });
  const loadingProgress = useMemo<ChatMessage["progress"]>(
    () =>
      modelLoad.loading
        ? {
            step: 0,
            total: 0,
            stage: "loading",
            ...(modelLoad.pct !== null
              ? { loadedBytes: modelLoad.pct, totalBytes: 100 }
              : {}),
          }
        : undefined,
    [modelLoad.loading, modelLoad.pct],
  );
  // v2.4.8 follow-up (2026-09-08): Ollama publishes no load estimate, so the
  // chat load had a clock and no idea how long it would run. The model's own
  // VRAM footprint gives an up-front figure, and the percent the watch reports
  // gives a measured one within a tick or two.
  const loadEstimateSeconds = useMemo(
    () => estimateModelLoadSeconds(effectiveModel?.vramGB ?? null),
    [effectiveModel?.vramGB],
  );

  const messages = useMemo(() => {
    if (!activeChat) return [];
    const stored = messagesByChat.get(activeChat.id) ?? [];
    // A pending chat reply shows "Loading model" for as long as Ollama has not
    // loaded the model; the caption returns to the studio rotator after.
    const rows = loadingProgress
      ? stored.map((m) =>
          m.pending && m.role === "assistant" && m.activity === "chat-streaming"
            ? { ...m, progress: loadingProgress, loadEstimateSeconds }
            : m,
        )
      : stored;
    const extras: ChatMessage[] = [];
    if (warmingModelId !== null && warmBubbleId) {
      // Transient, never persisted: the model switch loading the new model.
      extras.push({
        id: warmBubbleId,
        role: "assistant",
        content: "",
        pending: true,
        activity: "chat-streaming",
        progress: loadingProgress ?? { step: 0, total: 0, stage: "loading" },
        loadEstimateSeconds,
      });
    }
    if (voiceLoop.captureVisible) {
      extras.push({
        id: `${activeChat.id}-asr-capture`,
        role: "assistant" as const,
        content: "",
        pending: true,
        activity: "asr-capture" as const,
      });
    }
    return extras.length > 0 ? [...rows, ...extras] : rows;
  }, [
    activeChat,
    messagesByChat,
    voiceLoop.captureVisible,
    loadingProgress,
    loadEstimateSeconds,
    warmingModelId,
    warmBubbleId,
  ]);

  const lastMessage = messages[messages.length - 1];
  const { scrollRef, onScroll, stickNow } = useStickToBottom(
    `${messages.length}:${lastMessage?.id ?? ""}:${lastMessage?.content?.length ?? 0}:${lastMessage?.pending ? 1 : 0}`,
  );

  const selectedListedModel = effectiveModel;
  const modelDisplayName = useCallback(
    (id: string): string =>
      listedModels.find((candidate) => candidate.id === id)?.displayName ?? id,
    [listedModels],
  );

  const pickerModel = useMemo(
    () => listedModels.find((m) => m.id === modelId),
    [listedModels, modelId],
  );
  // v2.17.0 T112 (DF-305): Chat grows its explicit window up to a ceiling
  // (core/chat/chatContextWindow), so context and the compact threshold are
  // measured against that ceiling, not the model's catalog maximum.
  const chatWindowModel = useMemo(
    () => (pickerModel ? { ...pickerModel, contextWindow: chatContextCeiling(pickerModel.contextWindow) } : undefined),
    [pickerModel],
  );
  const contextUsage = useMemo(
    () => composerSessionUsage(messages, chatWindowModel),
    [messages, chatWindowModel],
  );
  const pressureAccount = useMemo(
    () =>
      accountContext({
        categories: [
          {
            name: "prompt",
            tokens: contextUsage.estimated ? null : contextUsage.usedTokens,
          },
        ],
        observedTotal: contextUsage.denominatorKind === "none" ? null : contextUsage.usedTokens,
        windowTokens: chatWindowModel?.contextWindow ?? null,
      }),
    [contextUsage, chatWindowModel],
  );
  const transcriptMutationsRef = useRef(new Set<string>());
  const [compactionBusy, setCompactionBusy] = useState<string | null>(null);
  const [undoSnapshots, setUndoSnapshots] = useState<Record<string, string | undefined>>({});
  const canUndoCompaction = Boolean(activeChat && undoSnapshots[activeChat.id] && compactionBusy !== activeChat.id);

  const imageGate = imageAttachmentAffordance(selectedListedModel);
  const audioHint = audioAttachmentCopy(selectedListedModel);

  const dispatchVoice = useCallback(
    (event: Parameters<typeof reduceVoiceLoop>[1]) => {
      setVoiceLoop((prev) => {
        const next = reduceVoiceLoop(prev, event);
        if (shouldStopTts(prev, next)) {
          ttsAbortRef.current?.abort();
          ttsAbortRef.current = null;
        }
        return next;
      });
    },
    [],
  );

  // v2.14.0 T009: the sidecar speaks the reply while it streams; this plays
  // its segments in order and cancels synthesis on barge-in or a new turn.
  const spokenReply = useSpokenReply({
    audioClient,
    dispatchVoice,
    abortRef: ttsAbortRef,
    ...(playAudioOverride ? { play: playAudioOverride } : {}),
  });

  useEffect(() => {
    let canceled = false;
    void launchEnabled().then((enabled) => {
      if (!enabled || canceled) return;
      const input = document.querySelector<HTMLTextAreaElement>('[data-testid="media-composer-textarea"]');
      if (input && !input.disabled && input.tabIndex >= 0 && input.getClientRects().length) {
        void markLaunch("ui.input_ready");
      }
      if (!openChatId || (activeChat?.id === openChatId && messagesByChat.has(openChatId))) {
        void markLaunch("ui.content_live");
      }
    });
    return () => { canceled = true; };
  }, [activeChat, messagesByChat, openChatId]);

  const handleSelect = useCallback((node: SelectedNode) => {
    setSelected(node);
  }, []);

  const handleOpenChat = useCallback(
    (chat: Chat) => {
      setActiveChat(chat);
      setSelected({ kind: "chat", id: chat.id });
      // v2.4.8 follow-up: the picker shows the model this session talks to,
      // so a switch is always relative to what is really loaded.
      const sessionModel = modelOverrideByChat[chat.id] ?? chat.modelId;
      if (listedModels.some((m) => m.id === sessionModel && m.installed)) {
        setModelId(sessionModel);
      }
      if (transcriptMutationsRef.current.has(chat.id)) return;
      if (!client.listMessages && !client.readTranscript) return;

      const version = (hydrationVersionRef.current.get(chat.id) ?? 0) + 1;
      hydrationVersionRef.current.set(chat.id, version);
      const loaded = client.readTranscript
        ? Promise.resolve(client.readTranscript(chat.id))
        : Promise.resolve(client.listMessages!(chat.id, 500)).then(records => ({ messages: records }));
      const hydration = loaded.then(
        (transcript) => {
          if (hydrationVersionRef.current.get(chat.id) !== version) return;
          const snapshotId = "undoSnapshotId" in transcript ? (transcript as DurableTranscript).undoSnapshotId : undefined;
          setUndoSnapshots(previous => ({ ...previous, [chat.id]: snapshotId }));
          const hydrated = transcript.messages.map(chatMessageFromRecord);
          // v2.4.8 follow-up: a reply still being written for this chat keeps
          // its pending bubble across a session switch or a tab change.
          const inFlight = chatTurns.inFlightTurn(chat.id);
          if (
            inFlight &&
            !hydrated.some((m) => m.id === inFlight.assistantId)
          ) {
            hydrated.push(withLiveTimestamp(inFlight.pending));
          }
          const last = hydrated[hydrated.length - 1];
          setInterruptedByChat((previous) => {
            const marks = { ...previous };
            if (last?.role === "user" && !inFlight) marks[chat.id] = last.id;
            else delete marks[chat.id];
            return marks;
          });
          const next = new Map(messagesByChatRef.current);
          next.set(chat.id, hydrated);
          messagesByChatRef.current = next;
          setMessagesByChat(next);
          setTranscriptError(null);
        },
        (err: unknown) => {
          setTranscriptError(
            `Chat history could not be loaded: ${err instanceof Error ? err.message : String(err)}`,
          );
        },
      );
      hydrationPromisesRef.current.set(chat.id, hydration);
      void hydration.finally(() => {
        if (hydrationPromisesRef.current.get(chat.id) === hydration) {
          hydrationPromisesRef.current.delete(chat.id);
        }
      });
    },
    [client, listedModels, modelOverrideByChat],
  );

  // v2.17.0 T060: a search hit names one continuation; open exactly that chat
  // once per requested id. A chat that no longer exists is said so, not opened.
  const openedRequestRef = useRef<string | null>(null);
  useEffect(() => {
    if (!openChatId || openedRequestRef.current === openChatId) return;
    openedRequestRef.current = openChatId;
    void Promise.resolve(client.getChat(openChatId)).then(
      (chat) => {
        if (chat) handleOpenChat(chat);
        else setTranscriptError("That chat no longer exists.");
      },
      () => setTranscriptError("That chat could not be opened."),
    );
  }, [client, handleOpenChat, openChatId]);

  const persistMessage = useCallback(
    async (chatId: string, message: ChatMessage, expectedOwner?: TranscriptOwner): Promise<void> => {
      const append = client.appendMessage;
      if (!append || message.pending) return;
      const write = (pendingSavesRef.current.get(chatId) ?? Promise.resolve()).catch(() => undefined).then(() =>
        Promise.resolve(append.call(client, {
            id: message.id,
            ...(expectedOwner ? { expectedOwner } : {}),
            chatId,
            role: message.role === "user" ? "user" : "assistant",
            content: message.content,
            ...(message.attachments ? { attachments: message.attachments } : {}),
            ...(message.inputTokens !== undefined ? { inputTokens: message.inputTokens } : {}),
            ...(message.reasoningTokens !== undefined ? { reasoningTokens: message.reasoningTokens } : {}),
            ...(message.reasoningText !== undefined ? { reasoningText: message.reasoningText } : {}),
            ...(message.outputTokens !== undefined ? { outputTokens: message.outputTokens } : {}),
            ...(message.tokensEstimated ? { tokensEstimated: true } : {}),
            ...(message.requestUsage ? { requestUsage: message.requestUsage } : {}),
            ...(message.messageUsage ? { messageUsage: message.messageUsage } : {}),
            ...(message.turnState ? { turnState: message.turnState } : {}),
          })),
      ).then(() => undefined);
      pendingSavesRef.current.set(chatId, write);
      try {
        await write;
        setUndoSnapshots(previous => ({ ...previous, [chatId]: undefined }));
        setTranscriptError(null);
      } catch (err) {
        setTranscriptError(
          `Message is visible but was not saved: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        if (pendingSavesRef.current.get(chatId) === write) pendingSavesRef.current.delete(chatId);
      }
    },
    [client],
  );

  const replaceTranscript = useCallback((chatId: string, nextMessages: ChatMessage[]) => {
    const next = new Map(messagesByChatRef.current);
    next.set(chatId, nextMessages);
    messagesByChatRef.current = next;
    setMessagesByChat(next);
  }, []);

  const mutateActiveTranscript = useCallback(async (undo: boolean): Promise<void> => {
    if (!activeChat || transcriptMutationsRef.current.has(activeChat.id)) return;
    const chatId = activeChat.id;
    if (!client.readTranscript || !client.replaceTranscript || !client.undoTranscript) {
      setTranscriptError("Durable compaction is unavailable. Connect the Chat storage service and retry.");
      return;
    }
    transcriptMutationsRef.current.add(chatId);
    setCompactionBusy(chatId);
    try {
      await hydrationPromisesRef.current.get(chatId);
      await pendingSavesRef.current.get(chatId);
      const current = messagesByChatRef.current.get(chatId) ?? [];
      if (chatTurns.inFlightTurn(chatId) || current.some(message => message.pending)) throw new Error("A reply is still streaming. Stop it before compacting.");
      const baseline = JSON.stringify(current.map(message => [message.id, message.content, message.attachments ?? []]));
      const transcript = await client.readTranscript(chatId);
      const stored = JSON.stringify(transcript.messages.map(message => [message.id, message.content, message.attachments]));
      if (baseline !== stored) throw new Error("The visible transcript differs from saved history. Reopen the chat before compacting.");
      let result: TranscriptMutationResult;
      if (undo) {
        const snapshotId = undoSnapshots[chatId];
        if (!snapshotId || transcript.undoSnapshotId !== snapshotId) throw new Error("This compaction can no longer be undone because the transcript changed. Reopen the chat.");
        result = await client.undoTranscript(transcript.owner, snapshotId);
      } else {
        const mapped = transcript.messages.map(({ id, role, content }) => ({ id, role, content }));
        const compacted = compactThread({
          messages: mapped, baseline: mapped, streaming: false, lease: sharedCompactionLease,
          actor: "chat:" + chatId, summarise: older => "Compacted " + older.length + " earlier turns.",
        });
        if (!compacted.ok) throw new Error(compacted.reason);
        const byId = new Map(transcript.messages.map(message => [message.id, message]));
        result = await client.replaceTranscript(transcript.owner, compacted.messages.map(message =>
          byId.get(message.id) ?? { chatId, id: message.id, role: "assistant", content: message.content, createdAt: transcript.messages[0]?.createdAt ?? Date.now() },
        ));
      }
      if (result.state !== "committed") throw new Error("The transcript changed during compaction. Reopen the chat before retrying.");
      // Retire old hydration callbacks; only committed rows become visible.
      hydrationVersionRef.current.set(chatId, (hydrationVersionRef.current.get(chatId) ?? 0) + 1);
      replaceTranscript(chatId, result.transcript.messages.map(chatMessageFromRecord));
      setUndoSnapshots(previous => ({ ...previous, [chatId]: result.transcript.undoSnapshotId }));
      setTranscriptError(null);
      setTreeVersion(value => value + 1);
    } catch (error) {
      setTranscriptError("Chat compaction was not applied: " + (error instanceof Error ? error.message : String(error)));
    } finally {
      transcriptMutationsRef.current.delete(chatId);
      setCompactionBusy(previous => previous === chatId ? null : previous);
    }
  }, [activeChat, client, replaceTranscript, undoSnapshots]);

  /** Append locally first, then persist non-pending rows without blocking UI. */
  const appendMessage = useCallback(
    (chatId: string, message: ChatMessage) => {
      const stamped = withLiveTimestamp(message);
      const next = new Map(messagesByChatRef.current);
      next.set(chatId, [...(next.get(chatId) ?? []), stamped]);
      messagesByChatRef.current = next;
      setMessagesByChat(next);
      if (!stamped.pending) void persistMessage(chatId, stamped);
    },
    [persistMessage],
  );

  /** Replace one message in place (used to stream parse progress into a bubble). */
  const patchMessage = useCallback(
    (chatId: string, messageId: string, patch: Partial<ChatMessage>) => {
      const next = new Map(messagesByChatRef.current);
      next.set(
        chatId,
        (next.get(chatId) ?? []).map((m) =>
          m.id === messageId ? { ...m, ...patch } : m,
        ),
      );
      messagesByChatRef.current = next;
      setMessagesByChat(next);
    },
    [],
  );

  // v2.4.8 follow-up: replies finish into whichever ChatPage is mounted. The
  // instance that started the turn may be gone (tab change) or showing another
  // session; this listener patches the bubble when the reply lands.
  useEffect(
    () =>
      chatTurns.subscribeCompletedTurns(({ chatId, assistantId, message }) => {
        const rows = messagesByChatRef.current.get(chatId);
        if (!rows) return;
        if (rows.some((m) => m.id === assistantId)) {
          patchMessage(chatId, assistantId, { ...message, pending: false });
          return;
        }
        // Persisted by the originating turn; only the view needs the row.
        const next = new Map(messagesByChatRef.current);
        next.set(chatId, [...rows, withLiveTimestamp(message)]);
        messagesByChatRef.current = next;
        setMessagesByChat(next);
      }),
    [patchMessage],
  );

  const handleStopTurn = useCallback((): void => {
    const chatId = activeChat?.id;
    if (!chatId) return;
    const transcriptOwner = chatTurns.inFlightTurn(chatId)?.transcriptOwner;
    chatTurns.cancelTurn(chatId);
    const stoppedSession = sessionIdsRef.current.get(chatId);
    if (stoppedSession) spokenReply.abort(stoppedSession);
    const pending = [...(messagesByChatRef.current.get(chatId) ?? [])]
      .reverse()
      .find((m) => m.pending && m.role === "assistant");
    if (!pending) return;
    const stopped = {
      pending: false,
      ...(pending.turnState ? { turnState: { ...pending.turnState, status: "interrupted" as const, finishReason: "aborted" } } : {}),
      content: pending.content.trim().length > 0 ? pending.content : "Stopped.",
      messageUsage: estimatedMessageUsage(
        "assistant",
        pending.content.trim().length > 0 ? pending.content : "Stopped.",
      ),
    };
    patchMessage(chatId, pending.id, stopped);
    void persistMessage(chatId, { ...pending, ...stopped }, transcriptOwner);
  }, [activeChat, patchMessage, persistMessage, spokenReply]);

  const sendChatTurn = useCallback(
    async (
      chatId: string,
      baseId: string,
      message: string,
      images: readonly string[] = [],
    ): Promise<string> => {
      const assistantId = `${baseId}-assistant`;
      const pendingBubble: ChatMessage = {
        id: assistantId,
        role: "assistant",
        content: "",
        pending: true,
        activity: "chat-streaming",
      };
      const turn = chatTurns.beginTurn(chatId, pendingBubble);
      appendMessage(chatId, pendingBubble);
      let content: string;
      let usage = {
        inputTokens: null as number | null,
        reasoningTokens: null as number | null,
        outputTokens: null as number | null,
      };
      let reasoningText: string | null = null;
      let completed = true;
      const signal = chatTurns.turnSignal(chatId, turn);
      let streamedContent = "";
      let streamedReasoning = "";
      let turnState: ChatMessage["turnState"];
      const stream = {
        signal,
        onEvent: (frame: import("../../../sidecar/src/protocol").ChatSessionEnvelopeT): void => {
          if (!chatTurns.isCurrentTurn(chatId, turn)) return;
          const event = frame.event;
          if (frame.transcriptOwner) chatTurns.bindTranscriptOwner(chatId, turn, frame.transcriptOwner);
          if (event.kind === "token") streamedContent += event.text;
          if (event.kind === "reasoning_delta") streamedReasoning += event.text;
          const reason = event.kind === "done" ? event.finishReason ?? "stop" : undefined;
          turnState = { version: 1, sessionId: frame.sessionId, runId: frame.runId, turnId: frame.turnId, sequence: frame.sequence,
            status: reason === undefined ? "running" : reason === "aborted" ? "interrupted" : reason.startsWith("error") ? "error" : "complete",
            ...(reason !== undefined ? { finishReason: reason } : {}),
          };
          chatTurns.patchInFlight(chatId, { content: streamedContent, reasoningText: streamedReasoning || null, pending: event.kind !== "done", turnState });
        },
      };
      try {
        await pendingSavesRef.current.get(chatId);
        const chat = activeChat;
        let sessionId = sessionIdsRef.current.get(chatId);
        if (!sessionId) {
          const started = await chatSession.start({
            chatId,
            modelId: foldModelId(
              modelOverrideByChat[chatId] ?? chat?.modelId ?? modelId,
            ),
            title: chat?.title,
            history: replayHistory(
              messagesByChatRef.current.get(chatId) ?? [],
              `${baseId}-user`,
            ),
          });
          sessionId = started.sessionId;
          sessionIdsRef.current.set(chatId, sessionId);
        }
        const persona = (
          personaByChatRef.current[chatId] ?? personaByChat[chatId]
        )?.trim();
        const outbound =
          persona && persona.length > 0
            ? `[Persona]\n${persona}\n\n${message.trim().length > 0 ? message : images.length > 0 ? "(image)" : message}`
            : message.trim().length > 0
              ? message
              : images.length > 0
                ? "(image)"
                : message;
        let reply;
        try {
          reply = await chatSession.sendMessage({
            sessionId,
            userMessageId: `${baseId}-user`,
            message: outbound,
            ...(voiceEnabled ? { voice: { jobId: spokenReply.begin(sessionId) } } : {}),
            ...(images.length > 0
              ? { images: images.map(stripDataUrlPrefix) }
              : {}),
          }, stream);
        } catch (err) {
          if (!isUnknownChatSessionError(err) || streamedContent.length > 0 || signal.aborted) throw err;
          sessionIdsRef.current.delete(chatId);
          const restarted = await chatSession.start({
            chatId,
            modelId: foldModelId(
              modelOverrideByChat[chatId] ?? chat?.modelId ?? modelId,
            ),
            title: chat?.title,
            history: replayHistory(
              messagesByChatRef.current.get(chatId) ?? [],
              `${baseId}-user`,
            ),
          });
          sessionIdsRef.current.set(chatId, restarted.sessionId);
          sessionId = restarted.sessionId;
          reply = await chatSession.sendMessage({
            sessionId: restarted.sessionId,
            userMessageId: `${baseId}-user`,
            message: outbound,
            ...(voiceEnabled ? { voice: { jobId: spokenReply.begin(restarted.sessionId) } } : {}),
            ...(images.length > 0
              ? { images: images.map(stripDataUrlPrefix) }
              : {}),
          }, stream);
        }
        if (reply.transcriptOwner) chatTurns.bindTranscriptOwner(chatId, turn, reply.transcriptOwner);
        const terminal = reply.events.filter((event) => event.kind === "done").at(-1);
        const finishReason = terminal?.kind === "done" ? terminal.finishReason ?? "stop" : "error: Chat reply did not finish";
        completed = finishReason !== "aborted" && !finishReason.startsWith("error");
        content = joinChatReply(reply.events) || (finishReason.startsWith("error") ? formatChatTurnError(new Error(finishReason)) : "(no reply)");
        reasoningText = joinChatReasoning(reply.events) || null;
        usage = usageFromChatEvents(reply.events);
        if (turnState) turnState = { ...turnState, sequence: reply.events.length - 1, status: finishReason === "aborted" ? "interrupted" : finishReason.startsWith("error") ? "error" : "complete", finishReason };
        if (finishReason.startsWith("error")) {
          spokenReply.abort(sessionId);
          if (content.length > 0) setTranscriptError(`Reply interrupted: ${formatChatTurnError(new Error(finishReason))}`);
        }
      } catch (err) {
        completed = false;
        content = streamedContent || formatChatTurnError(err);
        reasoningText = streamedReasoning || null;
        if (turnState) turnState = { ...turnState, status: signal.aborted ? "interrupted" : "error", finishReason: signal.aborted ? "aborted" : "error" };
        const failedSession = sessionIdsRef.current.get(chatId);
        if (failedSession) spokenReply.abort(failedSession);
      }
      if (!chatTurns.isCurrentTurn(chatId, turn)) return "";
      // v2.17.0 T062 (DF-125): the provider total is exact, but a split it
      // did not report is a text proportion. Keep that fact on the turn.
      const { reasoningSplit, ...counts } = usage as typeof usage & {
        reasoningSplit?: "provider" | "inferred";
      };
      const requestUsage = {
        version: 1 as const,
        ...counts,
        provenance: { accuracy: "exact" as const, source: "provider" as const },
        raw: {
          inputTokens: usage.inputTokens,
          reasoningTokens: usage.reasoningTokens,
          outputTokens: usage.outputTokens,
          ...(reasoningSplit ? { reasoningSplit } : {}),
        },
      };
      const estimated = estimatedMessageUsage(
        "assistant",
        content,
        reasoningText,
      );
      const messageUsage = {
        version: 1 as const,
        inputTokens: null as number | null,
        reasoningTokens: usage.reasoningTokens ?? estimated.reasoningTokens,
        outputTokens: usage.outputTokens ?? estimated.outputTokens,
        provenance:
          usage.outputTokens === null
            ? estimated.provenance
            : reasoningSplit === "inferred"
              ? { accuracy: "estimated" as const, source: "provider" as const }
              : { accuracy: "exact" as const, source: "provider" as const },
      };
      patchMessage(chatId, assistantId, {
        content,
        pending: false,
        reasoningText,
        requestUsage,
        messageUsage,
        ...(turnState ? { turnState } : {}),
      });
      const finished: ChatMessage = {
        id: assistantId,
        role: "assistant",
        content,
        reasoningText,
        requestUsage,
        messageUsage,
        ...(turnState ? { turnState } : {}),
      };
      void persistMessage(chatId, finished, chatTurns.inFlightTurn(chatId)?.transcriptOwner);
      chatTurns.completeTurn({ chatId, assistantId, message: finished });
      return completed ? content : "";
    },
    [
      activeChat,
      appendMessage,
      chatSession,
      modelId,
      modelOverrideByChat,
      patchMessage,
      persistMessage,
      personaByChat,
      spokenReply,
      voiceEnabled,
    ],
  );

  // v2.17.0 T112 (DF-302): the marker shows only while the loaded unanswered
  // question is still the last row and no reply is running for it. Retry
  // resends that stored question by its own id, which the sidecar accepts as
  // the current durable turn; a question with attachments is not resent from
  // here because the attachment bytes are not kept in the transcript row.
  const interruptedQuestion = useMemo(() => {
    const chatId = activeChat?.id;
    const markedId = chatId ? interruptedByChat[chatId] : undefined;
    const last = messages[messages.length - 1];
    if (!chatId || !markedId || last?.id !== markedId || last.role !== "user" || chatTurns.inFlightTurn(chatId)) return null;
    return last;
  }, [activeChat, interruptedByChat, messages]);
  const retryableQuestion = interruptedQuestion !== null && interruptedQuestion.id.endsWith("-user") && !interruptedQuestion.attachments?.length;
  const handleRetryInterrupted = useCallback((question: ChatMessage): void => {
    const chatId = activeChat?.id;
    if (!chatId || !question.id.endsWith("-user")) return;
    setInterruptedByChat((previous) => { const marks = { ...previous }; delete marks[chatId]; return marks; });
    void sendChatTurn(chatId, question.id.slice(0, -"-user".length), question.content).catch((err: unknown) => {
      setTranscriptError(`Retry failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }, [activeChat, sendChatTurn]);

  useEffect(() => chatTurns.subscribeTurnUpdates(({ chatId, assistantId, pending }) => {
    if (messagesByChatRef.current.get(chatId)?.some((message) => message.id === assistantId)) patchMessage(chatId, assistantId, pending);
  }), [patchMessage]);

  /**
   * v1.16.0 Phase 3 (adoption item A5) -- the parse-document chat action.
   *
   * An attachment turns the turn into a document parse rather than a model
   * chat: the OCR runtime reads it and the extracted text comes back as the
   * assistant message, so the user can then ask questions about it in the same
   * thread. Parsed text is NOT auto-sent to the model -- the user decides what
   * to do with it, which keeps an untrusted document from silently entering a
   * prompt.
   */
  const handleParseDocument = useCallback(
    async (
      chatId: string,
      baseId: string,
      attachment: string,
      note: string,
    ) => {
      const messageId = `${baseId}-parse`;
      appendMessage(chatId, {
        id: messageId,
        role: "assistant",
        content: "Reading document...",
        pending: true,
        activity: "document-parse",
      });
      try {
        const handle = documentClient.parse(
          attachment,
          ({ page, totalPages }) => {
            patchMessage(chatId, messageId, {
              content:
                totalPages > 0
                  ? `Reading document... page ${page} of ${totalPages}`
                  : "Reading document...",
            });
          },
        );
        const result = await handle.done;
        const body = (result.markdown ?? result.text).trim();
        const header = parsedDocumentHeader(result);
        const content =
          body.length > 0
            ? `${header}\n\n${body}`
            : `${header}\n\n(no text found)`;
        patchMessage(chatId, messageId, {
          content,
          pending: false,
        });
        void persistMessage(chatId, {
          id: messageId,
          role: "assistant",
          content,
        });
      } catch (err) {
        const content = `Could not parse the document: ${
          err instanceof Error ? err.message : String(err)
        }`;
        patchMessage(chatId, messageId, {
          content,
          pending: false,
        });
        void persistMessage(chatId, {
          id: messageId,
          role: "assistant",
          content,
        });
      }
      if (note.trim().length > 0) {
        // The user typed alongside the attachment; keep their note visible.
        appendMessage(chatId, {
          id: `${baseId}-note`,
          role: "assistant",
          content:
            "Ask a follow-up question about the parsed text above to send it to the model.",
        });
      }
    },
    [appendMessage, documentClient, patchMessage, persistMessage],
  );

  const handleSubmit = useCallback(
    async (
      text: string,
      attachments: readonly string[] = [],
      residencyApproved = false,
    ) => {
      if (activeChat && transcriptMutationsRef.current.has(activeChat.id)) {
        setTranscriptError("Wait for the transcript change to finish before sending.");
        return;
      }
      stickNow();
      let chat = activeChat;
      if (!chat) {
        const created = client.createChat({
          folderId: null,
          title: DEFAULT_SESSION_TITLE,
          modelId,
        });
        chat = await Promise.resolve(created);
        setActiveChat(chat);
        setSelected({ kind: "chat", id: chat.id });
        setTreeVersion((v) => v + 1);
        adoptDraftPersona(chat.id);
      } else {
        await hydrationPromisesRef.current.get(chat.id);
      }
      if (transcriptMutationsRef.current.has(chat.id)) return;
      const groups = partitionAttachments(attachments);
      // Document parse does not load the chat LLM. Gate residency only when
      // this turn will actually start or send to the selected chat model.
      if (!residencyApproved && groups.documents.length === 0) {
        const selectedModel = listedModels.find(
          (candidate) => candidate.id === modelId,
        );
        const verdict = residency.request({
          targetModelId: modelId,
          targetVramGB: modelVramEstimate(selectedModel?.vramGB),
          requestingModule: "chat",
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
          const earlyUserText = text.trim();
          if (earlyUserText.length > 0 && attachments.length === 0) {
            appendMessage(chat.id, {
              id: `${chat.id}-${Date.now()}-user`,
              role: "user",
              content: earlyUserText,
              ...estimatedUserUsage(earlyUserText),
            });
          }
          appendMessage(chat.id, {
            id: `${chat.id}-${Date.now()}-assistant`,
            role: "assistant",
            content:
              verdict.kind === "not-installed"
                ? `${modelId} is not installed. Install it in Settings > Models.`
                : `Cannot load ${modelId} right now: ${verdict.reason}`,
          });
          return;
        }
      }
      const baseId = `${chat.id}-${Date.now()}`;
      let prompt = text;
      let origin: ChatMessage["origin"];
      const displayAttachments = groups.images;

      if (groups.audio.length > 0) {
        const parts: string[] = [];
        for (const clip of groups.audio) {
          const mime = mimeFromDataUrl(clip) ?? "audio/webm";
          const result = await audioClient.transcribe(clip, mime);
          parts.push(result.transcript);
        }
        const labelled = labelSttTranscript(parts.join("\n"));
        origin = STT_TRANSCRIPT_ORIGIN;
        prompt = [text, labelled]
          .filter((part) => part.trim().length > 0)
          .join("\n\n");
        if (memoryHub) {
          void memoryHub.episodic
            .record({
              id: `${baseId}-stt`,
              content: redactSecrets(prompt),
              source: "chat-stt",
              scopeId: chat.contextScopeId,
              sourceSessionId: chat.id,
            })
            .catch(() => undefined);
        }
      }

      const userContent =
        attachments.length > 0
          ? `${prompt || (groups.images.length > 0 ? "(image)" : "(attachment)")}\n\n[${attachments.length} attachment${
              attachments.length === 1 ? "" : "s"
            }]`
          : prompt;
      appendMessage(chat.id, {
        id: `${baseId}-user`,
        role: "user",
        content: userContent,
        ...(displayAttachments.length > 0
          ? { attachments: displayAttachments }
          : {}),
        ...(origin ? { origin } : {}),
        ...estimatedUserUsage(userContent),
      });
      // v2.2.0 Phase 8 (DF-13) / v2.2.9 Phase 1.5 (T005): name the chat from
      // its first prompt AND persist it. Fire only on the first message of a
      // still-default chat: a chat the user already named must never be
      // renamed out from under them, and re-titling on every send would fight
      // the user's own rename. An empty prompt keeps "New session".
      const isFirstTitledSend =
        chat.messageCount === 0 &&
        chat.title === DEFAULT_SESSION_TITLE &&
        chat.userRenamed !== true &&
        prompt.trim().length > 0;
      if (isFirstTitledSend) {
        // Immediate prompt-derived fallback through the explorer rename
        // (byUser false), so the rail never sits on "New session" waiting for
        // the 5s title RPC that contends with the live turn.
        const immediate = fallbackTitle(prompt);
        if (immediate !== DEFAULT_SESSION_TITLE) {
          const chatId = chat.id;
          void Promise.resolve(client.renameChat(chatId, immediate, false))
            .then(() => {
              setActiveChat((prev) =>
                prev && prev.id === chatId
                  ? { ...prev, title: immediate }
                  : prev,
              );
              setTreeVersion((v) => v + 1);
            })
            // Titling is a convenience. If the sidecar is down, the chat
            // keeps its default name rather than failing the send.
            .catch(() => undefined);
        }
      } else {
        // Async-safe touch: the IPC adapter rejects when the sidecar is down,
        // and an unhandled rejection here must never take the send down.
        void Promise.resolve(client.renameChat(chat.id, chat.title)).catch(
          () => undefined,
        );
      }

      if (memoryHub && attachments.length > 0) {
        const kinds = [
          ...groups.images.map(() => "image"),
          ...groups.video.map(() => "video"),
          ...groups.audio.map(() => "audio"),
          ...groups.documents.map(() => "document"),
        ];
        void recordMultimodalTurn(memoryHub.episodic, {
          id: `${baseId}-mm`,
          prompt: text,
          kinds,
          scopeId: chat.contextScopeId,
          sourceSessionId: chat.id,
        }).catch(() => undefined);
      }

      if (groups.documents.length > 0) {
        const first = groups.documents[0];
        if (first !== undefined) {
          await handleParseDocument(chat.id, baseId, first, prompt);
        }
        return;
      }

      const visual = [...groups.images, ...groups.video];
      if (visual.length > 0 && !imageGate.enabled) {
        const first = groups.images[0];
        if (first !== undefined) {
          await handleParseDocument(chat.id, baseId, first, prompt);
          return;
        }
        const alt = listedModels.find(
          (m) => m.installed && modelAcceptsVision(m),
        );
        appendMessage(chat.id, {
          id: `${baseId}-assistant`,
          role: "assistant",
          content: nonVisionAttachmentGuidance(alt?.displayName),
        });
        return;
      }

      const notices: string[] = [];
      const frameUrls: string[] = [];
      const budget = resolveVisualTokenBudget(selectedListedModel);
      const clips: { start: number; frames: TimedFrame[]; sample: VideoSample }[] = [];
      let remaining = Math.max(0, Math.min(budget.maxVideoFrames, budget.maxImages - groups.images.length));
      for (const [index, clip] of groups.video.entries()) {
        if (!sampleVideoFrames || !remaining) {
          notices.push(remaining ? "Video was not sent: frame sampling is unavailable. Attach a still image instead."
            : "Video was not sent: the visual budget is full.");
          continue;
        }
        const sampled = await sampleVideoFrames(clip);
        if (sampled.notice) notices.push(sampled.notice);
        const share = Math.ceil(remaining / (groups.video.length - index));
        const capped = capVideoFrames(sampled.frames.length, { ...budget, maxVideoFrames: share });
        if (capped.notice) notices.push(capped.notice);
        const timed = sampled.frames.map((dataUrl,i) => ({ dataUrl, ...sampled.timedFrames?.[i] }));
        const cue = timed.find(f => f.reason === "cue");
        const chosen = capped.keep === 1 && cue ? [cue] : spreadFrames(timed, capped.keep);
        if (sampled.timedFrames?.length === sampled.frames.length) {
          clips.push({ start: groups.images.length + frameUrls.length, frames: chosen as TimedFrame[], sample: sampled });
        }
        frameUrls.push(...chosen.map(f => f.dataUrl));
        remaining -= chosen.length;
      }

      const rawImages = [...groups.images, ...frameUrls];
      const candidates = rawImages.map(url => ({
        bytes: dataUrlToBytes(url), mime: mimeFromDataUrl(url) ?? "image/png",
      }));
      const budgeted = enforceVisualBudget(candidates, budget);
      const accepted = new Set(budgeted.images);
      const evidence = clips.flatMap(({ start, frames, sample }) => {
        const sent = frames.filter((_,i) => accepted.has(candidates[start+i]!));
        return sent.length ? [formatVideoEvidence(sent, sample.transcript ?? [])] : [];
      });
      notices.push(...budgeted.notices, ...budgeted.rejected);
      const sendImages = budgeted.images.map((img) => uint8ToBase64(img.bytes));

      if (notices.length > 0) {
        appendMessage(chat.id, {
          id: `${baseId}-budget`,
          role: "assistant",
          content: notices.join(" "),
        });
      }

      if (
        sendImages.length === 0 &&
        rawImages.length > 0 &&
        prompt.trim().length === 0
      ) {
        return;
      }

      const reply = await sendChatTurn(
        chat.id,
        baseId,
        [prompt, ...evidence].join("\n\n"),
        imageGate.enabled ? sendImages : [],
      );
      if (reply === "") return;
      // v2.2.9 Phase 1.5 (T005): refine the fallback title with the model
      // AFTER the first assistant turn completes, so the title RPC never
      // contends with the live reply. The sidecar persists the generated
      // title through the explorer rename; the guard here keeps a user
      // rename (byUser) from ever being overwritten locally.
      if (isFirstTitledSend && client.generateTitle) {
        const chatId = chat.id;
        // v2.17.0 T057: name the chat's model so the sidecar asks it; without
        // a model id the sidecar can only return the local fallback.
        void client
          .generateTitle(
            chat.id,
            prompt,
            foldModelId(modelOverrideByChat[chat.id] ?? chat.modelId ?? modelId),
          )
          .then(async (result: { title: string }) => {
            const current = await Promise.resolve(client.getChat(chatId)).catch(
              () => null,
            );
            if (current?.userRenamed === true) return;
            if (!current || current.title !== result.title) {
              await Promise.resolve(
                client.renameChat(chatId, result.title, false),
              );
            }
            setActiveChat((prev) =>
              prev && prev.id === chatId
                ? { ...prev, title: result.title }
                : prev,
            );
            setTreeVersion((v) => v + 1);
          })
          .catch(() => undefined);
      }
      if (memoryHub) {
        void memoryHub.episodic
          .record({
            id: `${baseId}-turn`,
            content: redactSecrets(`User: ${prompt}\nAssistant: ${reply}`),
            source: "chat-turn",
            scopeId: chat.contextScopeId,
            sourceSessionId: chat.id,
          })
          .catch(() => undefined);
      }
      if (voiceEnabled) spokenReply.replyFinished();
    },
    [
      activeChat,
      activeSchedulerJob,
      appendMessage,
      audioClient,
      client,
      handleParseDocument,
      hostVramFreeGB,
      imageGate.enabled,
      listedModels,
      memoryHub,
      modelId,
      spokenReply,
      residency,
      sampleVideoFrames,
      selectedListedModel,
      sendChatTurn,
      stickNow,
      voiceEnabled,
    ],
  );

  const handleStartNewSession = useCallback(async (): Promise<void> => {
    const created = client.createChat({
      folderId: activeChat?.folderId ?? null,
      title: DEFAULT_SESSION_TITLE,
      modelId,
    });
    const chat = await Promise.resolve(created);
    setActiveChat(chat);
    setSelected({ kind: "chat", id: chat.id });
    setTreeVersion((v) => v + 1);
    adoptDraftPersona(chat.id);
    setPersonaOpen(false);
  }, [activeChat, adoptDraftPersona, client, modelId]);

  const ensureVoiceMic = useCallback((): MicRecorder => {
    if (!voiceMicRef.current) {
      voiceMicRef.current =
        voiceMicRecorder ??
        createBrowserMicRecorder({
          onSpeechStart: () => dispatchVoice({ type: "speech-start" }),
          onSilence: () => dispatchVoice({ type: "silence" }),
        });
    }
    return voiceMicRef.current;
  }, [dispatchVoice, voiceMicRecorder]);

  const finishVoiceCapture = useCallback(async () => {
    const recorder = voiceMicRef.current;
    if (!recorder) return;
    const url = await recorder.stop();
    dispatchVoice({ type: "ptt-up" });
    if (!url) {
      dispatchVoice({ type: "error", message: "no audio captured" });
      return;
    }
    dispatchVoice({ type: "transcript-ready" });
    // v2.14.0 T009: speaking is driven by the reply's segments as they arrive.
    await handleSubmit("", [url]);
  }, [dispatchVoice, handleSubmit]);

  const onPttDown = useCallback(() => {
    if (!voiceEnabled || voiceLoop.mode !== "ptt") return;
    dispatchVoice({ type: "ptt-down" });
    void ensureVoiceMic().start();
  }, [dispatchVoice, ensureVoiceMic, voiceEnabled, voiceLoop.mode]);

  const onPttUp = useCallback(() => {
    if (!voiceEnabled || voiceLoop.mode !== "ptt") return;
    void finishVoiceCapture();
  }, [finishVoiceCapture, voiceEnabled, voiceLoop.mode]);

  const onVadToggle = useCallback(() => {
    if (!voiceEnabled || voiceLoop.mode !== "vad") return;
    if (voiceLoop.phase === "recording") {
      dispatchVoice({ type: "vad-stop" });
      void finishVoiceCapture();
      return;
    }
    dispatchVoice({ type: "vad-start" });
    void ensureVoiceMic().start();
  }, [
    dispatchVoice,
    ensureVoiceMic,
    finishVoiceCapture,
    voiceEnabled,
    voiceLoop.mode,
    voiceLoop.phase,
  ]);

  // v2.2.0 Phase 5 (5.4): the mic menu's entries, wired to the SAME voiceLoop
  // state machine the old button row drove. Nothing was dropped -- Voice loop,
  // push-to-talk, VAD and hold-to-talk are all still reachable, just not as
  // five flat buttons above the composer.
  const voiceModes = useMemo(
    () => [
      {
        id: "voice-loop",
        label: voiceEnabled ? "Turn voice loop off" : "Turn voice loop on",
        active: voiceEnabled,
        onSelect: () => {
          setVoiceEnabled((prev) => {
            if (prev) dispatchVoice({ type: "reset" });
            return !prev;
          });
        },
      },
      {
        id: "ptt",
        // Selecting this arms push-to-talk; the composer's mic button is then
        // the hold target, which is why the old dedicated "Hold to talk"
        // button is no longer needed.
        label:
          voiceLoop.mode === "ptt" && voiceLoop.phase === "recording"
            ? "Release to send"
            : "Push to talk",
        active: voiceEnabled && voiceLoop.mode === "ptt",
        onSelect: () => {
          if (voiceLoop.mode !== "ptt") {
            dispatchVoice({ type: "set-mode", mode: "ptt" });
            return;
          }
          if (voiceLoop.phase === "recording") onPttUp();
          else onPttDown();
        },
      },
      {
        id: "vad",
        label:
          voiceLoop.mode === "vad" && voiceLoop.phase === "recording"
            ? "Stop VAD"
            : "Start VAD",
        active: voiceEnabled && voiceLoop.mode === "vad",
        onSelect: () => {
          if (voiceLoop.mode !== "vad") {
            dispatchVoice({
              type: "set-mode",
              mode: "vad" as VoiceCaptureMode,
            });
            return;
          }
          onVadToggle();
        },
      },
    ],
    [
      voiceEnabled,
      voiceLoop.mode,
      voiceLoop.phase,
      dispatchVoice,
      onVadToggle,
      onPttDown,
      onPttUp,
    ],
  );

  return (
    <section
      data-testid="chat-page"
      style={{
        flex: 1,
        display: "flex",
        // v2.2.3 Phase 1 (1.1): without minHeight the flex chain grows past
        // the viewport and the transcript never scrolls.
        minHeight: 0,
        color: "var(--fg-0)",
      }}
    >
      <SidebarHistorySlot>
        <div
          data-testid="chats-pane"
          aria-label={CHAT_FOLDER_TREE_COPY.paneTitle}
          data-history-collapsed={chatsCollapsed ? "true" : "false"}
          style={{
            flex: 1,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
          }}
        >
          <FolderTree
            client={client}
            selected={selected}
            onSelect={handleSelect}
            onOpenChat={handleOpenChat}
            refreshToken={treeVersion}
            defaultModelId={modelId}
            collapsed={chatsCollapsed}
            onOpenFolderMemory={(folder) => setMemoryFolder({ id: folder.id, name: folder.name })}
            onSearch={() => setSearchOpen(true)}
            onSessionDisposition={(id) => {
              if (activeChat?.id !== id) return;
              const next = new Map(messagesByChatRef.current);
              next.delete(id);
              messagesByChatRef.current = next;
              setMessagesByChat(next);
              pendingPromptRef.current = { text: "", attachments: [] };
              setActiveChat(null);
              setSelected(null);
              setPersonaOpen(false);
            }}
          />
        </div>
      </SidebarHistorySlot>
      <div
        style={{
          flex: 1,
          display: "flex",
          flexDirection: "column",
          minHeight: 0,
          padding: "var(--space-4)",
          gap: "var(--space-3)",
        }}
      >
        {sidecar.isDown && (
          <SidecarDownBanner
            status={sidecar.status}
            restarting={sidecar.restarting}
            restartError={sidecar.restartError}
            onRestart={() => void sidecar.restart()}
            context="Chat cannot reach the local backend."
            testId="chat-sidecar-down"
          />
        )}

        {memoryFolder ? (
          <FolderMemoryDialog folder={memoryFolder} onClose={() => setMemoryFolder(null)} />
        ) : null}

        {searchOpen ? (
          <ChatSearchPanel
            chatClient={client}
            onClose={() => setSearchOpen(false)}
            onOpenFolder={(hit) => { setSearchOpen(false); setSelected({ kind: "folder", id: hit.id }); }}
            onOpenChat={(hit) => {
              setSearchOpen(false);
              void Promise.resolve(client.getChat(hit.id)).then(
                (chat) => { if (chat) handleOpenChat(chat); else setTranscriptError("That chat no longer exists."); },
                () => setTranscriptError("That chat could not be opened."),
              );
            }}
          />
        ) : null}

        {transcriptError ? (
          <div
            data-testid="chat-transcript-error"
            role="status"
            style={{ color: "var(--warning)", fontSize: "var(--text-sm)" }}
          >
            {transcriptError}
          </div>
        ) : null}

        {pendingModelSwitch && activeChat ? (
          <ConfirmDialog
            testId="chat-model-switch-confirm"
            title={gpuSwitchTitle("chat", modelDisplayName(pendingModelSwitch))}
            body={[
              ...gpuSwitchBody(
                { label: modelDisplayName(effectiveModelId), running: false },
                modelDisplayName(pendingModelSwitch),
              ),
              "This conversation is kept.",
            ].map((line) => (
              <p key={line} style={{ margin: "0 0 var(--space-1)" }}>
                {line}
              </p>
            ))}
            checkbox={{
              label: "Do not show this again",
              checked: !askDialog,
              onChange: (hide: boolean) => {
                setAskDialog(!hide);
                setAskBeforeModelSwitch(!hide);
              },
            }}
            confirmLabel="Switch and load"
            onCancel={() => setPendingModelSwitch(null)}
            onConfirm={() => {
              const next = pendingModelSwitch;
              const chatId = activeChat.id;
              setPendingModelSwitch(null);
              userChangedModelRef.current = true;
              setModelId(next);
              setModelOverrideByChat((prev) => ({ ...prev, [chatId]: next }));
              // The next message restarts the sidecar session with the
              // replayed history, so the context carries over.
              sessionIdsRef.current.delete(chatId);
              setWarmingModelId(next);
              void warmModel(next).finally(() => {
                setWarmingModelId((current) => (current === next ? null : current));
              });
            }}
          />
        ) : null}

        {residency.pending ? (
          <ModelSwitchDialog
            pending={residency.pending}
            testId="chat-model-switch-dialog"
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

        <div style={{ flex: 1, display: "flex", minHeight: 0 }}>
          <div
            data-testid="transcript-scroll"
            ref={scrollRef}
            onScroll={onScroll}
            style={{ flex: 1, overflowY: "auto", minWidth: 0 }}
          >
            {activeChat ? (
              <>
                <MessageList messages={messages} enableTools={true} />
                {interruptedQuestion ? (
                  <div
                    data-testid="chat-interrupted-notice"
                    role="status"
                    style={{ display: "flex", alignItems: "center", gap: "var(--space-2)", margin: "var(--space-2) 0", color: "var(--fg-muted)", fontSize: "var(--text-sm)" }}
                  >
                    <span>
                      {retryableQuestion
                        ? "Interrupted when the app closed. No reply was saved."
                        : "Interrupted when the app closed. No reply was saved. Send the message again to retry."}
                    </span>
                    {retryableQuestion ? (
                      <Button variant="ghost" data-testid="chat-interrupted-retry" onClick={() => handleRetryInterrupted(interruptedQuestion)}>
                        Retry
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </>
            ) : (
              <p
                data-testid="chat-page-empty"
                style={{ color: "var(--fg-muted)" }}
              >
                Type a message to start a chat. Folders are optional.
              </p>
            )}
          </div>
        </div>

        <footer
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "var(--space-2)",
            position: "relative",
          }}
        >
          {/*
              v1.20.0 Phase 2: RapidOCR remains required for PDF/image. Native
              Office parse does not, so the composer stays usable when this
              banner is showing.
            */}
          {documentModelInstalled === false ? (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "var(--space-2)",
              }}
            >
              <button
                type="button"
                data-testid="chat-get-more-models"
                onClick={() => onGetMoreModels?.()}
                style={getMoreModelsStyle}
              >
                No document model installed - get more models
              </button>
              <a
                data-testid="chat-settings-link"
                href={SETTINGS_MODELS_PATH}
                style={{ display: "none" }}
              >
                Settings
              </a>
            </div>
          ) : null}
          {/*
              v2.2.9 Phase 1.1 (T001): the indicator renders ONLY while the
              microphone is actually open. The idle composer shows no "Mic
              closed" leftover (screenshot 1).
            */}
          {voiceLoop.captureVisible ? (
            <span
              data-testid="chat-voice-capture-indicator"
              data-visible="true"
              role="status"
              aria-live="polite"
              style={{
                fontSize: "var(--text-xs)",
                color: "var(--accent-chatbot)",
              }}
            >
              Recording -- microphone is open
            </span>
          ) : null}
          {personaOpen ? (
            <div
              data-testid="chat-persona-popover"
              ref={personaPopoverRef}
              style={{
                position: "absolute",
                // v2.4.8 follow-up: anchored to the right edge, under the
                // Persona button, not the left of the composer.
                right: 0,
                bottom: "100%",
                zIndex: 30,
                width: "min(22rem, 100%)",
                boxSizing: "border-box",
                marginBottom: "var(--space-2)",
                padding: "var(--space-3)",
                borderRadius: "var(--radius-md)",
                border: "1px solid var(--border-subtle)",
                background: "var(--bg-elevated)",
                boxShadow: "var(--shadow-md)",
                display: "flex",
                flexDirection: "column",
                gap: "var(--space-2)",
              }}
            >
              <label
                htmlFor="chat-persona-field"
                style={{
                  fontSize: "var(--text-sm)",
                  fontWeight: 600,
                  color: "var(--fg-1)",
                }}
              >
                Persona for this chat
              </label>
              {/*
                v2.4.9: pick a saved persona, or keep writing a one-off below.
                Selecting one copies its text into the chat AND records its
                name, so the transcript can say which persona is active.
              */}
              <select
                data-testid="chat-persona-select"
                value={activePersonaId ?? ""}
                onChange={(e) => applySavedPersona(e.target.value || null)}
                style={{
                  width: "100%",
                  boxSizing: "border-box",
                  padding: "var(--space-2) var(--space-3)",
                  borderRadius: "var(--radius-md)",
                  border: "1px solid var(--border-subtle)",
                  background: "var(--bg-1)",
                  color: "var(--fg-0)",
                  fontSize: "var(--text-sm)",
                }}
              >
                <option value="">Custom (not saved)</option>
                {savedPersonas.map((persona) => (
                  <option key={persona.id} value={persona.id}>
                    {persona.name}
                  </option>
                ))}
              </select>
              <textarea
                id="chat-persona-field"
                data-testid="chat-persona"
                rows={3}
                value={
                  activeChat ? (personaByChat[activeChat.id] ?? "") : draftPersona
                }
                onChange={(e) => {
                  const next = e.target.value;
                  if (activeChat) setChatPersona(activeChat.id, next);
                  else setDraftPersona(next);
                }}
                placeholder="Optional system prompt for this chat"
                style={{
                  resize: "vertical",
                  width: "100%",
                  boxSizing: "border-box",
                  padding: "var(--space-2) var(--space-3)",
                  borderRadius: "var(--radius-md)",
                  border: "1px solid var(--border-subtle)",
                  background: "var(--bg-1)",
                  color: "var(--fg-0)",
                  fontFamily: "var(--font-sans)",
                  fontSize: "var(--text-sm)",
                  lineHeight: 1.4,
                  outline: "none",
                }}
              />
              <div style={{ display: "flex", gap: "var(--space-2)", alignItems: "center" }}>
                <input
                  data-testid="chat-persona-save-name"
                  value={personaSaveName}
                  onChange={(e) => setPersonaSaveName(e.target.value)}
                  placeholder="Save as..."
                  style={{
                    flex: "1 1 auto",
                    minWidth: 0,
                    boxSizing: "border-box",
                    padding: "var(--space-1) var(--space-2)",
                    borderRadius: "var(--radius-md)",
                    border: "1px solid var(--border-subtle)",
                    background: "var(--bg-1)",
                    color: "var(--fg-0)",
                    fontSize: "var(--text-xs)",
                  }}
                />
                <button
                  type="button"
                  data-testid="chat-persona-save"
                  onClick={saveCurrentPersona}
                  style={{
                    padding: "0.25rem 0.7rem",
                    borderRadius: "999px",
                    border: "1px solid var(--border-1)",
                    background: "transparent",
                    color: "var(--fg-0)",
                    cursor: "pointer",
                    fontSize: "var(--text-xs)",
                  }}
                >
                  Save
                </button>
              </div>
              {personaSaveError ? (
                <span
                  data-testid="chat-persona-save-error"
                  role="alert"
                  style={{ color: "var(--status-err, #ef4444)", fontSize: "var(--text-xs)" }}
                >
                  {personaSaveError}
                </span>
              ) : null}
            </div>
          ) : null}
          <MediaComposer
            onSubmit={(text, attachments) =>
              void handleSubmit(text, attachments)
            }
            onStop={handleStopTurn}
            submitAccentVar="--accent-chatbot"
            voiceModes={voiceModes}
            // v2.4.8 follow-up: Persona is its own person-icon button that
            // opens the persona box directly (no "..." menu in between).
            // Available before the first message too: the draft persona
            // moves onto the chat the first send creates.
            personaAction={{
              active: personaOpen,
              testId: "chat-persona-toggle",
              toggleRef: personaToggleRef,
              activeName: activePersonaName,
              onToggle: () => setPersonaOpen((v) => !v),
            }}
            accept={chatComposerAccept({
              allowImages: imageGate.enabled,
              allowAudio: true,
            })}
            placeholder="Type a message, attach a document, or record audio to transcribe locally."
            streaming={messages.some((m) => m.pending && m.id !== warmBubbleId)}
            imageEnabled={imageGate.enabled}
            imageDisabledReason={imageGate.tooltip}
            audioEnabled
            audioHint={audioHint}
          />
          <ComposerContextRow
            usage={contextUsage}
            onStartNewSession={() => void handleStartNewSession()}
            pressure={
              <>
                <ContextUsage account={pressureAccount} />
                <CompactControl
                  visible={pressureAccount.pressure || canUndoCompaction}
                  streaming={messages.some((message) => message.pending)}
                  turnsToSummarise={Math.max(0, messages.length - 10)}
                  disabledReason={compactionBusy === activeChat?.id ? "the transcript change is being saved" : !client.readTranscript || !client.replaceTranscript || !client.undoTranscript ? "durable Chat storage is unavailable" : null}
                  onCompact={() => void mutateActiveTranscript(false)}
                  onUndo={() => void mutateActiveTranscript(true)}
                  canUndo={canUndoCompaction}
                />
              </>
            }
          >
            <QuickModelSwitcher
              testId="chat-model-select"
              models={listedModels}
              taskType="llm"
              ownedIds={ownedIdSet(selection)}
              hostVramGB={hostVramGB}
              recommendOrder={recommendOrderForTask(selection, "chat")}
              value={modelId}
              onChange={(nextModelId) => {
                // v2.4.8 follow-up: inside a session, switching asks first,
                // then loads the new model; the conversation is kept.
                // The switcher also syncs its value once on mount when the
                // current id is not an installed option; only a change away
                // from a valid installed model is the user's switch.
                if (
                  activeChat &&
                  nextModelId !== effectiveModelId &&
                  listedModels.some((m) => m.id === modelId && m.installed) &&
                  askDialog
                ) {
                  setPendingModelSwitch(nextModelId);
                  return;
                }
                userChangedModelRef.current = true;
                setModelId(nextModelId);
              }}
              onGetMoreModels={onGetMoreModels}
              disabled={messages.some((m) => m.pending)}
            />
          </ComposerContextRow>
        </footer>
      </div>
    </section>
  );
}

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const b64 = stripDataUrlPrefix(dataUrl);
  if (typeof Buffer !== "undefined")
    return new Uint8Array(Buffer.from(b64, "base64"));
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function chatMessageFromRecord(record: ChatMessageRecord): ChatMessage {
  return {
    id: record.id,
    role: record.role,
    content: record.content,
    attachments: record.attachments,
    timestamp: isoTimestampFromMillis(record.createdAt),
    inputTokens: record.inputTokens ?? null,
    reasoningTokens: record.reasoningTokens ?? null,
    reasoningText: record.reasoningText ?? null,
    outputTokens: record.outputTokens ?? null,
    tokensEstimated: record.tokensEstimated,
    requestUsage: record.requestUsage,
    messageUsage: record.messageUsage,
    ...(record.turnState ? { turnState: record.turnState } : {}),
  };
}

function estimatedUserUsage(content: string): {
  inputTokens: number;
  tokensEstimated: true;
  messageUsage: ReturnType<typeof estimatedMessageUsage>;
} {
  return {
    inputTokens: estimateTokens(content),
    tokensEstimated: true,
    messageUsage: estimatedMessageUsage("user", content),
  };
}

function replayHistory(
  messages: readonly ChatMessage[],
  currentUserId: string,
): Array<{ role: "user" | "assistant"; content: string }> {
  return messages
    .filter(
      (message): message is ChatMessage & { role: "user" | "assistant" } =>
        !message.pending &&
        message.id !== currentUserId &&
        message.role !== "system",
    )
    .slice(-500)
    .map((message) => ({ role: message.role, content: message.content }));
}

function isUnknownChatSessionError(err: unknown): boolean {
  return err instanceof Error && /unknown sessionId/i.test(err.message);
}

function uint8ToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined")
    return Buffer.from(bytes).toString("base64");
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

const getMoreModelsStyle: React.CSSProperties = {
  padding: "var(--space-1) var(--space-3)",
  border: "1px solid var(--border-1)",
  borderRadius: "var(--radius-md)",
  background: "var(--bg-2)",
  color: "var(--fg-muted)",
  cursor: "pointer",
  fontSize: "var(--text-sm)",
};
