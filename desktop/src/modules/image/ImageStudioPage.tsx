/**
 * v1.15.0 Phase 5 (Issue 5) -- Image Studio, redesigned as a chat.
 *
 * Replaces the four mode tabs + parameter sidebar with a conversational surface
 * that mirrors the Local Chatbot: a model selector at the top (installed image
 * models only, plus "Get more models"), a message history, and an
 * attachment-capable composer at the bottom. The user drops / pastes / uploads
 * image(s) (or none) and types a request; `inferImageIntent` maps that to
 * txt2img / img2img / inpaint / outpaint and the matching diffusion call. Every
 * technical parameter lives behind a collapsed "Advanced settings" panel with
 * smart per-GPU-tier defaults.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Copy, Pencil, Save, Settings } from "lucide-react";
import { SidecarDownBanner } from "../../components/SidecarDownBanner";
import { Button, Select, Switch, TextField } from "../../components/ui";
import { formatInferenceError } from "../../lib/inferenceRpcError";
import {
  describeGenerationFailure,
  failureTranscriptText,
} from "../../shared/studio/generationError";
import { setModelActivity } from "../../lib/modelActivity";
import { imageTierDefaults, runtimeSampler } from "../../shared/studio/tierDefaults";
import {
  reportsBackendDown,
  isSidecarFailureMessage,
  useSidecarStatus,
  type UseSidecarStatusOptions,
} from "../../lib/sidecarStatus";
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

import {
  ComposerContextRow,
  MediaComposer,
  MessageList,
  composerSessionUsage,
  useStickToBottom,
  withLiveTimestamp,
  type ChatMessage,
} from "../../shared/chat";
import { isUsableImageBase64 } from "../../shared/studio/usablePayload";
import {
  createDurableImageEdit,
  loadStudioImage,
  type DurableImageEdit,
  type StudioTurnRef,
} from "../../shared/studio/imageEditClient";
import { QuickModelSwitcher } from "../../shared/models/QuickModelSwitcher";
import { StudioInlineControl } from "../../shared/studio/StudioSettings";
import {
  capabilityNote,
  imageCapabilitiesFor,
  reconcileImageValues,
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
import type {
  ListedModelDto,
  InstallProgressDto,
} from "../../pages/settings/modelsTypes";
import type { InstallHandle } from "../../pages/settings/ModelsSettings";
import type { DiffusionTierId } from "../../../../core/config/DiffusionTier";
import {
  DEFAULT_FORM_VALUES,
  ImagePromptForm,
  type PromptFormValues,
  valuesToBaseRequest,
} from "./ImagePromptForm";
import { inferImageIntent } from "./intent";
import { MaskEditor } from "./MaskEditor";
import {
  compatibleControlNets,
  controlNetNotice,
  fetchInstalledLoras,
  loraNotice,
  type LoraSourceState,
} from "./conditioningSources";
import { SplatPreviewPanel, type OpenLocalSplat } from "./SplatPreviewPanel";
import {
  SPLAT_GENERATE_JOB_TYPE,
  classifySplatHost,
  parseSplatGenerateParameters,
  splatHostMessage,
  type SplatHostProbe,
} from "../../../../core/image/SplatGenerate";
import {
  parseReplaceIntent,
  parseStyleIntent,
  inpaintPromptFor,
  nextImageDescription,
  usesSegment,
} from "../../../../core/image/replaceIntent";
import {
  FOLLOWUP_IMG2IMG_STRENGTH,
  MISSING_RESTYLE_SOURCE_TEXT,
  planRestyleRequest,
  SAM2_MODEL_ID,
  STYLE_IMG2IMG_STRENGTH,
  pngToDataUrl,
  resolveFollowUpSourceImage,
  stripToRawImageBytes,
} from "./followUpSource";
import {
  type DiffusionClient,
  type ProgressEvent,
  createIpcDiffusionClient,
} from "./diffusionClient";
import { GenerationQueueBar } from "../../shared/studio/GenerationQueueBar";
import { bindJobStream, useJobDrain } from "../../shared/studio/useJobDrain";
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
  id: DEFAULT_FORM_VALUES.modelId,
  displayName: "SANA 1.5 1.6B 1024px",
  type: "image",
  installed: true,
  source: "registry",
};

export interface ImageStudioPageProps {
  readonly client?: DiffusionClient;
  /** Models client for the installed image-model selector. */
  readonly modelsClient?: {
    list(): Promise<readonly ListedModelDto[]>;
    lastSelection?: SelectionSnapshot | null;
    install?(
      id: string,
      onProgress: (p: InstallProgressDto) => void,
    ): InstallHandle & { done: Promise<void> };
  };
  /** Test seam: drain interval (ms). Defaults to 100ms. */
  readonly drainIntervalMs?: number;
  /** Test seam: clipboard adapter. Defaults to navigator.clipboard. */
  readonly clipboard?: { writeText: (value: string) => Promise<void> };
  /** v2.1.0 Phase 3 -- generation queue. Tests inject an in-memory client. */
  readonly queueClient?: GenerationQueueClient;
  /** Invoked by the selector's "Get more models" entry (App wires navigation). */
  readonly onGetMoreModels?: () => void;
  /** Resolved DiffusionTier so the Advanced panel can gate 2K/4K. */
  readonly diffusionTier?: DiffusionTierId;
  /**
   * v2.2.0 Phase 4 (4.3): free VRAM in GB for the switch policy. `undefined`
   * (the default) means telemetry is unreadable, which the policy treats as
   * "ask the user" rather than guessing a fit. App wiring supplies the live
   * value from the telemetry stream.
   */
  readonly hostVramFreeGB?: number | null;
  /** Host VRAM total so the picker uses installer recommend order. */
  readonly hostVramGB?: number | null;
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
  /** Opens a local .splat or .ply for this message. Tests inject the reader. */
  readonly openLocalSplat?: OpenLocalSplat;
  /** Host facts for splat generate. Absent means the generator is unavailable. */
  readonly splatHost?: SplatHostProbe;
  /**
   * v2.13.0: saved images and their durable edits. Production uses the sidecar
   * whenever the IPC explorer is live; with an injected or in-memory explorer it
   * is off unless a test passes one, and hydrated paths render as before.
   */
  readonly studioImages?: StudioImageAccess;
  /**
   * v2.17.0 T077 (NI-8): a PNG data URL handed over by another studio (Video
   * Lab's "Use last frame as image"). It becomes the composer's source image.
   */
  readonly initialSourceImage?: string;
  /** v2.17.0 T080 (MT-3) -- test seam for the backend-down banner, as in Chat and Coding. */
  readonly sidecarStatus?: UseSidecarStatusOptions;
}

