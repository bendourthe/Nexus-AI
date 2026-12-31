// Method handlers for the Node sidecar.
//
// Phase 1 implemented `ping`. Phase 3 (v1.0.0) wired the coding-module
// surface (sessions, memory, trace). Phase 6 adds the diffusion runtime
// proxy: `diffusion.health` / `diffusion.version` and the four pipeline
// dispatchers (`txt2img` / `img2img` / `inpaint` / `outpaint`), plus the
// PNG workflow extractor that backs the Image Studio "Copy Workflow"
// action.

import { createManagedFfmpegContext } from "../../../core/video/ManagedMediaResources.js";
import {
  SettingsGetRequest,
  SettingsSetRequest,
  ChatSessionSendMessageRequest,
  ChatSessionCancelRequest,
  ChatSessionStartRequest,
  EpisodicMemoryRecordRequest,
  EpisodicMemorySearchRequest,
  MemoryRetrieveRequest,
  CodingMemorySnapshotRequest,
  CodingMemoryForgetPrepareRequest,
  CodingMemoryForgetDecisionRequest,
  CodingSessionCancelRequest,
  CodingApprovalListRequest,
  CodingApprovalDecisionRequest,
  CodingSessionDeleteRequest,
  CodingSessionListRequest,
  CodingSessionRenameRequest,
  CodingFoldersReadRequest,
  CodingFoldersWriteRequest,
  CodingSessionResumeRequest,
  RestartFresh,
  CodingSessionSendMessageRequest,
  CodingSessionStartRequest,
  SessionDispositionRequest,
  SessionsListArchivedRequest,
  CodingTraceSubscribeRequest,
  CredentialsDeleteRequest,
  CredentialsListRequest,
  CredentialsSetRequest,
  CredentialsStatusRequest,
  DiffusionDrainEventsRequest,
  DiffusionJobStreamRequest,
  DiffusionJobUnsubscribeRequest,
  DiffusionEmptyRequest,
  DiffusionImg2ImgRequest,
  DiffusionInpaintRequest,
  DiffusionOutpaintRequest,
  DiffusionSegmentRequest,
  DiffusionTxt2ImgRequest,
  DiffusionVideoAudio2VideoRequest,
  DiffusionVideoImage2VideoRequest,
  DiffusionVideoText2VideoRequest,
  DiffusionVideoWorkflowExtractRequest,
  VideoAssetInspectRequest,
  VideoAssetSaveAsRequest,
  VideoAssetLastFrameRequest,
  VideoOutputResolveRequest,
  DiffusionWorkflowExtractRequest,
  GenerationQueueCancelRequest,
  GenerationQueueEnqueueRequest,
  GenerationQueueListRequest,
  GenerationQueuePendingCountRequest,
  GenerationQueueReorderRequest,
  GenerationSchedulerSnapshotRequest,
  VideoEnhancementCapabilityRequest,
  VideoEnhancementCancelRequest,
  VideoEnhancementEnqueueRequest,
  VideoEnhancementListRequest,
  VideoVideo2xPathGetRequest,
  VideoVideo2xPathSetRequest,
  TuningEmptyRequest,
  TuningHardwareRequest,
  TuningDatasetBuildRequest,
  TuningJobStartRequest,
  TuningJobListRequest,
  TuningJobCancelRequest,
  TuningModelsListRequest,
  AuditListRequest,
  AuditStatusRequest,
  MediaSampleVideoFramesRequest,
  CodingParseDocumentStatusRequest,
  CodingParseDocumentSetEnabledRequest,
  ModelsInstallRequest,
  ModelsRemoveRequest,
  ModelsPinRequest,
  ModelsInstallDrainRequest,
  ModelsInstallCancelRequest,
  ModelsEmptyRequest,
  ModelsWarmRequest,
  ServingSetEnabledRequest,
  type ServingStatusResponseT,
  AcpSetEnabledRequest,
  type AcpStatusResponseT,
  MetricsEmptyRequest,
  type MetricsInferenceResponseT,
  OcrEmptyRequest,
  OcrParseDocumentRequest,
  OcrJobDrainRequest,
  OcrJobCancelRequest,
  type OcrHealthResponseT,
  type OcrJobDrainResponseT,
  AudioEmptyRequest,
  AudioTranscribeRequest,
  AudioSpeakRequest,
  IpcMethodError,
  AudioSpeakDrainRequest,
  type AudioSpeakDrainResponseT,
  AudioSpeakCancelRequest,
  type AudioSpeakCancelResponseT,
  type AudioHealthResponseT,
  type AudioTranscribeResponseT,
  type AudioSpeakResponseT,
  ChatExplorerCreateChatRequest,
  ChatExplorerCreateFolderRequest,
  ChatExplorerIdRequest,
  ChatExplorerListMessagesRequest,
  ChatExplorerMoveChatRequest,
  ChatExplorerMoveFolderRequest,
  ChatExplorerRenameChatRequest,
  ChatExplorerSetFolderColorRequest,
  ChatExplorerRenameFolderRequest,
  ChatExplorerSearchRequest,
  ChatExplorerForkRequest,
  ChatExplorerSetActiveLeafRequest,
  ChatCompactRequest,
  ChatCompactUndoRequest,
  ChatExplorerSetPersonaRequest,
  ChatExplorerAppendMessageRequest,
  TranscriptReadRequest,
  TranscriptWriteRequest,
  TranscriptUndoRequest,
  ChatGenerateTitleRequest,
  StudioSessionCreateFolderRequest,
  StudioSessionCreateSessionRequest,
  StudioSessionIdRequest,
  StudioSessionListTurnsRequest,
  StudioImageMediaRequest,
  StudioImageEditOpenRequest,
  StudioImageEditCommitRequest,
  StudioImageEditRevisionRequest,
  StudioImageEditCloseRequest,
  StudioImageEditCheckpointsRequest,
  StudioImageEditRestoreRequest,
  StudioImageRenderClaimRequest,
  StudioImageRenderCompleteRequest,
  StudioSessionMoveFolderRequest,
  StudioSessionMoveSessionRequest,
  StudioSessionRenameFolderRequest,
  StudioSessionRenameSessionRequest,
  StudioSessionAppendTurnRequest,
  StudioSessionTreeRequest,
  DataExportRequest,
  DataImportRequest,
  DataRestoreStatusRequest,
  DataRestoreStatusResponse,
  SkillsSyncRequest,
  SkillsAutoSyncGetRequest,
  SkillsAutoSyncSetRequest,
  SkillsOptimizePreviewRequest,
  SkillsOptimizeApplyRequest,
  type SkillsStatusResponseT,
  type SkillsSyncResponseT,
  type SkillsUpstreamLatestResponseT,
  type SkillsOptimizePreviewResponseT,
  type SkillsOptimizeApplyResponseT,
  McpInvokeRequest,
  McpListRequest,
  McpRegistryListRequest,
  McpRegistrySetToolDeniedRequest,
  AskInboxListRequest,
  AskInboxIdRequest,
  AskInboxPendingCountRequest,
  AskSchedulerListRequest,
  AskSchedulerSetEnabledRequest,
  IPC_METHODS,
  METHOD_SCHEMAS,
  NotImplementedError,
  PingResponse,
  PingResponseT,
  DesktopPayloadResponse,
  isMethod,
  type Method,
} from "./protocol.js";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { LocalEmbedder } from "../../../core/memory/LocalEmbedder.js";
import { WorkspaceCodeIngest, codeIngestIndexDir } from "../../../core/memory/WorkspaceCodeIngest.js";
import { resolveMemoryStorageTier } from "../../../core/config/MemoryStorageTier.js";
import * as path from "node:path";
import { Buffer } from "node:buffer";
import {
  NexusHubSyncer,
  defaultDependencies,
  summarizeSyncResult,
} from "../../../core/skills/NexusHubSyncer.js";
import {
  catalogRoot,
  hubLayoutDir,
  nexusHome,
} from "../../../core/storage/paths.js";
import { readDesktopPayloadIdentity } from "../../../core/storage/desktopPayloadFs.js";
import { createWorkspaceScope } from "../../../core/project/WorkspaceScope.js";
import { WorkspaceScopeStore } from "../../../core/project/WorkspaceScopeStore.js";
import {
  readHubVersionManifest,
  resolveHubLayout,
  DEFAULT_HUB_SOURCE_REPO,
} from "../../../core/storage/hubVersionManifest.js";
import { CodingSessionManager } from "./coding/sessionManager.js";
import { CodingFolderStore } from "./coding/folderStore.js";
import { SkillOptimizerManager } from "./coding/skillOptimizerManager.js";
import { sharedCompactionLease } from "../../../core/chat/compactionLease.js";
import { compactThread, undoCompaction } from "../../../core/chat/compactionSnapshot.js";
import { ChatSessionManager } from "./chat/sessionManager.js";
import { memorySnapshot, traceSubscribe } from "./coding/panelData.js";
import type { PanelTraceReader } from "./coding/panelTraceRuntime.js";
import { MemoryForgetCoordinator, type CodingMemoryContext, type MemoryForgetOwner } from "./coding/memoryForget.js";
import type { MemoryMaintenanceRuntime } from "./runtime/memoryMaintenance.js";
import {
  type DiffusionEvent,
  type DiffusionRuntimeClient,
  InMemoryDiffusionRuntime,
} from "./diffusion/runtimeClient.js";
import { queuedStageEvent } from "./diffusion/queuedStage.js";
import { foldModelId } from "../../../core/registry/modelAliases.js";
import {
  catalogNamesByOllamaTag,
  displayNameForResident,
  evictOllamaIfTight,
  evictOllamaModels,
  listResidentOllamaModels,
  ollamaBaseUrl,
  warmOllamaModel,
} from "./models/ollamaResidency.js";
import type { MediaRuntimeService } from "./diffusion/runtimeFactory.js";
import {
  buildJobRequest,
  extractWorkflowFromBase64Png,
  nextJobId,
} from "./diffusion/dispatcher.js";
import { foldRequestModelId } from "./diffusion/route.js";
import {
  jobModelId,
  mediaModelVramGB,
} from "./models/mediaModelVram.js";
import {
  IMAGE_RUNTIME_NOT_READY,
  MediaRuntimeError,
  VIDEO_RUNTIME_NOT_READY,
} from "./diffusion/resultGuard.js";
import {
  audio2videoProvenance,
  buildVideoJobRequest,
  gateAudio2VideoRequest,
  nextVideoJobId,
} from "./diffusion/videoDispatcher.js";
import {
  type FfmpegContext,
  extractWorkflow as extractVideoWorkflow,
  embedWorkflow as embedVideoWorkflow,
  type VideoWorkflowMetadata,
} from "../../../core/video/WorkflowMetadata.js";
import { videoEvidence } from "../../../core/chat/videoEvidence.js";
import { createHeadlessOcrParser } from "../../../core/documents/headlessOcrParser.js";
import {
  PARSE_DOCUMENT_SETTING_KEY,
  isParseDocumentEnabled,
} from "../../../core/documents/parseDocumentEnabled.js";
import {
  VIDEO2X_ENV_KEY,
  VIDEO2X_SETTING_KEY,
} from "../../../core/video/videoEnhancementSupport.js";
import {
  InMemorySettingsStore,
  type SettingsStore,
} from "../../../core/storage/SettingsStore.js";
import { buildSettingsGetHandler, buildSettingsSetHandler, type VersionedSettingsStorePort } from "../../../core/coding/SettingsBridge.js";
import { parseSettingValue } from "../../../core/storage/SettingsValue.js";
import { settingsRuntime } from "./runtime/settingsRuntime.js";
import type { GenerationEnhancementMetadata } from "../../../core/generations/GenerationDatabase.js";
import { contentHashFile } from "../../../core/generations/contentHash.js";
import { pumpOnce } from "../../../core/generations/queuePump.js";
import { SPLAT_GENERATE_JOB_TYPE, SPLAT_GENERATE_TIMEOUT_MS, prepareSplatGenerate } from "../../../core/image/SplatGenerate.js";
import { probeSplatHost, promotePreparedSplat, splatJobPaths } from "./image/GaussianSplatRuntime.js";
import { runTripoSplatAdapter } from "./image/TripoSplatAdapter.js";
import { persistGeneratedPng } from "./studio/generatedImages.js";
import { ImageRenderBridge } from "./studio/imageRenderBridge.js";
import {
  createStudioRuntime,
  recordCompletion,
  takeCompletions,
  type StudioRuntime,
} from "./generations/studioRuntime.js";
import {
  createVideoEnhancementRuntimeBundle,
  type VideoEnhancementRuntimeBundle,
} from "./video/VideoEnhancementRuntimeFactory.js";
import {
  extractLastFrame,
  resolveOwnedVideo,
  saveVideoAs,
  VideoAssetError,
} from "./video/videoAssets.js";
import { continuationUnsupported, prepareContinuation, resolveVideoOutput } from "./video/videoContinuation.js";
import type {
  StoredVideoEnhancementJob,
  VideoEnhancementRuntimeIssue,
} from "./video/VideoEnhancementRuntime.js";
import { createTuningRuntime, type TuningRuntime } from "./tuning/runtime.js";
import { createAuditRuntime } from "./audit/runtime.js";
import type { AuditLog } from "../../../core/audit/index.js";
import type { TelemetryBus } from "../../../core/telemetry/TelemetryBus.js";
import {
  type CredentialVault,
  createCredentialVault,
} from "../../../core/security/CredentialVault.js";
import {
  createModelsRuntime,
  defaultModelsRoot,
  type ModelsRuntime,
} from "./models/modelsService.js";
import { listInstalledLoras } from "./image/loraSources.js";
import { sampleGpu } from "./telemetry/gpuRuntime.js";
import { readHubCatalog, readHubCommands } from "./skills/hubSkillReader.js";
import { readBundledCommandRows } from "./skills/bundledSkills.js";
import { generateChatTitle } from "./chat/titleGenerator.js";
import type { ChatExplorerOps } from "./chat/explorerRuntime.js";
import type { StudioSessionOps } from "./studio/sessionRuntime.js";
import type { ChatMemoryOps } from "./chat/memoryRuntime.js";
import { NEXUS_HUB_AUTO_SYNC_SETTING_KEY } from "../../../core/skills/NexusHubAutoSync.js";
import {
  createServingRuntime,
  type ServingRuntime,
} from "./serving/servingRuntime.js";
import {
  type InferenceMetricsRegistry,
  sharedInferenceMetrics,
} from "../../../core/observability/InferenceMetrics.js";
import type { OcrRuntime } from "../../../core/documents/ocrRuntimeFactory.js";
import { getSharedOcrRuntime } from "./ocr/sharedRuntime.js";
import type { AudioRuntime } from "../../../core/audio/audioRuntimeFactory.js";
import { getSharedAudioRuntime } from "./audio/sharedRuntime.js";
import { VoiceJobError, VoiceJobRegistry } from "./chat/voiceJobs.js";
import {
  listMcpRegistrySettings,
  setMcpRegistryToolDenied,
} from "../../../modules/coding/mcp/McpRegistrySettings.js";
import { buildMcpHandlers } from "../../../core/coding/McpBridge.js";
import type { AskInbox } from "../../../modules/coding/autonomy/AskInbox.js";
import type { AgentRunScheduler } from "../../../modules/coding/autonomy/AgentRunScheduler.js";
import type { ParkedAsk } from "../../../modules/coding/autonomy/types.js";

