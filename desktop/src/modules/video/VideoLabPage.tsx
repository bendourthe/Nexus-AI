/**
 * v1.15.0 Phase 6 (Issue 5) -- Video Lab, redesigned as a chat.
 *
 * The video analogue of the Phase 5 Image Studio: the mode select + parameter
 * sidebar are replaced by a model selector (installed video models + "Get more
 * models"), a message history with inline playable clips, and the shared
 * attachment-capable `MediaComposer`. `inferVideoIntent` picks text2video (no
 * image) or image2video (an attached image animates), so there is no mode
 * control. Every technical parameter lives behind an "Advanced settings" panel.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { setModelActivity } from "../../lib/modelActivity";
import { runtimeSampler, videoTierDefaults } from "../../shared/studio/tierDefaults";
import {
  Download,
  FileJson,
  Image as ImageIcon,
  ImagePlus,
  Settings,
  Sparkles,
} from "lucide-react";
import {
  nativeDialogs,
  type NativeDialogResult,
} from "../../lib/nativeDialogs";

import { useModelResidency } from "../../shared/models/useModelResidency";
import {
  busyContextFromScheduler,
  currentSchedulerJob,
  modelVramEstimate,
  residentModelsForSwitch,
  type ResidencySessionMemory,
  type SchedulerActiveJob,
} from "../../shared/models/schedulerResidency";
import { ConfirmDialog } from "../../shared/ui/ConfirmDialog";
import {
  cancelActiveGpuJob,
  gpuSwitchBody,
  gpuSwitchTitle,
  queuedHolder,
  resolveGpuHolder,
  type GpuSwitchPrompt,
} from "../../shared/models/gpuBusy";
import {
  askBeforeModelSwitch,
  setAskBeforeModelSwitch,
} from "../../shared/models/modelSwitchPreference";
import {
  estimateGenerationSeconds,
  mergeProgress,
} from "../../shared/chat/generationProgress";
import {
  ModelSwitchChip,
  ModelSwitchDialog,
} from "../../shared/models/ModelSwitchDialog";
import { SidecarDownBanner } from "../../components/SidecarDownBanner";
import { Select } from "../../components/ui";
import { formatInferenceError } from "../../lib/inferenceRpcError";
import {
  describeGenerationFailure,
  failureTranscriptText,
} from "../../shared/studio/generationError";
import {
  reportsBackendDown,
  isSidecarFailureMessage,
  useSidecarStatus,
  type UseSidecarStatusOptions,
} from "../../lib/sidecarStatus";

import {
  ComposerContextRow,
  MediaComposer,
  MessageList,
  chatComposerAccept,
  composerSessionUsage,
  partitionAttachments,
  useStickToBottom,
  withLiveTimestamp,
  type ChatMessage,
} from "../../shared/chat";
import { isUsableVideoPath } from "../../shared/studio/usablePayload";
import {
  EMPTY_VIDEO_CLIP,
  formatVideoFailure,
  persistableAssistant,
} from "./videoFailClosed";
import { QuickModelSwitcher } from "../../shared/models/QuickModelSwitcher";
import {
  StudioInlineControl,
} from "../../shared/studio/StudioSettings";
import {
  allowedDurations,
  nativeClipSeconds,
  reconcileVideoValues,
  videoCapabilitiesFor,
} from "../../shared/studio/modelCapabilities";
import {
  SETTINGS_MODELS_PATH,
  installedModelsForType,
} from "../../shared/models/installedFeed";
import {
  ownedIdSet,
  recommendOrderForTask,
  resolveDefaultId,
  snapshotForOwnedIds,
  type SelectionSnapshot,
} from "../../shared/models/selectionPolicy";
import { createIpcModelsClient } from "../../pages/settings/ipcModelsClient";
import type { ListedModelDto } from "../../pages/settings/modelsTypes";
import type { DiffusionTierId } from "../../../../core/config/DiffusionTier";
import { getDiffusionTierConfig } from "../../../../core/config/DiffusionTier";
import {
  planVideoContinuation,
  type ContinuationSegmentPlan,
} from "../../../../core/video/continuation";
import {
  OFFICIAL_AVATAR_MODEL_ID,
  OFFICIAL_AVATAR_REPO,
  avatarAvailable,
  avatarInstallRefusal,
  avatarOffered,
  assertAvatarAllowed,
  officialAvatarInstalled,
} from "../../../../core/video/avatarGate";
import type { RationalFrameRate } from "../../../../core/video/VideoEnhancement";
import {
  DEFAULT_VIDEO_FORM_VALUES,
  VideoPromptForm,
  videoFormToRequest,
  type VideoFormValues,
} from "./VideoPromptForm";
import { inferVideoIntent } from "./intent";
import { type TimelineSegment } from "./TimelinePreviewer";
import {
  createIpcVideoClient,
  type VideoClient,
  type VideoContinueFrom,
  type VideoMode,
  type VideoProgressEvent,
  videoAssetErrorMessage,
} from "./videoClient";
import { VideoEnhancementPanel } from "./VideoEnhancementPanel";
import {
  createIpcVideoEnhancementClient,
  type VideoEnhancementClient,
  type VideoEnhancementJobDto,
} from "./videoEnhancementClient";
import {
  RecallActions,
  applyImageRecall,
  type RecallMode,
} from "../../shared/studio/RecallActions";
import { GenerationQueueBar } from "../../shared/studio/GenerationQueueBar";
import { bindJobStream, useJobDrain } from "../../shared/studio/useJobDrain";
import { clipBudgetRefusal, fitClipToBudget } from "../../shared/studio/clipBudget";
import { estimateModelLoadSeconds } from "../../shared/chat/generationProgress";
import {
  createIpcGenerationQueueClient,
  type GenerationQueueClient,
} from "../../shared/studio/generationQueueClient";
import type { GenerationJob } from "../../../../core/generations/GenerationQueue";
import { StudioHistoryPane } from "../../shared/explorer/StudioHistoryPane";
import {
  InMemoryStudioExplorerClient,
  type StudioExplorerClient,
} from "../../shared/explorer/studioExplorerClient";
import { createIpcStudioExplorerClient } from "../../shared/explorer/ipcStudioExplorerClient";
import { tauriAvailable } from "../chat/ipcChatExplorerClient";
import { ipc } from "../../lib/ipc";
import {
  isUsablePathRef,
  lastAssistantMediaRef,
  studioTurnsToChatMessages,
  UNREADABLE_OUTPUT_TEXT,
} from "../../shared/explorer/studioSessionMemory";
import {
  applyImmediateFallbackTitle,
  DEFAULT_SESSION_TITLE,
  refineGeneratedTitle,
  shouldTitleOnFirstSend,
} from "../../shared/explorer/scheduleFirstPromptTitle";
import type { StudioTurn } from "../../../../core/generations/StudioSessionStore.types";
import {
  elapsedSecondsSince,
  studioPersistUsage,
} from "../../shared/studio/studioTurnUsage";
import {
  createIpcMediaRuntimeClient,
  isMediaRuntimeFailure,
  needsMediaRuntimeRepair,
  type MediaRuntimeClient,
  type MediaRuntimeState,
} from "../../shared/studio/mediaRuntimeClient";

const FALLBACK_MODEL: ListedModelDto = {
  id: DEFAULT_VIDEO_FORM_VALUES.modelId,
  displayName: "Wan 2.1 T2V 1.3B",
  type: "video",
  installed: true,
  source: "registry",
};

export interface VideoLabPageProps {
  readonly client?: VideoClient;
  readonly enhancementClient?: VideoEnhancementClient;
  /** Models client for the installed video-model selector. */
  readonly modelsClient?: {
    list(): Promise<readonly ListedModelDto[]>;
    lastSelection?: SelectionSnapshot | null;
  };
  /** Test seam: drain interval (ms). Defaults to 100ms. */
  readonly drainIntervalMs?: number;
  /** Test seam: enhancement polling interval (ms). Defaults to 1000ms. */
  readonly enhancementPollIntervalMs?: number;
  /** Test seam: clipboard adapter. Defaults to navigator.clipboard. */
  readonly clipboard?: { writeText: (value: string) => Promise<void> };
  /** Invoked by the selector's "Get more models" entry (App wires navigation). */
  readonly onGetMoreModels?: () => void;
  /** Maps a sidecar mp4Path into a URL the HTML5 video element can play. */
  readonly resolveMp4Url?: (mp4Path: string) => string;
  readonly initialValues?: Partial<VideoFormValues>;
  readonly diffusionTier?: DiffusionTierId;
  readonly vramGB?: number;
  readonly queueClient?: GenerationQueueClient;
  /**
   * v2.2.0 Phase 8 (DF-9/10/11): free VRAM from live telemetry. `null` (the
   * default) means telemetry is unreadable, which the policy treats as "ask
   * the user" rather than guessing a fit.
   */
  readonly hostVramFreeGB?: number | null;
  /** The scheduler's active job, so the policy knows what would be evicted. */
  readonly activeSchedulerJob?: SchedulerActiveJob | null;
  readonly residencyMemory?: ResidencySessionMemory;
  /** v2.2.6: inject a studio explorer (tests). Production uses IPC when Tauri+sidecar are up. */
  readonly explorerClient?: StudioExplorerClient;
  /** Test seam: hydrate this session on mount (quit/reopen). */
  readonly initialSessionId?: string;
  /** Test seam: probe whether a last-output path still exists on disk. */
  readonly outputExists?: (path: string) => boolean;
  readonly mediaRuntimeClient?: MediaRuntimeClient;
  /**
   * v2.17.0 T077 (NI-8): the native Save As dialog. Defaults to the shared
   * dialog port with the `video-export` capability; tests inject a result.
   */
  readonly chooseVideoDestination?: (
    suggestedName: string,
  ) => Promise<NativeDialogResult>;
  /**
   * v2.17.0 T077 (NI-8): hand the clip's final frame (a PNG data URL) to
   * Image Studio. The action is hidden when the host does not provide it.
   */
  readonly onUseLastFrameAsImage?: (pngDataUrl: string) => void;
  /** v2.17.0 T080 (MT-3) -- test seam for the backend-down banner, as in Chat and Coding. */
  readonly sidecarStatus?: UseSidecarStatusOptions;
}

/** v2.17.0 T077: the written result of a Save As or last-frame action. */
interface VideoAssetNotice {
  readonly tone: "ok" | "error";
  readonly text: string;
}

/** Sidecar refusals that mean the clip itself is unusable, not the action. */
const CLIP_UNUSABLE_CODES = /^(video-asset-missing|video-asset-outside-scope|video-asset-empty|video-asset-invalid):/;