/** v2.13.0: how the page reads a persisted image and edits it durably. */
export interface StudioImageAccess {
  load(turn: StudioTurnRef): Promise<string>;
  edit(turn: StudioTurnRef): DurableImageEdit;
}

const IPC_STUDIO_IMAGES: StudioImageAccess = {
  load: loadStudioImage,
  edit: createDurableImageEdit,
};

let messageSeq = 0;
function nextId(prefix: string): string {
  messageSeq += 1;
  return `${prefix}-${messageSeq}`;
}

function imageRecoveryState(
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

/** The running generation this page is polling. */
interface ActiveJob {
  readonly jobId: string;
  readonly messageId: string;
  /** v2.4.8 follow-up: the session the job belongs to (may not be visible). */
  readonly sessionId: string | null;
  /** v2.4.9: wall-clock start, so the bubble can report what the run cost. */
  readonly startedAtMs: number;
}

export function ImageStudioPage({
  client: clientOverride,
  modelsClient,
  drainIntervalMs = 100,
  clipboard,
  onGetMoreModels,
  diffusionTier = "diffusion-low",
  hostVramFreeGB,
  hostVramGB = null,
  activeSchedulerJob,
  residencyMemory,
  queueClient: queueOverride,
  explorerClient: explorerClientOverride,
  initialSessionId,
  outputExists,
  mediaRuntimeClient: mediaRuntimeOverride,
  openLocalSplat,
  splatHost,
  studioImages: studioImagesOverride,
  initialSourceImage,
  sidecarStatus: sidecarStatusOptions,
}: ImageStudioPageProps = {}): JSX.Element {
  const [client] = useState<DiffusionClient>(
    () => clientOverride ?? createIpcDiffusionClient(),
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
  // v2.17.0 T075 (NI-6): every listed model, so the ControlNet picker can
  // offer the installed ControlNets that fit the selected model.
  const [listedModels, setListedModels] = useState<readonly ListedModelDto[]>([]);
  const [loraSource, setLoraSource] = useState<LoraSourceState>({ status: "loading" });
  const [selection, setSelection] = useState<SelectionSnapshot | null>(null);
  const userChangedModelRef = useRef(false);
  const [noneInstalled, setNoneInstalled] = useState(false);
  // v2.2.0 Phase 2 (2.2): distinguish "the backend is down" from "you have no
  // image models". The pre-v2.2.0 catch-all reported the latter for both.
  const [listFailure, setListFailure] = useState<string | null>(null);
  const sidecar = useSidecarStatus(sidecarStatusOptions);
  // v2.2.0 Phase 4 (4.3): single-GPU switch policy. Classification happens
  // on SUBMIT only -- mounting this route must never change residency.
  const residency = useModelResidency({ rememberedPairs: residencyMemory });
  // Holds the prompt whose submit opened the confirm dialog, so answering
  // "Switch now" resumes the SAME request instead of losing it.
  const pendingPromptRef = useRef<{
    text: string;
    attachments: readonly string[];
  }>({
    text: "",
    attachments: [],
  });
  const mediaRetryRef = useRef<{
    assistantId: string;
    text: string;
    attachments: readonly string[];
  } | null>(null);
  // v2.4.11: a call that timed out behind a running generation is not a
  // backend that could not start -- see `reportsBackendDown`.
  const backendDown =
    sidecar.isDown || reportsBackendDown(listFailure, sidecar.status);
  const studioClient = useMemo(() => {
    if (explorerClientOverride) return explorerClientOverride;
    if (backendDown || !tauriAvailable())
      return new InMemoryStudioExplorerClient("image");
    return createIpcStudioExplorerClient("image");
  }, [explorerClientOverride, backendDown]);
  const studioImages = useMemo<StudioImageAccess | undefined>(() => {
    if (studioImagesOverride) return studioImagesOverride;
    if (explorerClientOverride || backendDown || !tauriAvailable()) return undefined;
    return IPC_STUDIO_IMAGES;
  }, [studioImagesOverride, explorerClientOverride, backendDown]);
  // One editor per turn, so a re-render never reopens (and re-grants) it.
  const durableEdits = useRef(new Map<string, DurableImageEdit>());
  const durableImageEdit = useCallback(
    (message: ChatMessage): DurableImageEdit | undefined => {
      const turn = message.studioTurn;
      if (!studioImages || !turn || !message.media?.src.startsWith("data:")) return undefined;
      const key = `${turn.sessionId}/${turn.turnId}`;
      let edit = durableEdits.current.get(key);
      if (!edit) {
        edit = studioImages.edit(turn);
        durableEdits.current.set(key, edit);
      }
      return edit;
    },
    [studioImages],
  );
  const [selectedModelId, setSelectedModelId] = useState<string>(
    FALLBACK_MODEL.id,
  );
  const [values, setValues] = useState<PromptFormValues>(() => ({
    ...DEFAULT_FORM_VALUES,
    ...imageTierDefaults(diffusionTier, FALLBACK_MODEL.id),
  }));
  const defaultsEdited = useRef(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [splatPreviewId, setSplatPreviewId] = useState<string | null>(null);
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
  const lastPngB64Ref = useRef<string | null>(null);
  // v2.17.0 T114 (DF-317): what the current picture shows, in words, so a
  // follow-up edit can describe the picture it wants instead of instructing.
  // A turn's description becomes current only when its image arrives.
  const lastDescriptionRef = useRef<string | null>(null);
  const pendingDescriptions = useRef(new Map<string, string>());
  const pendingNotes = useRef(new Map<string, string>());
  const modelsSourceRef =
    useRef<ImageStudioPageProps["modelsClient"]>(modelsClient);
  const [historyEpoch, setHistoryEpoch] = useState(0);
  const [activeJob, setActiveJob] = useState<ActiveJob | null>(null);
  // v2.4.8 follow-up: the pending assistant bubble of the running job, so a
  // session switch and back shows it again; and where its turns persist.
  const pendingTurnRef = useRef<{ sessionId: string | null; assistant: ChatMessage } | null>(null);
  const jobSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeJob) pendingTurnRef.current = null;
  }, [activeJob]);
  // v2.4.8 follow-up: another task holds the GPU; ask before starting.
  const [busyConfirm, setBusyConfirm] = useState<GpuSwitchPrompt | null>(null);
  // One switch question per job: the first `queued` report opens it.
  const queuedPromptedRef = useRef<Set<string>>(new Set());
  // v2.4.8 follow-up: the seconds between "Switch and start" and the job
  // starting are the GPU actually being cleared; say so rather than freeze.
  const [clearingFor, setClearingFor] = useState<string | null>(null);
  const [askDialog, setAskDialog] = useState(() => askBeforeModelSwitch());
  const jobIdRef = useRef<string | null>(null);
  const [seededAttachment, setSeededAttachment] = useState<string | null>(null);
  // v2.17.0 T077 (NI-8): a handed-over frame seeds the composer once per value.
  useEffect(() => {
    if (initialSourceImage && /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(initialSourceImage)) {
      setSeededAttachment(initialSourceImage);
    }
  }, [initialSourceImage]);
  const [formEpoch, setFormEpoch] = useState(0);
  /**
   * v2.4.8 follow-up (2026-09-08): the quick-control row edits the same
   * values the Advanced panel does, and the panel keeps its own copy of
   * them (it is mounted with `initial`), so a quick edit bumps the epoch to
   * remount it. One source of truth, two places to edit it.
   */
  const patchValues = useCallback((patch: Partial<PromptFormValues>, userEdit = false): void => {
    if (userEdit) defaultsEdited.current = true;
    setValues((prev) => ({ ...prev, ...patch }));
    setFormEpoch((n) => n + 1);
  }, []);
  const onFormChange = useCallback((next: PromptFormValues): void => {
    defaultsEdited.current = true;
    setValues(next);
  }, []);

  /**
   * v2.4.9 -- what THIS model can be asked for.
   *
   * The option lists used to come from the host's VRAM tier alone, which is
   * how a 16 GB card was offered 4096x4096 on a service that caps a request at
   * 2048. Capability is a property of the model; the tier is a second filter.
   */
  const imageCaps = useMemo(
    () => imageCapabilitiesFor(selectedModelId, models.find((m) => m.id === selectedModelId)?.family),
    [models, selectedModelId],
  );

  /**
   * Switching model pulls the form back inside what the new model supports, so
   * an unsupported size can never survive the switch and fail at submit. The
   * change is announced rather than silent.
   */
  /**
   * Pull the form inside what the new model supports, silently.
   *
   * v2.4.9 second pass: the "Adjusted for X" sentence is gone at the
   * operator's request. The controls themselves show the corrected values.
   */
  useEffect(() => {
    if (!defaultsEdited.current) {
      const next = { ...values, ...imageTierDefaults(diffusionTier, selectedModelId) };
      const { patch } = reconcileImageValues(next, imageCaps);
      patchValues({ ...next, ...patch });
      return;
    }
    const reconciled = reconcileImageValues(values, imageCaps);
    // DF-315: an edited sampler the new model does not offer falls back to
    // that model's default instead of riding along (flow-dpm-solver on SDXL).
    const samplerFits = imageCaps.samplers
      .map(runtimeSampler)
      .includes(runtimeSampler(values.sampler));
    const fallbackSampler = samplerFits
      ? undefined
      : imageTierDefaults(diffusionTier, selectedModelId).sampler;
    const patch: Partial<PromptFormValues> = {
      ...reconciled.patch,
      ...(fallbackSampler ? { sampler: fallbackSampler } : {}),
    };
    if (Object.keys(patch).length === 0) return;
    patchValues(patch);
    // `values` is deliberately not a dependency: this reconciles on a MODEL
    // change, not on every keystroke the user makes in the same model.
  }, [imageCaps, diffusionTier]);
  const [queueJobs, setQueueJobs] = useState<readonly GenerationJob[]>([]);
  const [paintedMask, setPaintedMask] = useState<string | null>(null);
  const [pendingReplace, setPendingReplace] = useState<{
    assistantId: string;
    sourceImage: string;
    base: Parameters<DiffusionClient["txt2img"]>[0];
    candidates: readonly { label: string; maskPngBase64: string }[];
  } | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // v2.17.0 T075 (NI-6): re-list the installed LoRAs each time the settings
  // open, so a file added since the last look appears without a restart.
  useEffect(() => {
    if (!advancedOpen) return;
    let cancelled = false;
    setLoraSource({ status: "loading" });
    void fetchInstalledLoras().then((state) => {
      if (!cancelled) setLoraSource(state);
    });
    return () => {
      cancelled = true;
    };
  }, [advancedOpen]);
  const outputs = useRef<Map<string, string>>(new Map()); // messageId -> raw png
  // v2.4.8 follow-up (2026-09-08): the merged progress per message. A liveness
  // heartbeat carries no stage and no counters, so writing an event straight to
  // the message erased whatever was measured and the phase flipped back and
  // forth; `mergeProgress` folds each event into what is already known and
  // only ever moves forward.
  const progressByMessage = useRef<Map<string, ChatMessage["progress"]>>(new Map());

  useEffect(() => {
    if (pendingReplace) setAdvancedOpen(true);
  }, [pendingReplace]);

  const isGenerating = activeJob !== null;
  // v2.4.8 follow-up: a transient row while the GPU is handed over, so the
  // seconds after "Switch and start" are never silent.
  const shownMessages = useMemo<readonly ChatMessage[]>(
    () =>
      clearingFor === null
        ? messages
        : [
            ...messages,
            {
              id: "image-gpu-clearing",
              role: "assistant" as const,
              content: "",
              pending: true,
              activity: "image-generation" as const,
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
  const controlNetOptions = useMemo(
    () =>
      compatibleControlNets(
        listedModels,
        models.find((m) => m.id === selectedModelId),
      ),
    [listedModels, models, selectedModelId],
  );

  // Load the installed image models for the selector (Phase 4 feed). Falls back
  // to a single default model when the sidecar is unavailable (dev/tests) so
  // generation still works and the selector always has a valid value.
  useEffect(() => {
    let cancelled = false;
    const source = modelsClient ?? createIpcModelsClient();
    modelsSourceRef.current = source;
    void (async () => {
      try {
        const all = await source.list();
        const snap = source.lastSelection ?? null;
        const image = installedModelsForType(
          all,
          "image",
          ownedIdSet(snap),
        ).filter((m) => !m.tags?.includes("utility"));
        if (cancelled) return;
        setListedModels(all);
        setSelection(snap);
        const first = image[0];
        if (first) {
          setModels(image);
          const next = resolveDefaultId(image, {
            recommended: snap?.recommendedByTask.image ?? null,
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
          // Sidecar-down is unknown, not empty. Never show a fake installed SANA.
          if (backendFailed) {
            setModels([]);
            setNoneInstalled(false);
            setListFailure(message);
          } else {
            // ipc-unavailable (Vite / Vitest): keep a local fallback so the
            // composer still has a model id, without claiming none-installed.
            setModels([FALLBACK_MODEL]);
            setSelection(
              snapshotForOwnedIds([FALLBACK_MODEL.id], {
                image: FALLBACK_MODEL.id,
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
      /** v2.13.0: the live bubble that shows this turn's saved image. */
      messageId?: string;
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
            content: input.content,
            mediaRef: input.mediaRef ?? null,
            ...studioPersistUsage(input),
          }),
        ).then(
          (turn) => {
            setHistoryEpoch((n) => n + 1);
            // Only an acknowledged turn with a saved image becomes durable.
            if (input.messageId && turn && turn.mediaRef) {
              patchMessage(input.messageId, {
                studioTurn: { sessionId: turn.sessionId, turnId: turn.id },
              });
            }
          },
          () => undefined,
        );
      } catch {
        // Do not claim saved.
      }
    },
    [backendDown, patchMessage, studioClient],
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
        lastPngB64Ref.current = lastRef?.toLowerCase().startsWith("data:")
          ? lastRef
          : null;
        // DF-317: rebuild what the current picture shows from the requests
        // that produced a saved image, in order.
        let description: string | null = null;
        turns.forEach((turn, index) => {
          const reply = turns[index + 1];
          if (turn.role === "user" && reply?.role === "assistant" && reply.mediaRef) {
            description = nextImageDescription(description, turn.content);
          }
        });
        lastDescriptionRef.current = description;
        const mapped = studioTurnsToChatMessages(turns, { outputExists });
        // v2.13.0: the webview cannot draw a raw disk path, and a failed draw
        // wipes the bubble. A saved image waits for its bytes from the sidecar
        // and keeps its path only if that read fails.
        const awaiting: { id: string; turn: StudioTurnRef; path: string }[] = [];
        const rows = studioImages
          ? mapped.map((row) => {
              if (!row.studioTurn || !row.media || row.media.src.startsWith("data:")) return row;
              awaiting.push({ id: row.id, turn: row.studioTurn, path: row.media.src });
              const { media: _pending, ...rest } = row;
              return rest;
            })
          : mapped;
        for (const item of awaiting) {
          void studioImages?.load(item.turn).then(
            (src) => patchMessage(item.id, { media: { kind: "image", src } }),
            () => patchMessage(item.id, { media: { kind: "image", src: item.path } }),
          );
        }
        // v2.4.8 follow-up: a job still running for this session keeps its
        // pending bubble when the session is re-opened.
        const pendingTurn = pendingTurnRef.current;
        setMessages(
          pendingTurn &&
            pendingTurn.sessionId === sessionId &&
            !rows.some((m) => m.id === pendingTurn.assistant.id)
            ? [...rows, pendingTurn.assistant]
            : rows,
        );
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
    [studioClient, outputExists, setActiveSession, studioImages, patchMessage],
  );

  const startFreshStudioSession = useCallback(async (): Promise<void> => {
    setMessages([]);
    lastOutputRef.current = null;
    lastPngB64Ref.current = null;
    lastDescriptionRef.current = null;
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

  // v2.4.8 follow-up: name the model this job uses so the sidebar GPU card can
  // show it next to "Local model" for as long as the job runs.
  useEffect(() => {
    if (!activeJob) return;
    const label =
      models.find((candidate) => candidate.id === selectedModelId)?.displayName ??
      selectedModelId;
    setModelActivity({ pillar: "image", modelLabel: label });
    return () => setModelActivity(null);
  }, [activeJob, models, selectedModelId]);

  const advanceFromEvents = useCallback(
    (
      events: readonly ProgressEvent[],
      messageId: string,
    ): { done: boolean } => {
      let done = false;
      for (const event of events) {
        if (event.kind === "progress") {
          const step = event.step ?? 0;
          const total = event.totalSteps ?? 0;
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
            step,
            totalSteps: total,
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
          done = true;
          const png = event.png ?? "";
          if (!isUsableImageBase64(png)) {
            outputs.current.delete(messageId);
            patchMessage(messageId, {
              pending: false,
              progress: undefined,
              media: undefined,
              content:
                "Generation failed: image generation completed without image bytes.",
            });
            persistTurn({
              role: "assistant",
              content:
                "Generation failed: image generation completed without image bytes.",
            });
            continue;
          }
          outputs.current.set(messageId, png);
          lastPngB64Ref.current = png;
          // DF-317: this picture now shows what its request described.
          const described = pendingDescriptions.current.get(messageId);
          if (described !== undefined) lastDescriptionRef.current = described;
          pendingDescriptions.current.delete(messageId);
          const note = pendingNotes.current.get(messageId) ?? "";
          pendingNotes.current.delete(messageId);
          patchMessage(messageId, {
            pending: false,
            progress: undefined,
            media: { kind: "image", src: `data:image/png;base64,${png}` },
            // v2.4.9: what the run actually cost, shown in brackets after the
            // timestamp. Measured, never the up-front estimate.
            generationSeconds: elapsedSecondsSince(activeJob?.startedAtMs),
            ...(note ? { content: note } : {}),
          });
          const pathRef = event.outputPath?.trim() ?? "";
          if (isUsablePathRef(pathRef)) {
            lastOutputRef.current = pathRef;
            persistTurn({ role: "assistant", content: note, mediaRef: pathRef, messageId });
          } else {
            lastOutputRef.current = `data:image/png;base64,${png}`;
            persistTurn({ role: "assistant", content: note });
          }
          if (mediaRetryRef.current?.assistantId === messageId) {
            mediaRetryRef.current = null;
          }
        } else if (event.kind === "error") {
          done = true;
          outputs.current.delete(messageId);
          const runtimeMessage = event.message ?? "unknown error";
          // v2.17.0 T076 (DF-92): a typed kind decides whether a runtime
          // repair can help; an untyped error falls back to the prose check.
          if (needsMediaRuntimeRepair(runtimeMessage, event.errorKind)) {
            // v2.17.0 T114 (DF-312): the installed runtime can report "ready"
            // while a job is refused (for example a CPU-only torch build); no
            // repair card then exists, so the reason is shown and saved, as
            // the Videos page already does.
            void mediaRuntimeClient.status().then((state) => {
              const recovery = imageRecoveryState(state);
              patchMessage(messageId, {
                pending: false,
                progress: undefined,
                media: undefined,
                content: recovery ? "" : `Generation failed: ${runtimeMessage}`,
                mediaRecovery: recovery,
              });
              persistTurn({
                role: "assistant",
                content: recovery?.message ?? `Generation failed: ${runtimeMessage}`,
              });
            });
            continue;
          }
          patchMessage(messageId, {
            pending: false,
            progress: undefined,
            media: undefined,
            content: `Generation failed: ${event.message ?? "unknown error"}`,
          });
          persistTurn({
            role: "assistant",
            content: `Generation failed: ${event.message ?? "unknown error"}`,
          });
        } else if (event.kind === "cancelled") {
          // v2.17.0 T076: a cancel from the queue bar, another page or the
          // agent ends the bubble instead of leaving it waiting.
          done = true;
          outputs.current.delete(messageId);
          patchMessage(messageId, {
            pending: false,
            progress: undefined,
            media: undefined,
            content: "Generation cancelled.",
          });
          persistTurn({ role: "assistant", content: "Generation cancelled." });
        }
      }
      return { done };
    },
    [patchMessage, client, persistTurn, mediaRuntimeClient],
  );

  const handleMediaError = useCallback(
    (message: ChatMessage): void => {
      outputs.current.delete(message.id);
      patchMessage(message.id, {
        media: undefined,
        content: "Generation failed: generated image could not be displayed.",
      });
    },
    [patchMessage],
  );

  // v2.4.11: the shared loop, whose contract is that a drained batch is always
  // applied -- see `useJobDrain`. A lost batch is how a finished image left a
  // bubble waiting forever.
  useJobDrain<ActiveJob, ProgressEvent>({
    job: activeJob,
    intervalMs: drainIntervalMs,
    drain: (job) => client.drainEvents(job.jobId),
    // v2.17.0 T076 (DF-180): the native channel when the client has one.
    stream: (job) => bindJobStream(client.streamEvents, job.jobId),
    isTerminal: (event) => event.kind !== "progress",
    apply: (events, job) => {
      jobSessionRef.current = job.sessionId;
      jobIdRef.current = job.jobId;
      const { done } = advanceFromEvents(events, job.messageId);
      jobSessionRef.current = null;
      return { done };
    },
    onError: (err, job) => {
      patchMessage(job.messageId, {
        pending: false,
        content: "",
        failure: describeGenerationFailure(err, { surface: "image" }),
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
        // v2.17.0 T114 (DF-312): a status that still reads "ready" yields no
        // repair card; keep the job's own reason instead of an empty reply.
        const recovery = imageRecoveryState(state);
        patchMessage(assistantId, {
          pending: false,
          content: recovery ? "" : `Generation failed: ${message}`,
          mediaRecovery: recovery,
        });
      } catch {
        patchMessage(assistantId, {
          pending: false,
          content: `Generation failed: ${message}`,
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
      if (isGenerating) return;
      // v2.2.0 Phase 4: ask the policy before doing GPU work. A `confirm`
      // verdict opens the dialog and returns; the user's answer re-enters
      // this path. Everything else proceeds immediately.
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
          targetModelId: selectedModelId,
          nameFor: (id) => models.find((m) => m.id === id)?.displayName ?? id,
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
        const selected = models.find((m) => m.id === selectedModelId);
        const verdict = residency.request({
          targetModelId: selectedModelId,
          targetVramGB: modelVramEstimate(selected?.vramGB),
          requestingModule: "image",
          resident: await residentModelsForSwitch(schedulerJob, selectedModelId),
          freeVramGB: hostVramFreeGB ?? null,
          activeJob: busyContextFromScheduler(schedulerJob),
          installed: Boolean(selected?.installed),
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
              id: nextId("assistant"),
              role: "assistant",
              content:
                verdict.kind === "not-installed"
                  ? `${selectedModelId} is not installed. Install it in Settings > Models.`
                  : `Cannot load ${selectedModelId} right now: ${verdict.reason}`,
            }),
          ]);
          return;
        }
      }
      const implicitSource = resolveFollowUpSourceImage({
        lastPngBase64: lastPngB64Ref.current,
        lastOutputRef: lastOutputRef.current,
      });
      const replace = parseReplaceIntent(text);
      const objectEdit = Boolean(replace && usesSegment(replace));
      const restyle = replace?.scope === "image";
      // DF-317: "restyle it as a watercolor painting" is a style change of the
      // current picture, not a fresh prompt.
      const style = parseStyleIntent(text);
      if ((restyle || style) && attachments.length === 0 && !implicitSource) {
        const userMsg: ChatMessage = {
          id: nextId("user"),
          role: "user",
          content: text,
        };
        const assistantMsg: ChatMessage = {
          id: nextId("assistant"),
          role: "assistant",
          content: MISSING_RESTYLE_SOURCE_TEXT,
        };
        setMessages((prev) => [
          ...prev,
          withLiveTimestamp(userMsg),
          withLiveTimestamp(assistantMsg),
        ]);
        await ensureSession(text);
        persistTurn({ role: "user", content: text });
        persistTurn({
          role: "assistant",
          content: MISSING_RESTYLE_SOURCE_TEXT,
        });
        return;
      }
      if (
        attachments.length === 0 &&
        lastOutputRef.current &&
        !lastPngB64Ref.current &&
        !implicitSource?.toLowerCase().startsWith("data:") &&
        !isUsablePathRef(lastOutputRef.current, outputExists)
      ) {
        const userMsg: ChatMessage = {
          id: nextId("user"),
          role: "user",
          content: text,
        };
        const assistantMsg: ChatMessage = {
          id: nextId("assistant"),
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
      const intent = inferImageIntent({
        text,
        attachments,
        mask: paintedMask,
        lastOutputRef: implicitSource,
      });
      const userMsg: ChatMessage = {
        id: nextId("user"),
        role: "user",
        content: text,
        ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
      };
      const assistantId = retryAssistantId ?? nextId("assistant");
      // A retry reuses the message, so the finished run's phase must not carry
      // over: the new job starts from "loading" like any other.
      progressByMessage.current.delete(assistantId);
      const assistantMsg: ChatMessage = {
        id: assistantId,
        role: "assistant",
        content: "",
        pending: true,
        activity: "image-generation",
        estimateSeconds: estimateGenerationSeconds({
          pillar: "image",
          width: values.width,
          height: values.height,
          steps: values.steps,
        }),
      };
      if (retryAssistantId) {
        patchMessage(assistantId, {
          pending: true,
          content: "",
          mediaRecovery: undefined,
          sam2Recovery: undefined,
          activity: "image-generation",
        });
      } else {
        setMessages((prev) => [
          ...prev,
          withLiveTimestamp(userMsg),
          withLiveTimestamp(assistantMsg),
        ]);
        await ensureSession(text);
        persistTurn({ role: "user", content: text });
      }
      pendingTurnRef.current = {
        sessionId: activeSessionIdRef.current,
        assistant: withLiveTimestamp(assistantMsg),
      };
      mediaRetryRef.current = {
        assistantId,
        text,
        attachments: [...attachments],
      };

      // DF-317: the picture this turn should produce, in words. A color or
      // style change is prompted with it; the description becomes current
      // when the image arrives.
      const description = nextImageDescription(lastDescriptionRef.current, text, {
        fresh: intent.mode === "txt2img",
      });
      pendingDescriptions.current.set(assistantId, description);
      const recolor = replace?.action === "recolor";
      const segmentSource = attachments[0] ?? implicitSource;
      // DF-317 (owner decision 2026-11-29): a whole-subject color change
      // repaints only that subject when SAM2 is installed; without it the
      // whole picture is edited and the reply says the color may be partial.
      const sam2Installed = listedModels.some(
        (model) => model.id === SAM2_MODEL_ID && model.installed,
      );
      const maskedRecolor = Boolean(restyle && recolor && sam2Installed && segmentSource);
      if (restyle && recolor && !maskedRecolor && replace) {
        pendingNotes.current.set(
          assistantId,
          `Recolored across the whole picture, so the ${replace.object} may be only partly ${replace.replacement ?? "recolored"}. Install ${SAM2_MODEL_ID} in Settings > Models to repaint just the ${replace.object}.`,
        );
      }
      const base = valuesToBaseRequest(values, {
        prompt:
          style || (replace && recolor)
            ? description
            : objectEdit && replace
              ? inpaintPromptFor(replace)
              : intent.prompt,
        modelId: selectedModelId,
      }) as unknown as Parameters<DiffusionClient["txt2img"]>[0];
      const followUpImg2img =
        Boolean(implicitSource) && attachments.length === 0;

      try {
        if ((objectEdit || maskedRecolor) && replace && segmentSource) {
          const sourceImage = stripToRawImageBytes(segmentSource);
          const seg = await client.segment({
            sourceImage,
            phrase: replace.object,
            hint: { text: replace.object },
          });
          if (!seg.ok || !seg.candidates || seg.candidates.length === 0) {
            const fallback =
              seg.message ??
              "Could not find a mask for that object. Paint a mask to continue, or install sam2:hiera-tiny.";
            const missing = seg.code === "weights_missing";
            patchMessage(assistantId, {
              pending: false,
              content: fallback,
              ...(missing
                ? {
                    sam2Recovery: {
                      modelId: SAM2_MODEL_ID,
                      message: fallback,
                    },
                  }
                : {}),
            });
            persistTurn({ role: "assistant", content: fallback });
            return;
          }
          if (seg.candidates.length > 1) {
            patchMessage(assistantId, {
              pending: false,
              content: `Several matches for "${replace.object}". Tap a candidate to inpaint it, or paint a mask.`,
            });
            setPendingReplace({
              assistantId,
              sourceImage,
              base,
              candidates: seg.candidates,
            });
            return;
          }
          const mask = seg.candidates[0]?.maskPngBase64 ?? "";
          const accepted = await client.inpaint({
            ...base,
            sourceImage,
            mask,
          });
          setActiveJob({
            jobId: accepted.jobId,
            messageId: assistantId,
            sessionId: activeSessionIdRef.current,
            startedAtMs: Date.now(),
          });
          return;
        }

        let accepted;
        // v2.4.4 Phase 3.1 (T010): a restyle is decided here and only here.
        // Previously it depended on `intent.mode`, which is inferred from the
        // presence of a source and knows nothing about restyle; any path that
        // produced "txt2img" silently reprinted the original prompt instead.
        // DF-317: a style change ("restyle it as ...") is decided here too,
        // with a descriptive prompt and the style strength.
        const restylePlan =
          (restyle && replace) || style
            ? planRestyleRequest({
                restylePrompt: description,
                sourceImage: attachments[0] ?? implicitSource,
                ...(style && !restyle ? { strength: STYLE_IMG2IMG_STRENGTH } : {}),
              })
            : null;
        if ((restyle || style) && !restylePlan) {
          patchMessage(assistantId, {
            pending: false,
            content: MISSING_RESTYLE_SOURCE_TEXT,
          });
          persistTurn({
            role: "assistant",
            content: MISSING_RESTYLE_SOURCE_TEXT,
          });
          return;
        }
        if (restylePlan) {
          accepted = await client.img2img({
            ...base,
            prompt: restylePlan.prompt,
            sourceImage: restylePlan.sourceImage,
            strength: restylePlan.strength,
          });
        } else if (intent.mode === "txt2img") {
          accepted = await client.txt2img(base);
        } else if (intent.mode === "img2img") {
          accepted = await client.img2img({
            ...base,
            sourceImage: intent.sourceImage ?? implicitSource ?? "",
            ...(followUpImg2img ? { strength: FOLLOWUP_IMG2IMG_STRENGTH } : {}),
          });
        } else if (intent.mode === "inpaint") {
          accepted = await client.inpaint({
            ...base,
            sourceImage: intent.sourceImage ?? "",
            mask: intent.mask ?? "",
          });
        } else {
          accepted = await client.outpaint({
            ...base,
            sourceImage: intent.sourceImage ?? "",
            direction: intent.direction ?? "right",
            pixels: intent.pixels ?? 128,
          });
        }
        setActiveJob({
          jobId: accepted.jobId,
          messageId: assistantId,
          sessionId: activeSessionIdRef.current,
          startedAtMs: Date.now(),
        });
      } catch (err) {
        if (!(await markMediaRuntimeFailure(assistantId, err))) {
          patchMessage(assistantId, {
            pending: false,
            content: "",
            failure: describeGenerationFailure(err, { surface: "image" }),
          });
          persistTurn({
            role: "assistant",
            content: failureTranscriptText(
              describeGenerationFailure(err, { surface: "image" }),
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
      paintedMask,
      persistTurn,
      ensureSession,
      outputExists,
      markMediaRuntimeFailure,
      stickNow,
      studioClient,
      listedModels,
    ],
  );

  const repairMediaRuntime = useCallback(
    async (message: ChatMessage): Promise<void> => {
      let state = await mediaRuntimeClient.repair();
      patchMessage(message.id, { mediaRecovery: imageRecoveryState(state) });
      while (state.state === "repairing") {
        await new Promise((resolve) => window.setTimeout(resolve, 750));
        state = await mediaRuntimeClient.status();
        patchMessage(message.id, { mediaRecovery: imageRecoveryState(state) });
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
      mediaRetryRef.current = null;
      patchMessage(message.id, { mediaRecovery: imageRecoveryState(state) });
    },
    [mediaRuntimeClient, patchMessage],
  );

  const installSam2 = useCallback(
    async (message: ChatMessage): Promise<void> => {
      const source = modelsSourceRef.current;
      const recovery = message.sam2Recovery;
      if (!source?.install || backendDown || !recovery) return;
      patchMessage(message.id, {
        sam2Recovery: { ...recovery, installing: true, installed: false },
      });
      try {
        await source.install(SAM2_MODEL_ID, () => undefined).done;
        patchMessage(message.id, {
          sam2Recovery: { ...recovery, installing: false, installed: true },
        });
      } catch (err) {
        patchMessage(message.id, {
          sam2Recovery: {
            ...recovery,
            installing: false,
            message: `Install failed: ${formatInferenceError(err)}`,
          },
        });
      }
    },
    [backendDown, patchMessage],
  );

  const paintSam2Mask = useCallback((message: ChatMessage): void => {
    const parked = mediaRetryRef.current;
    const src = resolveFollowUpSourceImage({
      attachment: parked?.attachments[0] ?? message.attachments?.[0],
      lastPngBase64: lastPngB64Ref.current,
      lastOutputRef: lastOutputRef.current,
    });
    if (src) {
      setSeededAttachment(
        src.toLowerCase().startsWith("data:") ? src : pngToDataUrl(src),
      );
    }
    setAdvancedOpen(true);
  }, []);

  const retrySam2 = useCallback(
    async (message: ChatMessage): Promise<void> => {
      const parked = mediaRetryRef.current;
      if (!parked || parked.assistantId !== message.id) return;
      await handleSubmit(
        parked.text,
        parked.attachments,
        true,
        parked.assistantId,
      );
    },
    [handleSubmit],
  );

  const pickCandidate = useCallback(
    async (maskPngBase64: string): Promise<void> => {
      if (!pendingReplace) return;
      const accepted = await client.inpaint({
        ...pendingReplace.base,
        sourceImage: pendingReplace.sourceImage,
        mask: maskPngBase64,
      });
      patchMessage(pendingReplace.assistantId, { pending: true, content: "" });
      setActiveJob({
        jobId: accepted.jobId,
        messageId: pendingReplace.assistantId,
        sessionId: activeSessionIdRef.current,
        startedAtMs: Date.now(),
      });
      setPendingReplace(null);
    },
    [client, pendingReplace, patchMessage],
  );

  async function copyImage(messageId: string): Promise<void> {
    const png = outputs.current.get(messageId);
    if (!png) return;
    const src = `data:image/png;base64,${png}`;
    const adapter =
      clipboard ??
      (typeof navigator !== "undefined" ? navigator.clipboard : null);
    try {
      if (adapter && typeof adapter.writeText === "function") {
        await adapter.writeText(src);
      }
    } catch {
      // best-effort
    }
  }

  function downloadImage(messageId: string): void {
    const png = outputs.current.get(messageId);
    if (!png || typeof document === "undefined") return;
    const a = document.createElement("a");
    a.href = `data:image/png;base64,${png}`;
    a.download = `nexus-image-${messageId}.png`;
    a.click();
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
      data-testid="image-studio-page"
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
            data-testid="image-get-more-models"
            onClick={() => onGetMoreModels?.()}
            style={{
              background: "transparent",
              color: "var(--accent-image)",
              border: "none",
              cursor: "pointer",
            }}
          >
            No image models installed - get more models
          </button>
        </header>
      )}
      <a
        data-testid="image-settings-link"
        href={SETTINGS_MODELS_PATH}
        style={{ display: "none" }}
      >
        models settings
      </a>
      {busyConfirm && (
        <ConfirmDialog
          testId="image-gpu-busy-confirm"
          title={gpuSwitchTitle("image", selectedModelName)}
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
          context="Image models cannot be listed."
          testId="image-sidecar-down"
        />
      )}

      <StudioHistoryPane
        pillar="image"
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
          lastPngB64Ref.current = null;
          lastDescriptionRef.current = null;
          pendingPromptRef.current = { text: "", attachments: [] };
          setFormEpoch((value) => value + 1);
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
          data-testid="image-history"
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
            <p data-testid="image-empty" style={{ color: "var(--fg-muted)" }}>
              Describe an image to generate it, or drop an image and ask to
              edit, extend, or vary it.
            </p>
          ) : (
            <MessageList
              messages={shownMessages}
              enableTools={false}
              onMediaError={handleMediaError}
              durableImageEdit={durableImageEdit}
              renderMetaActions={(m, api) =>
                m.role === "assistant" && m.media ? (
                  /*
                   * v2.4.11 operator instruction: "only 3 buttons should
                   * exist -- Edit, Copy, Save. All the others have to be
                   * removed because they're useless." The workflow-JSON copy,
                   * the recall menu (prompt / seed / settings / everything)
                   * and Use-as-Source went with that; each acted on workflow
                   * metadata the operator never used from this row.
                   */
                  <div
                    data-testid={`image-actions-${m.id}`}
                    style={{
                      display: "flex",
                      gap: "var(--space-1)",
                    }}
                  >
                    <button
                      type="button"
                      className="nx-icon-btn-bare"
                      aria-label="Edit"
                      title="Edit"
                      data-testid={`image-edit-${m.id}`}
                      onClick={() => api.openEditor()}
                    >
                      <Pencil size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="nx-icon-btn-bare"
                      aria-label="3D preview"
                      title="3D preview"
                      data-testid={`image-splat-${m.id}`}
                      onClick={() => setSplatPreviewId(m.id)}
                    >
                      <Box size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="nx-icon-btn-bare"
                      aria-label="Copy"
                      title="Copy"
                      data-testid={`image-copyimage-${m.id}`}
                      onClick={() => void copyImage(m.id)}
                    >
                      <Copy size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="nx-icon-btn-bare"
                      aria-label="Save"
                      title="Save"
                      data-testid={`image-save-${m.id}`}
                      onClick={() => downloadImage(m.id)}
                    >
                      <Save size={16} aria-hidden="true" />
                    </button>
                  </div>
                ) : null
              }
              onRepairMediaRuntime={(message) =>
                void repairMediaRuntime(message)
              }
              onCancelMediaRepair={(message) => void cancelMediaRepair(message)}
              onOpenMediaRepairLog={() =>
                void mediaRuntimeClient.openLogLocation()
              }
              onInstallSam2={(message) => void installSam2(message)}
              onPaintSam2Mask={paintSam2Mask}
              onOpenSam2Settings={
                onGetMoreModels ? () => onGetMoreModels() : undefined
              }
              onRetrySam2={(message) => void retrySam2(message)}
              sam2InstallDisabled={backendDown}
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
          <MediaComposer
            disabled={isGenerating}
            onSubmit={(text, attachments) =>
              void handleSubmit(text, attachments)
            }
            onStop={handleStopGeneration}
            submitAccentVar="--accent-image"
            submitLabel="Generate"
            seededAttachment={seededAttachment}
            streaming={isGenerating}
          />
          <ComposerContextRow
            usage={contextUsage}
            onStartNewSession={() => void startFreshStudioSession()}
            trailing={
              <button
                type="button"
                className="nx-icon-btn-bare"
                data-testid="image-advanced-settings"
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
                <StudioInlineControl label="Size" width="13.5rem">
                  <Select
                    data-testid="image-quick-resolution"
                    value={`${values.width}x${values.height}`}
                    disabled={isGenerating}
                    onChange={(e) => {
                      const option = imageCaps.resolutions.find(
                        (candidate) => candidate.value === e.target.value,
                      );
                      if (!option) return;
                      patchValues({ width: option.width, height: option.height }, true);
                    }}
                  >
                    {imageCaps.resolutions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </Select>
                </StudioInlineControl>
                <StudioInlineControl label="W" width="5.5rem">
                  <TextField
                    testId="image-quick-width"
                    type="number"
                    min={imageCaps.dimension.min}
                    max={imageCaps.dimension.max}
                    step={imageCaps.dimension.step ?? 8}
                    value={String(values.width)}
                    disabled={isGenerating}
                    onChange={(v) => patchValues({ width: Number(v) }, true)}
                  />
                </StudioInlineControl>
                <StudioInlineControl label="H" width="5.5rem">
                  <TextField
                    testId="image-quick-height"
                    type="number"
                    min={imageCaps.dimension.min}
                    max={imageCaps.dimension.max}
                    step={imageCaps.dimension.step ?? 8}
                    value={String(values.height)}
                    disabled={isGenerating}
                    onChange={(v) => patchValues({ height: Number(v) }, true)}
                  />
                </StudioInlineControl>
                <StudioInlineControl
                  label="Draft"
                  width="7rem"
                  {...(imageCaps.supportsFastPreview
                    ? {}
                    : {
                        disabledReason:
                          capabilityNote(imageCaps, "supportsFastPreview") ??
                          "This model does not support a one-step draft.",
                      })}
                >
                  <Switch
                    testId="image-quick-fast-preview"
                    checked={values.fastPreview && imageCaps.supportsFastPreview}
                    disabled={isGenerating || !imageCaps.supportsFastPreview}
                    onChange={(on) => patchValues({ fastPreview: on }, true)}
                    label="1-step"
                  />
                </StudioInlineControl>
              </>
            }
          >
            <QuickModelSwitcher
              testId="image-model-select"
              models={models}
              taskType="image"
              value={selectedModelId}
              hostVramGB={hostVramGB}
              recommendOrder={recommendOrderForTask(selection, "image")}
              ownedIds={ownedIdSet(selection)}
              onChange={(nextModelId) => {
                userChangedModelRef.current = true;
                // v2.17.0 T114 (DF-315): picking a model is not a settings
                // edit; untouched steps and sampler follow the new model.
                setSelectedModelId(nextModelId);
              }}
              onGetMoreModels={onGetMoreModels}
              disabled={isGenerating}
            />
          </ComposerContextRow>
          {advancedOpen ? (
            <div style={{ marginTop: "var(--space-2)" }}>
              <ImagePromptForm
                key={formEpoch}
                initial={values}
                availableModels={models.map((m) => ({
                  id: m.id,
                  displayName: m.displayName,
                }))}
                availableLoras={loraSource.status === "ready" ? loraSource.loras : []}
                availableControlNets={controlNetOptions}
                loraNotice={loraNotice(loraSource)}
                controlNetNotice={controlNetNotice(
                  controlNetOptions,
                  listFailure,
                  selectedModelName,
                )}
                onChange={onFormChange}
                disabled={isGenerating}
                diffusionTier={diffusionTier}
              />
              {seededAttachment ? (
                <div data-testid="image-mask-layer">
                  <p
                    style={{
                      color: "var(--fg-muted)",
                      fontSize: "var(--text-xs)",
                    }}
                  >
                    Paint a mask on the source image (Advanced). The next
                    Generate uses inpaint.
                  </p>
                  <MaskEditor
                    sourceImage={seededAttachment}
                    width={values.width}
                    height={values.height}
                    onMaskChange={setPaintedMask}
                  />
                </div>
              ) : null}
              {pendingReplace ? (
                <div
                  data-testid="image-sam-candidates"
                  style={{
                    display: "flex",
                    gap: "var(--space-2)",
                    flexWrap: "wrap",
                  }}
                >
                  {pendingReplace.candidates.map((c) => (
                    <Button
                      key={c.label}
                      type="button"
                      variant="ghost"
                      testId={`image-sam-candidate-${c.label}`}
                      disabled={isGenerating}
                      onClick={() => void pickCandidate(c.maskPngBase64)}
                    >
                      {c.label}
                    </Button>
                  ))}
                </div>
              ) : null}
              <Button
                type="button"
                testId="image-seed-sweep"
                disabled={isGenerating}
                onClick={() => {
                  void queueClient
                    .enqueue({
                      pillar: "image",
                      jobType: "txt2img",
                      parameters: {
                        ...values,
                        prompt: values.prompt || "batch",
                      },
                      priority: "batch",
                      batchSpec: {
                        kind: "seed-range",
                        start: values.seed,
                        end: values.seed + 2,
                      },
                    })
                    .then((jobs) => setQueueJobs((prev) => [...prev, ...jobs]));
                }}
              >
                Queue seed sweep
              </Button>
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
      {splatPreviewId ? (
        <SplatPreviewPanel
          sourceMessageId={splatPreviewId}
          sourcePngName={`nexus-image-${splatPreviewId}.png`}
          openLocalSplat={openLocalSplat}
          onGenerate={async () => {
            const verdict = classifySplatHost(
              splatHost ?? { platform: "win32", nvidia: false, cuda: false },
            );
            if (verdict !== "ready") return { ok: false, message: splatHostMessage(verdict) };
            const outputId = `${splatPreviewId}-${Date.now().toString(36)}`;
            const parameters = {
              sourceMessageId: splatPreviewId,
              sourcePngPath: `nexus-image-${splatPreviewId}.png`,
              outputId,
            };
            const parsed = parseSplatGenerateParameters(parameters);
            if (!parsed.ok) return { ok: false, message: parsed.message };
            const jobs = await queueClient.enqueue({
              pillar: "image",
              jobType: SPLAT_GENERATE_JOB_TYPE,
              parentId: splatPreviewId,
              parameters,
            });
            const job = jobs[0];
            if (!job) return { ok: false, message: "Splat generate did not start." };
            return { ok: true, jobId: job.id };
          }}
          onCancelGenerate={async (jobId) => {
            await queueClient.cancel(jobId);
          }}
          onClose={() => setSplatPreviewId(null)}
        />
      ) : null}
    </section>
  );
}