export const SIDECAR_VERSION = "1.0.0-alpha.0";

export interface HandlerContext {
  /** Scoped to one RPC; never installed on the shared composition context. */
  signal?: AbortSignal;
  notify?: (
    method: "coding.session.event" | "chat.session.event" | "media.job.event",
    params: unknown,
  ) => void;
  pid: number;
  platform: NodeJS.Platform;
  sessions: CodingSessionManager;
  /** v1.7.0 -- Local Chatbot Explorer session manager. */
  chat: ChatSessionManager;
  diffusion: DiffusionRuntimeClient;
  /** v2.4.1 -- shared media readiness and bounded repair coordinator. */
  mediaRuntime?: MediaRuntimeService;
  ffmpeg: FfmpegContext;
  /**
   * v1.5.0 Phase 5 (item 25) -- OS-keychain credential vault. The credential
   * IPC methods route here ONLY; there is no config-file write path, so a
   * credential set via the desktop UI lands in the keychain, never a plaintext
   * file.
   */
  credentials: CredentialVault;
  /** v1.12.0 EM.P2.A -- the two-call skill-optimizer preview/apply manager. */
  skillOptimizer: SkillOptimizerManager;
  /**
   * v1.15.0 Phase 4 (Issue 3) -- Settings > Models registry runtime (reflect +
   * install). Optional so tests inject a fake; production lazily builds the
   * real disk-backed runtime on first `models.*` call.
   */
  models?: ModelsRuntime;
  /**
   * v1.16.0 Phase 1 (adoption item A1) -- local serving-gateway runtime. Same
   * seam as `models`: optional so tests inject a fake, production lazily builds
   * the real settings-backed runtime on first `serving.*` call.
   */
  serving?: ServingRuntime;
  /**
   * v1.16.0 Phase 2 (adoption item A2) -- per-model inference metrics. Optional
   * so tests inject a populated registry; production reads the process-wide one
   * the instrumented LLM clients write to.
   */
  metrics?: InferenceMetricsRegistry;
  /**
   * v1.16.0 Phase 3 (adoption item A5) -- document-OCR runtime (Python client +
   * parse-job manager). Optional so tests inject the in-memory pair; production
   * lazily builds the real one on first `ocr.*` call, so a sidecar that never
   * parses a document never spawns Python.
   */
  ocr?: OcrRuntime;
  /**
   * v2.0.0 Phase 1 -- local STT/TTS runtime. Optional so tests inject the
   * in-memory client; production lazily builds on first `audio.*` call.
   */
  audio?: AudioRuntime;
  /** v2.14.0 T008 -- spoken-reply jobs; built lazily on the first voice turn. */
  voiceJobs?: VoiceJobRegistry;
  /**
   * v1.18.0 Phase 3 (OW-A5) -- project root for per-project MCP tool deny.
   * Production uses `NEXUS_WORKSPACE` or `process.cwd()`; tests inject a temp dir.
   */
  workspacePath?: string;
  /** v2.4.1 -- durable workspace registry used before coding session allocation. */
  workspaceStore?: WorkspaceScopeStore;
  /** v1.18.0 Phase 4 -- persistent approval queue. Tests inject a memory inbox. */
  askInbox?: AskInbox;
  /** v1.18.0 Phase 4 -- local cron-style agent-run scheduler. */
  scheduler?: AgentRunScheduler;
  /** v2.1.0 Phase 3 -- generation index + persistent queue. */
  studio?: StudioRuntime;
  /**
   * v2.13.0 -- where finished Image Studio PNGs are saved so their turns can be
   * reopened. Production sets `~/.nexus/generations/images`; absent (tests),
   * images stay display-only and nothing is written.
   */
  generatedImagesRoot?: string;
  /** v2.3.0 Phase 3 -- optional local post-generation video enhancement. */
  videoEnhancement?: VideoEnhancementRuntimeBundle;
  /** v2.1.0 Phase 5 -- Unsloth Core fine-tuning. */
  tuning?: TuningRuntime;
  /** v2.1.0 Phase 6 -- signed local audit log. */
  audit?: AuditLog;
  /** v2.1.0 Phase 6 -- shared telemetry bus for audit attribution. */
  telemetry?: TelemetryBus;
  /** v2.2.3 Phase 4 -- durable Local Chat episodic memory. */
  chatMemory?: ChatMemoryOps;
  memoryMaintenance?: MemoryMaintenanceRuntime;
  /** v2.17.0 T040: re-apply the weekly Hub auto-sync registration after a toggle. */
  applyHubAutoSync?: () => Promise<boolean>;
  /** v2.17.0 T051 (DF-174): the pin registry whose keep-alive every coding inference uses. */
  modelPins?: import("../../../core/registry/ModelPinRegistry.js").ModelPinRegistry;
  panelTrace?: PanelTraceReader;
  /** Shared across the per-request context copies made by the stdio host. */
  /** Test seam: Chat folder lookup for `chat-folder:` memory owners (defaults to the explorer store). */
  chatFolders?: (folderId: string) => { id: string; name: string } | null;
  memoryConfirmation: {
    records?: MemoryForgetOwner;
    coordinator?: MemoryForgetCoordinator;
    closed: boolean;
  };
  /** Optional settings store (parse_document toggle, tests). */
  settings?: SettingsStore;
  /** Versioned settings IPC never falls back to an unpersisted test store. */
  settingsPort?: VersionedSettingsStorePort;
}

/** How many individual request records the Traces panel receives per poll. */
const RECENT_METRIC_LIMIT = 50;

/**
 * Lazily resolve the models runtime: the test-injected `ctx.models` when
 * present, else a memoized real runtime (built once per process on first use so
 * activation stays cheap and a missing Ollama / catalog never blocks startup).
 */
let _modelsRuntime: Promise<ModelsRuntime> | null = null;
async function resolveModelsRuntime(
  ctx: HandlerContext,
): Promise<ModelsRuntime> {
  if (ctx.models) return ctx.models;
  if (!_modelsRuntime) _modelsRuntime = createModelsRuntime();
  return _modelsRuntime;
}

/**
 * Lazily resolve the serving runtime, memoized per process. Unlike the models
 * runtime this is synchronous to build (no catalog load), but it stays lazy so a
 * sidecar that never touches `serving.*` opens no settings file.
 */
let _servingRuntime: ServingRuntime | null = null;
function resolveServingRuntime(ctx: HandlerContext): ServingRuntime {
  if (ctx.serving) return ctx.serving;
  if (!_servingRuntime) _servingRuntime = createServingRuntime();
  return _servingRuntime;
}

let _workspaceStore: WorkspaceScopeStore | null = null;
function resolveWorkspaceStore(ctx: HandlerContext): WorkspaceScopeStore {
  if (ctx.workspaceStore) return ctx.workspaceStore;
  if (!_workspaceStore) _workspaceStore = new WorkspaceScopeStore();
  return _workspaceStore;
}

/**
 * Lazily resolve the OCR runtime, memoized per process. Kept lazy so a session
 * that never parses a document never spawns the Python child. Shared with the
 * `parse_document` agent tool so Chat IPC and the coding host use one child.
 */
function resolveOcrRuntime(ctx: HandlerContext): OcrRuntime {
  return getSharedOcrRuntime(ctx.ocr);
}

function resolveAudioRuntime(ctx: HandlerContext): AudioRuntime {
  return getSharedAudioRuntime(ctx.audio);
}

function resolveVoiceJobs(ctx: HandlerContext): VoiceJobRegistry {
  if (!ctx.voiceJobs) ctx.voiceJobs = new VoiceJobRegistry(() => resolveAudioRuntime(ctx));
  return ctx.voiceJobs;
}

export type HandlerFn = (
  params: unknown,
  ctx: HandlerContext,
) => Promise<unknown>;

export function defaultFfmpegContext(
  env: NodeJS.ProcessEnv = process.env,
): FfmpegContext {
  return createManagedFfmpegContext(env);
}

export function createHandlerContext(
  base: { pid: number; platform: NodeJS.Platform },
  sessions: CodingSessionManager = new CodingSessionManager(),
  diffusion: DiffusionRuntimeClient = new InMemoryDiffusionRuntime(),
  ffmpeg?: FfmpegContext,
  credentials: CredentialVault = createCredentialVault(),
  chat: ChatSessionManager = new ChatSessionManager(),
  skillOptimizer: SkillOptimizerManager = new SkillOptimizerManager(),
  /**
   * v1.16.0 Phase 1 -- left undefined by default so the serving runtime stays
   * lazy (a sidecar that never calls `serving.*` binds nothing and touches no
   * settings file); tests pass a fake.
   */
  serving?: ServingRuntime,
  /** v1.16.0 Phase 2 -- left undefined so production reads the shared registry. */
  metrics?: InferenceMetricsRegistry,
  /** v1.16.0 Phase 3 -- left undefined so the Python child stays unspawned. */
  ocr?: OcrRuntime,
  workspacePath?: string,
  /** v2.0.0 Phase 1 -- left undefined so the STT/TTS child stays unspawned. */
  audio?: AudioRuntime,
): HandlerContext {
  const ctx: HandlerContext = {
    ...base,
    sessions,
    chat,
    diffusion,
    ffmpeg: ffmpeg ?? defaultFfmpegContext(),
    credentials,
    skillOptimizer,
    memoryConfirmation: { closed: false },
    serving,
    metrics,
    ocr,
    workspacePath,
    audio,
  };
  // v2.17.0 T092: built here, not on the first voice turn. main.ts dispatches
  // each request with a shallow copy of this context, so a registry created on
  // a copy was lost and every audio.speakDrain answered "unknown". Building it
  // starts no audio process.
  ctx.voiceJobs ??= new VoiceJobRegistry(() => resolveAudioRuntime(ctx));
  return ctx;
}

function isAbsoluteConfiguredPath(
  value: string,
  platform: NodeJS.Platform,
): boolean {
  const implementation = platform === "win32" ? path.win32 : path.posix;
  return (
    !value.includes("\0") &&
    !value.includes("\r") &&
    !value.includes("\n") &&
    implementation.isAbsolute(value)
  );
}

function video2xPathSnapshot(
  settingValue: string | undefined,
  env: NodeJS.ProcessEnv,
): {
  settingPath: string | null;
  envPath: string | null;
  configurationSource: "environment" | "setting" | null;
} {
  const envPath = env[VIDEO2X_ENV_KEY]?.trim() || null;
  const settingPath =
    typeof settingValue === "string" && settingValue.trim().length > 0
      ? settingValue.trim()
      : null;
  if (envPath) {
    return { settingPath, envPath, configurationSource: "environment" };
  }
  if (settingPath) {
    return { settingPath, envPath: null, configurationSource: "setting" };
  }
  return { settingPath: null, envPath: null, configurationSource: null };
}

function resolveStudio(ctx: HandlerContext): StudioRuntime {
  if (!ctx.studio) {
    ctx.studio = createStudioRuntime({
      dbPath: ":memory:",
      telemetry: ctx.telemetry,
    });
  }
  return ctx.studio;
}

/**
 * v2.17.0 T076: move a job's new runtime notifications and studio completions
 * into its ordered event log. Every reader (the legacy drain, the native
 * stream, the agent tool) goes through here, so none of them can take events
 * another reader still needs.
 */
function pullJobEvents(ctx: HandlerContext, studio: StudioRuntime, jobId: string): void {
  studio.events.append(jobId, [...ctx.diffusion.drainEvents(jobId), ...takeCompletions(studio, jobId)]);
  // Name the wait while the job has not reached the runtime (v2.4.8), once
  // per change instead of on every read.
  studio.events.noteQueued(jobId, queuedStageEvent(studio, jobId));
}

/** v2.17.0 T076: renderer-held stream subscriptions, so unmount can end one. */
const mediaStreamSubscriptions = new Map<string, AbortController>();
/** A stream request ends itself well inside the shell's 10-minute RPC cap. */
export const MEDIA_STREAM_WINDOW_MS = 4 * 60_000;
/** How long the stream waits for a new frame before it re-reads the sources. */
const MEDIA_STREAM_POLL_MS = 150;

async function enqueueInference(
  ctx: HandlerContext,
  moduleId: "chat" | "coding",
  modelId: string | undefined,
  run: (signal: AbortSignal) => Promise<unknown>,
): Promise<unknown> {
  const handle = await resolveStudio(ctx).scheduler.enqueue({
    moduleId,
    jobType: "tokens",
    estimatedVramGB: 4,
    priority: "foreground",
    ...(modelId ? { modelId } : {}),
    run,
  });
  return handle.completion;
}

function resolveVideoEnhancement(
  ctx: HandlerContext,
): VideoEnhancementRuntimeBundle {
  if (!ctx.videoEnhancement) {
    ctx.videoEnhancement = createVideoEnhancementRuntimeBundle({
      studio: resolveStudio(ctx),
      settings: resolveSettings(ctx),
      ffmpeg: ctx.ffmpeg,
      platform: ctx.platform,
      workspaceRoot: ctx.workspacePath ?? process.cwd(),
    });
  }
  return ctx.videoEnhancement;
}

let _codeIngestEmbedder: LocalEmbedder | null = null;
function codeIngestEmbedder(): LocalEmbedder {
  _codeIngestEmbedder ??= new LocalEmbedder();
  return _codeIngestEmbedder;
}

/** v2.17.0 T049: installed user skills as composer entries (names and descriptions only). */
function listUserSkillCommands(): { name: string; description: string; source: "user" }[] {
  const dir = path.join(nexusHome(), "skills", "user");
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: { name: string; description: string; source: "user" }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    try {
      const text = readFileSync(path.join(dir, entry.name, "SKILL.md"), "utf8");
      const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
      if (/^name:\s*(.+?)\s*$/m.exec(frontmatter)?.[1] !== entry.name) continue;
      out.push({ name: entry.name, description: /^description:\s*(.+?)\s*$/m.exec(frontmatter)?.[1] ?? "", source: "user" });
    } catch {
      // No readable manifest: not an installed skill.
    }
  }
  return out;
}

function resolveTuning(ctx: HandlerContext): TuningRuntime {
  if (!ctx.tuning) {
    ctx.tuning = createTuningRuntime({
      telemetry: ctx.telemetry,
      // v2.17.0 T043 (DF-188): tuning shares the one GPU slot with the four
      // pillars; it used to build a second scheduler and could overlap them.
      scheduler: resolveStudio(ctx).scheduler,
      extractPdf: async (file) => {
        try {
          const bytes = readFileSync(file);
          const result = await createHeadlessOcrParser(
            getSharedOcrRuntime(ctx.ocr).parser,
          ).parse(bytes.toString("base64"));
          const text = result.text.trim();
          return text.length > 0 ? text : null;
        } catch {
          return null;
        }
      },
    });
  }
  return ctx.tuning;
}