function defaultChooseVideoDestination(
  suggestedName: string,
): Promise<NativeDialogResult> {
  return nativeDialogs.select({
    capability: "video-export",
    title: "Save video as",
    suggestedName,
    extensions: ["mp4"],
  });
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}

interface VideoEnhancementSourceBinding {
  readonly parentJobId: string;
  readonly sourceOutputId: string;
  readonly sourceOutputHash: string;
  readonly width: number;
  readonly height: number;
  readonly frameRate: RationalFrameRate;
}

let messageSeq = 0;
const OUTPUT_HASH_PATTERN = /^[a-f0-9]{64}$/;

function nextId(prefix: string): string {
  messageSeq += 1;
  return `${prefix}-${messageSeq}`;
}

function videoRecoveryState(
  state: MediaRuntimeState,
): ChatMessage["mediaRecovery"] {
  if (state.state === "ready") return undefined;
  return {
    state: state.state,
    code: state.code,
    message: state.message,
    retryable: state.retryable,
    progress: state.progress,
    ...(state.details ? { details: state.details } : {}),
    ...(state.logPath ? { logPath: state.logPath } : {}),
  };
}

/** The running clip this page is polling. */
interface ActiveVideoJob {
  readonly jobId: string;
  readonly messageId: string;
  /** v2.4.8 follow-up: the session the job belongs to (may not be visible). */
  readonly sessionId: string | null;
  /** v2.4.9: wall-clock start, so the bubble can report what the run cost. */
  readonly startedAtMs: number;
}

export function VideoLabPage({
  client: clientOverride,
  enhancementClient: enhancementClientOverride,
  modelsClient,
  drainIntervalMs = 100,
  enhancementPollIntervalMs = 1_000,
  clipboard,
  onGetMoreModels,
  resolveMp4Url = (path) => path,
  initialValues,
  diffusionTier = "diffusion-mid",
  vramGB = 0,
  queueClient: queueOverride,
  hostVramFreeGB = null,
  activeSchedulerJob = null,
  residencyMemory,
  explorerClient: explorerClientOverride,
  initialSessionId,
  outputExists,
  mediaRuntimeClient: mediaRuntimeOverride,
  chooseVideoDestination = defaultChooseVideoDestination,
  onUseLastFrameAsImage,
  sidecarStatus: sidecarStatusOptions,
}: VideoLabPageProps = {}): JSX.Element {
  const tierClip = getDiffusionTierConfig(diffusionTier).video.clipSeconds || 4;
  const tierVideoEnabled = getDiffusionTierConfig(diffusionTier).video.enabled;
  const hardwareAllowsAvatar = avatarAvailable(diffusionTier, vramGB);
  const [client] = useState<VideoClient>(
    () => clientOverride ?? createIpcVideoClient(),
  );
  const [enhancementClient] = useState<VideoEnhancementClient>(
    () => enhancementClientOverride ?? createIpcVideoEnhancementClient(),
  );
  const [queueClient] = useState<GenerationQueueClient>(
    () => queueOverride ?? createIpcGenerationQueueClient(),
  );
  const [mediaRuntimeClient] = useState<MediaRuntimeClient>(
    () => mediaRuntimeOverride ?? createIpcMediaRuntimeClient(),
  );
  const [models, setModels] = useState<readonly ListedModelDto[]>([
    FALLBACK_MODEL,
  ]);
  // Raw modelsClient.list() result. Null until the list resolves. The studio
  // feed below drops rows the user does not own, so the avatar install check
  // reads this list instead.
  const [rawModels, setRawModels] = useState<readonly ListedModelDto[] | null>(
    null,
  );
  const [selection, setSelection] = useState<SelectionSnapshot | null>(null);
  const userChangedModelRef = useRef(false);
  const [noneInstalled, setNoneInstalled] = useState(false);
  // v2.2.0 Phase 2 (2.2): "backend down" is not "no models installed".
  const [listFailure, setListFailure] = useState<string | null>(null);
  const sidecar = useSidecarStatus(sidecarStatusOptions);
  // v2.4.11: a call that timed out behind a running generation is not a
  // backend that could not start -- see `reportsBackendDown`.
  const backendDown =
    sidecar.isDown || reportsBackendDown(listFailure, sidecar.status);
  const mediaRetryRef = useRef<{
    assistantId: string;
    text: string;
    attachments: readonly string[];
  } | null>(null);
  const studioClient = useMemo(() => {
    if (explorerClientOverride) return explorerClientOverride;
    if (backendDown || !tauriAvailable())
      return new InMemoryStudioExplorerClient("video");
    return createIpcStudioExplorerClient("video");
  }, [explorerClientOverride, backendDown]);
  const [selectedModelId, setSelectedModelId] = useState<string>(
    FALLBACK_MODEL.id,
  );
  const [values, setValues] = useState<VideoFormValues>({
    ...DEFAULT_VIDEO_FORM_VALUES,
    ...videoTierDefaults(diffusionTier, FALLBACK_MODEL.id),
    clipSeconds: tierClip,
    ...initialValues,
  });
  const defaultsEdited = useRef(Boolean(initialValues));
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const lastStudioMessage = messages[messages.length - 1];
  const { scrollRef, onScroll, stickNow } = useStickToBottom(
    `${messages.length}:${lastStudioMessage?.id ?? ""}:${lastStudioMessage?.content?.length ?? 0}:${lastStudioMessage?.pending ? 1 : 0}`,
  );
  const activeSessionIdRef = useRef<string | null>(null);
  const titleJobRef = useRef<{ id: string; prompt: string } | null>(null);
  // v2.2.9 Phase 1.4 (T004): state mirror of the ref so the history pane can
  // bind its highlighted row to the session that is actually open.
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const setActiveSession = useCallback((id: string | null): void => {
    activeSessionIdRef.current = id;
    setActiveSessionId(id);
  }, []);
  const lastOutputRef = useRef<string | null>(null);
  const lastJobIdRef = useRef<string | null>(null);
  const [historyEpoch, setHistoryEpoch] = useState(0);
  const [activeJob, setActiveJob] = useState<ActiveVideoJob | null>(null);
  // v2.4.8 follow-up: see ImageStudioPage -- pending bubble survives a session
  // switch; completions persist to the job's own session.
  const pendingTurnRef = useRef<{ sessionId: string | null; assistant: ChatMessage } | null>(null);
  const jobSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeJob) pendingTurnRef.current = null;
  }, [activeJob]);
  const [busyConfirm, setBusyConfirm] = useState<GpuSwitchPrompt | null>(null);
  // One switch question per job: the first `queued` report opens it.
  const queuedPromptedRef = useRef<Set<string>>(new Set());
  // v2.4.8 follow-up: the seconds between "Switch and start" and the job
  // starting are the GPU actually being cleared; say so rather than freeze.
  const [clearingFor, setClearingFor] = useState<string | null>(null);
  const [askDialog, setAskDialog] = useState(() => askBeforeModelSwitch());
  const jobIdRef = useRef<string | null>(null);
  const [seededAttachment, setSeededAttachment] = useState<string | null>(null);
  const [playlists, setPlaylists] = useState<
    ReadonlyMap<string, readonly TimelineSegment[]>
  >(() => new Map());
  const outputs = useRef<Map<string, string>>(new Map()); // messageId -> mp4Path
  // The default resolver is a new function each render; hydration reads the
  // latest one through a ref so its callback identity stays stable.
  const resolveMp4UrlRef = useRef(resolveMp4Url);
  // v2.17.0 T079: a slower identity lookup from an earlier hydrate never lands.
  const hydrateSeqRef = useRef(0);
  resolveMp4UrlRef.current = resolveMp4Url;
  // v2.17.0 T077: the written outcome of Save As / Use Last Frame per clip.
  const [assetNotices, setAssetNotices] = useState<
    Readonly<Record<string, VideoAssetNotice>>
  >({});
  const [assetBusy, setAssetBusy] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // v2.4.8 follow-up (2026-09-08): the merged progress per message; a bare
  // heartbeat must not erase a counted step (see ImageStudioPage).
  const progressByMessage = useRef<Map<string, ChatMessage["progress"]>>(new Map());
  const frameRatesByMessage = useRef<Map<string, number>>(new Map());
  const [enhancementSources, setEnhancementSources] = useState<
    ReadonlyMap<string, VideoEnhancementSourceBinding>
  >(() => new Map());
  const [openEnhancementPanels, setOpenEnhancementPanels] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const enhancementButtonRefs = useRef<Map<string, HTMLButtonElement>>(
    new Map(),
  );
  const completedEnhancementJobs = useRef<Set<string>>(new Set());
  const enhancedMessageIds = useRef<Set<string>>(new Set());
  const [formEpoch, setFormEpoch] = useState(0);
  /** Quick-row edits share the panel's values; the epoch remounts it. */
  const patchValues = useCallback((patch: Partial<VideoFormValues>, userEdit = false): void => {
    if (userEdit) defaultsEdited.current = true;
    setValues((prev) => ({ ...prev, ...patch }));
    setFormEpoch((n) => n + 1);
  }, []);
  const onFormChange = useCallback((next: VideoFormValues): void => {
    defaultsEdited.current = true;
    setValues(next);
  }, []);
  const offered = avatarOffered(
    diffusionTier,
    vramGB,
    officialAvatarInstalled(rawModels),
  );
  const offeredWas = useRef<boolean | null>(null);
  useEffect(() => {
    if (offeredWas.current === true && !offered) {
      setValues((prev) => ({
        ...prev,
        confirmLocalAvatar: false,
        mode: prev.mode === "audio2video" ? "text2video" : prev.mode,
      }));
      setFormEpoch((n) => n + 1);
    }
    offeredWas.current = offered;
  }, [offered]);

  /**
   * v2.4.9 -- what THIS video model can render.
   *
   * Operator failure: Wan 2.1 T2V 1.3B was asked for 720p / 8 s. Its catalog
   * entry declares a 480p local path, 81 frames and a 5 s ceiling; the job ran
   * for ten minutes and then failed. Both settings are now bounded by the
   * model, and duration is a dropdown rather than an open number field.
   */
  const videoCaps = useMemo(
    () => videoCapabilitiesFor(selectedModelId, models.find((m) => m.id === selectedModelId)?.family),
    [models, selectedModelId],
  );
  /**
   * The offered clip lengths. Stable across model and fps changes by design:
   * a long clip is a CHAIN of native segments, so the option set does not
   * depend on what one pass can render.
   */
  const durationChoices = useMemo(() => allowedDurations(videoCaps), [videoCaps]);

  /**
   * Per-segment length for the continuation planner, from the model's own
   * frame budget at the current frame rate. Keeping this in sync is what lets
   * the duration dropdown stay constant while the segments stay renderable.
   */
  useEffect(() => {
    const clip = nativeClipSeconds(videoCaps, values.fps);
    if (clip !== values.clipSeconds) patchValues({ clipSeconds: clip });
  }, [patchValues, values.clipSeconds, values.fps, videoCaps]);

  /**
   * Pull the form inside what the new model supports.
   *
   * v2.4.9 second pass: this no longer ANNOUNCES what it changed. The operator
   * asked for the sentence to go, and with durations now stable across models
   * there is far less for it to say -- usually only a resolution or frame-rate
   * correction, which is visible in the controls themselves.
   */
  useEffect(() => {
    if (!defaultsEdited.current) {
      const next = { ...values, ...videoTierDefaults(diffusionTier, selectedModelId) };
      const { patch } = reconcileVideoValues(next, videoCaps);
      const merged = { ...next, ...patch } as VideoFormValues;
      // v2.17.0 T114 (DF-319): untouched defaults must be a clip the page
      // will accept; shorten first, then step down to a smaller offered size.
      // DF-320: a model that cannot continue from a last frame defaults to
      // one clip it can make in a single run.
      const singleRun = videoCaps.supportsImageToVideo
        ? videoCaps.durationsSeconds
        : videoCaps.durationsSeconds.filter((d) => d <= videoCaps.maxClipSeconds);
      const fitted = fitClipToBudget(merged, {
        durations: singleRun.length > 0 ? singleRun : videoCaps.durationsSeconds,
        resolutions: videoCaps.resolutions,
      });
      patchValues(
        fitted
          ? { ...merged, ...fitted, clipSeconds: Math.min(merged.clipSeconds, fitted.durationSeconds) }
          : merged,
      );
      return;
    }
    const reconciled = reconcileVideoValues(values, videoCaps);
    // DF-315: an edited sampler the new model does not offer falls back to
    // that model's default instead of riding along.
    const samplerFits = videoCaps.samplers
      .map(runtimeSampler)
      .includes(runtimeSampler(values.sampler));
    const fallbackSampler = samplerFits
      ? undefined
      : videoTierDefaults(diffusionTier, selectedModelId).sampler;
    const patch = {
      ...reconciled.patch,
      ...(fallbackSampler ? { sampler: fallbackSampler } : {}),
    };
    if (Object.keys(patch).length === 0) return;
    patchValues(patch as Partial<VideoFormValues>);
    // Reconcile on a MODEL change, not on every keystroke within one model.
  }, [videoCaps, diffusionTier]);
  const [queueJobs, setQueueJobs] = useState<readonly GenerationJob[]>([]);
  const [workflowByMessage, setWorkflowByMessage] = useState<
    Record<string, Record<string, unknown>>
  >({});
  // v2.4.8 follow-up: frame notes were written by the inline frame-by-frame
  // previewer, which duplicated the clip and has been removed. The list stays
  // wired into the prompt so a future previewer can fill it again.
  const [frameComments] = useState<readonly { frame: number; text: string }[]>(
    [],
  );
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const chainRef = useRef<{
    messageId: string;
    current: ContinuationSegmentPlan;
    remaining: ContinuationSegmentPlan[];
    playlist: TimelineSegment[];
    mode: VideoMode;
    base: ReturnType<typeof videoFormToRequest>;
    sourceImage?: string;
    sourceAudio?: string;
  } | null>(null);

  const isGenerating = activeJob !== null;
  // v2.4.8 follow-up: see ImageStudioPage -- the GPU handover gets its own row.
  const shownMessages = useMemo<readonly ChatMessage[]>(
    () =>
      clearingFor === null
        ? messages
        : [
            ...messages,
            {
              id: "video-gpu-clearing",
              role: "assistant" as const,
              content: "",
              pending: true,
              activity: "video-generation" as const,
              progress: {
                step: 0,
                total: 0,
                stage: "clearing",
                detail: `Unloading ${clearingFor}.`,
              },
            },
          ],
    [messages, clearingFor],
  );
  const selectedModelName =
    models.find((m) => m.id === selectedModelId)?.displayName ?? selectedModelId;
  // v2.2.0 Phase 8 (DF-9/10/11): the same single-GPU switch policy Image
  // Studio has used since Phase 4. Video is the tab most likely to collide
  // with agentic work, and it was the one still loading unconditionally.
  // Classification happens on SUBMIT only: mounting this route must never
  // change residency, which is the accidental-tab-click case.
  const residency = useModelResidency({ rememberedPairs: residencyMemory });
  // Holds the prompt whose submit opened the dialog, so "Switch now" resumes
  // the SAME request instead of losing it.
  const pendingPromptRef = useRef<{
    text: string;
    attachments: readonly string[];
  }>({
    text: "",
    attachments: [],
  });

  // Installed video models for the selector (Phase 4 feed). Falls back to a
  // single default when the sidecar is unavailable so generation still works.
  useEffect(() => {
    let cancelled = false;
    const source = modelsClient ?? createIpcModelsClient();
    void (async () => {
      try {
        const all = await source.list();
        const snap = source.lastSelection ?? null;
        const video = installedModelsForType(all, "video", ownedIdSet(snap));
        if (cancelled) return;
        setRawModels(all);
        setSelection(snap);
        const first = video[0];
        if (first) {
          setModels(video);
          const next = resolveDefaultId(video, {
            recommended: snap?.recommendedByTask.video ?? null,
          });
          if (!userChangedModelRef.current)
            setSelectedModelId(next || first.id);
          setNoneInstalled(false);
          setListFailure(null);
        } else {
          setModels([]);
          setNoneInstalled(true);
          setListFailure(null);
        }
      } catch (err) {
        if (!cancelled) {
          const message = err instanceof Error ? err.message : String(err);
          const backendFailed = isSidecarFailureMessage(message);
          setRawModels([]);
          if (backendFailed) {
            setModels([]);
            setNoneInstalled(false);
            setListFailure(message);
          } else {
            setModels([FALLBACK_MODEL]);
            setSelection(
              snapshotForOwnedIds([FALLBACK_MODEL.id], {
                video: FALLBACK_MODEL.id,
              }),
            );
            setNoneInstalled(false);
            setListFailure(null);
          }
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [modelsClient]);

  const patchMessage = useCallback(
    (id: string, patch: Partial<ChatMessage>): void => {
      setMessages((prev) =>
        prev.map((m) => (m.id === id ? { ...m, ...patch } : m)),
      );
    },
    [],
  );

  const persistTurn = useCallback(
    (input: {
      role: "user" | "assistant";
      content: string;
      mediaRef?: string | null;
    }): void => {
      if (backendDown) return;
      // A completion for a job started in another session persists there.
      const sessionId = jobSessionRef.current ?? activeSessionIdRef.current;
      if (!sessionId || !studioClient.appendTurn) return;
      try {
        void Promise.resolve(
          studioClient.appendTurn({
            sessionId,
            role: input.role,
            ...(input.role === "assistant"
              ? persistableAssistant({
                  content: input.content,
                  mediaRef: input.mediaRef,
                })
              : { content: input.content, mediaRef: input.mediaRef ?? null }),
            ...studioPersistUsage(input),
          }),
        ).then(
          () => setHistoryEpoch((n) => n + 1),
          () => undefined,
        );
      } catch {
        // Do not claim saved.
      }
    },
    [backendDown, studioClient],
  );

  const handleStopGeneration = useCallback((): void => {
    if (!activeJob) return;
    const { jobId, messageId } = activeJob;
    void queueClient.cancel(jobId);
    patchMessage(messageId, { pending: false, content: "Stopped." });
    persistTurn({ role: "assistant", content: "Stopped." });
    setActiveJob(null);
  }, [activeJob, patchMessage, persistTurn, queueClient]);

  const ensureSession = useCallback(
    async (prompt: string): Promise<string | null> => {
      if (backendDown) return null;
      const scheduleTitle = (
        sessionId: string,
        title: string,
        turnCount: number,
      ): void => {
        if (!shouldTitleOnFirstSend({ title, turnCount, prompt })) return;
        titleJobRef.current = { id: sessionId, prompt };
        void applyImmediateFallbackTitle({
          sessionId,
          prompt,
          currentTitle: title,
          rename: (id, nextTitle) => studioClient.renameSession(id, nextTitle),
        }).then(
          () => setHistoryEpoch((n) => n + 1),
          () => undefined,
        );
      };
      if (activeSessionIdRef.current) {
        const existingId = activeSessionIdRef.current;
        try {
          const session = await Promise.resolve(
            studioClient.getSession(existingId),
          );
          scheduleTitle(
            existingId,
            session?.title ?? DEFAULT_SESSION_TITLE,
            session?.turnCount ?? 0,
          );
        } catch {
          scheduleTitle(existingId, DEFAULT_SESSION_TITLE, 0);
        }
        return existingId;
      }
      try {
        const session = await Promise.resolve(
          studioClient.createSession({
            folderId: null,
            title: DEFAULT_SESSION_TITLE,
            modelId: selectedModelId,
          }),
        );
        setActiveSession(session.id);
        scheduleTitle(session.id, DEFAULT_SESSION_TITLE, 0);
        setHistoryEpoch((n) => n + 1);
        return session.id;
      } catch {
        return null;
      }
    },
    [backendDown, setActiveSession, studioClient, selectedModelId],
  );

  const hydrateSession = useCallback(
    (sessionId: string): void => {
      const apply = (
        turns: readonly StudioTurn[],
        lastRef: string | null,
      ): void => {
        setActiveSession(sessionId);
        lastOutputRef.current = lastRef;
        lastJobIdRef.current = null;
        setEnhancementSources(new Map());
        setOpenEnhancementPanels(new Set());
        completedEnhancementJobs.current.clear();
        enhancedMessageIds.current.clear();
        frameRatesByMessage.current.clear();
        // v2.17.0 T077 (DF-184): a restored clip is a disk path. Register it
        // for Save As / last frame / workflow, and play it through the same
        // scoped asset URL a fresh clip uses (a raw path never loads in the
        // packaged webview).
        outputs.current.clear();
        setAssetNotices({});
        setMessages(
          studioTurnsToChatMessages(turns, {
            outputExists,
            mediaKind: "video",
          }).map((message) => {
            const src = message.media?.kind === "video" ? message.media.src : "";
            if (
              message.role !== "assistant" ||
              !isUsableVideoPath(src) ||
              /^(?:data:|[a-z][a-z0-9+.-]*:\/\/)/i.test(src)
            ) {
              return message;
            }
            outputs.current.set(message.id, src);
            return {
              ...message,
              media: { kind: "video", src: resolveMp4UrlRef.current(src) },
            };
          }),
        );
        // v2.17.0 T079 (DF-46, DF-103): a restored clip gets its job id,
        // output id and hash back from the generation store, verified against
        // its bytes, so Enhance and a follow-up continuation work after a
        // remount or restart. A changed clip offers neither and says why.
        const seq = ++hydrateSeqRef.current;
        const restored = [...outputs.current.entries()];
        if (!client.resolveOutput || restored.length === 0) return;
        const resolveOutput = client.resolveOutput.bind(client);
        void Promise.all(
          restored.map(([id, clip]) =>
            resolveOutput(clip).then(
              (identity) => [id, clip, identity] as const,
              () => [id, clip, null] as const,
            ),
          ),
        ).then((results) => {
          if (hydrateSeqRef.current !== seq) return;
          const sources = new Map<string, VideoEnhancementSourceBinding>();
          const notices: Record<string, VideoAssetNotice> = {};
          for (const [id, clip, identity] of results) {
            if (identity?.state === "ok") {
              if (identity.width && identity.height && identity.fps) {
                sources.set(id, {
                  parentJobId: identity.jobId,
                  sourceOutputId: identity.outputId,
                  sourceOutputHash: identity.outputHash,
                  width: identity.width,
                  height: identity.height,
                  frameRate: { numerator: identity.fps, denominator: 1 },
                });
              }
              if (clip === lastOutputRef.current) lastJobIdRef.current = identity.jobId;
            } else if (identity?.state === "mismatch") {
              notices[id] = { tone: "error", text: identity.message };
            }
          }
          setEnhancementSources(sources);
          if (Object.keys(notices).length > 0) {
            setAssetNotices((prev) => ({ ...prev, ...notices }));
          }
        });
      };
      const turnsMaybe = studioClient.listTurns?.(sessionId) ?? [];
      const sessionMaybe = studioClient.getSession(sessionId);
      const isThenable = (value: unknown): value is Promise<unknown> =>
        typeof value === "object" &&
        value !== null &&
        typeof (value as { then?: unknown }).then === "function";
      if (!isThenable(turnsMaybe) && !isThenable(sessionMaybe)) {
        const turns = turnsMaybe as readonly StudioTurn[];
        apply(
          turns,
          (sessionMaybe as { lastOutputRef?: string | null } | null)
            ?.lastOutputRef ?? lastAssistantMediaRef(turns),
        );
        return;
      }
      void Promise.all([
        Promise.resolve(turnsMaybe),
        Promise.resolve(sessionMaybe),
      ]).then(([turns, session]) => {
        const list = (turns ?? []) as readonly StudioTurn[];
        apply(
          list,
          (session as { lastOutputRef?: string | null } | null)
            ?.lastOutputRef ?? lastAssistantMediaRef(list),
        );
      });
    },
    [studioClient, outputExists, setActiveSession, client],
  );

  const startFreshStudioSession = useCallback(async (): Promise<void> => {
    setMessages([]);
    lastOutputRef.current = null;
    lastJobIdRef.current = null;
    setEnhancementSources(new Map());
    setOpenEnhancementPanels(new Set());
    completedEnhancementJobs.current.clear();
    enhancedMessageIds.current.clear();
    frameRatesByMessage.current.clear();
    setActiveSession(null);
    if (backendDown) return;
    try {
      const session = await Promise.resolve(
        studioClient.createSession({
          folderId: null,
          title: DEFAULT_SESSION_TITLE,
          modelId: selectedModelId,
        }),
      );
      setActiveSession(session.id);
      setHistoryEpoch((n) => n + 1);
    } catch {
      // Local transcript already cleared; the old session stays in the pane.
    }
  }, [backendDown, setActiveSession, studioClient, selectedModelId]);

  useEffect(() => {
    if (!initialSessionId) return;
    hydrateSession(initialSessionId);
  }, [initialSessionId, hydrateSession]);

  const dispatchSegment = useCallback(
    async (
      mode: VideoMode,
      base: ReturnType<typeof videoFormToRequest>,
      segment: ContinuationSegmentPlan,
      extras: {
        sourceImage?: string;
        sourceAudio?: string;
        priorJobId?: string;
        segmentCount: number;
        sessionContinueFrom?: VideoContinueFrom;
      },
    ) => {
      const request = {
        ...base,
        durationSeconds: segment.durationSeconds,
        ...(segment.continueFromPrior && extras.priorJobId
          ? {
              // v2.17.0 T079: the sidecar takes the real last frame from the
              // prior job's verified output; an MP4 path is never a frame.
              continueFrom: {
                priorJobId: extras.priorJobId,
                segmentIndex: segment.index,
                segmentCount: extras.segmentCount,
              },
            }
          : extras.sessionContinueFrom
            ? { continueFrom: extras.sessionContinueFrom }
            : {}),
      };
      if (mode === "audio2video") {
        return client.audio2video({
          ...request,
          sourceImage: extras.sourceImage ?? "",
          sourceAudio: extras.sourceAudio ?? "",
          confirmLocalAvatar: true,
          diffusionTier,
          vramGB,
          weightRepo: "meituan-longcat/LongCat-Video-Avatar-1.5",
        });
      }
      if (mode === "image2video") {
        return client.image2video({
          ...request,
          sourceImage: extras.sourceImage ?? "",
        });
      }
      return client.text2video(request);
    },
    [client, diffusionTier, vramGB],
  );

  // v2.4.8 follow-up: name the model this job uses for the sidebar GPU card.
  useEffect(() => {
    if (!activeJob) return;
    const label =
      models.find((candidate) => candidate.id === selectedModelId)?.displayName ??
      selectedModelId;
    setModelActivity({ pillar: "video", modelLabel: label });
    return () => setModelActivity(null);
  }, [activeJob, models, selectedModelId]);

  const advanceFromEvents = useCallback(
    async (
      events: readonly VideoProgressEvent[],
      messageId: string,
    ): Promise<{ done: boolean; nextJobId?: string }> => {
      for (const event of events) {
        if (event.kind === "progress") {
          // v2.4.8 follow-up: a queued job asks to take the GPU instead of
          // showing a waiting message; the bubble stays on "Loading model".
          if (event.stage === "queued") {
            const jobId = jobIdRef.current;
            if (jobId && !queuedPromptedRef.current.has(jobId)) {
              queuedPromptedRef.current.add(jobId);
              setBusyConfirm({
                kind: "queued",
                holder: queuedHolder(event.blockedBy),
                jobId,
                messageId,
              });
            }
            continue;
          }
          const merged = mergeProgress(progressByMessage.current.get(messageId), {
            stage: event.stage ?? "loading",
            step: event.step ?? 0,
            totalSteps: event.totalSteps ?? 0,
            ...(typeof event.totalBytes === "number"
              ? {
                  loadedBytes: event.loadedBytes ?? 0,
                  totalBytes: event.totalBytes,
                  etaS: event.etaS,
                }
              : {}),
            ...(event.blockedBy ? { blockedBy: event.blockedBy } : {}),
          });
          progressByMessage.current.set(messageId, merged);
          patchMessage(messageId, { progress: merged });
        } else if (event.kind === "complete") {
          const mp4Path = event.outputPath ?? event.mp4Path ?? "";
          if (!isUsableVideoPath(mp4Path)) {
            outputs.current.delete(messageId);
            frameRatesByMessage.current.delete(messageId);
            setEnhancementSources((prev) => {
              const next = new Map(prev);
              next.delete(messageId);
              return next;
            });
            setOpenEnhancementPanels((prev) => {
              const next = new Set(prev);
              next.delete(messageId);
              return next;
            });
            chainRef.current = null;
            setPlaylists((prev) => {
              const next = new Map(prev);
              next.delete(messageId);
              return next;
            });
            setWorkflowByMessage((prev) => {
              const next = { ...prev };
              delete next[messageId];
              return next;
            });
            patchMessage(messageId, {
              pending: false,
              progress: undefined,
              media: undefined,
              content: EMPTY_VIDEO_CLIP,
            });
            persistTurn({
              role: "assistant",
              content: EMPTY_VIDEO_CLIP,
            });
            return { done: true };
          }
          outputs.current.set(messageId, mp4Path);
          const chain = chainRef.current;
          if (chain) frameRatesByMessage.current.set(messageId, chain.base.fps);
          if (chain && mp4Path) {
            chain.playlist.push({
              src: resolveMp4Url(mp4Path),
              durationSeconds: chain.current.durationSeconds,
            });
          }
          const next = chain?.remaining[0];
          if (chain && next) {
            chain.current = next;
            chain.remaining = chain.remaining.slice(1);
            const accepted = await dispatchSegment(
              chain.mode,
              chain.base,
              next,
              {
                sourceImage: chain.sourceImage,
                sourceAudio: chain.sourceAudio,
                priorJobId: event.jobId,
                segmentCount: next.index + 1 + chain.remaining.length,
              },
            );
            return { done: false, nextJobId: accepted.jobId };
          }
          const playlist = chain?.playlist ?? [];
          if (playlist.length > 1) {
            setPlaylists((prev) => {
              const copy = new Map(prev);
              copy.set(messageId, playlist);
              return copy;
            });
          }
          const firstSrc =
            playlist[0]?.src || (mp4Path ? resolveMp4Url(mp4Path) : "") || "";
          if (!firstSrc) {
            patchMessage(messageId, {
              pending: false,
              progress: undefined,
              media: undefined,
              content: EMPTY_VIDEO_CLIP,
            });
            persistTurn({ role: "assistant", content: EMPTY_VIDEO_CLIP });
            chainRef.current = null;
            return { done: true };
          }
          patchMessage(messageId, {
            pending: false,
            progress: undefined,
            media: { kind: "video", src: firstSrc },
            // v2.4.9: the measured cost of the run, in brackets after the time.
            generationSeconds: elapsedSecondsSince(activeJob?.startedAtMs),
          });
          if (isUsablePathRef(mp4Path)) {
            lastOutputRef.current = mp4Path;
            lastJobIdRef.current = event.jobId;
            persistTurn({ role: "assistant", content: "", mediaRef: mp4Path });
          } else {
            persistTurn({ role: "assistant", content: "Generated video." });
          }
          if (mp4Path) {
            void client.extractWorkflow(mp4Path).then((wf) => {
              if (wf && typeof wf === "object") {
                setWorkflowByMessage((prev) => ({
                  ...prev,
                  [messageId]: wf as Record<string, unknown>,
                }));
              }
            });
          }
          const outputId = event.outputId?.trim() ?? "";
          const outputHash = event.outputHash?.trim() ?? "";
          if (
            chain &&
            outputId.length > 0 &&
            outputId.length <= 256 &&
            OUTPUT_HASH_PATTERN.test(outputHash)
          ) {
            setEnhancementSources((prev) => {
              const next = new Map(prev);
              next.set(messageId, {
                parentJobId: event.jobId,
                sourceOutputId: outputId,
                sourceOutputHash: outputHash,
                width: chain.base.width,
                height: chain.base.height,
                frameRate: { numerator: chain.base.fps, denominator: 1 },
              });
              return next;
            });
          } else {
            setEnhancementSources((prev) => {
              const next = new Map(prev);
              next.delete(messageId);
              return next;
            });
          }
          chainRef.current = null;
          if (mediaRetryRef.current?.assistantId === messageId) {
            mediaRetryRef.current = null;
          }
          return { done: true };
        } else if (event.kind === "error") {
          chainRef.current = null;
          outputs.current.delete(messageId);
          frameRatesByMessage.current.delete(messageId);
          setEnhancementSources((prev) => {
            const next = new Map(prev);
            next.delete(messageId);
            return next;
          });
          const runtimeMessage = event.message ?? "unknown error";
          // v2.17.0 T076 (DF-92): a typed kind decides whether a runtime
          // repair can help; an untyped error falls back to the prose check.
          if (needsMediaRuntimeRepair(runtimeMessage, event.errorKind)) {
            void mediaRuntimeClient.status().then((state) => {
              const recovery = videoRecoveryState(state);
              patchMessage(messageId, {
                pending: false,
                progress: undefined,
                media: undefined,
                content: recovery ? "" : formatVideoFailure(runtimeMessage),
                mediaRecovery: recovery,
              });
              persistTurn({
                role: "assistant",
                content:
                  recovery?.message ?? formatVideoFailure(runtimeMessage),
              });
            });
            return { done: true };
          }
          const failed = formatVideoFailure(runtimeMessage);
          patchMessage(messageId, {
            pending: false,
            progress: undefined,
            media: undefined,
            content: failed,
          });
          persistTurn({
            role: "assistant",
            content: failed,
          });
          return { done: true };
        } else if (event.kind === "cancelled") {
          // v2.17.0 T076: a cancel from the queue bar, another page or the
          // agent ends the bubble (and any chained segments) instead of
          // leaving it waiting.
          chainRef.current = null;
          outputs.current.delete(messageId);
          patchMessage(messageId, {
            pending: false,
            progress: undefined,
            media: undefined,
            content: "Generation cancelled.",
          });
          persistTurn({ role: "assistant", content: "Generation cancelled." });
          return { done: true };
        }
      }
      return { done: false };
    },
    [
      patchMessage,
      resolveMp4Url,
      dispatchSegment,
      client,
      persistTurn,
      mediaRuntimeClient,
    ],
  );

  /**
   * A clip that cannot be played or exported loses its media and every
   * action that would pretend it is usable; the bubble keeps the reason.
   */
  const failClip = useCallback(
    (messageId: string, text: string): void => {
      outputs.current.delete(messageId);
      frameRatesByMessage.current.delete(messageId);
      setEnhancementSources((prev) => {
        const next = new Map(prev);
        next.delete(messageId);
        return next;
      });
      setOpenEnhancementPanels((prev) => {
        const next = new Set(prev);
        next.delete(messageId);
        return next;
      });
      setPlaylists((prev) => {
        const next = new Map(prev);
        next.delete(messageId);
        return next;
      });
      setWorkflowByMessage((prev) => {
        const next = { ...prev };
        delete next[messageId];
        return next;
      });
      setAssetNotices((prev) => {
        const next = { ...prev };
        delete next[messageId];
        return next;
      });
      patchMessage(messageId, { media: undefined, content: text });
    },
    [patchMessage],
  );

  const handleMediaError = useCallback(
    (message: ChatMessage): void => {
      const mp4Path = outputs.current.get(message.id);
      failClip(
        message.id,
        formatVideoFailure("generated video could not be displayed."),
      );
      // v2.17.0 T077 (DF-184, MT-24): say WHY the clip cannot play -- deleted,
      // empty, outside the output folder, or present but undecodable.
      if (!mp4Path || !client.inspectAsset) return;
      void client
        .inspectAsset(mp4Path)
        .then((inspection) => {
          patchMessage(message.id, {
            content:
              inspection.state === "ok"
                ? formatVideoFailure(
                    "generated video could not be displayed. The MP4 is on disk but could not be decoded here; generate the video again.",
                  )
                : `Clip unavailable: ${inspection.message}`,
          });
        })
        .catch(() => undefined);
    },
    [client, failClip, patchMessage],
  );

  // v2.4.11: the shared loop, whose contract is that a drained batch is always
  // applied -- see `useJobDrain`. A lost batch is how a finished clip left a
  // bubble waiting forever.
  useJobDrain<ActiveVideoJob, VideoProgressEvent>({
    job: activeJob,
    intervalMs: drainIntervalMs,
    drain: (job) => client.drainEvents(job.jobId),
    // v2.17.0 T076 (DF-185): the native channel when the client has one.
    stream: (job) => bindJobStream(client.streamEvents, job.jobId),
    isTerminal: (event) => event.kind === "error" || event.kind === "cancelled",
    apply: async (events, job) => {
      jobSessionRef.current = job.sessionId;
      jobIdRef.current = job.jobId;
      const { done, nextJobId } = await advanceFromEvents(events, job.messageId);
      jobSessionRef.current = null;
      if (nextJobId) {
        return {
          nextJob: {
            ...job,
            jobId: nextJobId,
            // A continuation keeps the original start: the reported duration
            // is the whole chained clip, not just its final segment.
          },
        };
      }
      return { done };
    },
    onError: (err, job) => {
      chainRef.current = null;
      const failure = describeGenerationFailure(err, { surface: "video" });
      patchMessage(job.messageId, { pending: false, content: "", failure });
      persistTurn({
        role: "assistant",
        content: failureTranscriptText(failure),
      });
    },
    onSettled: (next) => setActiveJob(next),
  });


  useEffect(() => {
    let cancelled = false;
    // v2.17.0 T114 (DF-316): one list request at a time. A reply slower than
    // the interval used to start another request on every tick.
    let inFlight = false;
    const timer = setInterval(
      () => {
        if (inFlight) return;
        inFlight = true;
        void queueClient
          .list()
          .then((jobs) => {
            if (!cancelled) setQueueJobs(jobs);
          })
          .catch(() => undefined)
          .finally(() => {
            inFlight = false;
          });
      },
      Math.max(drainIntervalMs, 200),
    );
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [queueClient, drainIntervalMs]);

  const markMediaRuntimeFailure = useCallback(
    async (assistantId: string, error: unknown): Promise<boolean> => {
      const message = formatInferenceError(error);
      if (!isMediaRuntimeFailure(message)) return false;
      try {
        const state = await mediaRuntimeClient.status();
        const recovery = videoRecoveryState(state);
        patchMessage(assistantId, {
          pending: false,
          content: recovery ? "" : formatVideoFailure(message),
          mediaRecovery: recovery,
        });
        persistTurn({
          role: "assistant",
          content: recovery?.message ?? formatVideoFailure(message),
        });
      } catch {
        patchMessage(assistantId, {
          pending: false,
          content: formatVideoFailure(message),
        });
        persistTurn({
          role: "assistant",
          content: formatVideoFailure(message),
        });
      }
      return true;
    },
    [mediaRuntimeClient, patchMessage],
  );

  const handleSubmit = useCallback(
    async (
      text: string,
      attachments: readonly string[],
      residencyApproved = false,
      retryAssistantId?: string,
      busyApproved = false,
    ): Promise<void> => {
      stickNow();
      if (isGenerating || !tierVideoEnabled) return;
      const { images, audio } = partitionAttachments(attachments);
      const photo =
        images[0] ?? (audio.length === 0 ? attachments[0] : undefined);
      const photoPlusAudio = Boolean(photo && audio[0]);
      const installRefusal = avatarInstallRefusal({
        tierId: diffusionTier,
        vramGB,
        installed: officialAvatarInstalled(rawModels),
        hasAudio: audio.length > 0,
      });
      if (installRefusal) {
        const userMsg: ChatMessage = {
          id: nextId("vuser"),
          role: "user",
          content: text,
          ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
        };
        const assistantMsg: ChatMessage = {
          id: nextId("vassistant"),
          role: "assistant",
          content: installRefusal,
        };
        setMessages((prev) => [
          ...prev,
          withLiveTimestamp(userMsg),
          withLiveTimestamp(assistantMsg),
        ]);
        await ensureSession(text);
        persistTurn({ role: "user", content: text });
        persistTurn({ role: "assistant", content: installRefusal });
        return;
      }
      const avatarTurn = photoPlusAudio && offered;
      const targetModelId = avatarTurn
        ? OFFICIAL_AVATAR_MODEL_ID
        : selectedModelId;
      const targetRow = avatarTurn
        ? rawModels?.find((m) => m.id === OFFICIAL_AVATAR_MODEL_ID)
        : models.find((m) => m.id === selectedModelId);
      // v2.4.8 follow-up: another task holds the GPU (often a job from a
      // session no longer on screen) or simply still loaded on it (Ollama
      // keeps a chat model resident for minutes after its last reply). Ask
      // before taking it. Either answer settles the GPU question, so the
      // residency policy below then only checks that the model is installed.
      // v2.17.0 T114 (DF-314): decide on the scheduler as it is now, not on
      // the last 2 s poll, which can still name the job that just finished.
      const schedulerJob = residencyApproved
        ? activeSchedulerJob
        : await currentSchedulerJob(activeSchedulerJob);
      if (!busyApproved && !residencyApproved && askBeforeModelSwitch()) {
        const holder = await resolveGpuHolder({
          active: schedulerJob,
          targetModelId,
          nameFor: (id) =>
            rawModels?.find((m) => m.id === id)?.displayName ??
            models.find((m) => m.id === id)?.displayName ??
            id,
        });
        if (holder) {
          setBusyConfirm({
            kind: "submit",
            holder,
            text,
            attachments,
            ...(retryAssistantId ? { retryAssistantId } : {}),
          });
          return;
        }
      }
      if (!residencyApproved) {
        const verdict = residency.request({
          targetModelId,
          targetVramGB: modelVramEstimate(targetRow?.vramGB),
          requestingModule: "video",
          resident: await residentModelsForSwitch(schedulerJob, targetModelId),
          freeVramGB: hostVramFreeGB,
          activeJob: busyContextFromScheduler(schedulerJob),
          installed: Boolean(targetRow?.installed),
        });
        if (verdict.kind === "confirm" && !busyApproved) {
          pendingPromptRef.current = { text, attachments };
          return;
        }
        if (
          verdict.kind === "not-installed" ||
          (verdict.kind === "defer" && !busyApproved)
        ) {
          setMessages((prev) => [
            ...prev,
            withLiveTimestamp({
              id: nextId("vassistant"),
              role: "assistant",
              content:
                verdict.kind === "not-installed"
                  ? `${targetModelId} is not installed. Install it in Settings > Models.`
                  : `Cannot load ${targetModelId} right now: ${verdict.reason}`,
            }),
          ]);
          return;
        }
      }
      if (
        attachments.length === 0 &&
        lastOutputRef.current &&
        !isUsablePathRef(lastOutputRef.current, outputExists)
      ) {
        const userMsg: ChatMessage = {
          id: nextId("vuser"),
          role: "user",
          content: text,
        };
        const assistantMsg: ChatMessage = {
          id: nextId("vassistant"),
          role: "assistant",
          content: UNREADABLE_OUTPUT_TEXT,
        };
        setMessages((prev) => [
          ...prev,
          withLiveTimestamp(userMsg),
          withLiveTimestamp(assistantMsg),
        ]);
        await ensureSession(text);
        persistTurn({ role: "user", content: text });
        persistTurn({ role: "assistant", content: UNREADABLE_OUTPUT_TEXT });
        return;
      }
      const intent = inferVideoIntent({
        text,
        attachments,
        avatarEnabled: offered,
      });
      const userMsg: ChatMessage = {
        id: nextId("vuser"),
        role: "user",
        content: text,
        ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
      };
      const assistantId = retryAssistantId ?? nextId("vassistant");
      // A retry reuses the message; the finished run's phase must not carry over.
      progressByMessage.current.delete(assistantId);
      if (retryAssistantId) {
        patchMessage(assistantId, {
          pending: true,
          content: "",
          mediaRecovery: undefined,
          activity: "video-generation",
        });
      } else {
        setMessages((prev) => [
          ...prev,
          withLiveTimestamp(userMsg),
          withLiveTimestamp({
            id: assistantId,
            role: "assistant",
            content: "",
            pending: true,
            activity: "video-generation",
            estimateSeconds: estimateGenerationSeconds({
              pillar: "video",
              width: values.width,
              height: values.height,
              steps: values.steps,
              frames: Math.max(1, values.durationSeconds * values.fps),
            }),
          }),
        ]);
        await ensureSession(text);
        persistTurn({ role: "user", content: text });
      }
      mediaRetryRef.current = {
        assistantId,
        text,
        attachments: [...attachments],
      };

      if (intent.blockedReason) {
        patchMessage(assistantId, {
          pending: false,
          content: intent.blockedReason,
        });
        return;
      }

      // v2.4.11: a clip whose own estimate outruns the request limit is
      // refused here rather than after thirty minutes of sampling.
      const budgetRefusal = clipBudgetRefusal({
        width: values.width,
        height: values.height,
        steps: values.steps,
        durationSeconds: values.durationSeconds,
        fps: values.fps,
      });
      if (budgetRefusal) {
        patchMessage(assistantId, { pending: false, content: budgetRefusal });
        persistTurn({ role: "assistant", content: budgetRefusal });
        return;
      }

      if (intent.mode === "audio2video") {
        const gate = assertAvatarAllowed({
          tierId: diffusionTier,
          vramGB,
          confirmed: values.confirmLocalAvatar,
          modelId: OFFICIAL_AVATAR_MODEL_ID,
          weightRepo: OFFICIAL_AVATAR_REPO,
        });
        if (!gate.ok) {
          patchMessage(assistantId, { pending: false, content: gate.message });
          return;
        }
      }

      const clipSeconds = values.clipSeconds || tierClip;
      const segments = planVideoContinuation(
        values.durationSeconds,
        clipSeconds,
      );
      const first = segments[0];
      if (!first) {
        const failed = formatVideoFailure("empty continuation plan");
        patchMessage(assistantId, { pending: false, content: failed });
        persistTurn({ role: "assistant", content: failed });
        return;
      }
      // v2.17.0 T114 (DF-320): a later segment continues from the previous
      // one's last frame, which a text-to-video-only model cannot do. Say so
      // now instead of after the first segment has run (14 minutes for Wan 2.1).
      if (segments.length > 1 && !videoCaps.supportsImageToVideo && intent.mode === "text2video") {
        const refusal =
          `${selectedModelId} makes text-to-video only, so it cannot continue a clip from its last frame. ` +
          `A ${values.durationSeconds}-second clip needs ${segments.length} segments here; choose ` +
          `${videoCaps.maxClipSeconds} seconds or less, or an image-to-video model such as SANA-Video.`;
        patchMessage(assistantId, { pending: false, content: refusal });
        persistTurn({ role: "assistant", content: refusal });
        return;
      }

      const modelId =
        intent.mode === "audio2video"
          ? OFFICIAL_AVATAR_MODEL_ID
          : selectedModelId;
      const commentBlock =
        frameComments.length > 0
          ? `\n\nFrame notes:\n${frameComments.map((c) => `f${c.frame}: ${c.text}`).join("\n")}`
          : "";
      const base = videoFormToRequest({
        ...values,
        prompt: `${intent.prompt}${commentBlock}`,
        modelId,
      });

      // DF-320: only a model that can condition on a frame continues the
      // session's previous clip.
      const sessionContinueFrom: VideoContinueFrom | undefined =
        videoCaps.supportsImageToVideo &&
        !intent.sourceImage &&
        lastJobIdRef.current &&
        isUsablePathRef(lastOutputRef.current, outputExists)
          ? {
              priorJobId: lastJobIdRef.current,
              segmentIndex: 1,
              segmentCount: 2,
            }
          : undefined;

      try {
        chainRef.current = {
          messageId: assistantId,
          current: first,
          remaining: segments.slice(1).map((s) => s),
          playlist: [],
          mode: intent.mode,
          base,
          sourceImage: intent.sourceImage,
          sourceAudio: intent.sourceAudio,
        };
        const accepted = await dispatchSegment(intent.mode, base, first, {
          sourceImage: intent.sourceImage,
          sourceAudio: intent.sourceAudio,
          segmentCount: segments.length,
          sessionContinueFrom,
        });
        setActiveJob({
          jobId: accepted.jobId,
          messageId: assistantId,
          sessionId: activeSessionIdRef.current,
          startedAtMs: Date.now(),
        });
      } catch (err) {
        chainRef.current = null;
        if (!(await markMediaRuntimeFailure(assistantId, err))) {
          patchMessage(assistantId, {
            pending: false,
            content: "",
            failure: describeGenerationFailure(err, { surface: "video" }),
          });
          persistTurn({
            role: "assistant",
            content: failureTranscriptText(
              describeGenerationFailure(err, { surface: "video" }),
            ),
          });
          mediaRetryRef.current = null;
        }
      }
      const titleJob = titleJobRef.current;
      titleJobRef.current = null;
      if (titleJob) {
        void refineGeneratedTitle({
          sessionId: titleJob.id,
          prompt: titleJob.prompt,
          rename: (id, title) => studioClient.renameSession(id, title),
          generateTitle: async (id, prompt) => {
            const reply = await ipc.call<{ title: string }>(
              "chat.generateTitle",
              {
                chatId: id,
                firstMessage: prompt,
              },
            );
            return reply.ok ? reply.value : null;
          },
        }).then(
          () => setHistoryEpoch((n) => n + 1),
          () => undefined,
        );
      }
    },
    [
      isGenerating,
      values,
      selectedModelId,
      client,
      patchMessage,
      offered,
      rawModels,
      diffusionTier,
      tierVideoEnabled,
      vramGB,
      tierClip,
      dispatchSegment,
      frameComments,
      persistTurn,
      ensureSession,
      outputExists,
      markMediaRuntimeFailure,
      stickNow,
      studioClient,
    ],
  );

  const repairMediaRuntime = useCallback(
    async (message: ChatMessage): Promise<void> => {
      let state = await mediaRuntimeClient.repair();
      patchMessage(message.id, { mediaRecovery: videoRecoveryState(state) });
      while (state.state === "repairing") {
        await new Promise((resolve) => window.setTimeout(resolve, 750));
        state = await mediaRuntimeClient.status();
        patchMessage(message.id, { mediaRecovery: videoRecoveryState(state) });
      }
      const pending = mediaRetryRef.current;
      if (state.state === "ready" && pending?.assistantId === message.id) {
        mediaRetryRef.current = null;
        await handleSubmit(
          pending.text,
          pending.attachments,
          true,
          pending.assistantId,
        );
      }
    },
    [handleSubmit, mediaRuntimeClient, patchMessage],
  );

  const cancelMediaRepair = useCallback(
    async (message: ChatMessage): Promise<void> => {
      const state = await mediaRuntimeClient.cancelRepair();
      // v2.17.0 T088 (DF-119): cancelling a repair keeps the failed turn's
      // prompt and attachments, so a later successful repair still retries it,
      // exactly as after an interrupted repair.
      patchMessage(message.id, { mediaRecovery: videoRecoveryState(state) });
    },
    [mediaRuntimeClient, patchMessage],
  );

  const handleEnhancementComplete = useCallback(
    (job: VideoEnhancementJobDto): void => {
      if (job.state !== "succeeded" || !job.output) return;
      if (completedEnhancementJobs.current.has(job.childJobId)) return;
      completedEnhancementJobs.current.add(job.childJobId);
      const output = job.output;

      const messageId = `video-enhancement-${job.childJobId}`;
      enhancedMessageIds.current.add(messageId);
      outputs.current.set(messageId, output.path);
      frameRatesByMessage.current.set(
        messageId,
        output.frameRate.numerator / output.frameRate.denominator,
      );
      const workflowAndProvenance = {
        ...output.workflow,
        durableProvenance: output.durableProvenance,
      };
      setWorkflowByMessage((prev) => ({
        ...prev,
        [messageId]: workflowAndProvenance,
      }));
      const content = `Enhanced output (${output.width} x ${output.height}, ${output.frameRate.numerator}/${output.frameRate.denominator} fps). This is a separate synthesized file; the original remains unchanged.`;
      setMessages((prev) => [
        ...prev,
        withLiveTimestamp({
          id: messageId,
          role: "assistant",
          content,
          media: { kind: "video", src: resolveMp4Url(output.path) },
        }),
      ]);
      persistTurn({ role: "assistant", content, mediaRef: output.path });
    },
    [persistTurn, resolveMp4Url],
  );

  useEffect(() => {
    const parentIds = Array.from(
      new Set(
        Array.from(enhancementSources.values()).map(
          (source) => source.parentJobId,
        ),
      ),
    );
    if (parentIds.length === 0) return;
    let cancelled = false;
    const refresh = async (): Promise<void> => {
      try {
        const lists = await Promise.all(
          parentIds.map((parentJobId) => enhancementClient.list(parentJobId)),
        );
        if (cancelled) return;
        for (const jobs of lists) {
          for (const job of jobs) handleEnhancementComplete(job);
        }
      } catch {
        // Keep the last truthful transcript. The open panel owns retry copy.
      }
    };
    void refresh();
    const timer = window.setInterval(
      () => void refresh(),
      enhancementPollIntervalMs,
    );
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [
    enhancementClient,
    enhancementPollIntervalMs,
    enhancementSources,
    handleEnhancementComplete,
  ]);

  const closeEnhancementPanel = useCallback((messageId: string): void => {
    setOpenEnhancementPanels((prev) => {
      const next = new Set(prev);
      next.delete(messageId);
      return next;
    });
    setTimeout(() => enhancementButtonRefs.current.get(messageId)?.focus(), 0);
  }, []);

  function isEnhancedOutput(messageId: string): boolean {
    return (
      messageId.startsWith("video-enhancement-") ||
      enhancedMessageIds.current.has(messageId)
    );
  }

  function noteAsset(messageId: string, notice: VideoAssetNotice): void {
    setAssetNotices((prev) => ({ ...prev, [messageId]: notice }));
  }

  function setBusy(messageId: string, busy: boolean): void {
    setAssetBusy((prev) => {
      const next = new Set(prev);
      if (busy) next.add(messageId);
      else next.delete(messageId);
      return next;
    });
  }

  /** An action refusal: an unusable clip fails the bubble, else a notice. */
  function assetActionFailed(messageId: string, error: unknown): void {
    const text = error instanceof Error ? error.message : String(error);
    if (CLIP_UNUSABLE_CODES.test(text.trim())) {
      failClip(messageId, `Clip unavailable: ${videoAssetErrorMessage(error)}`);
      return;
    }
    noteAsset(messageId, { tone: "error", text: videoAssetErrorMessage(error) });
  }

  /**
   * v2.17.0 T077 (NI-8): Save As copies the exact MP4 to a destination the
   * user picks in the native dialog. A cancelled dialog writes nothing and
   * says so; only a verified copy reports where the file went.
   */
  async function saveVideoAs(messageId: string): Promise<void> {
    const mp4Path = outputs.current.get(messageId);
    if (!mp4Path || !client.saveAs) {
      noteAsset(messageId, {
        tone: "error",
        text: "This clip has no local file to save. Generate the video again.",
      });
      return;
    }
    const suggestedName = isEnhancedOutput(messageId)
      ? `nexus-video-enhanced-${messageId}.mp4`
      : `nexus-video-original-${messageId}.mp4`;
    setBusy(messageId, true);
    try {
      const choice = await chooseVideoDestination(suggestedName);
      if (choice.state === "cancelled" || choice.state === "superseded") {
        noteAsset(messageId, {
          tone: "ok",
          text: "Save cancelled. Nothing was written.",
        });
        return;
      }
      if (choice.state === "refused" || choice.state === "unavailable") {
        noteAsset(messageId, { tone: "error", text: choice.message });
        return;
      }
      if (choice.state !== "selected") return;
      const destination = choice.paths[0];
      if (!destination) return;
      const saved = await client.saveAs(mp4Path, destination);
      const segments = playlists.get(messageId)?.length ?? 0;
      noteAsset(messageId, {
        tone: "ok",
        text:
          `Saved ${formatBytes(saved.bytes)} to ${saved.path}` +
          (segments > 1
            ? ` (the final segment of ${segments}; each segment is its own file).`
            : "."),
      });
    } catch (error) {
      assetActionFailed(messageId, error);
    } finally {
      setBusy(messageId, false);
    }
  }

  /**
   * v2.17.0 T077 (NI-8): decode the clip's final frame to a PNG and hand
   * those bytes to Image Studio as its source image.
   */
  async function useLastFrameAsImage(messageId: string): Promise<void> {
    const mp4Path = outputs.current.get(messageId);
    if (!mp4Path || !client.lastFrame || !onUseLastFrameAsImage) return;
    setBusy(messageId, true);
    try {
      const frame = await client.lastFrame(mp4Path);
      onUseLastFrameAsImage(`data:image/png;base64,${frame.png}`);
    } catch (error) {
      assetActionFailed(messageId, error);
    } finally {
      setBusy(messageId, false);
    }
  }

  async function copyWorkflow(messageId: string): Promise<void> {
    const mp4Path = outputs.current.get(messageId);
    if (!mp4Path) return;
    try {
      const workflow =
        workflowByMessage[messageId] ?? (await client.extractWorkflow(mp4Path));
      if (!workflow) return;
      const adapter =
        clipboard ??
        (typeof navigator !== "undefined" ? navigator.clipboard : null);
      if (adapter && typeof adapter.writeText === "function") {
        await adapter.writeText(JSON.stringify(workflow, null, 2));
      }
    } catch {
      // best-effort; a failed copy is non-fatal.
    }
  }

  function recall(messageId: string, mode: RecallMode): void {
    const wf = workflowByMessage[messageId];
    if (!wf) return;
    const patched = applyImageRecall(
      {
        prompt: values.prompt,
        negativePrompt: values.negativePrompt,
        modelId: values.modelId,
        width: values.width,
        height: values.height,
        steps: values.steps,
        cfgScale: values.cfgScale,
        sampler: values.sampler,
        seed: values.seed,
      },
      wf,
      mode,
    );
    setValues((prev) => ({
      ...prev,
      prompt: patched.prompt,
      negativePrompt: patched.negativePrompt,
      modelId: patched.modelId,
      steps: patched.steps,
      cfgScale: patched.cfgScale,
      sampler: patched.sampler,
      seed: patched.seed,
    }));
    setFormEpoch((n) => n + 1);
  }

  const pickerModel = useMemo(
    () => models.find((candidate) => candidate.id === selectedModelId),
    [models, selectedModelId],
  );
  const contextUsage = useMemo(
    () => composerSessionUsage(messages, pickerModel),
    [messages, pickerModel],
  );

  return (
    <section
      data-testid="video-lab-page"
      style={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
        color: "var(--fg-0)",
      }}
    >
      {/* v2.2.9 Phase 3.1 (T007): the header only exists when it has a visible
          child. When models are installed it would be an empty padded bar
          (screenshot 6), so it is not rendered at all. The none-installed CTA
          keeps the header alive so "get more models" stays reachable. */}
      {noneInstalled && !backendDown && (
        <header
          style={{
            display: "flex",
            alignItems: "center",
            gap: "var(--space-3)",
            padding: "var(--space-3) var(--space-4)",
            borderBottom: "1px solid var(--border-1)",
          }}
        >
          <button
            type="button"
            data-testid="video-get-more-models"
            onClick={() => onGetMoreModels?.()}
            style={{
              background: "transparent",
              color: "var(--accent-video)",
              border: "none",
              cursor: "pointer",
            }}
          >
            No video models installed - get more models
          </button>
        </header>
      )}
      <a
        data-testid="video-settings-link"
        href={SETTINGS_MODELS_PATH}
        style={{ display: "none" }}
      >
        models settings
      </a>
      {busyConfirm && (
        <ConfirmDialog
          testId="video-gpu-busy-confirm"
          title={gpuSwitchTitle("video", selectedModelName)}
          body={gpuSwitchBody(
            busyConfirm.holder,
            selectedModelName,
            estimateModelLoadSeconds(
              models.find((m) => m.id === selectedModelId)?.vramGB ?? null,
            ),
          ).map((line) => (
            <p key={line} style={{ margin: "0 0 var(--space-1)" }}>
              {line}
            </p>
          ))}
          checkbox={{
            label: "Do not show this again",
            checked: !askDialog,
            onChange: (hide) => {
              setAskDialog(!hide);
              setAskBeforeModelSwitch(!hide);
            },
          }}
          confirmLabel="Switch and start"
          cancelLabel={busyConfirm.kind === "queued" ? "Stop this request" : "Cancel"}
          onCancel={() => {
            const next = busyConfirm;
            setBusyConfirm(null);
            if (next.kind === "queued") {
              void queueClient.cancel(next.jobId).catch(() => undefined);
              patchMessage(next.messageId, {
                pending: false,
                progress: undefined,
                content: "Stopped.",
              });
              setActiveJob(null);
            }
          }}
          onConfirm={() => {
            const next = busyConfirm;
            setBusyConfirm(null);
            // Say what is happening while the GPU is actually being cleared.
            setClearingFor(next.holder.label);
            void cancelActiveGpuJob()
              .catch(() => false)
              .then(() => {
                setClearingFor(null);
                return next.kind === "submit"
                  ? handleSubmit(next.text, next.attachments, false, next.retryAssistantId, true)
                  : undefined;
              });
          }}
        />
      )}
      {residency.pending && (
        <ModelSwitchDialog
          pending={residency.pending}
          onResolve={(resolution) => {
            const resolved = residency.resolvePending(resolution);
            if (resolved && resolved.kind !== "confirm") {
              // The user agreed: re-enter the submit path with consent applied.
              const resumed = pendingPromptRef.current;
              pendingPromptRef.current = { text: "", attachments: [] };
              void handleSubmit(resumed.text, resumed.attachments, true);
            }
          }}
          onExpire={() => residency.dismissPending()}
        />
      )}
      <ModelSwitchChip switching={residency.switching} />
      {backendDown && (
        <SidecarDownBanner
          status={sidecar.status}
          restarting={sidecar.restarting}
          restartError={sidecar.restartError}
          onRestart={() => void sidecar.restart()}
          context="Video models cannot be listed."
          testId="video-sidecar-down"
        />
      )}

      <StudioHistoryPane
        pillar="video"
        client={studioClient}
        defaultModelId={selectedModelId}
        sidecarDown={backendDown}
        refreshToken={historyEpoch}
        onSelectSession={hydrateSession}
        activeSessionId={activeSessionId}
        onBeforeSessionDisposition={async (id) => {
          if (activeSessionId !== id || !activeJob) return;
          await queueClient.cancel(activeJob.jobId);
        }}
        onSessionDisposition={(id) => {
          if (activeSessionId !== id) return;
          setActiveJob(null);
          setActiveSession(null);
          setMessages([]);
          setSeededAttachment(null);
          lastOutputRef.current = null;
          pendingPromptRef.current = { text: "", attachments: [] };
        }}
      />
      <div
        style={{
          flex: 1,
          display: "flex",
          flexDirection: "column",
          minHeight: 0,
        }}
      >
        <div
          data-testid="video-history"
          ref={scrollRef}
          onScroll={onScroll}
          style={{
            flex: 1,
            overflowY: "auto",
            padding: "var(--space-4)",
            display: "flex",
            flexDirection: "column",
            gap: "var(--space-3)",
          }}
        >
          {messages.length === 0 ? (
            <p data-testid="video-empty" style={{ color: "var(--fg-muted)" }}>
              Describe a video to generate it, or drop an image and ask to
              animate it.
              {hardwareAllowsAvatar
                ? " On this diffusion-pro host, attach a photo and an audio track for a local talking-head."
                : ""}
            </p>
          ) : (
            <MessageList
              messages={shownMessages}
              enableTools={false}
              onMediaError={handleMediaError}
              renderMetaActions={(m) => {
                const enhancementSource = enhancementSources.get(m.id);
                const panelOpen = openEnhancementPanels.has(m.id);
                return (
                  <>
                    {/* v2.4.8 follow-up: the result is the clip the bubble
                        already plays. The full frame-by-frame previewer that
                        used to sit here repeated the same video at full width
                        under it, so a 4 s clip appeared twice. */}
                    {m.role === "assistant" && m.media ? (
                      <div
                        data-testid={`video-actions-${m.id}`}
                        style={{
                          display: "flex",
                          gap: "var(--space-1)",
                          marginTop: "var(--space-1)",
                          flexWrap: "wrap",
                        }}
                      >
                        <button
                          type="button"
                          className="nx-icon-btn-bare"
                          aria-label={
                            isEnhancedOutput(m.id)
                              ? `Save enhanced video as ${m.id}`
                              : `Save original video as ${m.id}`
                          }
                          title={
                            isEnhancedOutput(m.id)
                              ? "Save enhanced video as..."
                              : "Save original video as..."
                          }
                          data-testid={`video-saveas-${m.id}`}
                          disabled={assetBusy.has(m.id)}
                          onClick={() => void saveVideoAs(m.id)}
                        >
                          <Download size={16} aria-hidden="true" />
                        </button>
                        {onUseLastFrameAsImage && client.lastFrame ? (
                          <button
                            type="button"
                            className="nx-icon-btn-bare"
                            aria-label={`Use last frame as image ${m.id}`}
                            title="Use the last frame as an image in Image Studio"
                            data-testid={`video-lastframe-${m.id}`}
                            disabled={assetBusy.has(m.id)}
                            onClick={() => void useLastFrameAsImage(m.id)}
                          >
                            <ImageIcon size={16} aria-hidden="true" />
                          </button>
                        ) : null}
                        {enhancementSource ? (
                          <button
                            ref={(element) => {
                              if (element)
                                enhancementButtonRefs.current.set(
                                  m.id,
                                  element,
                                );
                              else enhancementButtonRefs.current.delete(m.id);
                            }}
                            type="button"
                            className="nx-icon-btn-bare"
                            aria-label={`Enhance video ${m.id}`}
                            aria-expanded={panelOpen}
                            title="Create a separate enhanced copy. The original is preserved."
                            data-testid={`video-enhance-${m.id}`}
                            onClick={() => {
                              setOpenEnhancementPanels((prev) => {
                                const next = new Set(prev);
                                if (next.has(m.id)) next.delete(m.id);
                                else next.add(m.id);
                                return next;
                              });
                            }}
                          >
                            <Sparkles size={16} aria-hidden="true" />
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                    {assetNotices[m.id] ? (
                      <p
                        data-testid={`video-asset-notice-${m.id}`}
                        role={assetNotices[m.id]?.tone === "error" ? "alert" : "status"}
                        style={{
                          margin: "var(--space-1) 0 0",
                          fontSize: "var(--text-sm, 0.875rem)",
                          color:
                            assetNotices[m.id]?.tone === "error"
                              ? "var(--status-err)"
                              : "var(--fg-muted)",
                          overflowWrap: "anywhere",
                        }}
                      >
                        {assetNotices[m.id]?.text}
                      </p>
                    ) : null}
                    {enhancementSource && panelOpen ? (
                      <VideoEnhancementPanel
                        parentJobId={enhancementSource.parentJobId}
                        sourceOutputId={enhancementSource.sourceOutputId}
                        sourceWidth={enhancementSource.width}
                        sourceHeight={enhancementSource.height}
                        sourceFrameRate={enhancementSource.frameRate}
                        client={enhancementClient}
                        pollIntervalMs={enhancementPollIntervalMs}
                        onClose={() => closeEnhancementPanel(m.id)}
                        onComplete={handleEnhancementComplete}
                      />
                    ) : null}
                  </>
                );
              }}
              renderPreviewExtra={(m) =>
                m.role === "assistant" && m.media ? (
                  <>
                    <button
                      type="button"
                      className="nx-icon-btn-bare"
                      aria-label={
                        isEnhancedOutput(m.id)
                          ? "Copy workflow and provenance"
                          : "Copy Workflow"
                      }
                      title={
                        isEnhancedOutput(m.id)
                          ? "Copy workflow and provenance"
                          : "Copy Workflow"
                      }
                      data-testid={`video-copyworkflow-${m.id}`}
                      onClick={() => void copyWorkflow(m.id)}
                    >
                      <FileJson size={16} aria-hidden="true" />
                    </button>
                    <RecallActions
                      messageId={m.id}
                      testIdPrefix="video"
                      hasWorkflow={Boolean(workflowByMessage[m.id])}
                      onRecall={(mode) => recall(m.id, mode)}
                    />
                    <button
                      type="button"
                      className="nx-icon-btn-bare"
                      aria-label="Use as Source"
                      title="Use as Source"
                      data-testid={`video-useframe-${m.id}`}
                      onClick={() => setSeededAttachment(m.media?.src ?? null)}
                    >
                      <ImagePlus size={16} aria-hidden="true" />
                    </button>
                  </>
                ) : null
              }
              onRepairMediaRuntime={(message) =>
                void repairMediaRuntime(message)
              }
              onCancelMediaRepair={(message) => void cancelMediaRepair(message)}
              onOpenMediaRepairLog={() =>
                void mediaRuntimeClient.openLogLocation()
              }
            />
          )}
        </div>

        <div
          style={{
            padding: "var(--space-3) var(--space-4)",
            borderTop: "1px solid var(--border-1)",
            display: "flex",
            flexDirection: "column",
            gap: "var(--space-2)",
          }}
        >
          {!tierVideoEnabled ? <p role="status">Video generation is unavailable on this hardware tier. Review the detected tier and override in Settings &gt; Hardware.</p> : null}
          <MediaComposer
            disabled={isGenerating || !tierVideoEnabled}
            placeholder={
              hardwareAllowsAvatar
                ? "Describe the video, drop an image to animate, or add a photo plus audio for a talking-head..."
                : "Describe the video you want, or drop an image to animate..."
            }
            onSubmit={(text, attachments) =>
              void handleSubmit(text, attachments)
            }
            onStop={handleStopGeneration}
            submitAccentVar="--accent-video"
            submitLabel="Generate"
            seededAttachment={seededAttachment}
            streaming={isGenerating}
            accept={
              hardwareAllowsAvatar
                ? chatComposerAccept({ allowImages: true, allowAudio: true })
                : "image/*"
            }
            audioEnabled={hardwareAllowsAvatar}
            audioHint="Photo plus audio stay on this device."
          />
          <ComposerContextRow
            usage={contextUsage}
            onStartNewSession={() => void startFreshStudioSession()}
            trailing={
              <button
                type="button"
                className="nx-icon-btn-bare"
                data-testid="video-advanced-settings"
                aria-expanded={advancedOpen}
                aria-label="Advanced settings"
                title="Advanced settings"
                onClick={() => setAdvancedOpen((v) => !v)}
              >
                <Settings size={17} aria-hidden="true" />
              </button>
            }
            quickControls={
              <>
                {/*
                  v2.4.9 operator ask: duration was a free number field the user
                  could raise indefinitely. An 8 s request on a model trained for
                  5 s ran for ten minutes and then failed, so it is a dropdown of
                  what THIS model can render at the chosen frame rate.
                */}
                <StudioInlineControl label="Duration" width="7.5rem">
                  <Select
                    data-testid="video-quick-duration"
                    value={String(values.durationSeconds)}
                    disabled={isGenerating}
                    onChange={(e) =>
                      patchValues({ durationSeconds: Number(e.target.value) }, true)
                    }
                  >
                    {durationChoices.map((seconds) => (
                      <option key={seconds} value={String(seconds)}>
                        {seconds} s
                      </option>
                    ))}
                  </Select>
                </StudioInlineControl>
                <StudioInlineControl label="Resolution" width="12rem">
                  <Select
                    data-testid="video-quick-resolution"
                    value={`${values.width}x${values.height}`}
                    disabled={isGenerating}
                    onChange={(e) => {
                      const option = videoCaps.resolutions.find(
                        (candidate) => candidate.value === e.target.value,
                      );
                      if (!option) return;
                      patchValues({ width: option.width, height: option.height }, true);
                    }}
                  >
                    {videoCaps.resolutions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </Select>
                </StudioInlineControl>
                <StudioInlineControl label="FPS" width="5.5rem">
                  <Select
                    data-testid="video-quick-fps"
                    value={String(values.fps)}
                    disabled={isGenerating}
                    onChange={(e) => patchValues({ fps: Number(e.target.value) as 12 | 16 | 24 }, true)}
                  >
                    {videoCaps.fps.map((rate) => (
                      <option key={rate} value={String(rate)}>
                        {rate}
                      </option>
                    ))}
                  </Select>
                </StudioInlineControl>
              </>
            }
          >
            <QuickModelSwitcher
              testId="video-model-select"
              models={models}
              taskType="video"
              value={selectedModelId}
              hostVramGB={vramGB > 0 ? vramGB : null}
              recommendOrder={recommendOrderForTask(selection, "video")}
              ownedIds={ownedIdSet(selection)}
              onChange={(nextModelId) => {
                userChangedModelRef.current = true;
                // v2.17.0 T114 (DF-315): picking a model is not a settings
                // edit; untouched settings follow the new model.
                setSelectedModelId(nextModelId);
              }}
              onGetMoreModels={onGetMoreModels}
              disabled={isGenerating}
            />
          </ComposerContextRow>
          {advancedOpen ? (
            <div style={{ marginTop: "var(--space-2)" }}>
              <VideoPromptForm
                key={formEpoch}
                initial={values}
                availableModels={models.map((m) => ({
                  id: m.id,
                  displayName: m.displayName,
                  mode: "text2video" as const,
                }))}
                onChange={onFormChange}
                disabled={isGenerating}
                hideMode
                avatarAvailable={offered}
                diffusionTier={diffusionTier}
              />
              <GenerationQueueBar
                jobs={queueJobs}
                onCancel={(id) => {
                  void queueClient
                    .cancel(id)
                    .then(() => queueClient.list().then(setQueueJobs));
                }}
                onReorder={(ids) => {
                  void queueClient
                    .reorder(ids)
                    .then(() => queueClient.list().then(setQueueJobs));
                }}
              />
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}