let _settingsStore: SettingsStore | null = null;
function resolveSettings(ctx: HandlerContext): SettingsStore {
  if (ctx.settings) return ctx.settings;
  if (!_settingsStore) {
    _settingsStore =
      process.env.VITEST === "true"
        ? new InMemorySettingsStore()
        : settingsRuntime().store;
  }
  return _settingsStore;
}

function resolveSettingsPort(ctx: HandlerContext): VersionedSettingsStorePort {
  if (ctx.settingsPort) return ctx.settingsPort;
  if (process.env.VITEST === "true") throw new Error("Inject a persistent settings port for this test; an unpersisted save is unavailable.");
  return settingsRuntime().port;
}

let _codingFolders: CodingFolderStore | null = null;
/** v2.17.0 T061: the Agents folder store, resolved under the current home on first use. */
function codingFolderStore(): CodingFolderStore {
  _codingFolders ??= new CodingFolderStore();
  return _codingFolders;
}

let _explorerOps: ChatExplorerOps | null = null;
/**
 * Lazily build the chat-explorer ops.
 *
 * The import is dynamic on purpose: `ChatExplorerStore` pulls in
 * `better-sqlite3` (a native module) and, through `src/storage/dbPermissions`,
 * a vscode-coupled logger. Importing it statically here would drag both into
 * every consumer of this module -- which broke ~30 handler test files at
 * collection time. Deferring it also means a session that never opens the chat
 * tab never loads the native binding or creates a database file.
 */
async function explorerOps(): Promise<ChatExplorerOps> {
  if (!_explorerOps) {
    const mod = await import("./chat/explorerRuntime.js");
    _explorerOps = mod.createChatExplorerOps();
  }
  return _explorerOps;
}

/** Test seam: drop the memoized explorer ops. */
export function resetExplorerOps(): void {
  _explorerOps = null;
}

let _studioSessionOps: StudioSessionOps | null = null;

async function studioSessionOps(): Promise<StudioSessionOps> {
  if (!_studioSessionOps) {
    const mod = await import("./studio/sessionRuntime.js");
    _studioSessionOps = mod.createStudioSessionOps();
  }
  return _studioSessionOps;
}

/** Test seam: drop the memoized studio-session ops. */
export function resetStudioSessionOps(): void {
  _studioSessionOps = null;
  _imageEditOps = null;
}

let _imageEditOps: import("./studio/imageEditRuntime.js").ImageEditOps | null = null;
/** v2.13.0 Phase 6: render requests the running desktop renderer claims by polling. */
export const imageRenderBridge = new ImageRenderBridge();

/**
 * v2.13.0 Phases 5-6: shares the studio session store's connection and
 * lifecycle; agent access is approved through the context's Ask inbox. The
 * control surface uses this same instance (main.ts).
 */
export async function imageEditOps(
  ctx?: Pick<HandlerContext, "askInbox">,
): Promise<import("./studio/imageEditRuntime.js").ImageEditOps> {
  if (!_imageEditOps) {
    const [{ studioSessionRuntime }, { createImageEditOps }] = await Promise.all([
      import("./studio/sessionRuntime.js"),
      import("./studio/imageEditRuntime.js"),
    ]);
    _imageEditOps = createImageEditOps(studioSessionRuntime().store, {
      ...(ctx?.askInbox ? { askInbox: ctx.askInbox } : {}),
      renderBridge: imageRenderBridge,
    });
  }
  return _imageEditOps;
}

async function memoryOps(ctx: HandlerContext): Promise<ChatMemoryOps> {
  if (ctx.chatMemory) return ctx.chatMemory;
  const mod = await import("./chat/memoryRuntime.js");
  return mod.chatMemoryRuntime();
}

async function memoryRecordOps(ctx: HandlerContext): Promise<MemoryForgetOwner> {
  if (ctx.memoryConfirmation.records) return ctx.memoryConfirmation.records;
  const { sharedMemoryStorage } = await import("./chat/memoryRuntime.js");
  ctx.memoryConfirmation.records ??= sharedMemoryStorage();
  return ctx.memoryConfirmation.records;
}

/**
 * v2.17.0 T112 (DF-304): the memory view and Forget flow serve two owners. An
 * Agents session owns its workspace scope; a Chat folder, keyed
 * `chat-folder:<folderId>`, owns the scope Chat records its turns into (a
 * chat's scope defaults to its folder id). The folder is re-read on every
 * resolve, so a deleted folder refuses a pending Forget.
 */
export const CHAT_FOLDER_MEMORY_OWNER = "chat-folder:";

async function memoryOwnerResolver(ctx: HandlerContext): Promise<(owner: string) => CodingMemoryContext> {
  let folders = ctx.chatFolders;
  if (!folders) {
    const { chatExplorerRuntime } = await import("./chat/explorerRuntime.js");
    folders = id => chatExplorerRuntime().store.getFolder(id);
  }
  const lookup = folders;
  return owner => {
    if (!owner.startsWith(CHAT_FOLDER_MEMORY_OWNER)) return ctx.sessions.memoryContext(owner);
    const id = owner.slice(CHAT_FOLDER_MEMORY_OWNER.length);
    const folder = id ? lookup(id) : null;
    if (!folder) throw new Error("This Chat folder no longer exists.");
    return { scopeId: folder.id, workspaceLabel: `the "${folder.name}" folder` };
  };
}

async function memoryForgetOps(ctx: HandlerContext): Promise<MemoryForgetCoordinator> {
  if (ctx.memoryConfirmation.closed) throw new Error("Memory confirmations are unavailable during shutdown");
  const records = await memoryRecordOps(ctx);
  const resolve = await memoryOwnerResolver(ctx);
  if (ctx.memoryConfirmation.closed) throw new Error("Memory confirmations are unavailable during shutdown");
  ctx.memoryConfirmation.coordinator ??= new MemoryForgetCoordinator(() => records, resolve);
  return ctx.memoryConfirmation.coordinator;
}

function resolveAudit(ctx: HandlerContext): AuditLog {
  if (!ctx.audit) {
    ctx.audit = createAuditRuntime({
      credentials: ctx.credentials,
      telemetry: ctx.telemetry,
      dbPath: ":memory:",
    }).log;
  }
  return ctx.audit;
}

/**
 * v2.17.0 T114 (DF-316): the longest inline string a queue LIST reply carries.
 * The studio pages poll the list every 200 ms, and every img2img job kept its
 * base64 source image (about 1.9 MB) in `parameters`, so 16 jobs made an 11 MB
 * reply five times a second on the sidecar's one stdout pipe. The job store
 * keeps the full parameters; the list only names what it left out.
 */
export const LISTED_INLINE_PAYLOAD_MAX_CHARS = 4096;

function isInlinePayload(value: string): boolean {
  if (value.length <= LISTED_INLINE_PAYLOAD_MAX_CHARS) return false;
  // A long prompt stays: only image data (a data URI or bare base64) is left out.
  return value.startsWith("data:") || /^[A-Za-z0-9+/=\r\n]+$/.test(value.slice(0, 512));
}

export function listedParameters(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return isInlinePayload(value) ? { omitted: "inline-payload", chars: value.length } : value;
  }
  if (depth >= 6 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => listedParameters(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, listedParameters(item, depth + 1)]),
  );
}

function jobDto(job: {
  id: string;
  pillar: "image" | "video";
  jobType: string;
  parameters: Record<string, unknown>;
  parentId: string | null;
  enhancement: GenerationEnhancementMetadata | null;
  state: string;
  priority: string;
  sortOrder: number;
  error: string | null;
  threadId: string | null;
}) {
  return {
    id: job.id,
    pillar: job.pillar,
    jobType: job.jobType,
    parameters: job.parameters,
    parentId: job.parentId,
    enhancement: job.enhancement,
    state: job.state,
    priority: job.priority,
    sortOrder: job.sortOrder,
    error: job.error,
    threadId: job.threadId,
  };
}

function enhancementJobDto(job: StoredVideoEnhancementJob) {
  return {
    childJobId: job.childJobId,
    parentJobId: job.parentJobId,
    sourceOutputId: job.sourceOutputId,
    backendId: job.backendId,
    state: job.state,
    priority: job.priority,
    estimatedVramGB: job.estimatedVramGB,
    request: job.request,
    idempotencyKey: job.idempotencyKey,
    attempt: job.attempt,
    retryOfChildJobId: job.retryOfChildJobId,
    cancelRequested: job.cancelRequested,
    progress: job.progress,
    error: job.error,
    output: job.output
      ? {
          outputId: job.output.outputId,
          path: job.output.path,
          contentHash: job.output.contentHash,
          sizeBytes: job.output.sizeBytes,
          durationSeconds: job.output.durationSeconds,
          width: job.output.width,
          height: job.output.height,
          frameRate: job.output.frameRate,
          provenanceRecordId: job.output.provenanceRecordId,
          preProvenanceContainerSha256: job.output.preProvenanceContainerSha256,
          publishedContainerSha256: job.output.publishedContainerSha256,
          workflow: job.output.workflow,
          durableProvenance: job.output.durableProvenance,
        }
      : null,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

function capabilityIssue(
  status: "unavailable" | "unsupported",
  diagnostic: string | null,
): VideoEnhancementRuntimeIssue {
  return {
    code:
      status === "unsupported" ? "unsupported_platform" : "backend_unavailable",
    message:
      status === "unsupported"
        ? "Video enhancement is unsupported on this platform."
        : "The optional local video enhancement pipeline is unavailable.",
    retryable: status !== "unsupported",
    stage: "preflight",
    diagnostics: diagnostic,
    terminationConfirmed: null,
  };
}

function publishPendingEnhancementCompletions(
  studio: StudioRuntime,
  bundle: VideoEnhancementRuntimeBundle,
  childJobId?: string,
): void {
  for (const event of bundle.persistence.listPendingCompletions()) {
    if (
      event.eventType !== "video.enhancement.completed" ||
      (childJobId !== undefined && event.jobId !== childJobId)
    ) {
      continue;
    }
    const job = studio.queue.get(event.jobId);
    const output = studio.index.getOutputForJob(event.jobId);
    if (!job || job.state !== "done" || !output) continue;
    recordCompletion(studio, {
      kind: "complete",
      jobId: event.jobId,
      outputPath: output.outputPath,
      outputId: output.id,
      outputHash: output.contentHash,
    });
    bundle.persistence.markCompletionDelivered(event.id);
  }
}

/**
 * v2.17.0 T114 (DF-321): run the jobs `GenerationQueue.recover()` re-queued at
 * startup. The pump only started on an enqueue, so after a restart a batch
 * stayed "queued" until the user submitted something new.
 */
export function resumeStudioQueue(ctx: HandlerContext): boolean {
  const studio = resolveStudio(ctx);
  if (studio.queue.list(["queued"]).length === 0) return false;
  void pumpStudio(ctx).catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[nexus-sidecar] studio-queue-resume-failed: ${message}\n`);
  });
  return true;
}

async function pumpStudio(ctx: HandlerContext): Promise<void> {
  const studio = resolveStudio(ctx);
  if (studio.pump.closing) return;
  studio.pump.requested = true;
  if (studio.pump.active) return studio.pump.active;

  const drain = (async (): Promise<void> => {
    do {
      studio.pump.requested = false;
      for (;;) {
        if (studio.pump.closing) break;
        const next = studio.queue.nextQueued();
        if (!next) break;
        if (next.enhancement) {
          const bundle = resolveVideoEnhancement(ctx);
          await bundle.initialize();
          const claimed = studio.queue.claimNext();
          if (!claimed || claimed.id !== next.id) {
            throw new Error("Enhancement queue claim lost its selected child.");
          }
          try {
            const outcome = await bundle.runtime.runClaimed(claimed.id);
            if (outcome.ok) {
              publishPendingEnhancementCompletions(studio, bundle, claimed.id);
            } else {
              recordCompletion(studio, {
                kind: "error",
                jobId: claimed.id,
                message: outcome.error.message,
              });
            }
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            studio.queue.markEnhancementInterrupted(claimed.id, message);
            recordCompletion(studio, {
              kind: "error",
              jobId: claimed.id,
              message,
            });
          }
          continue;
        }
        if (next.jobType === SPLAT_GENERATE_JOB_TYPE) {
          const prepared = prepareSplatGenerate(next.parameters, probeSplatHost());
          if (!prepared.ok) {
            const claimed = studio.queue.claimNext();
            if (!claimed || claimed.id !== next.id) {
              throw new Error("Splat queue claim lost its selected child.");
            }
            const message = `${prepared.code}: ${prepared.message}`;
            studio.queue.markFailed(claimed.id, message);
            recordCompletion(studio, { kind: "error", jobId: claimed.id, message, errorKind: prepared.code });
            continue;
          }
        }
        const ran = await pumpOnce(studio.queue, {
          scheduler: studio.scheduler,
          index: studio.index,
          // DF-321: a job cancelled by the app closing is resumed, not failed.
          isShuttingDown: () => studio.pump.closing,
          onHandle: (handle, job) => {
            studio.activeHandles.set(job.id, handle);
            const current = studio.queue.get(job.id);
            if (current?.state === "failed" && current.error === "cancelled") {
              handle.cancel();
            }
          },
          onHandleSettled: (handle, job) => {
            if (studio.activeHandles.get(job.id) === handle) {
              studio.activeHandles.delete(job.id);
            }
          },
          onSuccess: (result, job) => {
            if (result.outputPath) {
              recordCompletion(studio, {
                kind: "complete",
                jobId: job.id,
                outputPath: result.outputPath,
                outputId: result.outputId,
                outputHash: result.outputHash,
              });
            } else if (result.pngBase64) {
              // v2.13.0 Phase 5: keep the image so its studio turn can name it
              // and reopen it for durable edits; a failed write stays display-only.
              const saved = ctx.generatedImagesRoot
                ? persistGeneratedPng(result.pngBase64, ctx.generatedImagesRoot)
                : null;
              recordCompletion(studio, {
                kind: "complete",
                jobId: job.id,
                png: result.pngBase64,
                ...(saved ? { outputPath: saved.outputPath, outputHash: saved.outputHash } : {}),
              });
            }
          },
          onError: (event) => recordCompletion(studio, event),
          run: async (job, signal) => {
            if (job.jobType === SPLAT_GENERATE_JOB_TYPE) {
              const prepared = prepareSplatGenerate(job.parameters, probeSplatHost());
              if (!prepared.ok) {
                throw new MediaRuntimeError(`${prepared.code}: ${prepared.message}`, prepared.code);
              }
              const root = path.join(nexusHome(), "generations", "splats");
              const paths = splatJobPaths(root, prepared.parameters.outputId);
              const sourcePath = path.resolve(prepared.parameters.sourcePngPath);
              const sourceBefore = readFileSync(sourcePath);
              const written = await promotePreparedSplat({
                sourcePath,
                sourceBefore,
                jobDir: paths.jobDir,
                outputPath: paths.outputPath,
                sourceMessageId: prepared.parameters.sourceMessageId,
                signal,
                timeoutMs: SPLAT_GENERATE_TIMEOUT_MS,
                now: Date.now,
                backend: (backendSignal) =>
                  runTripoSplatAdapter({
                    modelsRoot: path.join(nexusHome(), "models"),
                    sourcePngPath: sourcePath,
                    stagingDir: paths.jobDir,
                    jobId: job.id,
                    runtime: ctx.diffusion,
                    signal: backendSignal,
                  }),
                stages: ["preflight", "scheduled"],
              });
              if (!written.ok) {
                throw new MediaRuntimeError(`${written.code}: ${written.message}`, written.code);
              }
              return { outputPath: written.outputPath, workflow: written.workflow };
            }
            // v2.4.8 follow-up: hand the GPU over. With the chat model still
            // resident the diffusion runtime lands in CPU offload and an image
            // takes minutes instead of seconds, so evict Ollama's residents
            // when the media model would not fit beside them.
            await evictOllamaForJob(ctx, job.pillar, job.parameters);
            if (job.pillar === "video") {
              signal.throwIfAborted();
              const forwardCancel = (): void => {
                void ctx.diffusion.call("job.cancel", { jobId: job.id }).catch(() => undefined);
              };
              signal.addEventListener("abort", forwardCancel, { once: true });
              let result: Awaited<ReturnType<typeof buildVideoJobRequest>>;
              try {
                // v2.17.0 T079 (DF-103): a continuation segment starts from the
                // verified prior clip's real last frame, never a fresh text clip.
                const prepared = await prepareContinuation(
                  job.jobType as "text2video" | "image2video" | "audio2video",
                  job.parameters,
                  { index: studio.index, ffmpeg: ctx.ffmpeg },
                );
                signal.throwIfAborted();
                try {
                  result = await buildVideoJobRequest(prepared.mode, prepared.parameters, ctx.diffusion, job.id);
                } catch (error) {
                  if (prepared.continuation && /mode-unsupported/.test(error instanceof Error ? error.message : String(error))) {
                    throw continuationUnsupported(job.parameters["modelId"]);
                  }
                  throw error;
                }
              } finally {
                signal.removeEventListener("abort", forwardCancel);
              }
              if (!result.mp4Path) {
                throw new Error(VIDEO_RUNTIME_NOT_READY);
              }
              if (result.workflow) {
                try {
                  await embedVideoWorkflow(
                    result.mp4Path,
                    result.workflow as unknown as VideoWorkflowMetadata,
                    ctx.ffmpeg,
                  );
                } catch {
                  /* The playable clip remains valid even when metadata embedding fails. */
                }
              }
              return { outputPath: result.mp4Path, workflow: result.workflow };
            }
            // v2.17.0 T069: a cancel reaches the running Python job, which
            // stops at its next sampling step instead of finishing on the GPU.
            const forwardCancel = (): void => {
              void ctx.diffusion.call("job.cancel", { jobId: job.id }).catch(() => undefined);
            };
            signal.addEventListener("abort", forwardCancel, { once: true });
            let result: Awaited<ReturnType<typeof buildJobRequest>>;
            try {
              result = await buildJobRequest(
                job.jobType as "txt2img" | "img2img" | "inpaint" | "outpaint",
                job.parameters,
                ctx.diffusion,
                job.id,
              );
            } finally {
              signal.removeEventListener("abort", forwardCancel);
            }
            if (!result.pngBase64) {
              throw new Error(IMAGE_RUNTIME_NOT_READY);
            }
            return {
              pngBase64: result.pngBase64,
              workflow: result.workflow as Record<string, unknown> | undefined,
            };
          },
        });
        if (!ran) break;
      }
    } while (studio.pump.requested && !studio.pump.closing);
  })();
  studio.pump.active = drain;
  try {
    await drain;
  } finally {
    if (studio.pump.active === drain) studio.pump.active = null;
    if (studio.pump.requested && !studio.pump.closing) void pumpStudio(ctx);
  }
}

async function evictOllamaForJob(
  ctx: HandlerContext,
  pillar: "image" | "video",
  parameters: Record<string, unknown>,
): Promise<void> {
  try {
    const { sample } = await sampleGpu();
    const evicted = await evictOllamaIfTight({
      freeVramGB: sample ? sample.freeVramGB : null,
      modelVramGB: await mediaModelVramGB(pillar, jobModelId(parameters)),
      baseUrl: ollamaBaseUrl(),
      canEvict: (name) => !(ctx.modelPins?.snapshot().records.some(
        record => record.pinned && foldModelId(record.model) === foldModelId(name),
      ) ?? false),
    });
    if (evicted.length > 0) {
      process.stderr.write(
        `[nexus-sidecar] evicted ollama models before ${pillar} job: ${evicted.join(", ")}\n`,
      );
    }
  } catch {
    // Eviction is best-effort; the job proceeds either way.
  }
}

async function enqueueInteractive(
  ctx: HandlerContext,
  pillar: "image" | "video",
  jobType: string,
  parameters: Record<string, unknown>,
): Promise<{
  jobId: string;
  mode: string;
  provenance?: ReturnType<typeof audio2videoProvenance>;
}> {
  if (pillar === "video" && jobType === "audio2video") {
    gateAudio2VideoRequest(foldRequestModelId(parameters));
  }
  const folded = foldRequestModelId(parameters);
  const studio = resolveStudio(ctx);
  const id = pillar === "video" ? nextVideoJobId() : nextJobId();
  studio.queue.enqueue({
    id,
    pillar,
    jobType,
    parameters: folded,
    priority: "interactive",
  });
  // Return immediately so the UI can poll drainEvents. pumpOnce still owns
  // the GPU slot (interactive jobs share the queue with batches).
  void pumpStudio(ctx).catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[nexus-sidecar] studio-pump-failed job=${id}: ${message}\n`,
    );
    recordCompletion(studio, { kind: "error", jobId: id, message });
  });
  const provenance =
    pillar === "video" && jobType === "audio2video"
      ? audio2videoProvenance(folded)
      : undefined;
  return { jobId: id, mode: jobType, ...(provenance ? { provenance } : {}) };
}

/**
 * v2.17.0 T051 (DF-84): run one Image Studio txt2img job for the coding
 * agent's `generate_image` tool and resolve when it completes. Uses the
 * Studio's own defaults for its default model, the same request schema, the
 * same interactive queue and pump, and the same event drain as the UI;
 * progress steps are forwarded as lines and an abort cancels the job.
 */
export async function generateStudioImageForAgent(
  ctx: HandlerContext,
  input: {
    readonly modelId: string;
    readonly prompt: string;
    readonly signal?: AbortSignal;
    readonly onProgress: (text: string) => void;
    readonly pollMs?: number;
  },
): Promise<{ outputPath?: string; outputId?: string }> {
  const request = DiffusionTxt2ImgRequest.parse({
    modelId: input.modelId,
    prompt: input.prompt,
    width: 1024,
    height: 1024,
    steps: 14,
    cfgScale: 4.5,
    sampler: "flow-dpm-solver",
    seed: 0,
    latentPreview: false,
  });
  const { jobId } = await enqueueInteractive(ctx, "image", "txt2img", request as Record<string, unknown>);
  const studio = resolveStudio(ctx);
  const pollMs = input.pollMs ?? 500;
  let lastStep = -1;
  for (;;) {
    if (input.signal?.aborted) {
      studio.queue.cancel(jobId);
      studio.activeHandles.get(jobId)?.cancel();
      studio.events.cancel(jobId);
      throw new Error("generate_image was cancelled.");
    }
    pullJobEvents(ctx, studio, jobId);
    const events: DiffusionEvent[] = studio.events.takeLegacy(jobId);
    for (const event of events) {
      if (event.kind === "complete") return { outputPath: event.outputPath, outputId: event.outputId };
      if (event.kind === "error") throw new Error(`Image job failed: ${event.message}`);
      if (event.kind === "cancelled") throw new Error("generate_image was cancelled.");
      if (event.kind !== "progress") continue;
      if (typeof event.step === "number" && typeof event.totalSteps === "number" && event.step !== lastStep) {
        lastStep = event.step;
        input.onProgress(`Step ${event.step} of ${event.totalSteps}`);
      } else if (event.stage === "loading" && lastStep < 0) {
        input.onProgress(`Loading ${input.modelId}`);
        lastStep = 0;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/**
 * v2.17.0 T051 (DF-84): live ports for `runCrossModelRequest` in the sidecar
 * (Ollama residency, measured free VRAM, the Studio scheduler's active job,
 * the models service, and the shared pin registry's keep-alive hold).
 */
export function crossModelPortsFor(ctx: HandlerContext): Omit<import("../../../core/scheduler/CrossModelRequest.js").CrossModelPorts, "onProgress"> {
  return {
    readResidency: async () => {
      const [resident, gpu] = await Promise.all([listResidentOllamaModels(ollamaBaseUrl()), sampleGpu()]);
      const active = resolveStudio(ctx).scheduler.snapshot().active;
      return {
        resident: resident.map((model) => ({ modelId: model.name, vramGB: model.sizeVramBytes / 1e9 })),
        freeVramGB: gpu.sample ? gpu.sample.freeVramGB : null,
        activeJob: active ? { moduleId: active.moduleId, jobType: active.jobType, ...(active.modelId ? { modelId: active.modelId } : {}) } : null,
      };
    },
    isInstalled: async (modelId) => {
      const { service } = await resolveModelsRuntime(ctx);
      return (await service.list()).some((row) => row.id === modelId && row.installed === true);
    },
    vramFor: (modelId) => mediaModelVramGB("image", modelId),
    // The Studio pump already owns the GPU slot for the job it runs.
    runJob: (job) => job.run(),
    keepAlive: ctx.modelPins ?? { holdForPanel: () => ({ release: () => undefined }) },
  };
}

function parkedAskDto(ask: ParkedAsk) {
  return {
    id: ask.id,
    state: ask.state,
    runMode: ask.runMode,
    createdAt: ask.createdAt,
    expiresAt: ask.expiresAt,
    decidedAt: ask.decidedAt,
    decisionReason: ask.decisionReason,
    toolName: ask.toolName,
    summary: ask.summary,
    detail: ask.detail,
    args: ask.args,
    risk: ask.risk,
    classificationReason: ask.classificationReason,
    parkedTier: ask.parkedTier,
    sessionId: ask.sessionId,
    runId: ask.runId,
  };
}

function requireAskInbox(ctx: HandlerContext): AskInbox {
  if (!ctx.askInbox) throw new Error("Ask inbox is not configured");
  return ctx.askInbox;
}

function requireScheduler(ctx: HandlerContext): AgentRunScheduler {
  if (!ctx.scheduler) throw new Error("Agent-run scheduler is not configured");
  return ctx.scheduler;
}

function mcpHarnessFor(ctx: HandlerContext) {
  const workspacePath =
    ctx.workspacePath ?? process.env.NEXUS_WORKSPACE ?? process.cwd();
  return {
    async listTools() {
      const listed = listMcpRegistrySettings({ workspacePath });
      return listed.servers.flatMap((s) =>
        s.tools
          .filter((t) => t.exposed)
          .map((t) => ({
            name: `${s.name}/${t.name}`,
            description: t.reason,
            inputSchema: "{}",
            serverId: s.name,
          })),
      );
    },
    async invokeTool(name: string, _args: Record<string, unknown>) {
      return {
        ok: false,
        toolName: name,
        error:
          "mcp.invoke has no stdio harness in the sidecar. Deny tools via mcp.registry.setToolDenied.",
      };
    },
  };
}

function unavailableMediaRepairState() {
  return {
    state: "failed" as const,
    code: "REPAIR_SERVICE_UNAVAILABLE",
    message: "The media repair service is unavailable.",
    retryable: false,
    progress: 0,
    logPath: "",
  };
}

export const handlers: Record<Method, HandlerFn> = {
  ping: async (_params, ctx): Promise<PingResponseT> => {
    const response: PingResponseT = {
      ok: true,
      pid: ctx.pid,
      version: SIDECAR_VERSION,
      platform: ctx.platform,
    };
    PingResponse.parse(response);
    return response;
  },
  "runtime.desktopPayload": async (_params) => {
    const identity = readDesktopPayloadIdentity();
    const response = {
      identity: identity
        ? {
            version: identity.version,
            sha256: identity.sha256,
            ...(identity.originalName
              ? { originalName: identity.originalName }
              : {}),
          }
        : null,
    };
    DesktopPayloadResponse.parse(response);
    return response;
  },
  "models.list": async (_params, ctx) => {
    const runtime = await resolveModelsRuntime(ctx);
    const models = await runtime.service.list();
    const { loadSnapshot } = await import("./models/selectionSnapshot.js");
    const selection = await loadSnapshot();
    return {
      models,
      catalogStatus: runtime.catalogStatus,
      catalogHash: runtime.service.catalogHash,
      ...(runtime.service.hostRamGB === undefined ? {} : { hostRamGB: runtime.service.hostRamGB }),
      selection,
    };
  },
  "models.install": async (params, ctx) => {
    const req = ModelsInstallRequest.parse(params ?? {});
    const { installer } = await resolveModelsRuntime(ctx);
    return { jobId: installer.start(req.id) };
  },
  "models.remove": async (params, ctx) => {
    const req = ModelsRemoveRequest.parse(params ?? {});
    const { service } = await resolveModelsRuntime(ctx);
    await service.remove(req.id);
    return { ok: true as const };
  },
  "models.diskUsage": async (_params, ctx) => {
    const { service } = await resolveModelsRuntime(ctx);
    return service.diskUsage();
  },
  // v2.17.0 T051 (DF-174): a pinned model is sent keep_alive -1 on every
  // coding inference so it stays resident; unpinning returns it to the
  // default retention on the next request.
  "models.pin": async (params, ctx) => {
    const req = ModelsPinRequest.parse(params ?? {});
    if (!ctx.modelPins) throw new Error("model pin registry is not available");
    await ctx.modelPins.setPinned(req.id, req.pinned);
    return { ok: true as const };
  },
  "models.pins": async (params, ctx) => {
    ModelsEmptyRequest.parse(params ?? {});
    const records = ctx.modelPins?.snapshot().records ?? [];
    return { pinned: records.filter((r) => r.pinned).map((r) => r.model) };
  },
  // v2.17.0 T075 (NI-6): Image Studio lists the LoRA files the media runtime
  // can actually load, instead of a hard-coded pair of names.
  "image.loras": async (params) => {
    ModelsEmptyRequest.parse(params ?? {});
    return listInstalledLoras(defaultModelsRoot());
  },
  // v2.4.8 follow-up: the renderer polls this while a chat turn waits for its
  // model, and after a model switch, to show "Loading model" honestly.
  "models.resident": async (params) => {
    ModelsEmptyRequest.parse(params ?? {});
    const models = await listResidentOllamaModels(ollamaBaseUrl());
    // Name them as the rest of the app does ("Gemma 4 12B", not "gemma4:12b").
    let byTag = new Map<string, string>();
    try {
      const { loadCatalog } = await import("../../../core/registry/catalog.js");
      byTag = catalogNamesByOllamaTag((await loadCatalog()).models);
    } catch {
      // No catalog: the raw tag is still an honest answer.
    }
    return {
      models: models.map((model) => ({
        ...model,
        displayName: displayNameForResident(model.name, byTag),
      })),
    };
  },
  "models.warm": async (params) => {
    const req = ModelsWarmRequest.parse(params ?? {});
    return warmOllamaModel(foldModelId(req.modelId), ollamaBaseUrl());
  },
  "models.install.drainEvents": async (params, ctx) => {
    const req = ModelsInstallDrainRequest.parse(params ?? {});
    const { installer } = await resolveModelsRuntime(ctx);
    return installer.drain(req.jobId);
  },
  "models.install.cancel": async (params, ctx) => {
    const req = ModelsInstallCancelRequest.parse(params ?? {});
    const { installer } = await resolveModelsRuntime(ctx);
    installer.cancel(req.jobId);
    return { ok: true as const };
  },
  // v1.16.0 Phase 1 (adoption item A1) -- local serving gateway control.
  "serving.status": async (_params, ctx): Promise<ServingStatusResponseT> => {
    return resolveServingRuntime(ctx).status();
  },
  "serving.setEnabled": async (
    params,
    ctx,
  ): Promise<ServingStatusResponseT> => {
    const req = ServingSetEnabledRequest.parse(params ?? {});
    return resolveServingRuntime(ctx).setEnabled(req.enabled);
  },
  // v1.18.0 Phase 5 (OI-A3) -- ACP mount on the shared control surface.
  "acp.status": async (_params, ctx): Promise<AcpStatusResponseT> => {
    return resolveServingRuntime(ctx).acpStatus();
  },
  "acp.setEnabled": async (params, ctx): Promise<AcpStatusResponseT> => {
    const req = AcpSetEnabledRequest.parse(params ?? {});
    return resolveServingRuntime(ctx).setAcpEnabled(req.enabled);
  },
  // v1.16.0 Phase 2 (adoption item A2) -- per-model inference analytics. Reads
  // the in-process registry the instrumented LLM clients write to; purely local,
  // no disk and no network.
  "metrics.inference": async (
    params,
    ctx,
  ): Promise<MetricsInferenceResponseT> => {
    MetricsEmptyRequest.parse(params ?? {});
    const registry = ctx.metrics ?? sharedInferenceMetrics();
    return {
      perModel: registry.perModel().map((m) => ({ ...m })),
      recent: registry.recent(RECENT_METRIC_LIMIT).map((r) => ({ ...r })),
    };
  },
  // v1.16.0 Phase 3 (adoption item A5) -- document OCR / parsing.
  "ocr.health": async (params, ctx): Promise<OcrHealthResponseT> => {
    OcrEmptyRequest.parse(params ?? {});
    const { client } = resolveOcrRuntime(ctx);
    try {
      const raw = (await client.call("health", {})) as Record<string, unknown>;
      return {
        ok: raw.ok === true,
        device: typeof raw.device === "string" ? raw.device : "unknown",
        platform: typeof raw.platform === "string" ? raw.platform : "unknown",
        vramTotalGB:
          typeof raw.vramTotalGB === "number" ? raw.vramTotalGB : null,
        engines: (raw.engines ?? {}) as OcrHealthResponseT["engines"],
      };
    } catch (err) {
      // A missing Python runtime is an EXPECTED state on a fresh install, not an
      // IPC failure: report it as unhealthy with a reason so the UI can explain.
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        device: "unknown",
        platform: "unknown",
        vramTotalGB: null,
        engines: {
          rapidocr: {
            available: false,
            reason: `document runtime unavailable: ${message}`,
          },
        },
      };
    }
  },
  "ocr.parseDocument": async (params, ctx) => {
    const req = OcrParseDocumentRequest.parse(params ?? {});
    const { parser } = resolveOcrRuntime(ctx);
    return { jobId: parser.start(req) };
  },
  "ocr.job.drainEvents": async (params, ctx): Promise<OcrJobDrainResponseT> => {
    const req = OcrJobDrainRequest.parse(params ?? {});
    const { parser } = resolveOcrRuntime(ctx);
    const drained = parser.drain(req.jobId);
    return {
      events: drained.events.map((e) => ({ ...e })),
      done: drained.done,
      result: drained.result
        ? { ...drained.result, pages: [...drained.result.pages] }
        : null,
    };
  },
  "ocr.job.cancel": async (params, ctx) => {
    const req = OcrJobCancelRequest.parse(params ?? {});
    resolveOcrRuntime(ctx).parser.cancel(req.jobId);
    return { ok: true as const };
  },
  "audio.health": async (params, ctx): Promise<AudioHealthResponseT> => {
    AudioEmptyRequest.parse(params ?? {});
    const client = resolveAudioRuntime(ctx);
    return client.health();
  },
  "audio.transcribe": async (
    params,
    ctx,
  ): Promise<AudioTranscribeResponseT> => {
    const req = AudioTranscribeRequest.parse(params ?? {});
    const client = resolveAudioRuntime(ctx);
    return client.transcribe({
      audioBase64: req.audioBase64,
      ...(req.mimeType ? { mimeType: req.mimeType } : {}),
    });
  },
  "audio.speak": async (params, ctx): Promise<AudioSpeakResponseT> => {
    const req = AudioSpeakRequest.parse(params ?? {});
    const client = resolveAudioRuntime(ctx);
    return client.speak({ text: req.text });
  },
  "audio.speakDrain": async (params, ctx): Promise<AudioSpeakDrainResponseT> => {
    const req = AudioSpeakDrainRequest.parse(params ?? {});
    const drained = resolveVoiceJobs(ctx).drain(req.sessionId, req.jobId, req.afterSeq);
    return { ...drained, segments: [...drained.segments] };
  },
  "audio.speakCancel": async (params, ctx): Promise<AudioSpeakCancelResponseT> => {
    const req = AudioSpeakCancelRequest.parse(params ?? {});
    // The same answer for unknown, finished and foreign ids.
    resolveVoiceJobs(ctx).cancel(req.sessionId, req.jobId);
    return { ok: true as const };
  },
  "coding.startTask": async () => {
    throw new NotImplementedError("coding.startTask");
  },
  "coding.session.start": async (params, ctx) => {
    const req = CodingSessionStartRequest.parse(params ?? {});
    const previous = req.workspaceId
      ? resolveWorkspaceStore(ctx).get(req.workspaceId)
      : undefined;
    const scope = await createWorkspaceScope(req, { previous });
    const stored = resolveWorkspaceStore(ctx).upsert(scope);
    return ctx.sessions.startWithScope(req, stored);
  },
  "coding.session.restartFresh": async (params, ctx) => ctx.sessions.restartFresh(RestartFresh.parse(params)),
  "coding.session.sendMessage": async (params, ctx) => {
    const req = CodingSessionSendMessageRequest.parse(params ?? {});
    ctx.telemetry?.publish({
      kind: "chat.turn",
      source: "coding",
      payload: { role: "worker", sessionId: req.sessionId },
    });
    const run = (scheduledSignal?: AbortSignal) => ctx.sessions.sendMessage(req.sessionId, req.message, { contextWindowTokens: req.contextWindowTokens, replyTokenLimit: req.replyTokenLimit }, {
      signal: ctx.signal && scheduledSignal ? AbortSignal.any([ctx.signal, scheduledSignal]) : ctx.signal ?? scheduledSignal,
      onEvent: (frame) => ctx.notify?.("coding.session.event", frame),
    });
    const compression = /^\/memory-compress(?:\s|$)/.test(req.message);
    const disabledCompression = compression && (!req.message.replace(/^\/memory-compress\s*/, "").trim() || resolveSettingsPort(ctx).get("nexus.memory.compression.enabled") !== true);
    // v2.17.0 T043 (DF-188): an agent turn is not one GPU job. Each inference
    // inside it takes the slot through the scheduler-bound client (main.ts),
    // so tool calls run outside the scheduler. Only an enabled
    // /memory-compress turn, which runs a model outside that client, is
    // scheduled as a whole.
    const events = compression && !disabledCompression
      ? await enqueueInference(ctx, "coding", ctx.sessions.peekModelId(req.sessionId), run) as Awaited<ReturnType<typeof ctx.sessions.sendMessage>>
      : await run();
    for (const event of events) {
      if (event.kind === "toolCallHeader") {
        ctx.telemetry?.publish({
          kind: "tool.call",
          source: "coding",
          payload: {
            role: "worker",
            sessionId: req.sessionId,
            name: event.name,
            callId: event.callId,
            ...(event.skill ? { skill: event.skill } : {}),
          },
        });
      }
    }
    return { sessionId: req.sessionId, events };
  },
  "coding.session.approvals": async (params, ctx) => {
    const req = CodingApprovalListRequest.parse(params ?? {});
    return { requests: await ctx.sessions.pendingApprovals(req.sessionId) };
  },
  "coding.session.approve": async (params, ctx) => {
    const req = CodingApprovalDecisionRequest.parse(params ?? {});
    return ctx.sessions.resolveApproval(req);
  },
  "coding.session.cancel": async (params, ctx) => {
    const req = CodingSessionCancelRequest.parse(params ?? {});
    return ctx.sessions.cancel(req.sessionId);
  },
  "coding.session.list": async (params, ctx) => {
    CodingSessionListRequest.parse(params ?? {});
    return ctx.sessions.list();
  },
  "coding.session.resume": async (params, ctx) => {
    const req = CodingSessionResumeRequest.parse(params ?? {});
    return ctx.sessions.resume(req.sessionId);
  },
  "coding.session.rename": async (params, ctx) => {
    const req = CodingSessionRenameRequest.parse(params ?? {});
    return ctx.sessions.rename(req.sessionId, req.title);
  },
  // v2.17.0 T061 (DF-94): Agents folders persist in the sidecar.
  "coding.folders.read": async (params) => {
    CodingFoldersReadRequest.parse(params ?? {});
    return codingFolderStore().read();
  },
  "coding.folders.write": async (params) => {
    const req = CodingFoldersWriteRequest.parse(params ?? {});
    return codingFolderStore().write(req.overlay, req.expectedRevision);
  },
  "coding.session.delete": async (params, ctx) => {
    const req = CodingSessionDeleteRequest.parse(params ?? {});
    return ctx.sessions.delete(req.sessionId);
  },
  "sessions.archive": async (params, ctx) => {
    const req = SessionDispositionRequest.parse(params ?? {});
    if (req.pillar === "agents") {
      const result = ctx.sessions.archive(req.id);
      return { pillar: req.pillar, id: req.id, archivedAt: result.archivedAt };
    }
    if (req.pillar === "chatbot") {
      const chat = (await explorerOps()).archiveChat({ id: req.id });
      return {
        pillar: req.pillar,
        id: req.id,
        archivedAt: new Date(chat.archivedAt ?? Date.now()).toISOString(),
      };
    }
    const session = (await studioSessionOps()).archiveSession({ id: req.id });
    return {
      pillar: req.pillar,
      id: req.id,
      archivedAt: new Date(session.archivedAt ?? Date.now()).toISOString(),
    };
  },
  "sessions.listArchived": async (params, ctx) => {
    SessionsListArchivedRequest.parse(params ?? {});
    const sessions: Array<{
      pillar: "chatbot" | "agents" | "images" | "videos";
      id: string;
      title: string;
      archivedAt: string;
      originalParent: string | null;
    }> = [];
    const errors: Array<{
      pillar: "chatbot" | "agents" | "images" | "videos";
      message: string;
    }> = [];
    try {
      for (const chat of (await explorerOps()).listArchived().chats) {
        sessions.push({
          pillar: "chatbot",
          id: chat.id,
          title: chat.title,
          archivedAt: new Date(chat.archivedAt).toISOString(),
          originalParent: chat.archivedFolderId ?? chat.folderId,
        });
      }
    } catch (error) {
      errors.push({
        pillar: "chatbot",
        message: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      for (const session of ctx.sessions.listArchived()) {
        sessions.push({
          pillar: "agents",
          id: session.id,
          title: session.title,
          archivedAt: session.archivedAt ?? session.createdAt,
          originalParent: null,
        });
      }
    } catch (error) {
      errors.push({
        pillar: "agents",
        message: error instanceof Error ? error.message : String(error),
      });
    }
    for (const [pillar, studioPillar] of [
      ["images", "image"],
      ["videos", "video"],
    ] as const) {
      try {
        for (const session of (await studioSessionOps()).listArchived({
          pillar: studioPillar,
        }).sessions) {
          sessions.push({
            pillar,
            id: session.id,
            title: session.title,
            archivedAt: new Date(session.archivedAt).toISOString(),
            originalParent: session.archivedFolderId ?? session.folderId,
          });
        }
      } catch (error) {
        errors.push({
          pillar,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { sessions, errors };
  },
  "sessions.restore": async (params, ctx) => {
    const req = SessionDispositionRequest.parse(params ?? {});
    if (req.pillar === "agents") {
      const restored = ctx.sessions.restore(req.id);
      return {
        pillar: req.pillar,
        id: req.id,
        parentFallback: restored.parentFallback,
      };
    }
    if (req.pillar === "chatbot") {
      const restored = (await explorerOps()).restoreChat({ id: req.id });
      return {
        pillar: req.pillar,
        id: req.id,
        parentFallback: restored.parentFallback,
      };
    }
    const restored = (await studioSessionOps()).restoreSession({ id: req.id });
    return {
      pillar: req.pillar,
      id: req.id,
      parentFallback: restored.parentFallback,
    };
  },
  "coding.memory.snapshot": async (params, ctx) => {
    const request = CodingMemorySnapshotRequest.parse(params ?? {});
    const scopeId = request.sessionId ? (await memoryOwnerResolver(ctx))(request.sessionId).scopeId : null;
    const result = memorySnapshot((await memoryRecordOps(ctx)).snapshotRecords(scopeId));
    if (ctx.memoryMaintenance) result.snapshot.maintenance = ctx.memoryMaintenance.snapshot();
    return result;
  },
  "coding.memory.forget.prepare": async (params, ctx) => {
    const request = CodingMemoryForgetPrepareRequest.parse(params ?? {});
    if ((await memoryOwnerResolver(ctx))(request.sessionId).scopeId !== request.ref.scopeId) throw new Error("Memory record does not belong to this session's workspace");
    return (await memoryForgetOps(ctx)).prepare(request.sessionId, request.ref);
  },
  "coding.memory.forget.decide": async (params, ctx) => {
    const request = CodingMemoryForgetDecisionRequest.parse(params ?? {});
    if (!ctx.memoryConfirmation.coordinator) return { accepted: false, state: "unavailable", existed: null };
    return ctx.memoryConfirmation.coordinator.decide(request);
  },
  "memory.maintenance.activity": async (_params, ctx) => {
    ctx.memoryMaintenance?.notifyActivity();
    return { notified: ctx.memoryMaintenance !== undefined };
  },
  "memory.maintenance.status": async (_params, ctx) => ({ status: ctx.memoryMaintenance?.snapshot() ?? null }),
  // v2.17.0 T048 (DF-245): explicit workspace code ingest. Runs only on
  // request; the index lives in its own folder, apart from memory rows.
  "memory.code.ingest": async (params, ctx) => {
    const req = (params ?? {}) as { workspacePath?: string; tier?: "standard" | "pruned" };
    const root = path.resolve(req.workspacePath ?? ctx.workspacePath ?? process.cwd());
    if (!existsSync(root)) throw new Error(`workspace not found: ${root}`);
    const tier = req.tier ?? resolveMemoryStorageTier(String(resolveSettingsPort(ctx).get("nexus.memory.storageTier") ?? ""));
    const indexDir = codeIngestIndexDir(root, tier);
    const ingest = await WorkspaceCodeIngest.open({ root, indexDir, tier, embedder: codeIngestEmbedder() });
    return { indexDir, report: await ingest.ingestWorkspace() };
  },
  "coding.trace.subscribe": async (params, ctx) => {
    const request = CodingTraceSubscribeRequest.parse(params ?? {});
    if (request.sessionId) ctx.sessions.memoryContext(request.sessionId);
    return traceSubscribe([...(ctx.panelTrace?.read(request.sessionId) ?? [])]);
  },
  "coding.sessions.list": async (params, ctx) => {
    CodingSessionListRequest.parse(params ?? {});
    return ctx.sessions.list();
  },
  // v1.1.0 Phase 11 (nexus VS Code extension surface) -- declared in the IPC
  // contract so the shell can compile against it, but not yet wired. These
  // throw NotImplementedError until Phase 11 lands the autocomplete / MCP /
  // settings backends; see METHOD_SCHEMAS (implemented: false) in protocol.ts.
  "chat.session.start": async (params, ctx) => {
    const req = ChatSessionStartRequest.parse(params ?? {});
    return ctx.chat.start(req);
  },
  "chat.session.sendMessage": async (params, ctx) => {
    const req = ChatSessionSendMessageRequest.parse(params ?? {});
    let voice: ReturnType<VoiceJobRegistry["open"]> | undefined;
    if (req.voice) {
      if (ctx.chat.peekModelId(req.sessionId) === undefined) {
        throw new IpcMethodError("chat.session.sendMessage", `unknown sessionId: ${req.sessionId}`);
      }
      try {
        voice = resolveVoiceJobs(ctx).open(req.sessionId, req.voice.jobId);
      } catch (err) {
        if (err instanceof VoiceJobError) throw new IpcMethodError("chat.session.sendMessage", err.message);
        throw err;
      }
    }
    ctx.telemetry?.publish({
      kind: "chat.turn",
      source: "chat",
      payload: { role: "app", sessionId: req.sessionId },
    });
    let events: Awaited<ReturnType<typeof ctx.chat.sendMessage>>;
    try {
      events = (await enqueueInference(
        ctx,
        "chat",
        ctx.chat.peekModelId(req.sessionId),
        // v2.17.0 T043: the scheduler's cancel (generation.scheduler.cancelActive)
        // now aborts a running chat reply; it used to be ignored.
        (scheduledSignal) => ctx.chat.sendMessage(req.sessionId, req.message, req.images, voice, {
          signal: ctx.signal ? AbortSignal.any([ctx.signal, scheduledSignal]) : scheduledSignal,
          userMessageId: req.userMessageId,
          onEvent: (frame) => ctx.notify?.("chat.session.event", frame),
        }),
      )) as Awaited<ReturnType<typeof ctx.chat.sendMessage>>;
    } catch (err) {
      // A turn rejected or cancelled before it ran must not leave its voice
      // job running for the webview to poll forever (no-op once finished).
      voice?.fail(err instanceof Error ? err.message : String(err));
      throw err;
    }
    const transcriptOwner = ctx.chat.peekTranscriptOwner(req.sessionId);
    return { sessionId: req.sessionId, events, ...(transcriptOwner ? { transcriptOwner } : {}) };
  },
  "chat.session.cancel": async (params, ctx) => {
    const req = ChatSessionCancelRequest.parse(params ?? {});
    return ctx.chat.cancel(req.sessionId, req.runId);
  },
  "memory.episodic.record": async (params, ctx) => {
    const request = EpisodicMemoryRecordRequest.parse(params ?? {});
    return (await memoryOps(ctx)).record(request);
  },
  "memory.episodic.search": async (params, ctx) => {
    const request = EpisodicMemorySearchRequest.parse(params ?? {});
    return (await memoryOps(ctx)).search(request);
  },
  "memory.retrieve": async (params, ctx) => {
    const request = MemoryRetrieveRequest.parse(params ?? {});
    const ops = await memoryOps(ctx);
    if (!ops.retrieve) throw new Error("The live persistent memory retrieval port is unavailable.");
    return ops.retrieve(request);
  },
  "coding.chat.autocomplete": async () => {
    throw new NotImplementedError("coding.chat.autocomplete");
  },
  "mcp.list": async (params, ctx) => {
    McpListRequest.parse(params ?? {});
    return buildMcpHandlers(mcpHarnessFor(ctx)).list();
  },
  "mcp.invoke": async (params, ctx) => {
    const req = McpInvokeRequest.parse(params ?? {});
    return buildMcpHandlers(mcpHarnessFor(ctx)).invoke(req);
  },
  "mcp.registry.list": async (_params, ctx) => {
    McpRegistryListRequest.parse(_params ?? {});
    const workspacePath =
      ctx.workspacePath ?? process.env.NEXUS_WORKSPACE ?? process.cwd();
    return listMcpRegistrySettings({ workspacePath });
  },
  "mcp.registry.setToolDenied": async (params, ctx) => {
    const req = McpRegistrySetToolDeniedRequest.parse(params ?? {});
    const workspacePath =
      ctx.workspacePath ?? process.env.NEXUS_WORKSPACE ?? process.cwd();
    const result = setMcpRegistryToolDenied({
      workspacePath,
      serverName: req.serverName,
      toolName: req.toolName,
      denied: req.denied,
    });
    return {
      ok: result.ok,
      reason: result.reason,
      servers: result.list.servers,
    };
  },
  "ask.inbox.list": async (params, ctx) => {
    const req = AskInboxListRequest.parse(params ?? {});
    const asks = await requireAskInbox(ctx).list(req.state);
    return { asks: asks.map(parkedAskDto) };
  },
  "ask.inbox.approve": async (params, ctx) => {
    const req = AskInboxIdRequest.parse(params ?? {});
    return requireAskInbox(ctx).approve(req.id);
  },
  "ask.inbox.deny": async (params, ctx) => {
    const req = AskInboxIdRequest.parse(params ?? {});
    return requireAskInbox(ctx).deny(req.id);
  },
  "ask.inbox.pendingCount": async (params, ctx) => {
    AskInboxPendingCountRequest.parse(params ?? {});
    return { pending: await requireAskInbox(ctx).pendingCount() };
  },
  "ask.scheduler.list": async (params, ctx) => {
    AskSchedulerListRequest.parse(params ?? {});
    return { schedules: requireScheduler(ctx).list() };
  },
  "ask.scheduler.setEnabled": async (params, ctx) => {
    const req = AskSchedulerSetEnabledRequest.parse(params ?? {});
    const schedule = await requireScheduler(ctx).setEnabled(
      req.id,
      req.enabled,
    );
    return { ok: Boolean(schedule), schedule };
  },
  "settings.get": async (params, ctx) => {
    const request = SettingsGetRequest.parse(params ?? {});
    return buildSettingsGetHandler(resolveSettingsPort(ctx))(request);
  },
  "settings.set": async (params, ctx) => {
    const request = SettingsSetRequest.parse(params ?? {});
    const value = parseSettingValue(request.key, request.value);
    return buildSettingsSetHandler(resolveSettingsPort(ctx))({ ...request, value });
  },
  // v1.5.0 Phase 5 (item 25) -- credential management over the OS-keychain
  // vault. These route to `ctx.credentials` ONLY; no config file is touched.
  "credentials.status": async (params, ctx) => {
    CredentialsStatusRequest.parse(params ?? {});
    return { available: await ctx.credentials.isAvailable() };
  },
  "credentials.list": async (params, ctx) => {
    const req = CredentialsListRequest.parse(params ?? {});
    return { keys: await ctx.credentials.list(req.integration) };
  },
  "credentials.set": async (params, ctx) => {
    const req = CredentialsSetRequest.parse(params ?? {});
    await ctx.credentials.set(req.integration, req.key, req.value);
    return { ok: true as const };
  },
  "credentials.delete": async (params, ctx) => {
    const req = CredentialsDeleteRequest.parse(params ?? {});
    return { removed: await ctx.credentials.delete(req.integration, req.key) };
  },
  "image.generate": async () => {
    throw new NotImplementedError("image.generate");
  },
  "video.generate": async () => {
    throw new NotImplementedError("video.generate");
  },
  "skills.sync": async (params): Promise<SkillsSyncResponseT> => {
    const req = SkillsSyncRequest.parse(params ?? {});
    const result = await new NexusHubSyncer({}).sync({
      tag: req.tag,
      apply: true,
    });
    return {
      tag: result.tag,
      applied: result.applied,
      alreadyUpToDate: result.alreadyUpToDate,
      blocked: !result.applied && !result.alreadyUpToDate,
      quarantinedCount: result.quarantined.length,
      summary: summarizeSyncResult(result),
    };
  },
  "skills.status": async (): Promise<SkillsStatusResponseT> => {
    const root = catalogRoot();
    const manifest = readHubVersionManifest(root);
    const skillsDir = hubLayoutDir(root, "skills", resolveHubLayout(root));
    return {
      installedVersion: manifest?.version ?? null,
      catalogPresent: existsSync(skillsDir),
      sourceRepo: manifest?.source_repo ?? DEFAULT_HUB_SOURCE_REPO,
    };
  },
  // v2.2.0 Phase 3 (3.2): the real listing. `ipcSkillsClient.list()` returned a
  // hardcoded [] (NHC.P6.B), so the page showed (0) in every section no matter
  // what was on disk.
  "skills.list": async () => {
    const root = catalogRoot();
    const manifest = readHubVersionManifest(root);
    const listing = await readHubCatalog({
      catalogDir: root,
      tag: manifest?.version ?? null,
    });
    return { skills: listing.rows, error: listing.error };
  },
  "skills.autoSync.get": async (params, ctx) => {
    SkillsAutoSyncGetRequest.parse(params ?? {});
    const stored = await resolveSettings(ctx).get(
      NEXUS_HUB_AUTO_SYNC_SETTING_KEY,
    );
    // v2.2.4 Phase 6: missing key defaults ON. An explicit false stays off.
    return { enabled: stored !== false };
  },
  "skills.autoSync.set": async (params, ctx) => {
    const req = SkillsAutoSyncSetRequest.parse(params ?? {});
    await resolveSettings(ctx).set(
      NEXUS_HUB_AUTO_SYNC_SETTING_KEY,
      req.enabled,
    );
    // The scheduler follows the toggle now, not at the next restart.
    await ctx.applyHubAutoSync?.();
    return { enabled: req.enabled };
  },
  // v2.2.0 Phase 3 (3.3): hub command discovery for the Agentic composer. The
  // desktop app previously had NO harness discovery at all -- only the VS Code
  // extension constructed the loader.
  "commands.list": async (_params, ctx) => {
    const root = catalogRoot();
    let commandsDir: string | null = null;
    try {
      commandsDir = hubLayoutDir(root, "commands", resolveHubLayout(root));
    } catch {
      commandsDir = null;
    }
    const present = commandsDir !== null && existsSync(commandsDir);
    const hubCommands = present ? await readHubCommands(root) : [];
    // v2.16.2 D1: bundled built-in skills are offered too; a Hub command of
    // the same name shadows them, matching the run-time precedence.
    const bundled = await readBundledCommandRows(hubCommands.map((c) => c.name));
    // v2.17.0 T049 (DF-197): user skills join the composer list, and the
    // preference is re-read on each call so a settings change shows at once.
    return {
      commands: [...hubCommands, ...bundled, ...listUserSkillCommands()],
      catalogPresent: present,
      preferUpstream: resolveSettingsPort(ctx).get("nexus.skills.preferUpstream") === true,
    };
  },
  // v2.2.0 Phase 5 (5.1): persistent chat explorer. Every op resolves the
  // store lazily, so a session that never opens the chat tab never creates a
  // database file.
  "chat.explorer.tree": async () => (await explorerOps()).tree(),
  "chat.explorer.createFolder": async (params) =>
    (await explorerOps()).createFolder(
      ChatExplorerCreateFolderRequest.parse(params ?? {}),
    ),
  "chat.explorer.setFolderColor": async (params) =>
    (await explorerOps()).setFolderColor(
      ChatExplorerSetFolderColorRequest.parse(params ?? {}),
    ),
  "chat.explorer.renameFolder": async (params) =>
    (await explorerOps()).renameFolder(
      ChatExplorerRenameFolderRequest.parse(params ?? {}),
    ),
  "chat.explorer.moveFolder": async (params) =>
    (await explorerOps()).moveFolder(
      ChatExplorerMoveFolderRequest.parse(params ?? {}),
    ),
  "chat.explorer.deleteFolder": async (params) =>
    (await explorerOps()).deleteFolder(
      ChatExplorerIdRequest.parse(params ?? {}),
    ),
  "chat.explorer.createChat": async (params) =>
    (await explorerOps()).createChat(
      ChatExplorerCreateChatRequest.parse(params ?? {}),
    ),
  "chat.explorer.renameChat": async (params) =>
    (await explorerOps()).renameChat(
      ChatExplorerRenameChatRequest.parse(params ?? {}),
    ),
  "chat.explorer.moveChat": async (params) =>
    (await explorerOps()).moveChat(
      ChatExplorerMoveChatRequest.parse(params ?? {}),
    ),
  "chat.explorer.deleteChat": async (params) =>
    (await explorerOps()).deleteChat(ChatExplorerIdRequest.parse(params ?? {})),
  "chat.explorer.setPersona": async (params) =>
    (await explorerOps()).setPersona(
      ChatExplorerSetPersonaRequest.parse(params ?? {}),
    ),
  "chat.explorer.appendMessage": async (params) =>
    (await explorerOps()).appendMessage(
      ChatExplorerAppendMessageRequest.parse(params ?? {}),
    ),
  "chat.transcript.read": async params => {
    const request = TranscriptReadRequest.parse(params ?? {});
    return (await explorerOps()).readTranscript(request.chatId);
  },
  "chat.transcript.append": async params => {
    const request = TranscriptWriteRequest.parse(params ?? {});
    return (await explorerOps()).appendTranscript(request.owner, request.messages);
  },
  "chat.transcript.replace": async (params, ctx) => {
    const request = TranscriptWriteRequest.parse(params ?? {});
    const result = (await explorerOps()).replaceTranscript(request.owner, request.messages);
    if (result.state === "committed") ctx.chat.acceptTranscript(result.transcript);
    return result;
  },
  "chat.transcript.undo": async (params, ctx) => {
    const request = TranscriptUndoRequest.parse(params ?? {});
    const result = (await explorerOps()).undoTranscript(request.owner, request.snapshotId);
    if (result.state === "committed") ctx.chat.acceptTranscript(result.transcript);
    return result;
  },
  "chat.explorer.listMessages": async (params) =>
    (await explorerOps()).listMessages(
      ChatExplorerListMessagesRequest.parse(params ?? {}),
    ),
  "chat.explorer.search": async (params) =>
    (await explorerOps()).search(ChatExplorerSearchRequest.parse(params ?? {})),
  "chat.explorer.forkChat": async (params) => {
    const req = ChatExplorerForkRequest.parse(params ?? {});
    return (await explorerOps()).forkChat(req);
  },
  "chat.explorer.setActiveLeaf": async (params) => {
    const req = ChatExplorerSetActiveLeafRequest.parse(params ?? {});
    (await explorerOps()).setActiveLeaf(req);
    return { ok: true as const };
  },
  "chat.compact": async (params) => {
    const req = ChatCompactRequest.parse(params ?? {});
    const result = compactThread({
      messages: req.messages,
      baseline: req.messages,
      streaming: req.streaming,
      lease: sharedCompactionLease,
      actor: req.actor,
      summarise: () => req.summary,
    });
    return result.ok
      ? { ok: true, messages: result.messages }
      : { ok: false, reason: result.reason, messages: result.messages };
  },
  "chat.compact.undo": async (params) => {
    const req = ChatCompactUndoRequest.parse(params ?? {});
    return { ok: true, messages: undoCompaction(req.current, req.snapshot) };
  },
  // v2.2.0 Phase 5 (5.3): name a chat from its first message.
  // v2.2.9 Phase 1.5 (T005): the generated title now PERSISTS through the
  // explorer rename (machine path, never byUser), so the rail survives a
  // reload instead of relying on the caller's setActiveChat. A title the user
  // pinned (userRenamed) is never overwritten.
  "chat.generateTitle": async (params, ctx) => {
    const req = ChatGenerateTitleRequest.parse(params ?? {});
    // v2.17.0 T057: a model title is an inference, so it takes the GPU slot
    // like every chat turn; without a model id the local fallback needs none.
    const result = req.modelId
      ? ((await enqueueInference(ctx, "chat", req.modelId, (signal) =>
          generateChatTitle(req, { chat: ctx.chat, signal }),
        )) as Awaited<ReturnType<typeof generateChatTitle>>)
      : await generateChatTitle(req, ctx);
    try {
      const ops = await explorerOps();
      const chat = ops.getChat({ id: req.chatId });
      if (chat && chat.userRenamed !== true && chat.title !== result.title) {
        ops.renameChat({ id: req.chatId, title: result.title });
      }
    } catch {
      // Titling is a convenience; a persistence failure must not fail the RPC.
    }
    return result;
  },
  // v2.2.6 Phase 1: named Image/Video studio sessions.
  "studio.session.tree": async (params) =>
    (await studioSessionOps()).tree(
      StudioSessionTreeRequest.parse(params ?? {}),
    ),
  "studio.session.createFolder": async (params) =>
    (await studioSessionOps()).createFolder(
      StudioSessionCreateFolderRequest.parse(params ?? {}),
    ),
  "studio.session.renameFolder": async (params) =>
    (await studioSessionOps()).renameFolder(
      StudioSessionRenameFolderRequest.parse(params ?? {}),
    ),
  "studio.session.moveFolder": async (params) =>
    (await studioSessionOps()).moveFolder(
      StudioSessionMoveFolderRequest.parse(params ?? {}),
    ),
  "studio.session.deleteFolder": async (params) =>
    (await studioSessionOps()).deleteFolder(
      StudioSessionIdRequest.parse(params ?? {}),
    ),
  "studio.session.createSession": async (params) =>
    (await studioSessionOps()).createSession(
      StudioSessionCreateSessionRequest.parse(params ?? {}),
    ),
  "studio.session.renameSession": async (params) =>
    (await studioSessionOps()).renameSession(
      StudioSessionRenameSessionRequest.parse(params ?? {}),
    ),
  "studio.session.moveSession": async (params) =>
    (await studioSessionOps()).moveSession(
      StudioSessionMoveSessionRequest.parse(params ?? {}),
    ),
  "studio.session.deleteSession": async (params) => {
    const input = StudioSessionIdRequest.parse(params ?? {});
    const result = (await studioSessionOps()).deleteSession(input);
    _imageEditOps?.revokeSession(input.id);
    return result;
  },
  "studio.session.appendTurn": async (params) =>
    (await studioSessionOps()).appendTurn(
      StudioSessionAppendTurnRequest.parse(params ?? {}),
    ),
  "studio.session.listTurns": async (params) =>
    (await studioSessionOps()).listTurns(
      StudioSessionListTurnsRequest.parse(params ?? {}),
    ),
  "studio.image.media": async (params, ctx) =>
    (await imageEditOps(ctx)).media(StudioImageMediaRequest.parse(params ?? {})),
  "studio.image.edit.open": async (params, ctx) =>
    (await imageEditOps(ctx)).open(StudioImageEditOpenRequest.parse(params ?? {})),
  "studio.image.edit.commit": async (params, ctx) => {
    const input = StudioImageEditCommitRequest.parse(params ?? {});
    return (await imageEditOps(ctx)).commit({
      grantId: input.grantId,
      action: input.action,
      expectedRevision: input.expectedRevision,
    });
  },
  "studio.image.edit.revision": async (params, ctx) =>
    (await imageEditOps(ctx)).revision(StudioImageEditRevisionRequest.parse(params ?? {})),
  "studio.image.edit.close": async (params, ctx) =>
    (await imageEditOps(ctx)).close(StudioImageEditCloseRequest.parse(params ?? {})),
  "studio.image.edit.checkpoints": async (params, ctx) =>
    (await imageEditOps(ctx)).checkpoints(StudioImageEditCheckpointsRequest.parse(params ?? {})),
  "studio.image.edit.restore": async (params, ctx) =>
    (await imageEditOps(ctx)).restore(StudioImageEditRestoreRequest.parse(params ?? {})),
  // v2.13.0 Phase 6: the running renderer claims and answers render requests.
  "studio.image.render.claim": async (params) => {
    StudioImageRenderClaimRequest.parse(params ?? {});
    return { request: imageRenderBridge.claim() };
  },
  "studio.image.render.complete": async (params) =>
    imageRenderBridge.complete(StudioImageRenderCompleteRequest.parse(params ?? {})),
  // v2.2.0 Phase 8 (DF-16): local data export / import.
  //
  // These load the runtime lazily. transferRuntime reaches into the storage
  // paths module at call time, and a static import would pull that graph into
  // every handler test that only wanted an unrelated method.
  "data.categories": async () => {
    const { CATEGORIES } = await import("./data/transferRuntime.js");
    return {
      categories: CATEGORIES.map((c) => ({
        id: c.id,
        label: c.label,
        description: c.description,
        ...(c.sensitive ? { sensitive: true } : {}),
      })),
    };
  },
  "data.export": async (params) => {
    const req = DataExportRequest.parse(params ?? {});
    const { exportData } = await import("./data/transferRuntime.js");
    const result = await exportData({
      categories: req.categories,
      outPath: req.outPath,
      includeCredentials: req.includeCredentials === true,
    });
    return { path: result.path, bytes: result.bytes, empty: result.empty };
  },
  "data.import": async (params) => {
    const req = DataImportRequest.parse(params ?? {});
    const { importData } = await import("./data/transferRuntime.js");
    const result = await importData({
      archivePath: req.archivePath,
      dryRun: req.dryRun === true,
      ...(req.categories ? { categories: req.categories } : {}),
      includeCredentials: req.includeCredentials === true,
    });
    return {
      applied: result.applied,
      skipped: result.skipped,
      dryRun: result.dryRun,
      backupPath: result.backupPath,
      restartRequired: result.restartRequired,
      attemptId: result.attemptId,
    };
  },
  "data.restoreStatus": async (params) => {
    DataRestoreStatusRequest.parse(params ?? {});
    const { restoreStatus } = await import("./data/transferRuntime.js");
    return DataRestoreStatusResponse.parse(await restoreStatus());
  },
  "skills.upstreamLatest": async (): Promise<SkillsUpstreamLatestResponseT> => {
    try {
      const latestTag = await defaultDependencies().resolveLatestTag();
      return { latestTag };
    } catch {
      // Offline / rate-limited: report "unknown" rather than throwing.
      return { latestTag: null };
    }
  },
  "skills.optimize.preview": async (
    params,
    ctx,
  ): Promise<SkillsOptimizePreviewResponseT> => {
    const req = SkillsOptimizePreviewRequest.parse(params ?? {});
    const res = await ctx.skillOptimizer.preview(req);
    return {
      token: res.token,
      proposals: res.proposals.map((p) => ({ ...p })),
    };
  },
  "skills.optimize.apply": async (
    params,
    ctx,
  ): Promise<SkillsOptimizeApplyResponseT> => {
    const req = SkillsOptimizeApplyRequest.parse(params ?? {});
    return ctx.skillOptimizer.apply(req);
  },
  // v2.2.0 Phase 2 (2.4): real GPU telemetry. The renderer polls this at the
  // cadence the mock stream used to tick at.
  "gpu.sample": async () => sampleGpu(),
  "telemetry.subscribe": async () => {
    throw new NotImplementedError("telemetry.subscribe");
  },
  "diffusion.health": async (params, ctx) => {
    DiffusionEmptyRequest.parse(params ?? {});
    return ctx.diffusion.call("health", {});
  },
  "diffusion.version": async (params, ctx) => {
    DiffusionEmptyRequest.parse(params ?? {});
    return ctx.diffusion.call("version", {});
  },
  "diffusion.runtime.status": async (params, ctx) => {
    DiffusionEmptyRequest.parse(params ?? {});
    return ctx.mediaRuntime?.status() ?? unavailableMediaRepairState();
  },
  "diffusion.runtime.repair": async (params, ctx) => {
    DiffusionEmptyRequest.parse(params ?? {});
    return ctx.mediaRuntime?.startRepair() ?? unavailableMediaRepairState();
  },
  "diffusion.runtime.cancelRepair": async (params, ctx) => {
    DiffusionEmptyRequest.parse(params ?? {});
    return ctx.mediaRuntime?.cancelRepair() ?? unavailableMediaRepairState();
  },
  "diffusion.runtime.openLogLocation": async (params, ctx) => {
    DiffusionEmptyRequest.parse(params ?? {});
    return ctx.mediaRuntime?.openLogLocation() ?? { opened: false };
  },
  "diffusion.txt2img": async (params, ctx) => {
    const req = DiffusionTxt2ImgRequest.parse(params ?? {});
    return enqueueInteractive(
      ctx,
      "image",
      "txt2img",
      req as Record<string, unknown>,
    );
  },
  "diffusion.img2img": async (params, ctx) => {
    const req = DiffusionImg2ImgRequest.parse(params ?? {});
    return enqueueInteractive(
      ctx,
      "image",
      "img2img",
      req as Record<string, unknown>,
    );
  },
  "diffusion.inpaint": async (params, ctx) => {
    const req = DiffusionInpaintRequest.parse(params ?? {});
    return enqueueInteractive(
      ctx,
      "image",
      "inpaint",
      req as Record<string, unknown>,
    );
  },
  "diffusion.outpaint": async (params, ctx) => {
    const req = DiffusionOutpaintRequest.parse(params ?? {});
    return enqueueInteractive(
      ctx,
      "image",
      "outpaint",
      req as Record<string, unknown>,
    );
  },
  "diffusion.segment": async (params, ctx) => {
    const req = DiffusionSegmentRequest.parse(params ?? {});
    const run = async () => ctx.diffusion.call("segment", req);
    const studio = ctx.studio;
    if (studio) {
      const queued = await studio.scheduler.enqueue({
        moduleId: "image",
        jobType: "segment",
        estimatedVramGB: 2,
        priority: "foreground",
        run,
      });
      return queued.completion;
    }
    return run();
  },
  "diffusion.job.drainEvents": async (params, ctx) => {
    const req = DiffusionDrainEventsRequest.parse(params ?? {});
    // v2.17.0 T076: read through the shared log with this drain's own cursor,
    // so a native stream on the same job sees the same events.
    const studio = resolveStudio(ctx);
    pullJobEvents(ctx, studio, req.jobId);
    return { events: studio.events.takeLegacy(req.jobId) };
  },
  // v2.17.0 T076 (DF-168 / DF-180 / DF-185): deliver a media job's events over
  // the native channel as `media.job.event` frames, in order, starting after
  // `afterSeq`. The request ends on the terminal frame, on unsubscribe or
  // cancelRequest, or after the stream window; the renderer re-subscribes
  // from the last sequence it applied, so nothing is dropped or repeated.
  "diffusion.job.stream": async (params, ctx) => {
    const req = DiffusionJobStreamRequest.parse(params ?? {});
    const studio = resolveStudio(ctx);
    const stop = new AbortController();
    const onAbort = (): void => stop.abort();
    ctx.signal?.addEventListener("abort", onAbort, { once: true });
    mediaStreamSubscriptions.get(req.subscriptionId)?.abort();
    mediaStreamSubscriptions.set(req.subscriptionId, stop);
    const deadline = Date.now() + MEDIA_STREAM_WINDOW_MS;
    let cursor = req.afterSeq;
    try {
      for (;;) {
        pullJobEvents(ctx, studio, req.jobId);
        for (const frame of studio.events.after(req.jobId, cursor)) {
          if (stop.signal.aborted) break;
          ctx.notify?.("media.job.event", { jobId: req.jobId, seq: frame.seq, event: frame.event });
          cursor = frame.seq;
        }
        if (stop.signal.aborted) {
          return { jobId: req.jobId, lastSeq: cursor, terminal: false, reason: "unsubscribed" as const };
        }
        if (studio.events.isTerminal(req.jobId) && cursor >= studio.events.lastSeq(req.jobId)) {
          return { jobId: req.jobId, lastSeq: cursor, terminal: true, reason: "terminal" as const };
        }
        if (!studio.events.has(req.jobId) && !studio.queue.get(req.jobId)) {
          throw new Error(`unknown-media-job: ${req.jobId} is not a queued, running or recent media job`);
        }
        if (Date.now() >= deadline) {
          return { jobId: req.jobId, lastSeq: cursor, terminal: false, reason: "window" as const };
        }
        await studio.events.wait(req.jobId, MEDIA_STREAM_POLL_MS, stop.signal);
      }
    } finally {
      ctx.signal?.removeEventListener("abort", onAbort);
      if (mediaStreamSubscriptions.get(req.subscriptionId) === stop) {
        mediaStreamSubscriptions.delete(req.subscriptionId);
      }
    }
  },
  "diffusion.job.unsubscribe": async (params) => {
    const req = DiffusionJobUnsubscribeRequest.parse(params ?? {});
    const subscription = mediaStreamSubscriptions.get(req.subscriptionId);
    subscription?.abort();
    return { ok: true as const, active: subscription !== undefined };
  },
  "diffusion.workflow.extract": async (params, ctx) => {
    const req = DiffusionWorkflowExtractRequest.parse(params ?? {});
    let workflow = extractWorkflowFromBase64Png(req.pngBase64);
    if (!workflow) {
      const hit = resolveStudio(ctx).index.getByBytes(
        Buffer.from(req.pngBase64, "base64"),
      );
      workflow = hit?.workflow
        ? (hit.workflow as NonNullable<typeof workflow>)
        : null;
    }
    return { workflow };
  },
  "diffusion.video.text2video": async (params, ctx) => {
    const req = DiffusionVideoText2VideoRequest.parse(params ?? {});
    return enqueueInteractive(
      ctx,
      "video",
      "text2video",
      req as Record<string, unknown>,
    );
  },
  "diffusion.video.image2video": async (params, ctx) => {
    const req = DiffusionVideoImage2VideoRequest.parse(params ?? {});
    return enqueueInteractive(
      ctx,
      "video",
      "image2video",
      req as Record<string, unknown>,
    );
  },
  "diffusion.video.audio2video": async (params, ctx) => {
    const req = DiffusionVideoAudio2VideoRequest.parse(params ?? {});
    return enqueueInteractive(
      ctx,
      "video",
      "audio2video",
      req as Record<string, unknown>,
    );
  },
  "diffusion.video.workflow.extract": async (params, ctx) => {
    const req = DiffusionVideoWorkflowExtractRequest.parse(params ?? {});
    let workflow: VideoWorkflowMetadata | null = null;
    try {
      workflow = await extractVideoWorkflow(req.mp4Path, ctx.ffmpeg);
    } catch {
      // A durable index entry remains authoritative when ffprobe is unavailable.
    }
    if (!workflow) {
      try {
        const hash = await contentHashFile(req.mp4Path);
        const hit = resolveStudio(ctx).index.listOutputsByHash(hash)[0];
        workflow = hit?.workflow
          ? (hit.workflow as NonNullable<typeof workflow>)
          : null;
      } catch {
        workflow = null;
      }
    }
    return { workflow };
  },
  // v2.17.0 T077 (DF-184, MT-24): why a clip cannot play, in words the page
  // can show. Only the readability checks run; nothing is written.
  "video.asset.inspect": async (params) => {
    const req = VideoAssetInspectRequest.parse(params ?? {});
    try {
      const owned = await resolveOwnedVideo(req.mp4Path);
      return { state: "ok" as const, message: "", bytes: owned.bytes };
    } catch (error) {
      if (!(error instanceof VideoAssetError)) throw error;
      const state = error.code;
      if (
        state !== "video-asset-missing" &&
        state !== "video-asset-outside-scope" &&
        state !== "video-asset-empty" &&
        state !== "video-asset-invalid"
      ) {
        throw error;
      }
      return { state, message: error.message.slice(state.length + 2) };
    }
  },
  // v2.17.0 T077 (NI-8): exact copy to the destination chosen in Save As.
  "video.asset.saveAs": async (params) => {
    const req = VideoAssetSaveAsRequest.parse(params ?? {});
    return saveVideoAs(req.mp4Path, req.destinationPath);
  },
  // v2.17.0 T077 (NI-8): the clip's final decoded frame as PNG bytes.
  "video.asset.lastFrame": async (params, ctx) => {
    const req = VideoAssetLastFrameRequest.parse(params ?? {});
    return extractLastFrame(req.mp4Path, ctx.ffmpeg);
  },
  "video.output.resolve": async (params, ctx) => {
    const req = VideoOutputResolveRequest.parse(params ?? {});
    return resolveVideoOutput(req.mp4Path, resolveStudio(ctx).index);
  },
  "generation.queue.list": async (params, ctx) => {
    const req = GenerationQueueListRequest.parse(params ?? {});
    const jobs = resolveStudio(ctx).queue.list(req.states);
    return {
      jobs: jobs.map((job) => ({
        ...jobDto(job),
        parameters: listedParameters(job.parameters) as Record<string, unknown>,
      })),
    };
  },
  "generation.queue.enqueue": async (params, ctx) => {
    const req = GenerationQueueEnqueueRequest.parse(params ?? {});
    if (req.jobType === SPLAT_GENERATE_JOB_TYPE) {
      const parsed = prepareSplatGenerate(req.parameters, probeSplatHost());
      if (!parsed.ok && (parsed.code === "malformed" || parsed.code === "remote-url")) {
        throw new Error(`${parsed.code}: ${parsed.message}`);
      }
    }
    const studio = resolveStudio(ctx);
    const id = req.id ?? `gen-${Date.now().toString(36)}`;
    const jobs = req.batchSpec
      ? studio.queue.enqueueBatch({
          id,
          pillar: req.pillar,
          jobType: req.jobType,
          parameters: req.parameters,
          priority: req.priority ?? "batch",
          threadId: req.threadId,
          batchSpec: req.batchSpec,
        })
      : [
          studio.queue.enqueue({
            id,
            pillar: req.pillar,
            jobType: req.jobType,
            parameters: req.parameters,
            priority: req.priority ?? "interactive",
            threadId: req.threadId,
            parentId: req.parentId,
          }),
        ];
    void pumpStudio(ctx);
    return { jobs: jobs.map(jobDto) };
  },
  "generation.queue.cancel": async (params, ctx) => {
    const req = GenerationQueueCancelRequest.parse(params ?? {});
    const studio = resolveStudio(ctx);
    if (studio.queue.getEnhancementRun(req.id)) {
      const bundle = resolveVideoEnhancement(ctx);
      await bundle.initialize();
      await bundle.runtime.cancel(req.id);
      const enhancementJob = studio.queue.get(req.id);
      if (enhancementJob?.state === "failed" && enhancementJob.error === "cancelled") {
        studio.events.cancel(req.id);
      }
      return { job: enhancementJob ? jobDto(enhancementJob) : null };
    }
    const job = studio.queue.cancel(req.id);
    studio.activeHandles.get(req.id)?.cancel();
    // v2.17.0 T076: the stream and the drain both see a terminal `cancelled`
    // frame; the log ignores it if the job had already ended.
    if (job?.state === "failed" && job.error === "cancelled") studio.events.cancel(req.id);
    return { job: job ? jobDto(job) : null };
  },
  "generation.queue.reorder": async (params, ctx) => {
    const req = GenerationQueueReorderRequest.parse(params ?? {});
    resolveStudio(ctx).queue.reorder(req.ids);
    return { ok: true as const };
  },
  "generation.queue.pendingCount": async (params, ctx) => {
    GenerationQueuePendingCountRequest.parse(params ?? {});
    return { count: resolveStudio(ctx).queue.pendingCount() };
  },
  "video.enhancement.capability": async (params, ctx) => {
    VideoEnhancementCapabilityRequest.parse(params ?? {});
    const bundle = resolveVideoEnhancement(ctx);
    publishPendingEnhancementCompletions(resolveStudio(ctx), bundle);
    return { capability: await bundle.probe() };
  },
  "video.enhancement.enqueue": async (params, ctx) => {
    const req = VideoEnhancementEnqueueRequest.parse(params ?? {});
    const bundle = resolveVideoEnhancement(ctx);
    const capability = await bundle.probe();
    if (capability.status !== "ready") {
      return {
        ok: false as const,
        error: capabilityIssue(capability.status, capability.diagnostic),
      };
    }
    const result = await bundle.runtime.enqueue(req);
    if (!result.ok) return result;
    void pumpStudio(ctx);
    return {
      ok: true as const,
      created: result.created,
      job: enhancementJobDto(result.job),
    };
  },
  "video.enhancement.list": async (params, ctx) => {
    const req = VideoEnhancementListRequest.parse(params ?? {});
    const bundle = resolveVideoEnhancement(ctx);
    await bundle.initialize();
    publishPendingEnhancementCompletions(resolveStudio(ctx), bundle);
    const jobs = await bundle.persistence.listEnhancementsForParent(
      req.parentJobId,
    );
    return { jobs: jobs.map(enhancementJobDto) };
  },
  "video.enhancement.cancel": async (params, ctx) => {
    const req = VideoEnhancementCancelRequest.parse(params ?? {});
    const bundle = resolveVideoEnhancement(ctx);
    await bundle.initialize();
    await bundle.runtime.cancel(req.childJobId);
    const job = await bundle.persistence.getEnhancement(req.childJobId);
    return { job: job ? enhancementJobDto(job) : null };
  },
  "video.video2xPath.get": async (_params, ctx) => {
    VideoVideo2xPathGetRequest.parse(_params ?? {});
    const stored = await resolveSettings(ctx).get(VIDEO2X_SETTING_KEY);
    return video2xPathSnapshot(typeof stored === "string" ? stored : undefined, process.env);
  },
  "video.video2xPath.set": async (params, ctx) => {
    const req = VideoVideo2xPathSetRequest.parse(params ?? {});
    const trimmed = req.path.trim();
    if (trimmed && !isAbsoluteConfiguredPath(trimmed, ctx.platform)) {
      throw new Error(
        "The Video2X path must be empty or an absolute local file path.",
      );
    }
    const settings = resolveSettings(ctx);
    if (trimmed) await settings.set(VIDEO2X_SETTING_KEY, trimmed);
    else await settings.delete(VIDEO2X_SETTING_KEY);
    const stored = await settings.get(VIDEO2X_SETTING_KEY);
    return video2xPathSnapshot(typeof stored === "string" ? stored : undefined, process.env);
  },
  // v2.4.8 follow-up: clear the GPU so a studio page can load its model now.
  // The running scheduler job is cancelled (a studio job in the queue with its
  // handle aborted; a chat or agent turn through the scheduler), the Python
  // runtime is restarted because it has no per-job cancel (it respawns lazily
  // on the next call), and Ollama's resident models are evicted.
  "generation.scheduler.cancelActive": async (params, ctx) => {
    GenerationSchedulerSnapshotRequest.parse(params ?? {});
    const studio = resolveStudio(ctx);
    const active = studio.scheduler.snapshot().active;
    if (active) {
      if (active.moduleId === "image" || active.moduleId === "video") {
        studio.queue.cancel(active.id);
        studio.activeHandles.get(active.id)?.cancel();
        studio.events.cancel(active.id);
        await ctx.diffusion.shutdown();
      } else {
        studio.scheduler.cancelActive();
      }
      process.stderr.write(
        `[nexus-sidecar] cancelled active gpu job ${active.id} (${active.moduleId}) on request\n`,
      );
    }
    const evicted = await evictOllamaModels(ollamaBaseUrl());
    if (evicted.length > 0) {
      process.stderr.write(`[nexus-sidecar] evicted ollama models on request: ${evicted.join(", ")}\n`);
    }
    return {
      cancelled: active ? { id: active.id, moduleId: active.moduleId } : null,
    };
  },
  "generation.scheduler.snapshot": async (params, ctx) => {
    GenerationSchedulerSnapshotRequest.parse(params ?? {});
    return resolveStudio(ctx).scheduler.snapshot();
  },
  "tuning.status": async (params, ctx) => {
    const req = TuningHardwareRequest.parse(params ?? {});
    return resolveTuning(ctx).status(req);
  },
  "tuning.provision": async (params, ctx) => {
    const req = TuningHardwareRequest.parse(params ?? {});
    return resolveTuning(ctx).provision(req);
  },
  "tuning.preflight": async (params, ctx) => {
    TuningEmptyRequest.parse(params ?? {});
    return resolveTuning(ctx).preflight();
  },
  "tuning.dataset.build": async (params, ctx) => {
    const req = TuningDatasetBuildRequest.parse(params ?? {});
    return resolveTuning(ctx).buildDataset(req);
  },
  "tuning.job.start": async (params, ctx) => {
    const req = TuningJobStartRequest.parse(params ?? {});
    const job = await resolveTuning(ctx).startJob(req);
    return { job };
  },
  "tuning.job.list": async (params, ctx) => {
    const req = TuningJobListRequest.parse(params ?? {});
    return { jobs: resolveTuning(ctx).listJobs(req.states) };
  },
  "tuning.job.cancel": async (params, ctx) => {
    const req = TuningJobCancelRequest.parse(params ?? {});
    const job = resolveTuning(ctx).cancelJob(req.id);
    return { job: job ?? null };
  },
  "tuning.models.list": async (params, ctx) => {
    const req = TuningModelsListRequest.parse(params ?? {});
    const models = await resolveTuning(ctx).listBaseModels(req.hostVramGB);
    return { models };
  },
  "audit.list": async (params, ctx) => {
    const req = AuditListRequest.parse(params ?? {});
    return { events: resolveAudit(ctx).list(req) };
  },
  "audit.status": async (params, ctx) => {
    AuditStatusRequest.parse(params ?? {});
    const log = resolveAudit(ctx);
    const vaultAvailable = ctx.credentials
      ? await ctx.credentials.isAvailable()
      : false;
    return {
      eventCount: log.eventCount(),
      droppedCount: log.droppedCount(),
      vaultAvailable,
    };
  },
  "media.sampleVideoFrames": async (params, ctx) => {
    const req = MediaSampleVideoFramesRequest.parse(params ?? {});
    const result = await videoEvidence(req.dataUrl, ctx.ffmpeg, {
      maxFrames: req.maxFrames,
      transcribe: audioBase64 => resolveAudioRuntime(ctx).transcribe({ audioBase64, mimeType: "audio/wav", wordTimestamps: true }),
    });
    return {
      frames: result.frames.map(f => f.dataUrl),
      timedFrames: result.frames.map(({ tMs, reason }) => ({ tMs, reason })),
      transcript: result.transcript,
      ...(result.notices.length ? { notice: result.notices.join(" ") } : {}),
    };
  },
  "coding.parseDocument.status": async (params, ctx) => {
    CodingParseDocumentStatusRequest.parse(params ?? {});
    const stored = await resolveSettings(ctx).get(
      PARSE_DOCUMENT_SETTING_KEY,
    );
    return { enabled: isParseDocumentEnabled({ settingsValue: typeof stored === "boolean" ? stored : undefined }) };
  },
  "coding.parseDocument.setEnabled": async (params, ctx) => {
    const req = CodingParseDocumentSetEnabledRequest.parse(params ?? {});
    await resolveSettings(ctx).set(PARSE_DOCUMENT_SETTING_KEY, req.enabled);
    return { enabled: req.enabled };
  },
};

export async function dispatch(
  method: string,
  params: unknown,
  ctx: HandlerContext,
): Promise<unknown> {
  if (!isMethod(method)) {
    throw new Error(`UnknownMethod: ${method}`);
  }
  const schema = METHOD_SCHEMAS[method];
  schema.request.parse(params ?? {});
  const handler = handlers[method];
  return handler(params, ctx);
}

export const SUPPORTED_METHODS: readonly Method[] = IPC_METHODS;
