// JSON-RPC 2.0 IPC contract shared between the Tauri shell and the Node
// sidecar.
//
// Phase 1 implemented only `ping`. Phase 3 (v1.0.0) extends the contract with
// the Coding-module surface: session lifecycle methods, the streaming-event
// protocol union mirrored from `src/panels/webview/render/protocol.ts`, and
// the Memory / Trace / Sessions panel queries that the desktop module routes
// consume. Later phases drop schemas in without re-shaping the union.

import { z } from "zod";
import { MODEL_FAMILIES } from "../../../core/registry/ModelCatalog.js";
import { CodingToolHistorySchema } from "../../../core/chat/codingToolHistory.js";
import { TranscriptOwnerSchema, TranscriptNativeHistorySchema } from "../../../core/chat/transcript.js";
import { MemoryRecordRef, MemoryRecordsSnapshot } from "../../../core/memory/records.js";
import { MemoryMaintenanceSnapshot } from "../../../core/memory/maintenance.js";
import { assertPublicSettingsKey, isSettingsValue, type SettingsValue } from "../../../core/storage/SettingsValue.js";

const SettingsKeySchema = z.string().refine(key => {
  try { assertPublicSettingsKey(key); return true; } catch { return false; }
}, "Use a supported nexus.* settings key; secrets use their dedicated controls.");
const SettingsValueSchema = z.custom<SettingsValue>(isSettingsValue, "A finite JSON value is required.");
const SettingsRevisionSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const SettingsReadShape = { key: SettingsKeySchema, exists: z.boolean(), value: SettingsValueSchema, revision: SettingsRevisionSchema };
export const SettingsGetRequest = z.object({ key: SettingsKeySchema }).strict();
export const SettingsGetResponse = z.object(SettingsReadShape).strict();
export const SettingsSetRequest = z.object({ key: SettingsKeySchema, value: SettingsValueSchema, expectedRevision: SettingsRevisionSchema }).strict();
export const SettingsSetResponse = z.discriminatedUnion("state", [
  z.object({ ...SettingsReadShape, state: z.enum(["saved", "unchanged"]) }).strict(),
  z.object({ state: z.literal("conflict"), current: SettingsGetResponse, message: z.string() }).strict(),
]);

const TokenUsageProvenanceSchema = z.object({
  accuracy: z.enum(["exact", "estimated", "legacy"]),
  source: z.enum(["provider", "tokenizer", "estimate", "legacy"]),
});
const RequestTokenUsageSchema = z.object({
  version: z.literal(1),
  inputTokens: z.number().int().nonnegative().nullable(),
  reasoningTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  provenance: TokenUsageProvenanceSchema,
  raw: z.record(z.string(), z.union([z.number(), z.string(), z.boolean(), z.null()])).optional(),
});
const MessageTokenUsageSchema = z.object({
  version: z.literal(1),
  inputTokens: z.number().int().nonnegative().nullable(),
  reasoningTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  provenance: TokenUsageProvenanceSchema,
});

export const IPC_METHODS = [
  "ping",
  "runtime.desktopPayload",
  "models.list",
  "models.install",
  // v1.15.0 Phase 4 (Issue 3) -- Settings > Models registry management.
  "models.remove",
  "models.diskUsage",
  // v2.17.0 T051 (DF-174): keep a model resident (keep_alive -1) for coding runs.
  "models.pin",
  "models.pins",
  // v2.4.8 follow-up: what Ollama holds on the GPU, and load a model now.
  "models.resident",
  "models.warm",
  "models.install.drainEvents",
  "models.install.cancel",
  // v1.16.0 Phase 1 (adoption item A1) -- local serving gateway control surface.
  "serving.status",
  "serving.setEnabled",
  // v1.18.0 Phase 5 (OI-A3) -- ACP mount on the shared control surface.
  "acp.status",
  "acp.setEnabled",
  // v1.16.0 Phase 2 (adoption item A2) -- per-model inference analytics.
  "metrics.inference",
  // v1.16.0 Phase 3 (adoption item A5) -- document OCR / parsing.
  "ocr.health",
  "ocr.parseDocument",
  "ocr.job.drainEvents",
  "ocr.job.cancel",
  // v2.0.0 Phase 1 -- local STT / TTS for Chat.
  "audio.health",
  "audio.transcribe",
  "audio.speak",
  // v2.14.0 T008 -- spoken replies streamed from the chat turn.
  "audio.speakDrain",
  "audio.speakCancel",
  "coding.startTask",
  "coding.session.start",
  "coding.session.restartFresh",
  "coding.session.sendMessage",
  "coding.session.cancel",
  "coding.session.approvals",
  "coding.session.approve",
  "coding.session.list",
  "coding.session.resume",
  "coding.session.rename",
  "coding.session.delete",
  "coding.folders.read",
  "coding.folders.write",
  "sessions.archive",
  "sessions.listArchived",
  "sessions.restore",
  "coding.memory.snapshot",
  "coding.memory.forget.prepare",
  "coding.memory.forget.decide",
  "memory.maintenance.activity",
  "memory.maintenance.status",
  // v2.17.0 T048 (DF-245): explicit workspace code ingest through HybridRetriever.ingestFile.
  "memory.code.ingest",
  "coding.trace.subscribe",
  "coding.sessions.list",
  // v1.7.0 -- Local Chatbot Explorer (non-agentic chat pillar).
  "chat.session.start",
  "chat.session.sendMessage",
  "chat.session.cancel",
  // v2.2.3 Phase 4 -- durable episodic memory for Local Chat.
  "memory.episodic.record",
  "memory.episodic.search",
  "memory.retrieve",
  // v1.1.0 Phase 11 -- nexus VS Code extension surface.
  "coding.chat.autocomplete",
  "mcp.list",
  "mcp.invoke",
  "mcp.registry.list",
  "mcp.registry.setToolDenied",
  // v1.18.0 Phase 4 (OW-A1, OW-A2) -- ask inbox + local agent-run scheduler.
  "ask.inbox.list",
  "ask.inbox.approve",
  "ask.inbox.deny",
  "ask.inbox.pendingCount",
  "ask.scheduler.list",
  "ask.scheduler.setEnabled",
  "settings.get",
  "settings.set",
  // v1.5.0 Phase 5 (item 25) -- credential management over the OS-keychain vault.
  "credentials.status",
  "credentials.list",
  "credentials.set",
  "credentials.delete",
  "image.generate",
  // v2.17.0 T075 (NI-6): the LoRAs actually installed under <modelsRoot>/loras.
  "image.loras",
  "video.generate",
  "skills.sync",
  "skills.status",
  "skills.upstreamLatest",
  // v2.2.0 Phase 3 (3.2 / 3.3): real skills listing, the auto-sync setting,
  // and hub command discovery for the Agentic composer.
  "skills.list",
  "skills.autoSync.get",
  "skills.autoSync.set",
  "commands.list",
  // v2.2.0 Phase 5 (5.1): persistent chat explorer (closes 3.P1.N).
  "chat.explorer.tree",
  "chat.explorer.createFolder",
  "chat.explorer.setFolderColor",
  "chat.explorer.renameFolder",
  "chat.explorer.moveFolder",
  "chat.explorer.deleteFolder",
  "chat.explorer.createChat",
  "chat.explorer.renameChat",
  "chat.explorer.moveChat",
  "chat.explorer.deleteChat",
  "chat.explorer.setPersona",
  "chat.explorer.appendMessage",
  "chat.explorer.listMessages",
  "chat.transcript.read",
  "chat.transcript.append",
  "chat.transcript.replace",
  "chat.transcript.undo",
  "chat.explorer.search",
  "chat.explorer.forkChat",
  "chat.explorer.setActiveLeaf",
  "chat.compact",
  "chat.compact.undo",
  "chat.generateTitle",
  // v2.2.6 Phase 1 -- named Image/Video studio sessions.
  "studio.session.tree",
  "studio.session.createFolder",
  "studio.session.renameFolder",
  "studio.session.moveFolder",
  "studio.session.deleteFolder",
  "studio.session.createSession",
  "studio.session.renameSession",
  "studio.session.moveSession",
  "studio.session.deleteSession",
  "studio.session.appendTurn",
  "studio.session.listTurns",
  // v2.13.0 Phase 5 -- durable edits for persisted Image Studio images.
  "studio.image.media",
  "studio.image.edit.open",
  "studio.image.edit.commit",
  "studio.image.edit.revision",
  "studio.image.edit.checkpoints",
  "studio.image.edit.restore",
  "studio.image.edit.close",
  // v2.13.0 Phase 6 -- the renderer side of the bounded render bridge.
  "studio.image.render.claim",
  "studio.image.render.complete",
  "data.categories",
  "data.export",
  "data.import",
  "data.restoreStatus",
  "skills.optimize.preview",
  "skills.optimize.apply",
  "telemetry.subscribe",
  // v2.2.0 Phase 2 (2.4): poll-based GPU telemetry (telemetry.subscribe, a
  // push channel, remains unimplemented).
  "gpu.sample",
  "diffusion.health",
  "diffusion.version",
  "diffusion.runtime.status",
  "diffusion.runtime.repair",
  "diffusion.runtime.cancelRepair",
  "diffusion.runtime.openLogLocation",
  "diffusion.txt2img",
  "diffusion.img2img",
  "diffusion.inpaint",
  "diffusion.outpaint",
  "diffusion.segment",
  "diffusion.job.drainEvents",
  // v2.17.0 T076: media job events over the native channel.
  "diffusion.job.stream",
  "diffusion.job.unsubscribe",
  "diffusion.workflow.extract",
  "diffusion.video.text2video",
  "diffusion.video.image2video",
  "diffusion.video.audio2video",
  "diffusion.video.workflow.extract",
  // v2.17.0 T077: Video Lab output actions over the private video tree.
  "video.asset.inspect",
  "video.asset.saveAs",
  "video.asset.lastFrame",
  // v2.17.0 T079: identity of a restored clip from the canonical generation store.
  "video.output.resolve",
  "generation.queue.list",
  "generation.queue.enqueue",
  "generation.queue.cancel",
  "generation.queue.reorder",
  "generation.queue.pendingCount",
  "video.enhancement.capability",
  "video.enhancement.enqueue",
  "video.enhancement.list",
  "video.enhancement.cancel",
  "video.video2xPath.get",
  "video.video2xPath.set",
  // v2.2.3 Phase 5 -- read-only Studio GPU occupancy for submit-time gates.
  "generation.scheduler.snapshot",
  // v2.4.8 follow-up: a studio page may take the GPU from a running task.
  "generation.scheduler.cancelActive",
  // v2.1.0 Phase 5 -- local Unsloth Core fine-tuning pillar.
  "tuning.status",
  "tuning.provision",
  "tuning.preflight",
  "tuning.dataset.build",
  "tuning.job.start",
  "tuning.job.list",
  "tuning.job.cancel",
  "tuning.models.list",
  // v2.1.0 Phase 6 -- signed local audit log.
  "audit.list",
  "audit.status",
  // v2.1.0 known-gaps -- Chat video frame sampling + parse_document Settings.
  "media.sampleVideoFrames",
  "coding.parseDocument.status",
  "coding.parseDocument.setEnabled",
  // v2.11.0 Phase 4.3 -- outline tools flag, mirrored from the extension setting.
] as const;

export type Method = (typeof IPC_METHODS)[number];

export const PingRequest = z.object({}).strict();
export const PingResponse = z.object({
  ok: z.literal(true),
  pid: z.number().int().nonnegative(),
  version: z.string().min(1),
  platform: z.string().min(1),
});
export type PingResponseT = z.infer<typeof PingResponse>;

export const DesktopPayloadRequest = z.object({}).strict();
export const DesktopPayloadIdentitySchema = z.object({
  version: z.string().min(1),
  sha256: z.string().min(1),
  originalName: z.string().optional(),
}).strict();
export const DesktopPayloadResponse = z.object({
  identity: DesktopPayloadIdentitySchema.nullable(),
}).strict();
export type DesktopPayloadResponseT = z.infer<typeof DesktopPayloadResponse>;

// ---- Coding session lifecycle ------------------------------------------------

export const ModelFamily = z.enum(MODEL_FAMILIES);
export type ModelFamilyT = z.infer<typeof ModelFamily>;

const WorkspaceScopeFields = {
  workspaceId: z.string().regex(/^ws-[a-f0-9]{24}$/).optional(),
  workspaceRoots: z.array(z.string().min(1)).min(1).max(32).optional(),
  primaryRoot: z.string().min(1).optional(),
} as const;

export const CodingSessionStartRequest = z
  .object({
    modelId: z.string().min(1),
    title: z.string().max(200).optional(),
    // v1.7.0 -- optional project root the headless agent's file/terminal tools
    // are scoped to. When omitted, the sidecar falls back to NEXUS_WORKSPACE or
    // its cwd. Additive + optional, so existing callers are unaffected.
    workspacePath: z.string().min(1).optional(),
    ...WorkspaceScopeFields,
  })
  .strict()
  .superRefine((request, ctx) => {
    if (request.primaryRoot && !request.workspaceRoots?.includes(request.primaryRoot)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["primaryRoot"],
        message: "primaryRoot must be one of workspaceRoots",
      });
    }
  });
export type CodingSessionStartRequestT = z.infer<
  typeof CodingSessionStartRequest
>;

export const CodingSessionStartResponse = z
  .object({
    sessionId: z.string().min(1),
    modelId: z.string().min(1),
    family: ModelFamily,
    createdAt: z.string().min(1),
    ...WorkspaceScopeFields,
  })
  .strict();
export type CodingSessionStartResponseT = z.infer<
  typeof CodingSessionStartResponse
>;

export const RestartFresh = z.object({
  sessionId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  key: z.string().uuid().optional(),
  text: z.string().min(1).max(32000).optional(),
  statusOnly: z.boolean().optional(),
}).strict();
export const RestartResult = z.object({
  sessionId: z.string(), key: z.string().optional(), text: z.string().optional(),
  files: z.array(z.string()).optional(), removed: z.array(z.string()).optional(),
  terminal: z.boolean().optional(), offer: z.boolean().optional(), created: z.string().optional(),
}).strict();

export const CodingSessionSendMessageRequest = z
  .object({
    sessionId: z.string().min(1),
    message: z.string().min(1),
    contextWindowTokens: z.number().int().positive().optional(),
    replyTokenLimit: z.number().int().positive().optional(),
  })
  .strict();
export type CodingSessionSendMessageRequestT = z.infer<
  typeof CodingSessionSendMessageRequest
>;

// The streaming event protocol mirrors the existing webview protocol union
// from `src/panels/webview/render/protocol.ts` so the desktop frontend can
// reuse the same tool-call card render code. Phase 3 ships the four event
// shapes; later phases will widen them as new agent surfaces are added.

const RequestInputHash = z.string().regex(/^[a-f0-9]{64}$/);
export const CodingRequestBudget = z.object({
  memoryNotice: z.string().max(512).optional(),
  version: z.literal(1),
  contextWindowTokens: z.number().int().positive(),
  contextSource: z.enum(["configured", "loaded", "model-configured", "cold-request"]),
  estimatedInputTokens: z.number().int().nonnegative(),
  reservedOutputTokens: z.number().int().positive(),
  framingReserveTokens: z.number().int().nonnegative(),
  totalReservedTokens: z.number().int().nonnegative(),
  serializedRequestBytes: z.number().int().nonnegative(),
  serializedMessagesBytes: z.number().int().nonnegative(),
  serializedNativeToolsBytes: z.number().int().nonnegative(),
  requestSha256: RequestInputHash,
  inputIdentities: z.object({ policySha256: RequestInputHash, skillSha256: RequestInputHash, memorySha256: RequestInputHash, historySha256: RequestInputHash, toolContractsSha256: RequestInputHash }).strict(),
  accuracy: z.literal("estimated"),
  fits: z.boolean(),
  /** v2.17.0 T063: estimated tokens per input category; task is the rest of the input. */
  categoryTokens: z.object({
    policy: z.number().int().nonnegative(),
    skill: z.number().int().nonnegative(),
    memory: z.number().int().nonnegative(),
    history: z.number().int().nonnegative(),
    tools: z.number().int().nonnegative(),
    task: z.number().int().nonnegative(),
  }).strict().optional(),
}).strict().refine((budget) => budget.totalReservedTokens === budget.estimatedInputTokens + budget.reservedOutputTokens + budget.framingReserveTokens &&
  budget.fits === (budget.totalReservedTokens <= budget.contextWindowTokens), "Inconsistent request allocation report");
export type CodingRequestBudgetT = z.infer<typeof CodingRequestBudget>;

export const CodingSessionEvent = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("requestBudget"), budget: CodingRequestBudget }),
  z.object({ kind: z.literal("token"), text: z.string() }),
  z.object({ kind: z.literal("reasoning_delta"), text: z.string().min(1).max(16_384) }),
  z.object({
    kind: z.literal("toolCallHeader"),
    callId: z.string(),
    name: z.string(),
    // v2.17.0 T049 (DF-198): the skill this run selected, when any.
    skill: z.object({ id: z.string(), namespace: z.enum(["builtin", "user", "nexus-hub"]) }).optional(),
  }),
  z.object({
    kind: z.literal("toolCallArgDelta"),
    callId: z.string(),
    delta: z.string(),
  }),
  z.object({
    kind: z.literal("toolCallComplete"),
    callId: z.string(),
    result: z.string(),
    success: z.boolean().optional(),
  }),
  // v2.17.0 T051 (DF-84): a progress line from a running tool call (for
  // example a cross-model image job), shown on that call's card.
  z.object({
    kind: z.literal("toolCallProgress"),
    callId: z.string(),
    text: z.string().max(2_000),
  }),
  z.object({
    kind: z.literal("done"),
    finishReason: z.string().optional(),
    inputTokens: z.number().int().nonnegative().nullable().optional(),
    reasoningTokens: z.number().int().nonnegative().nullable().optional(),
    outputTokens: z.number().int().nonnegative().nullable().optional(),
  }),
]);
export type CodingSessionEventT = z.infer<typeof CodingSessionEvent>;

/** Per-request channel frames. Sequence starts at zero; ownership never changes. */
const SessionEnvelopeOwnership = {
  version: z.literal(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  runId: z.string().min(1),
  sequence: z.number().int().nonnegative(),
};
const TurnStreamState = z.object({ ...SessionEnvelopeOwnership,
  status: z.enum(["running", "complete", "interrupted", "error"]), finishReason: z.string().optional(),
}).strict();
export const CodingSessionEnvelope = z.object({
  ...SessionEnvelopeOwnership,
  event: CodingSessionEvent,
}).strict();
export type CodingSessionEnvelopeT = z.infer<typeof CodingSessionEnvelope>;

export const CodingSessionSendMessageResponse = z
  .object({
    sessionId: z.string().min(1),
    events: z.array(CodingSessionEvent),
  })
  .strict();
export type CodingSessionSendMessageResponseT = z.infer<
  typeof CodingSessionSendMessageResponse
>;

// ---- Chat session lifecycle (Local Chatbot Explorer) -------------------------
//
// v1.7.0 -- a non-agentic chat pillar: send a message, stream a local-model
// reply. Mirrors the coding session shape but the event union is just
// token/done (no tool-call cards).

export const ChatSessionStartRequest = z
  .object({
    modelId: z.string().min(1),
    chatId: z.string().min(1).optional(),
    title: z.string().max(200).optional(),
    // Replayed explorer rows rebuild model context after a renderer remount or
    // sidecar restart. Images are deliberately omitted: explorer persistence
    // stores display attachments, not model-ready visual bytes.
    history: z
      .array(
        z
          .object({
            role: z.enum(["user", "assistant"]),
            content: z.string(),
          })
          .strict(),
      )
      .max(500)
      .optional(),
  })
  .strict();
export type ChatSessionStartRequestT = z.infer<typeof ChatSessionStartRequest>;

export const ChatSessionStartResponse = z
  .object({
    sessionId: z.string().min(1),
    modelId: z.string().min(1),
    createdAt: z.string().min(1),
  })
  .strict();
export type ChatSessionStartResponseT = z.infer<
  typeof ChatSessionStartResponse
>;

export const ChatSessionSendMessageRequest = z
  .object({
    sessionId: z.string().min(1),
    userMessageId: z.string().min(1).optional(),
    message: z.string(),
    /** v2.0.0 Phase 1 -- raw base64 images for a vision-capable local model. */
    images: z.array(z.string().min(1)).max(16).optional(),
    /**
     * v2.14.0 T008 -- speak the reply while it streams. `jobId` is a
     * client-generated random UUID, bound to this session; a reused id is
     * rejected. Segments are fetched with `audio.speakDrain`.
     */
    voice: z.object({ jobId: z.string().uuid() }).strict().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.message.trim().length > 0 ||
      (value.images !== undefined && value.images.length > 0),
    { message: "message or images required" },
  );
export type ChatSessionSendMessageRequestT = z.infer<
  typeof ChatSessionSendMessageRequest
>;

export const ChatSessionEvent = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("started") }),
  z.object({ kind: z.literal("token"), text: z.string() }),
  z.object({ kind: z.literal("reasoning_delta"), text: z.string().min(1).max(16_384) }),
  z.object({
    kind: z.literal("done"),
    finishReason: z.string().optional(),
    inputTokens: z.number().int().nonnegative().nullable().optional(),
    reasoningTokens: z.number().int().nonnegative().nullable().optional(),
    outputTokens: z.number().int().nonnegative().nullable().optional(),
    /** v2.17.0 T062: "inferred" when the reasoning / output split is a text proportion of the provider total. */
    reasoningSplit: z.enum(["provider", "inferred"]).optional(),
  }),
]);
export type ChatSessionEventT = z.infer<typeof ChatSessionEvent>;

export const ChatSessionEnvelope = z.object({ ...SessionEnvelopeOwnership, event: ChatSessionEvent, transcriptOwner: TranscriptOwnerSchema.optional() }).strict();
export type ChatSessionEnvelopeT = z.infer<typeof ChatSessionEnvelope>;
export const ChatSessionCancelRequest = z.object({ sessionId: z.string().min(1), runId: z.string().min(1).optional() }).strict();
export const ChatSessionCancelResponse = z.object({ sessionId: z.string().min(1), cancelled: z.boolean() }).strict();

export const ChatSessionSendMessageResponse = z
  .object({
    sessionId: z.string().min(1),
    events: z.array(ChatSessionEvent),
    transcriptOwner: TranscriptOwnerSchema.optional(),
  })
  .strict();
export type ChatSessionSendMessageResponseT = z.infer<
  typeof ChatSessionSendMessageResponse
>;

export const EpisodicMemoryRecordRequest = z
  .object({
    id: z.string().min(1),
    content: z.string().min(1),
    source: z.string().min(1).optional(),
    sourceSessionId: z.string().min(1).optional(),
    scopeId: z.string().nullable().optional(),
  })
  .strict();
export const EpisodicMemoryRecordResponse = z
  .object({ ok: z.literal(true) })
  .strict();

export const EpisodicMemorySearchRequest = z
  .object({
    query: z.string().min(1),
    limit: z.number().int().positive().max(20).optional(),
    scopeId: z.string().nullable().optional(),
  })
  .strict();
export const EpisodicMemoryHit = z
  .object({
    id: z.string(),
    content: z.string(),
    source: z.string().optional(),
    capturedAt: z.string(),
    scopeId: z.string().nullable().optional(),
  })
  .strict();
export const EpisodicMemorySearchResponse = z
  .object({ hits: z.array(EpisodicMemoryHit) })
  .strict();

import { MemoryRetrieveRequest, MemoryRetrieveResponse } from "../../../core/memory/search.js";
export { MemoryRetrieveRequest, MemoryRetrieveResponse };


export const CodingApprovalRequest = z.object({
  requestId: z.string().uuid(),
  sessionId: z.string().min(1),
  runId: z.string().uuid(),
  toolName: z.string().min(1).max(256),
  summary: z.string().max(4096),
  detail: z.string().max(4096),
  argumentsJson: z.string().max(65_536),
  argumentHash: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.number().int().positive(),
}).strict();
export type CodingApprovalRequestT = z.infer<typeof CodingApprovalRequest>;
export const CodingApprovalListRequest = z.object({ sessionId: z.string().min(1) }).strict();
export const CodingApprovalListResponse = z.object({ requests: z.array(CodingApprovalRequest) }).strict();
export const CodingApprovalDecisionRequest = z.object({
  sessionId: z.string().min(1),
  requestId: z.string().uuid(),
  runId: z.string().uuid(),
  argumentHash: z.string().regex(/^[a-f0-9]{64}$/),
  approved: z.boolean(),
}).strict();
export type CodingApprovalDecisionRequestT = z.infer<typeof CodingApprovalDecisionRequest>;
export const CodingApprovalDecisionResponse = z.object({ accepted: z.boolean() }).strict();

export const CodingSessionCancelRequest = z
  .object({ sessionId: z.string().min(1) })
  .strict();
export type CodingSessionCancelRequestT = z.infer<
  typeof CodingSessionCancelRequest
>;

export const CodingSessionCancelResponse = z
  .object({ sessionId: z.string().min(1), cancelled: z.boolean() })
  .strict();
export type CodingSessionCancelResponseT = z.infer<
  typeof CodingSessionCancelResponse
>;

export const CodingSessionSummary = z
  .object({
    sessionId: z.string().min(1),
    modelId: z.string().min(1),
    family: ModelFamily,
    title: z.string(),
    createdAt: z.string(),
    messageCount: z.number().int().nonnegative(),
    ...WorkspaceScopeFields,
  })
  .strict();
export type CodingSessionSummaryT = z.infer<typeof CodingSessionSummary>;

export const CodingSessionListRequest = z.object({}).strict();
export const CodingSessionListResponse = z
  .object({ sessions: z.array(CodingSessionSummary) })
  .strict();
export type CodingSessionListResponseT = z.infer<
  typeof CodingSessionListResponse
>;

export const CodingSessionResumeRequest = z
  .object({ sessionId: z.string().min(1) })
  .strict();
export const CodingSessionTurn = z
  .object({
    toolHistory: CodingToolHistorySchema.optional(),
    prompt: z.string(),
    assistantText: z.string(),
    turnId: z.string().optional(),
    runId: z.string().optional(),
    status: z.enum(["running", "complete", "interrupted", "error"]).optional(),
    finishReason: z.string().optional(),
    inputTokens: z.number().int().nonnegative().nullable().optional(),
    reasoningTokens: z.number().int().nonnegative().nullable().optional(),
    reasoningText: z.string().max(65_536).nullable().optional(),
    outputTokens: z.number().int().nonnegative().nullable().optional(),
    tokensEstimated: z.boolean().optional(),
    requestUsage: RequestTokenUsageSchema.optional(),
    userMessageUsage: MessageTokenUsageSchema.optional(),
    assistantMessageUsage: MessageTokenUsageSchema.optional(),
    createdAt: z.string().optional(),
  })
  .strict();
export type CodingSessionTurnT = z.infer<typeof CodingSessionTurn>;
export const CodingSessionResumeResponse = z
  .object({
    session: CodingSessionSummary,
    // v1.5.0 Phase 5 (item 26) -- the full message history so a session started
    // in one surface resumes with intact state in another (cross-surface resume).
    messages: z.array(z.string()),
    // v2.2.6 Phase 4 -- user/assistant pairs so Agents can restore visible
    // transcript. `messages` stays the user-prompt list for older callers.
    turns: z.array(CodingSessionTurn),
  })
  .strict();
export type CodingSessionResumeResponseT = z.infer<
  typeof CodingSessionResumeResponse
>;

export const CodingSessionRenameRequest = z
  .object({
    sessionId: z.string().min(1),
    title: z.string().min(1),
  })
  .strict();
export type CodingSessionRenameRequestT = z.infer<
  typeof CodingSessionRenameRequest
>;
export const CodingSessionRenameResponse = z
  .object({ session: CodingSessionSummary })
  .strict();
export type CodingSessionRenameResponseT = z.infer<
  typeof CodingSessionRenameResponse
>;

// v2.17.0 T061 (DF-94): durable Agents folders, stored beside sessions.json.
export const CodingFolderSchema = z
  .object({
    id: z.string().min(1),
    parentId: z.string().min(1).nullable(),
    name: z.string().min(1),
    color: z.string().nullable(),
    icon: z.string().nullable(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export const CodingFolderOverlaySchema = z
  .object({
    folders: z.array(CodingFolderSchema),
    sessionFolders: z.record(z.string(), z.string().nullable()),
    userRenamed: z.record(z.string(), z.boolean()),
  })
  .strict();
export type CodingFolderOverlayT = z.infer<typeof CodingFolderOverlaySchema>;
export const CodingFoldersReadRequest = z.object({}).strict();
export const CodingFoldersReadResponse = z
  .object({ overlay: CodingFolderOverlaySchema.nullable(), revision: z.number().int().nonnegative() })
  .strict();
export const CodingFoldersWriteRequest = z
  .object({ overlay: CodingFolderOverlaySchema, expectedRevision: z.number().int().nonnegative() })
  .strict();
export const CodingFoldersWriteResponse = z
  .object({ revision: z.number().int().positive() })
  .strict();

export const CodingSessionDeleteRequest = z
  .object({ sessionId: z.string().min(1) })
  .strict();
export type CodingSessionDeleteRequestT = z.infer<
  typeof CodingSessionDeleteRequest
>;
export const CodingSessionDeleteResponse = z
  .object({ sessionId: z.string(), deleted: z.literal(true) })
  .strict();
export type CodingSessionDeleteResponseT = z.infer<
  typeof CodingSessionDeleteResponse
>;

export const SessionPillar = z.enum(["chatbot", "agents", "images", "videos"]);
export type SessionPillarT = z.infer<typeof SessionPillar>;
export const SessionDispositionRequest = z
  .object({ pillar: SessionPillar, id: z.string().min(1) })
  .strict();
export const SessionDispositionResponse = z
  .object({
    pillar: SessionPillar,
    id: z.string(),
    archivedAt: z.string().optional(),
    parentFallback: z.boolean().optional(),
  })
  .strict();
export const ArchivedSessionDto = z
  .object({
    pillar: SessionPillar,
    id: z.string(),
    title: z.string(),
    archivedAt: z.string(),
    originalParent: z.string().nullable(),
  })
  .strict();
export type ArchivedSessionDtoT = z.infer<typeof ArchivedSessionDto>;
export const SessionsListArchivedRequest = z.object({}).strict();
export const SessionsListArchivedResponse = z
  .object({
    sessions: z.array(ArchivedSessionDto),
    errors: z.array(z.object({ pillar: SessionPillar, message: z.string() }).strict()),
  })
  .strict();

// ---- Panel data (Memory / Trace / Sessions) ---------------------------------

/**
 * v1.1.0 Phase 4.5 -- optional per-entry lifecycle provenance.
 *
 * The Memory panel renders chips for `hookKind` + `toolName` when the
 * "Show provenance" toggle is on. Keyed by layer + entry index so the
 * existing `layers.<layer>: string[]` shape can remain backward
 * compatible (older sidecars omit the field entirely).
 */
export const MemoryEntryProvenance = z
  .object({
    hookKind: z.string(),
    toolName: z.string().optional(),
    sessionId: z.string().optional(),
  })
  .strict();
export type MemoryEntryProvenanceT = z.infer<typeof MemoryEntryProvenance>;

export const LayerProvenanceMap = z.record(
  z.string(),
  z.array(MemoryEntryProvenance.nullable()),
);
export type LayerProvenanceMapT = z.infer<typeof LayerProvenanceMap>;

export const MemorySnapshot = z
  .object({
    layers: z.object({
      core: z.array(z.string()),
      recent: z.array(z.string()),
      working: z.array(z.string()),
      project: z.array(z.string()),
    }),
    anticipated: z.array(z.string()),
    proposedSkills: z.array(z.string()),
    /**
     * v1.1.0 Phase 4.5 -- optional provenance map. Each layer key maps
     * to a `LifecycleProvenance | null` array aligned by index with the
     * corresponding `layers.<layer>` string array. Omit the field to
     * keep legacy clients working unchanged.
     */
    provenance: LayerProvenanceMap.optional(),
    recordSnapshot: MemoryRecordsSnapshot.optional(),
    maintenance: MemoryMaintenanceSnapshot.optional(),
  })
  .strict();
export type MemorySnapshotT = z.infer<typeof MemorySnapshot>;

export const CodingMemorySnapshotRequest = z
  .object({ sessionId: z.string().min(1).optional() })
  .strict();
export const CodingMemorySnapshotResponse = z
  .object({ snapshot: MemorySnapshot })
  .strict();
export type CodingMemorySnapshotResponseT = z.infer<
  typeof CodingMemorySnapshotResponse
>;

export const CodingMemoryForgetApproval = z.object({
  requestId: z.string().uuid(), sessionId: z.string().min(1), ref: MemoryRecordRef,
  argumentHash: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: z.number().int().positive(),
  description: z.string(), detail: z.string(), affectedRecords: z.number().int().positive(),
}).strict();
export type CodingMemoryForgetApprovalT = z.infer<typeof CodingMemoryForgetApproval>;
export const CodingMemoryForgetPrepareRequest = z.object({ sessionId: z.string().min(1), ref: MemoryRecordRef }).strict();
export const CodingMemoryForgetPrepareResponse = z.discriminatedUnion("state", [
  z.object({ state: z.literal("absent"), existed: z.literal(false) }).strict(),
  z.object({ state: z.literal("pending"), approval: CodingMemoryForgetApproval }).strict(),
]);
export type CodingMemoryForgetPrepareResponseT = z.infer<typeof CodingMemoryForgetPrepareResponse>;
export const CodingMemoryForgetDecisionRequest = z.object({
  sessionId: z.string().min(1), requestId: z.string().uuid(), argumentHash: z.string().regex(/^[a-f0-9]{64}$/),
  decision: z.enum(["approve", "reject", "cancel"]),
}).strict();
export type CodingMemoryForgetDecisionRequestT = z.infer<typeof CodingMemoryForgetDecisionRequest>;
export const CodingMemoryForgetDecisionResponse = z.object({
  accepted: z.boolean(), state: z.enum(["deleted", "absent", "rejected", "cancelled", "expired", "unavailable"]), existed: z.boolean().nullable(),
}).strict();
export type CodingMemoryForgetDecisionResponseT = z.infer<typeof CodingMemoryForgetDecisionResponse>;

export const TraceEvent = z
  .object({
    id: z.string(),
    timestamp: z.string(),
    kind: z.enum(["tool", "model", "scheduler", "skill"]),
    summary: z.string(),
    payload: z.record(z.string(), z.unknown()).optional(),
    /**
     * v1.1.0 Phase 4.5 -- optional `HookBus` lifecycle hookKind
     * attribution. Populated by the sidecar when the event was sourced
     * from a `lifecycle.*` event. The TraceDashboard's hookKind filter
     * dropdown narrows visible events by this field; events without a
     * hookKind are always visible.
     */
    hookKind: z.string().optional(),
  })
  .strict();
export type TraceEventT = z.infer<typeof TraceEvent>;

export const CodingTraceSubscribeRequest = z
  .object({ sessionId: z.string().min(1).optional() })
  .strict();
export const CodingTraceSubscribeResponse = z
  .object({ events: z.array(TraceEvent) })
  .strict();
export type CodingTraceSubscribeResponseT = z.infer<
  typeof CodingTraceSubscribeResponse
>;

// ---- Diffusion runtime (Phase 6) --------------------------------------------

export const DiffusionMode = z.enum([
  "txt2img",
  "img2img",
  "inpaint",
  "outpaint",
]);
export type DiffusionModeT = z.infer<typeof DiffusionMode>;

export const DiffusionSampler = z.enum([
  "euler",
  "euler_a",
  "dpmpp_2m",
  "dpmpp_sde",
  "ddim",
  "lms",
  // v2.2.2 -- matches Python `_VALID_SAMPLERS` (SANA default / Fast Preview).
  "flow-dpm-solver",
]);
export type DiffusionSamplerT = z.infer<typeof DiffusionSampler>;

export const DiffusionLoRA = z
  .object({
    id: z.string().min(1),
    weight: z.number().min(-2).max(2),
  })
  .strict();
export type DiffusionLoRAT = z.infer<typeof DiffusionLoRA>;

export const ControlNetPreprocessor = z.enum([
  "pose",
  "depth",
  "canny",
  "none",
]);
export type ControlNetPreprocessorT = z.infer<typeof ControlNetPreprocessor>;

export const DiffusionControlNet = z
  .object({
    modelId: z.string().min(1),
    conditionImage: z.string().min(1),
    weight: z.number().min(0).max(2),
    preprocessor: ControlNetPreprocessor.default("none"),
  })
  .strict();
export type DiffusionControlNetT = z.infer<typeof DiffusionControlNet>;

const Txt2ImgBase = z.object({
  modelId: z.string().min(1),
  prompt: z.string().min(1).max(4000),
  negativePrompt: z.string().max(4000).optional(),
  width: z.number().int().min(64).max(2048),
  height: z.number().int().min(64).max(2048),
  steps: z.number().int().min(1).max(150),
  cfgScale: z.number().min(0).max(30),
  sampler: DiffusionSampler.default("euler_a"),
  seed: z.number().int().nonnegative(),
  batchSize: z.number().int().min(1).max(4).default(1),
  latentPreview: z.boolean().default(true),
  loras: z.array(DiffusionLoRA).max(8).default([]),
  controlNet: DiffusionControlNet.optional(),
  // v2.1.0 Phase 6 -- explicit VRAM/RAM budget knobs (tier defaults when omitted).
  maxCacheVramGB: z.number().positive().optional(),
  maxCacheRamGB: z.number().positive().optional(),
  workingMemReserveGB: z.number().nonnegative().optional(),
  layerStreaming: z.boolean().optional(),
});

export const DiffusionTxt2ImgRequest = Txt2ImgBase.strict();
export type DiffusionTxt2ImgRequestT = z.infer<typeof DiffusionTxt2ImgRequest>;

export const DiffusionJobAccepted = z
  .object({
    jobId: z.string().min(1),
    mode: DiffusionMode,
    offloadStrategy: z.string().optional(),
    estimatedSeconds: z.number().nonnegative().optional(),
  })
  .strict();
export type DiffusionJobAcceptedT = z.infer<typeof DiffusionJobAccepted>;

export const DiffusionImg2ImgRequest = Txt2ImgBase.extend({
  sourceImage: z.string().min(1),
  strength: z.number().min(0).max(1).default(0.75),
}).strict();
export type DiffusionImg2ImgRequestT = z.infer<typeof DiffusionImg2ImgRequest>;

export const DiffusionInpaintRequest = Txt2ImgBase.extend({
  sourceImage: z.string().min(1),
  mask: z.string().min(1),
  strength: z.number().min(0).max(1).default(0.85),
}).strict();
export type DiffusionInpaintRequestT = z.infer<typeof DiffusionInpaintRequest>;

export const OutpaintDirection = z.enum(["left", "right", "top", "bottom"]);
export type OutpaintDirectionT = z.infer<typeof OutpaintDirection>;

export const DiffusionOutpaintRequest = Txt2ImgBase.extend({
  sourceImage: z.string().min(1),
  direction: OutpaintDirection,
  pixels: z.number().int().min(8).max(1024),
}).strict();
export type DiffusionOutpaintRequestT = z.infer<
  typeof DiffusionOutpaintRequest
>;

export const DiffusionSegmentHint = z
  .object({
    text: z.string().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
  })
  .strict();

export const DiffusionSegmentRequest = z
  .object({
    sourceImage: z.string().min(1),
    phrase: z.string().min(1),
    hint: DiffusionSegmentHint.optional(),
    weightsDir: z.string().optional(),
    stub: z.boolean().optional(),
  })
  .strict();
export type DiffusionSegmentRequestT = z.infer<typeof DiffusionSegmentRequest>;

export const DiffusionSegmentCandidate = z
  .object({
    id: z.string().min(1),
    maskPngBase64: z.string().min(1),
    score: z.number(),
    label: z.string(),
  })
  .strict();

export const DiffusionSegmentResponse = z
  .object({
    ok: z.boolean(),
    code: z.string().optional(),
    message: z.string().optional(),
    candidates: z.array(DiffusionSegmentCandidate).optional(),
  })
  .strict();
export type DiffusionSegmentResponseT = z.infer<
  typeof DiffusionSegmentResponse
>;

export const DiffusionHealthResponse = z
  .object({
    ok: z.boolean(),
    torch: z.string(),
    cuda: z.string(),
    device: z.string(),
    vramTotalGB: z.number().nullable().optional(),
    vramFreeGB: z.number().nullable().optional(),
  })
  .strict();
export type DiffusionHealthResponseT = z.infer<typeof DiffusionHealthResponse>;

export const DiffusionVersionResponse = z
  .object({
    name: z.string(),
    version: z.string(),
    protocol: z.string(),
  })
  .strict();
export type DiffusionVersionResponseT = z.infer<
  typeof DiffusionVersionResponse
>;

export const DiffusionEventEnvelope = z
  .object({
    // v2.17.0 T076: `cancelled` is the terminal frame of a cancelled job.
    kind: z.enum(["progress", "complete", "error", "cancelled"]),
    jobId: z.string().min(1),
    stage: z.string().optional(),
    step: z.number().int().optional(),
    totalSteps: z.number().int().optional(),
    preview: z.string().optional(),
    conditioningPreview: z.string().optional(),
    offloadStrategy: z.string().optional(),
    outputPath: z.string().optional(),
    outputId: z.string().min(1).optional(),
    outputHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    png: z.string().optional(),
    message: z.string().optional(),
    // v2.17.0 T076 (DF-92): typed refusal reason beside the readable message.
    errorKind: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/).optional(),
  })
  .strict();
export type DiffusionEventEnvelopeT = z.infer<typeof DiffusionEventEnvelope>;

// v2.17.0 T076 (DF-168 / DF-180 / DF-185): native-channel media job stream.
export const DiffusionJobStreamRequest = z
  .object({
    jobId: z.string().min(1),
    /** Deliver frames with a sequence number above this one. */
    afterSeq: z.number().int().nonnegative().default(0),
    /** Renderer-chosen id, so `diffusion.job.unsubscribe` can end this stream. */
    subscriptionId: z.string().min(1).max(128),
  })
  .strict();
export const MediaJobEventFrame = z
  .object({
    jobId: z.string().min(1),
    seq: z.number().int().positive(),
    event: z.unknown(),
  })
  .strict();
export type MediaJobEventFrameT = z.infer<typeof MediaJobEventFrame>;
export const DiffusionJobStreamResponse = z
  .object({
    jobId: z.string().min(1),
    lastSeq: z.number().int().nonnegative(),
    terminal: z.boolean(),
    reason: z.enum(["terminal", "unsubscribed", "window"]),
  })
  .strict();
export type DiffusionJobStreamResponseT = z.infer<typeof DiffusionJobStreamResponse>;
export const DiffusionJobUnsubscribeRequest = z
  .object({ subscriptionId: z.string().min(1).max(128) })
  .strict();
export const DiffusionJobUnsubscribeResponse = z
  .object({ ok: z.literal(true), active: z.boolean() })
  .strict();

export const DiffusionDrainEventsRequest = z
  .object({ jobId: z.string().min(1) })
  .strict();
export const DiffusionDrainEventsResponse = z
  .object({ events: z.array(DiffusionEventEnvelope) })
  .strict();
export type DiffusionDrainEventsResponseT = z.infer<
  typeof DiffusionDrainEventsResponse
>;

export const DiffusionEmptyRequest = z.object({}).strict();

export const MediaRuntimeStateResponse = z
  .object({
    state: z.enum(["ready", "repairable", "repairing", "failed"]),
    code: z.string(),
    message: z.string(),
    retryable: z.boolean(),
    progress: z.number().min(0).max(1),
    details: z.string().optional(),
    logPath: z.string(),
  })
  .strict();
export type MediaRuntimeStateResponseT = z.infer<typeof MediaRuntimeStateResponse>;
export const MediaRuntimeOpenLogResponse = z.object({ opened: z.boolean() }).strict();

// v2.2.0 Phase 2 (2.4) -- GPU telemetry sample for the status widget.
// v2.2.0 Phase 3 (3.2) -- installed skills listing for Settings > Skills.
// v2.2.0 Phase 5 (5.1) -- chat explorer persistence.
const ChatFolderDto = z.object({
  id: z.string(),
  parentId: z.string().nullable(),
  name: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  color: z.string().nullable().optional(),
  icon: z.string().nullable().optional(),
});
const ChatChatDto = z.object({
  id: z.string(),
  folderId: z.string().nullable(),
  title: z.string(),
  modelId: z.string(),
  contextScopeId: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  messageCount: z.number(),
  persona: z.string().nullable().optional(),
  userRenamed: z.boolean().optional(),
  forkedFromChatId: z.string().nullable().optional(),
  forkedFromMessageId: z.string().nullable().optional(),
  activeLeafChatId: z.string().nullable().optional(),
  parentUnresolved: z.boolean().optional(),
});
const ChatMessageDto = z.object({
  id: z.string(),
  chatId: z.string(),
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  attachments: z.array(z.string()),
  createdAt: z.number(),
  inputTokens: z.number().int().nonnegative().nullable().optional(),
  reasoningTokens: z.number().int().nonnegative().nullable().optional(),
  reasoningText: z.string().max(65_536).nullable().optional(),
  outputTokens: z.number().int().nonnegative().nullable().optional(),
  tokensEstimated: z.boolean().optional(),
  requestUsage: RequestTokenUsageSchema.optional(),
  messageUsage: MessageTokenUsageSchema.optional(),
  turnState: TurnStreamState.optional(),
  nativeHistory: TranscriptNativeHistorySchema.optional(),
});
// The tree is recursive; validate the leaf shapes and pass the nesting
// through rather than fighting zod's recursive typing for an internal DTO.
export const ChatExplorerTreeRequest = z.object({}).strict();
export const ChatExplorerTreeResponse = z.object({ tree: z.unknown().optional() });
export const ChatExplorerCreateFolderRequest = z
  .object({ parentId: z.string().nullable(), name: z.string().min(1) })
  .strict();
export const ChatExplorerFolderResponse = ChatFolderDto;
export const ChatExplorerSetFolderColorRequest = z
  .object({ id: z.string().min(1), color: z.string().regex(/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i).nullable() })
  .strict();
export const ChatExplorerRenameFolderRequest = z
  .object({ id: z.string(), name: z.string().min(1) })
  .strict();
export const ChatExplorerMoveFolderRequest = z
  .object({ id: z.string(), parentId: z.string().nullable() })
  .strict();
export const ChatExplorerIdRequest = z.object({ id: z.string() }).strict();
export const ChatExplorerOkResponse = z.object({ ok: z.literal(true) });
export const ChatExplorerCreateChatRequest = z
  .object({
    folderId: z.string().nullable(),
    title: z.string().min(1),
    modelId: z.string().min(1),
  })
  .strict();
export const ChatExplorerChatResponse = ChatChatDto;
export const ChatExplorerForkRequest = z
  .object({ chatId: z.string().min(1), messageId: z.string().min(1) })
  .strict();
export const ChatExplorerSetActiveLeafRequest = z
  .object({ chatId: z.string().min(1), leafChatId: z.string().min(1) })
  .strict();
const ChatCompactMessage = z.object({
  id: z.string(),
  role: z.string(),
  content: z.string(),
});
export const ChatCompactRequest = z
  .object({
    actor: z.string().min(1),
    streaming: z.boolean(),
    summary: z.string(),
    messages: z.array(ChatCompactMessage).max(500),
  })
  .strict();
export const ChatCompactResponse = z.object({
  ok: z.boolean(),
  reason: z.string().optional(),
  messages: z.array(ChatCompactMessage),
});
export const ChatCompactUndoRequest = z
  .object({
    current: z.array(ChatCompactMessage).max(500),
    snapshot: z.array(ChatCompactMessage).max(500),
  })
  .strict();
export const ChatExplorerRenameChatRequest = z
  .object({
    id: z.string(),
    title: z.string().min(1),
    byUser: z.boolean().optional(),
  })
  .strict();
export const ChatExplorerMoveChatRequest = z
  .object({ id: z.string(), folderId: z.string().nullable() })
  .strict();
export const ChatExplorerSetPersonaRequest = z
  .object({ id: z.string(), persona: z.string().nullable() })
  .strict();
export const ChatExplorerAppendMessageRequest = z
  .object({
    chatId: z.string(),
    expectedOwner: TranscriptOwnerSchema.optional(),
    id: z.string().min(1).optional(),
    createdAt: z.number().int().nonnegative().optional(),
    role: z.enum(["user", "assistant"]),
    content: z.string(),
    attachments: z.array(z.string()).optional(),
    inputTokens: z.number().int().nonnegative().nullable().optional(),
    reasoningTokens: z.number().int().nonnegative().nullable().optional(),
    reasoningText: z.string().max(65_536).nullable().optional(),
    outputTokens: z.number().int().nonnegative().nullable().optional(),
    tokensEstimated: z.boolean().optional(),
    requestUsage: RequestTokenUsageSchema.optional(),
    messageUsage: MessageTokenUsageSchema.optional(),
    turnState: TurnStreamState.optional(),
    nativeHistory: TranscriptNativeHistorySchema.optional(),
  })
  .strict();
export const TranscriptReadRequest = z.object({ chatId: z.string().min(1) }).strict();
export const TranscriptWriteRequest = z.object({ owner: TranscriptOwnerSchema, messages: z.array(ChatExplorerAppendMessageRequest).max(100_000) }).strict();
export const TranscriptUndoRequest = z.object({ owner: TranscriptOwnerSchema, snapshotId: z.string().min(1) }).strict();
export const DurableTranscriptResponse = z.object({ owner: TranscriptOwnerSchema, messages: z.array(ChatMessageDto), undoSnapshotId: z.string().min(1).optional() }).strict();
export const TranscriptMutationResponse = z.discriminatedUnion("state", [
  z.object({ state: z.literal("committed"), transcript: DurableTranscriptResponse, snapshotId: z.string().optional() }).strict(),
  z.object({ state: z.literal("conflict"), transcript: DurableTranscriptResponse }).strict(),
]);
export const ChatExplorerListMessagesRequest = z
  .object({ chatId: z.string(), limit: z.number().int().positive().optional() })
  .strict();
export const ChatExplorerListMessagesResponse = z.object({
  messages: z.array(ChatMessageDto),
});
export const ChatExplorerSearchRequest = z
  .object({
    query: z.string(),
    limit: z.number().int().positive().optional(),
    /** v2.17.0 T060: only this folder and its subfolders. */
    folderId: z.string().min(1).optional(),
  })
  .strict();
export const ChatExplorerSearchResponse = z.object({
  hits: z.array(z.unknown()),
});

const StudioPillarSchema = z.enum(["image", "video"]);
export const StudioSessionTreeRequest = z
  .object({ pillar: StudioPillarSchema })
  .strict();
export const StudioSessionTreeResponse = z.object({ tree: z.unknown().optional() });
export const StudioSessionCreateFolderRequest = z
  .object({
    pillar: StudioPillarSchema,
    parentId: z.string().nullable(),
    name: z.string().min(1),
  })
  .strict();
export const StudioSessionFolderResponse = z.object({
  id: z.string(),
  pillar: StudioPillarSchema,
  parentId: z.string().nullable(),
  name: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  color: z.string().nullable().optional(),
  icon: z.string().nullable().optional(),
});
export const StudioSessionRenameFolderRequest = z
  .object({ id: z.string(), name: z.string().min(1) })
  .strict();
export const StudioSessionMoveFolderRequest = z
  .object({ id: z.string(), parentId: z.string().nullable() })
  .strict();
export const StudioSessionIdRequest = z.object({ id: z.string() }).strict();
export const StudioSessionOkResponse = z.object({ ok: z.literal(true) });
export const StudioSessionCreateSessionRequest = z
  .object({
    pillar: StudioPillarSchema,
    folderId: z.string().nullable(),
    title: z.string().min(1),
    modelId: z.string().min(1),
  })
  .strict();
export const StudioSessionSessionResponse = z.object({
  id: z.string(),
  pillar: StudioPillarSchema,
  folderId: z.string().nullable(),
  title: z.string(),
  modelId: z.string(),
  lastOutputRef: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  turnCount: z.number(),
});
export const StudioSessionRenameSessionRequest = z
  .object({ id: z.string(), title: z.string().min(1) })
  .strict();
export const StudioSessionMoveSessionRequest = z
  .object({ id: z.string(), folderId: z.string().nullable() })
  .strict();
export const StudioSessionAppendTurnRequest = z
  .object({
    sessionId: z.string(),
    role: z.enum(["user", "assistant"]),
    content: z.string(),
    mediaRef: z.string().nullable().optional(),
    inputTokens: z.number().int().nonnegative().nullable().optional(),
    reasoningTokens: z.number().int().nonnegative().nullable().optional(),
    reasoningText: z.string().max(65_536).nullable().optional(),
    outputTokens: z.number().int().nonnegative().nullable().optional(),
    tokensEstimated: z.boolean().optional(),
    requestUsage: RequestTokenUsageSchema.optional(),
    messageUsage: MessageTokenUsageSchema.optional(),
    visualUnits: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();
export const StudioSessionTurnResponse = z.object({
  id: z.string(),
  sessionId: z.string(),
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  mediaRef: z.string().nullable(),
  createdAt: z.number(),
  inputTokens: z.number().int().nonnegative().nullable().optional(),
  reasoningTokens: z.number().int().nonnegative().nullable().optional(),
  reasoningText: z.string().max(65_536).nullable().optional(),
  outputTokens: z.number().int().nonnegative().nullable().optional(),
  tokensEstimated: z.boolean().optional(),
  requestUsage: RequestTokenUsageSchema.optional(),
  messageUsage: MessageTokenUsageSchema.optional(),
  visualUnits: z.number().int().nonnegative().nullable().optional(),
});
export const StudioSessionListTurnsRequest = z
  .object({
    sessionId: z.string(),
    limit: z.number().int().positive().optional(),
  })
  .strict();
export const StudioSessionListTurnsResponse = z.object({
  turns: z.array(StudioSessionTurnResponse),
});

// v2.13.0 Phase 5 -- the recipe itself is validated by the shared reducer in
// core/image/ImageEditRecipe.ts; the envelope only bounds identifiers.
const StudioImageTurnRequest = z
  .object({ sessionId: z.string().min(1).max(256), turnId: z.string().min(1).max(256) })
  .strict();
const StudioImageGrantRequest = z.object({ grantId: z.string().uuid() }).strict();
const StudioImageEditIdentity = z
  .object({
    studioSessionId: z.string(),
    studioTurnId: z.string(),
    sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const StudioImageEditState = z.object({
  recipe: z.record(z.string(), z.unknown()),
  capabilities: z.record(z.string(), z.unknown()),
});
export const StudioImageMediaRequest = StudioImageTurnRequest;
export const StudioImageMediaResponse = z.object({ png: z.string().min(1) }).strict();
export const StudioImageEditOpenRequest = StudioImageTurnRequest;
export const StudioImageEditOpenResponse = StudioImageEditState.extend({
  grantId: z.string().uuid(),
  identity: StudioImageEditIdentity,
  png: z.string().min(1),
}).strict();
export const StudioImageEditCommitRequest = StudioImageGrantRequest.extend({
  action: z.unknown().optional(),
  expectedRevision: z.number().int().nonnegative(),
}).strict();
export const StudioImageEditCommitResponse = StudioImageEditState.strict();
export const StudioImageEditRevisionRequest = StudioImageGrantRequest;
export const StudioImageEditRevisionResponse = z
  .object({ revision: z.number().int().nonnegative() })
  .strict();
export const StudioImageEditCloseRequest = StudioImageGrantRequest;
export const StudioImageEditCloseResponse = z.object({ ok: z.literal(true) }).strict();
export const StudioImageEditCheckpointsRequest = StudioImageGrantRequest.extend({ beforeId: z.string().uuid().optional() }).strict();
export const StudioImageEditCheckpointsResponse = z.object({ checkpoints: z.array(z.object({
  id: z.string().uuid(), createdAt: z.number().int().nonnegative(), callerId: z.string(), runId: z.string(),
  revision: z.number().int().nonnegative(), cursor: z.number().int().nonnegative(), commands: z.number().int().nonnegative(),
}).strict()) }).strict();
export const StudioImageEditRestoreRequest = StudioImageGrantRequest.extend({
  checkpointId: z.string().uuid(), expectedRevision: z.number().int().nonnegative(),
}).strict();
export const StudioImageEditRestoreResponse = StudioImageEditState.strict();
export const StudioImageRenderClaimRequest = z.object({}).strict();
export const StudioImageRenderClaimResponse = z
  .object({
    request: z
      .object({
        requestId: z.string().uuid(),
        // v2.17.0 T078: the claimant's one-time token and the request binding; the answer echoes both.
        claimToken: z.string().uuid(),
        binding: z.string().regex(/^[a-f0-9]{64}$/),
        purpose: z.enum(["preview", "export"]),
        revision: z.number().int().nonnegative(),
        sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
        width: z.number().int().positive(),
        height: z.number().int().positive(),
        adjustments: z.record(z.string(), z.number()),
        marks: z.array(z.record(z.string(), z.unknown())),
        png: z.string().min(1),
      })
      .strict()
      .nullable(),
  })
  .strict();
export const StudioImageRenderCompleteRequest = z
  .object({
    requestId: z.string().uuid(),
    claimToken: z.string().uuid(),
    binding: z.string().regex(/^[a-f0-9]{64}$/),
    ok: z.boolean(),
    png: z.string().max(48 * 1024 * 1024).optional(),
    message: z.string().max(2000).optional(),
  })
  .strict();
export const StudioImageRenderCompleteResponse = z.object({ accepted: z.boolean() }).strict();

// v2.2.0 Phase 5 (5.3) -- auto-title a chat from its first message.
export const ChatGenerateTitleRequest = z
  .object({
    chatId: z.string(),
    firstMessage: z.string().min(1),
    modelId: z.string().optional(),
  })
  .strict();
export const ChatGenerateTitleResponse = z.object({
  title: z.string(),
  /** "model" when a local model produced it, "fallback" when derived locally. */
  source: z.enum(["model", "fallback"]),
});

// v2.2.0 Phase 8 (DF-16) -- move local data to another machine.
const TransferCategoryId = z.enum([
  "preferences",
  "chats",
  "harness",
  "generations",
  "agentic",
  "credentials",
]);

export const DataCategoriesRequest = z.object({}).strict();
export const DataCategoriesResponse = z.object({
  categories: z.array(
    z.object({
      id: TransferCategoryId,
      label: z.string(),
      description: z.string(),
      sensitive: z.boolean().optional(),
    }),
  ),
});

export const DataExportRequest = z
  .object({
    categories: z.array(TransferCategoryId).min(1),
    outPath: z.string().min(1),
    // Defaults to false on purpose: credentials must be an explicit choice at
    // the call site, never something a missing field turns on.
    includeCredentials: z.boolean().optional(),
  })
  .strict();
export const DataExportResponse = z.object({
  path: z.string(),
  bytes: z.number(),
  empty: z.array(TransferCategoryId),
});

export const DataImportRequest = z
  .object({
    archivePath: z.string().min(1),
    dryRun: z.boolean().optional(),
    categories: z.array(TransferCategoryId).optional(),
    // v2.17.0 T090: archived credentials are restored only on this explicit opt-in.
    includeCredentials: z.boolean().optional(),
  })
  .strict();
export const DataImportResponse = z.object({
  applied: z.array(TransferCategoryId),
  skipped: z.array(TransferCategoryId),
  dryRun: z.boolean(),
  backupPath: z.string().nullable(),
  // v2.17.0 T090: true when verified store files are staged for the next start.
  restartRequired: z.boolean(),
  attemptId: z.string().nullable(),
});

// v2.17.0 T090: whether a restore waits for a restart, and how the last one ended.
export const DataRestoreStatusRequest = z.object({}).strict();
export const DataRestoreStatusResponse = z.object({
  pending: z.boolean(),
  last: z
    .object({
      status: z.enum(["restored", "rolled-back", "refused"]),
      attemptId: z.string().nullable(),
      categories: z.array(z.string()),
      backupPath: z.string().nullable(),
      finishedAt: z.string(),
      error: z.string().optional(),
    })
    .nullable(),
});

export const SkillsListRequest = z.object({}).strict();
export const SkillsListResponse = z.object({
  skills: z.array(
    z.object({
      id: z.string(),
      displayName: z.string(),
      category: z.string().optional(),
      path: z.string(),
      tags: z.array(z.string()).optional(),
      active: z.boolean().optional(),
      quarantine: z
        .object({
          decision: z.enum(["block", "warn", "pass"]),
          findings: z.array(
            z.object({
              ruleId: z.string(),
              severity: z.enum(["high", "medium", "low"]),
              message: z.string(),
              source: z.string(),
              line: z.number(),
              excerpt: z.string(),
            }),
          ),
        })
        .optional(),
      provenance: z.object({
        source: z.enum(["builtin", "user", "nexus-hub"]),
        tag: z.string().optional(),
        contentHash: z.string(),
      }),
    }),
  ),
  /** Non-null when the catalog exists but could not be parsed. */
  error: z.string().nullable(),
});

export const SkillsAutoSyncGetRequest = z.object({}).strict();
export const SkillsAutoSyncGetResponse = z.object({ enabled: z.boolean() });
export const SkillsAutoSyncSetRequest = z
  .object({ enabled: z.boolean() })
  .strict();
export const SkillsAutoSyncSetResponse = z.object({ enabled: z.boolean() });

// v2.2.0 Phase 3 (3.3) -- hub command discovery for the Agentic composer.
export const CommandsListRequest = z.object({}).strict();
export const CommandsListResponse = z.object({
  commands: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
      // v2.17.0 T049: installed user skills are listed too (`/user/<name>`).
      source: z.enum(["builtin", "nexus-hub", "user"]),
    }),
  ),
  catalogPresent: z.boolean(),
  /** v2.17.0 T049: current `nexus.skills.preferUpstream`, read on every call. */
  preferUpstream: z.boolean().optional(),
});

export const GpuSampleRequest = z.object({}).strict();
export const GpuSampleResponse = z.object({
  sample: z
    .object({
      capturedAt: z.number(),
      device: z.enum(["cuda", "apple", "cpu"]),
      deviceName: z.string(),
      utilizationPct: z.number(),
      totalVramGB: z.number(),
      freeVramGB: z.number(),
      activeModelId: z.string().nullable(),
      queuedJobs: z.number(),
      powerDrawWatts: z.number().nullable().optional(),
      tokensPerWatt: z.number().nullable().optional(),
      joulesPerRequest: z.number().nullable().optional(),
      energyStatus: z.enum(["available", "unavailable"]).optional(),
    })
    .nullable(),
});

export const DiffusionWorkflowExtractRequest = z
  .object({ pngBase64: z.string().min(1) })
  .strict();
export const DiffusionWorkflowExtractResponse = z
  .object({
    workflow: z
      .object({
        tool: z.string(),
        version: z.string(),
        mode: DiffusionMode,
        prompt: z.string(),
        negativePrompt: z.string().optional(),
        modelId: z.string(),
        width: z.number(),
        height: z.number(),
        steps: z.number(),
        cfgScale: z.number(),
        sampler: z.string(),
        seed: z.number(),
        timestamp: z.string(),
        schemaVersion: z.number().optional(),
        diffusionTier: z.string().optional(),
        loras: z.array(DiffusionLoRA).optional(),
        controlNet: DiffusionControlNet.optional(),
      })
      .passthrough()
      .nullable(),
  })
  .strict();
export type DiffusionWorkflowExtractResponseT = z.infer<
  typeof DiffusionWorkflowExtractResponse
>;

// ---- Video pipeline (Phase 7) -----------------------------------------------

export const VideoMode = z.enum(["text2video", "image2video", "audio2video"]);
export type VideoModeT = z.infer<typeof VideoMode>;

export const VideoFps = z.union([z.literal(12), z.literal(16), z.literal(24)]);
export type VideoFpsT = z.infer<typeof VideoFps>;

const VideoResolutionTuple = z.union([
  z.tuple([z.literal(854), z.literal(480)]),
  z.tuple([z.literal(1280), z.literal(720)]),
]);
export type VideoResolutionTupleT = z.infer<typeof VideoResolutionTuple>;

const VideoContinueFrom = z
  .object({
    priorJobId: z.string().min(1),
    lastFramePath: z.string().min(1).optional(),
    segmentIndex: z.number().int().min(0),
    segmentCount: z.number().int().min(1),
  })
  .strict();

const VideoBase = z.object({
  modelId: z.string().min(1),
  prompt: z.string().min(1).max(4000),
  negativePrompt: z.string().max(4000).optional(),
  width: z.union([z.literal(854), z.literal(1280)]),
  height: z.union([z.literal(480), z.literal(720)]),
  durationSeconds: z.number().int().min(1).max(10),
  fps: VideoFps,
  steps: z.number().int().min(1).max(150),
  cfgScale: z.number().min(0).max(30),
  sampler: DiffusionSampler.default("euler_a"),
  seed: z.number().int().nonnegative(),
  latentPreview: z.boolean().default(true),
  continueFrom: VideoContinueFrom.optional(),
  maxCacheVramGB: z.number().positive().optional(),
  maxCacheRamGB: z.number().positive().optional(),
  workingMemReserveGB: z.number().nonnegative().optional(),
  layerStreaming: z.boolean().optional(),
});

export const DiffusionVideoText2VideoRequest = VideoBase.strict();
export type DiffusionVideoText2VideoRequestT = z.infer<
  typeof DiffusionVideoText2VideoRequest
>;

export const DiffusionVideoImage2VideoRequest = VideoBase.extend({
  sourceImage: z.string().min(1),
}).strict();
export type DiffusionVideoImage2VideoRequestT = z.infer<
  typeof DiffusionVideoImage2VideoRequest
>;

export const DiffusionVideoAudio2VideoRequest = VideoBase.extend({
  durationSeconds: z.number().int().min(1).max(60),
  sourceImage: z.string().min(1),
  sourceAudio: z.string().min(1),
  confirmLocalAvatar: z.literal(true),
  diffusionTier: z
    .enum(["diffusion-low", "diffusion-mid", "diffusion-high", "diffusion-pro"])
    .optional(),
  vramGB: z.number().nonnegative().optional(),
  weightRepo: z.string().min(1).optional(),
}).strict();
export type DiffusionVideoAudio2VideoRequestT = z.infer<
  typeof DiffusionVideoAudio2VideoRequest
>;

export const DiffusionVideoJobAccepted = z
  .object({
    jobId: z.string().min(1),
    mode: VideoMode,
    offloadStrategy: z.string().optional(),
    estimatedSeconds: z.number().nonnegative().optional(),
    frameCount: z.number().int().nonnegative().optional(),
    provenance: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type DiffusionVideoJobAcceptedT = z.infer<
  typeof DiffusionVideoJobAccepted
>;

export const DiffusionVideoWorkflow = z
  .object({
    tool: z.string(),
    version: z.string(),
    kind: z.literal("video"),
    mode: VideoMode,
    modelId: z.string(),
    prompt: z.string(),
    negativePrompt: z.string().optional(),
    width: z.number(),
    height: z.number(),
    durationSeconds: z.number(),
    fps: z.number(),
    frameCount: z.number(),
    steps: z.number(),
    cfgScale: z.number(),
    sampler: z.string(),
    seed: z.number(),
    timestamp: z.string(),
    sourceImageHash: z.string().optional(),
    sourceAudioHash: z.string().optional(),
  })
  .passthrough();
export type DiffusionVideoWorkflowT = z.infer<typeof DiffusionVideoWorkflow>;

export const DiffusionVideoWorkflowExtractRequest = z
  .object({ mp4Path: z.string().min(1) })
  .strict();

export const DiffusionVideoWorkflowExtractResponse = z
  .object({ workflow: DiffusionVideoWorkflow.nullable() })
  .strict();
export type DiffusionVideoWorkflowExtractResponseT = z.infer<
  typeof DiffusionVideoWorkflowExtractResponse
>;

// v2.17.0 T077 (DF-184, NI-8, MT-24): clip inspection, Save As and last frame.
// Refusals are thrown as `<code>: <message>` (see video/videoAssets.ts).
export const VideoAssetInspectRequest = z
  .object({ mp4Path: z.string().min(1).max(4096) })
  .strict();
export const VideoAssetInspectResponse = z
  .object({
    state: z.enum([
      "ok",
      "video-asset-missing",
      "video-asset-outside-scope",
      "video-asset-empty",
      "video-asset-invalid",
    ]),
    message: z.string(),
    bytes: z.number().int().nonnegative().optional(),
  })
  .strict();
export const VideoAssetSaveAsRequest = z
  .object({
    mp4Path: z.string().min(1).max(4096),
    destinationPath: z.string().min(1).max(4096),
  })
  .strict();
export const VideoAssetSaveAsResponse = z
  .object({
    path: z.string(),
    bytes: z.number().int().positive(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export const VideoAssetLastFrameRequest = z
  .object({ mp4Path: z.string().min(1).max(4096) })
  .strict();
export const VideoAssetLastFrameResponse = z
  .object({
    png: z.string().min(1),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    bytes: z.number().int().positive(),
  })
  .strict();

// v2.17.0 T079 (DF-46, DF-103): a restored clip's verified store identity.
export const VideoOutputResolveRequest = z
  .object({ mp4Path: z.string().min(1).max(4096) })
  .strict();
export const VideoOutputResolveResponse = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("ok"),
      jobId: z.string().min(1),
      outputId: z.string().min(1),
      outputHash: z.string().regex(/^[a-f0-9]{64}$/),
      width: z.number().nullable(),
      height: z.number().nullable(),
      fps: z.number().nullable(),
    })
    .strict(),
  z.object({ state: z.enum(["missing", "unknown", "mismatch"]), message: z.string() }).strict(),
]);

// ---- v2.1.0 Phase 3 -- generation queue ------------------------------------

export const GenerationJobState = z.enum([
  "queued",
  "running",
  "interrupted",
  "done",
  "failed",
]);
export const GenerationJobPriority = z.enum(["interactive", "batch"]);
export const GenerationPillar = z.enum(["image", "video"]);

export const VideoEnhancementFrameRate = z
  .object({
    numerator: z.number().int().positive().safe(),
    denominator: z.number().int().positive().safe(),
  })
  .strict();

export const VideoEnhancementSource = z
  .object({
    path: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    sizeBytes: z.number().int().positive().safe(),
    durationSeconds: z.number().finite().positive(),
    width: z.number().int().positive().safe(),
    height: z.number().int().positive().safe(),
    frameRate: VideoEnhancementFrameRate,
  })
  .strict();

const VideoEnhancementRequestCommon = {
  requestId: z.string().uuid(),
  parentJobId: z.string().min(1).max(256),
  source: VideoEnhancementSource,
  requestedAt: z.string().datetime({ offset: true }),
  timeoutMs: z.number().int().min(60_000).max(86_400_000),
} as const;

export const VideoEnhancementRequest = z.discriminatedUnion("mode", [
  z
    .object({
      ...VideoEnhancementRequestCommon,
      mode: z.literal("upscale"),
      upscalePreset: z.enum([
        "animation-upscale-2x",
        "animation-upscale-4x",
        "general-upscale-4x",
      ]),
    })
    .strict(),
  z
    .object({
      ...VideoEnhancementRequestCommon,
      mode: z.literal("interpolate"),
      interpolationPreset: z.literal("smooth-2x"),
    })
    .strict(),
  z
    .object({
      ...VideoEnhancementRequestCommon,
      mode: z.literal("upscale_interpolate"),
      upscalePreset: z.enum([
        "animation-upscale-2x",
        "animation-upscale-4x",
        "general-upscale-4x",
      ]),
      interpolationPreset: z.literal("smooth-2x"),
    })
    .strict(),
]);
export type VideoEnhancementRequestT = z.infer<typeof VideoEnhancementRequest>;

export const GenerationEnhancementMetadata = z
  .object({
    request: VideoEnhancementRequest,
    sourceOutputId: z.string().min(1),
    backendId: z.string().min(1),
  })
  .strict();
export type GenerationEnhancementMetadataT = z.infer<
  typeof GenerationEnhancementMetadata
>;

const VideoEnhancementPresetAvailability = z
  .object({
    state: z.enum(["available", "unavailable", "unverified"]),
    reason: z.string().nullable(),
  })
  .strict();

const VideoEnhancementCapabilityReason = z.enum([
  "missing_configuration",
  "invalid_path",
  "unsupported_platform",
  "unsupported_architecture",
  "process_host_unavailable",
  "cpu_probe_failed",
  "missing_avx2",
  "incompatible_version",
  "incompatible_grammar",
  "probe_timeout",
  "probe_failed",
  "no_vulkan_device",
  "model_unavailable",
  "internal_error",
]);

const VideoEnhancementCapabilityBase = {
  backend: z
    .object({
      id: z.string().min(1),
      compatibilityId: z.string().min(1),
      version: z.string().min(1),
      executableSha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .nullable(),
      provenance: z.literal("user-supplied-unverified"),
      configurationSource: z.enum(["environment", "setting"]).nullable(),
    })
    .strict(),
  platform: z
    .object({
      os: z.enum(["win32", "linux", "darwin", "other"]),
      architecture: z.enum(["x64", "arm64", "other"]),
      avx2: z.enum(["available", "unavailable", "unknown"]),
    })
    .strict(),
  devices: z.array(
    z
      .object({
        id: z.number().int().nonnegative().safe(),
        type: z.enum(["discrete_gpu", "integrated_gpu"]),
        name: z.string().min(1),
        selected: z.boolean(),
      })
      .strict(),
  ),
  presets: z
    .object({
      "animation-upscale-2x": VideoEnhancementPresetAvailability,
      "animation-upscale-4x": VideoEnhancementPresetAvailability,
      "general-upscale-4x": VideoEnhancementPresetAvailability,
      "smooth-2x": VideoEnhancementPresetAvailability,
    })
    .strict(),
  probedAt: z.string().datetime({ offset: true }),
  diagnostic: z.string().nullable(),
} as const;

export const VideoEnhancementCapability = z.discriminatedUnion("status", [
  z
    .object({
      ...VideoEnhancementCapabilityBase,
      status: z.literal("ready"),
      reason: z.null(),
    })
    .strict(),
  z
    .object({
      ...VideoEnhancementCapabilityBase,
      status: z.literal("unavailable"),
      reason: VideoEnhancementCapabilityReason,
    })
    .strict(),
  z
    .object({
      ...VideoEnhancementCapabilityBase,
      status: z.literal("unsupported"),
      reason: VideoEnhancementCapabilityReason,
    })
    .strict(),
]);

export const VideoEnhancementProgress = z
  .object({
    requestId: z.string().min(1),
    childJobId: z.string().min(1).max(256),
    stage: z.enum([
      "preflight",
      "upscale",
      "interpolate",
      "validate",
      "provenance",
      "publish",
    ]),
    stageIndex: z.number().int().positive().safe(),
    stageCount: z.number().int().positive().safe(),
    processedFrames: z.number().int().nonnegative().safe().optional(),
    totalFrames: z.number().int().positive().safe().optional(),
    percent: z.number().finite().min(0).max(100).optional(),
    processingFps: z.number().finite().nonnegative().optional(),
    elapsedMs: z.number().finite().nonnegative().optional(),
    remainingMs: z.number().finite().nonnegative().optional(),
    message: z.string(),
  })
  .strict();

export const VideoEnhancementRuntimeError = z
  .object({
    code: z.enum([
      "invalid_request",
      "backend_unavailable",
      "unsupported_platform",
      "incompatible_backend",
      "model_unavailable",
      "source_changed",
      "source_invalid",
      "output_conflict",
      "process_timeout",
      "process_failed",
      "cancelled",
      "output_invalid",
      "provenance_failed",
      "publish_failed",
      "internal_error",
      "ineligible_source",
      "id_conflict",
      "invalid_state",
      "not_found",
      "interrupted",
    ]),
    message: z.string().min(1),
    retryable: z.boolean(),
    stage: VideoEnhancementProgress.shape.stage,
    diagnostics: z.string().nullable(),
    terminationConfirmed: z.boolean().nullable(),
  })
  .strict();

export const VideoEnhancementOutput = z
  .object({
    outputId: z.string().min(1).max(256),
    path: z.string().min(1),
    contentHash: z.string().regex(/^[a-f0-9]{64}$/),
    sizeBytes: z.number().int().positive().safe(),
    durationSeconds: z.number().finite().positive(),
    width: z.number().int().positive().safe(),
    height: z.number().int().positive().safe(),
    frameRate: VideoEnhancementFrameRate,
    provenanceRecordId: z.string().min(1).max(256),
    preProvenanceContainerSha256: z.string().regex(/^[a-f0-9]{64}$/),
    publishedContainerSha256: z.string().regex(/^[a-f0-9]{64}$/),
    workflow: z.record(z.string(), z.unknown()),
    durableProvenance: z.record(z.string(), z.unknown()),
  })
  .strict();

export const VideoEnhancementJob = z
  .object({
    childJobId: z.string().min(1).max(256),
    parentJobId: z.string().min(1).max(256),
    sourceOutputId: z.string().min(1).max(256),
    backendId: z.literal("video2x"),
    state: z.enum([
      "queued",
      "running",
      "interrupted",
      "succeeded",
      "failed",
      "cancelled",
      "timed_out",
    ]),
    priority: z.enum(["interactive", "batch"]),
    estimatedVramGB: z.number().finite().positive(),
    request: VideoEnhancementRequest,
    idempotencyKey: z.string().nullable(),
    attempt: z.number().int().positive().safe(),
    retryOfChildJobId: z.string().min(1).max(256).nullable(),
    cancelRequested: z.boolean(),
    progress: VideoEnhancementProgress.nullable(),
    error: VideoEnhancementRuntimeError.nullable(),
    output: VideoEnhancementOutput.nullable(),
    createdAt: z.string().datetime({ offset: true }),
    startedAt: z.string().datetime({ offset: true }).nullable(),
    finishedAt: z.string().datetime({ offset: true }).nullable(),
  })
  .strict();

const VideoEnhancementEnqueueCommon = {
  parentJobId: z.string().min(1).max(256),
  sourceOutputId: z.string().min(1).max(256),
  timeoutMs: z.number().int().min(60_000).max(86_400_000).optional(),
  priority: z.enum(["interactive", "batch"]).optional(),
  idempotencyKey: z.string().min(1).max(256).optional(),
  retryOfChildJobId: z.string().min(1).max(256).optional(),
} as const;

export const VideoEnhancementEnqueueRequest = z.discriminatedUnion("mode", [
  z
    .object({
      ...VideoEnhancementEnqueueCommon,
      mode: z.literal("upscale"),
      upscalePreset: z.enum([
        "animation-upscale-2x",
        "animation-upscale-4x",
        "general-upscale-4x",
      ]),
    })
    .strict(),
  z
    .object({
      ...VideoEnhancementEnqueueCommon,
      mode: z.literal("interpolate"),
      interpolationPreset: z.literal("smooth-2x"),
    })
    .strict(),
  z
    .object({
      ...VideoEnhancementEnqueueCommon,
      mode: z.literal("upscale_interpolate"),
      upscalePreset: z.enum([
        "animation-upscale-2x",
        "animation-upscale-4x",
        "general-upscale-4x",
      ]),
      interpolationPreset: z.literal("smooth-2x"),
    })
    .strict(),
]);

export const VideoEnhancementEnqueueResponse = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      created: z.boolean(),
      job: VideoEnhancementJob,
    })
    .strict(),
  z
    .object({ ok: z.literal(false), error: VideoEnhancementRuntimeError })
    .strict(),
]);

export const VideoEnhancementCapabilityRequest = z.object({}).strict();
export const VideoEnhancementCapabilityResponse = z
  .object({ capability: VideoEnhancementCapability })
  .strict();
export const VideoEnhancementListRequest = z
  .object({ parentJobId: z.string().min(1).max(256) })
  .strict();
export const VideoEnhancementListResponse = z
  .object({ jobs: z.array(VideoEnhancementJob) })
  .strict();
export const VideoEnhancementCancelRequest = z
  .object({ childJobId: z.string().min(1).max(256) })
  .strict();
export const VideoEnhancementCancelResponse = z
  .object({ job: VideoEnhancementJob.nullable() })
  .strict();

export const VideoVideo2xPathGetRequest = z.object({}).strict();
export const VideoVideo2xPathGetResponse = z
  .object({
    settingPath: z.string().nullable(),
    envPath: z.string().nullable(),
    configurationSource: z.enum(["environment", "setting"]).nullable(),
  })
  .strict();
export const VideoVideo2xPathSetRequest = z
  .object({ path: z.string().max(4096) })
  .strict();
export const VideoVideo2xPathSetResponse = VideoVideo2xPathGetResponse;

export type VideoEnhancementJobT = z.infer<typeof VideoEnhancementJob>;
export type VideoEnhancementCapabilityT = z.infer<
  typeof VideoEnhancementCapability
>;

export const GenerationBatchSpec = z.union([
  z
    .object({
      kind: z.literal("seed-range"),
      start: z.number(),
      end: z.number(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("prompt-matrix"),
      prompts: z.array(z.string()),
      negatives: z.array(z.string()).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("combined"),
      seedStart: z.number().optional(),
      seedEnd: z.number().optional(),
      prompts: z.array(z.string()).optional(),
      negatives: z.array(z.string()).optional(),
    })
    .strict(),
]);

export const GenerationJobDto = z
  .object({
    id: z.string(),
    pillar: GenerationPillar,
    jobType: z.string(),
    parameters: z.record(z.string(), z.unknown()),
    parentId: z.string().nullable(),
    enhancement: GenerationEnhancementMetadata.nullable(),
    state: GenerationJobState,
    priority: GenerationJobPriority,
    sortOrder: z.number(),
    error: z.string().nullable(),
    threadId: z.string().nullable(),
  })
  .strict();

export const GenerationQueueListRequest = z
  .object({ states: z.array(GenerationJobState).optional() })
  .strict();
export const GenerationQueueListResponse = z
  .object({ jobs: z.array(GenerationJobDto) })
  .strict();

export const GenerationQueueEnqueueRequest = z
  .object({
    id: z.string().min(1).optional(),
    parentId: z.string().min(1).optional(),
    pillar: GenerationPillar,
    jobType: z.string().min(1),
    parameters: z.record(z.string(), z.unknown()),
    priority: GenerationJobPriority.optional(),
    threadId: z.string().optional(),
    batchSpec: GenerationBatchSpec.optional(),
  })
  .strict();
export const GenerationQueueEnqueueResponse = z
  .object({ jobs: z.array(GenerationJobDto) })
  .strict();

export const GenerationQueueCancelRequest = z
  .object({ id: z.string().min(1) })
  .strict();
export const GenerationQueueCancelResponse = z
  .object({ job: GenerationJobDto.nullable() })
  .strict();

export const GenerationQueueReorderRequest = z
  .object({ ids: z.array(z.string().min(1)).min(1) })
  .strict();
export const GenerationQueueReorderResponse = z
  .object({ ok: z.literal(true) })
  .strict();

export const GenerationQueuePendingCountRequest = z.object({}).strict();
export const GenerationQueuePendingCountResponse = z
  .object({ count: z.number().int().nonnegative() })
  .strict();

export const GenerationSchedulerSnapshotRequest = z.object({}).strict();
export const GenerationSchedulerModuleId = z.enum([
  "coding",
  "chat",
  "image",
  "video",
  "tuning",
]);
export const GenerationSchedulerActiveJob = z
  .object({
    id: z.string().min(1),
    moduleId: GenerationSchedulerModuleId,
    jobType: z.string().min(1),
    modelId: z.string().min(1).optional(),
    estimatedVramGB: z.number().nonnegative(),
    startedAt: z.number(),
  })
  .strict();
export type GenerationSchedulerActiveJobT = z.infer<
  typeof GenerationSchedulerActiveJob
>;
export const GenerationSchedulerQueuedJob = z
  .object({
    id: z.string().min(1),
    moduleId: GenerationSchedulerModuleId,
    jobType: z.string().min(1),
    modelId: z.string().min(1).optional(),
    estimatedVramGB: z.number().nonnegative(),
    priority: z.enum(["foreground", "background"]),
    enqueuedAt: z.number(),
  })
  .strict();
export const GenerationSchedulerSnapshotResponse = z
  .object({
    active: GenerationSchedulerActiveJob.nullable(),
    queued: z.array(GenerationSchedulerQueuedJob),
    foregroundModule: GenerationSchedulerModuleId.nullable(),
  })
  .strict();
export const GenerationSchedulerCancelActiveResponse = z
  .object({
    cancelled: z
      .object({ id: z.string().min(1), moduleId: GenerationSchedulerModuleId })
      .nullable(),
  })
  .strict();
export type GenerationSchedulerSnapshotResponseT = z.infer<
  typeof GenerationSchedulerSnapshotResponse
>;

// ---- v2.1.0 Phase 5 -- local fine-tuning pillar -----------------------------

export const TuningProvisionStatus = z.enum([
  "pending",
  "ready",
  "failed",
  "unsupported",
]);
export const TuningJobState = z.enum([
  "queued",
  "running",
  "interrupted",
  "done",
  "failed",
  "quarantined",
  "export-failed",
]);

export const TuningJobDto = z
  .object({
    id: z.string(),
    baseModelId: z.string(),
    datasetId: z.string(),
    datasetPath: z.string(),
    state: TuningJobState,
    error: z.string().nullable(),
    checkpointPath: z.string().nullable(),
    exportPath: z.string().nullable(),
    evalDelta: z.number().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();

export const TuningEmptyRequest = z.object({}).strict();

export const TuningHardwareRequest = z
  .object({
    hostVramGB: z.number().nonnegative().optional(),
    gpuVendor: z.string().min(1).optional(),
  })
  .strict();

export const TuningPinDto = z
  .object({
    name: z.string(),
    version: z.string().optional(),
    license: z.string(),
  })
  .strict();

export const TuningStatusResponse = z
  .object({
    supported: z.boolean(),
    reason: z.string(),
    provisionStatus: TuningProvisionStatus,
    provisionError: z.string().nullable(),
    vramGB: z.number(),
    gpuVendor: z.string(),
    osFamily: z.string(),
    pins: z.array(TuningPinDto),
  })
  .strict();

export const TuningProvisionResponse = TuningStatusResponse.extend({
  ok: z.boolean(),
});

export const TuningPreflightResponse = z
  .object({
    ok: z.boolean(),
    message: z.string(),
  })
  .strict();

export const TuningDatasetBuildRequest = z
  .object({
    sources: z.array(z.string().min(1)).min(1),
    id: z.string().min(1).optional(),
  })
  .strict();

export const TuningSkipReport = z
  .object({
    path: z.string(),
    reason: z.string(),
  })
  .strict();

export const TuningChatTurn = z
  .object({
    role: z.enum(["system", "user", "assistant"]),
    content: z.string(),
  })
  .strict();

export const TuningDatasetBuildResponse = z
  .object({
    id: z.string(),
    outputPath: z.string(),
    written: z.number().int().nonnegative(),
    redacted: z.number().int().nonnegative(),
    skipped: z.array(TuningSkipReport),
    preview: z.array(z.object({ messages: z.array(TuningChatTurn) }).strict()),
  })
  .strict();

export const TuningJobStartRequest = z
  .object({
    id: z.string().min(1).optional(),
    baseModelId: z.string().min(1),
    datasetId: z.string().min(1),
    datasetPath: z.string().min(1),
  })
  .strict();

export const TuningJobStartResponse = z.object({ job: TuningJobDto }).strict();

export const TuningJobListRequest = z
  .object({ states: z.array(TuningJobState).optional() })
  .strict();
export const TuningJobListResponse = z
  .object({ jobs: z.array(TuningJobDto) })
  .strict();

export const TuningJobCancelRequest = z
  .object({ id: z.string().min(1) })
  .strict();
export const TuningJobCancelResponse = z
  .object({ job: TuningJobDto.nullable() })
  .strict();

export const TuningModelsListRequest = z
  .object({ hostVramGB: z.number().nonnegative().optional() })
  .strict();

export const TuningBaseModelDto = z
  .object({
    id: z.string(),
    displayName: z.string(),
    codingEligible: z.boolean(),
    vision: z.boolean(),
    requiredVramGB: z.number().nullable(),
  })
  .strict();

export const TuningModelsListResponse = z
  .object({ models: z.array(TuningBaseModelDto) })
  .strict();

export const AuditActor = z.enum(["app", "planner", "critic", "worker"]);

export const AuditListRequest = z
  .object({
    actor: AuditActor.optional(),
    pillar: z.string().min(1).optional(),
    since: z.string().min(1).optional(),
    until: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  })
  .strict();

export const AuditEventDto = z
  .object({
    id: z.number().int().nonnegative(),
    ts: z.string(),
    actor: AuditActor,
    pillar: z.string(),
    kind: z.string(),
    payload: z.record(z.string(), z.unknown()),
    signature: z.string(),
    trusted: z.boolean(),
  })
  .strict();

export const AuditListResponse = z
  .object({ events: z.array(AuditEventDto) })
  .strict();

export const AuditStatusRequest = z.object({}).strict();

export const AuditStatusResponse = z
  .object({
    eventCount: z.number().int().nonnegative(),
    droppedCount: z.number().int().nonnegative(),
    vaultAvailable: z.boolean(),
  })
  .strict();

export const MediaSampleVideoFramesRequest = z
  .object({
    dataUrl: z.string().min(1),
    maxFrames: z.number().int().min(1).max(24).optional(),
  })
  .strict();
export type MediaSampleVideoFramesRequestT = z.infer<
  typeof MediaSampleVideoFramesRequest
>;

export const MediaSampleVideoFramesResponse = z
  .object({
    frames: z.array(z.string()),
    timedFrames: z.array(z.object({ tMs: z.number().nonnegative(), reason: z.enum(["cue","scene","spread"]) })).optional(),
    transcript: z.array(z.object({
      startMs: z.number(), endMs: z.number(), text: z.string(),
      words: z.array(z.object({ startMs: z.number(), endMs: z.number(), word: z.string() })),
    })).optional(),
    notice: z.string().optional(),
  })
  .strict();
export type MediaSampleVideoFramesResponseT = z.infer<
  typeof MediaSampleVideoFramesResponse
>;

export const CodingParseDocumentStatusRequest = z.object({}).strict();
export const CodingParseDocumentStatusResponse = z
  .object({ enabled: z.boolean() })
  .strict();
export const CodingParseDocumentSetEnabledRequest = z
  .object({ enabled: z.boolean() })
  .strict();
export const CodingParseDocumentSetEnabledResponse = z
  .object({ enabled: z.boolean() })
  .strict();
// ---- v1.1.0 Phase 11 -- VS Code extension surface ---------------------------

export const ModelCapability = z.enum(["chat", "tool-use", "coding"]);
export type ModelCapabilityT = z.infer<typeof ModelCapability>;

export const ModelsListRequest = z
  .object({
    type: z.literal("text").optional(),
    capability: ModelCapability.optional(),
  })
  .strict();
export type ModelsListRequestT = z.infer<typeof ModelsListRequest>;

export const ModelDropdownEntry = z
  .object({
    id: z.string().min(1),
    displayName: z.string().min(1),
    family: ModelFamily,
    capabilities: z.array(ModelCapability),
    recommended: z.boolean(),
  })
  .strict();
export type ModelDropdownEntryT = z.infer<typeof ModelDropdownEntry>;

export const ModelsListResponse = z
  .object({ models: z.array(ModelDropdownEntry) })
  .strict();
export type ModelsListResponseT = z.infer<typeof ModelsListResponse>;

// v1.15.0 Phase 4 (Issue 3) -- Settings > Models registry surface. Returns the
// rich `ListedModelDto` shape (installed / source / sizeBytes / ...), NOT the
// chat-picker `ModelDropdownEntry`. `models.list` reflects the real installed
// set (registry manifests reconciled with Ollama's store + the installer's
// weights tree); install is a streaming job (accept -> drain -> cancel).
export const ModelsEmptyRequest = z.object({}).strict();
export type ModelsEmptyRequestT = z.infer<typeof ModelsEmptyRequest>;

export const ModelListedEntry = z
  .object({
    id: z.string().min(1),
    displayName: z.string().min(1),
    family: z.string().optional(),
    tag: z.string().optional(),
    type: z
      .enum([
        "llm",
        "embed",
        "image",
        "video",
        "audio",
        "controlnet",
        "vae",
        // v1.16.0 Phase 3 (adoption item A5) -- document OCR / parsing.
        "document",
      ])
      .optional(),
    installed: z.boolean(),
    source: z.enum(["registry", "catalog-only", "external"]),
    sizeBytes: z.number().optional(),
    vramGB: z.number().optional(),
    requiredRamGB: z.number().finite().nonnegative().optional(),
    license: z.string().optional(),
    task: z.string().optional(),
    licenseUrl: z.string().optional(),
    licenseNote: z.string().optional(),
    tags: z.array(z.string()).optional(),
    absPath: z.string().optional(),
    toolCallingVerified: z.boolean().optional(),
    toolCallingBenchmark: z
      .object({
        suite: z.string(),
        date: z.string(),
        result: z.string(),
      })
      .strict()
      .optional(),
    activeParams: z.number().optional(),
    totalParams: z.number().optional(),
    /** v2.0.0 Phase 1 -- catalog modalities for Chat image/audio gating. */
    modalities: z.array(z.enum(["text", "image", "audio"])).optional(),
    vision: z.boolean().optional(),
    visualTokenBudget: z
      .object({
        maxImages: z.number().optional(),
        maxPixels: z.number().optional(),
        maxVideoFrames: z.number().optional(),
        maxVideoSeconds: z.number().optional(),
      })
      .strict()
      .optional(),
    hideBelowVramGB: z.number().nonnegative().optional(),
  })
  .strict();
export type ModelListedEntryT = z.infer<typeof ModelListedEntry>;

export const SelectionSnapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    orderedIds: z.array(z.string()),
    recommendedByTask: z.record(z.string(), z.string()).optional(),
    downloadedSinceInstall: z.array(z.string()).optional(),
  })
  .strict();

export const ModelsRegistryListResponse = z
  .object({
    models: z.array(ModelListedEntry),
    catalogStatus: z.string().optional(),
    catalogHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    hostRamGB: z.number().finite().positive().nullable().optional(),
    selection: SelectionSnapshotSchema.nullable().optional(),
  })
  .strict();
export type ModelsRegistryListResponseT = z.infer<
  typeof ModelsRegistryListResponse
>;

export const ModelsRemoveRequest = z.object({ id: z.string().min(1) }).strict();
export type ModelsRemoveRequestT = z.infer<typeof ModelsRemoveRequest>;

export const ModelsOkResponse = z.object({ ok: z.literal(true) }).strict();
export type ModelsOkResponseT = z.infer<typeof ModelsOkResponse>;

// v2.17.0 T051 (DF-174): pin state, persisted as `nexus.llm.modelPins`.
export const ModelsPinRequest = z.object({ id: z.string().min(1).max(256), pinned: z.boolean() }).strict();
export type ModelsPinRequestT = z.infer<typeof ModelsPinRequest>;
export const ModelsPinsResponse = z.object({ pinned: z.array(z.string()) }).strict();
export type ModelsPinsResponseT = z.infer<typeof ModelsPinsResponse>;

// v2.17.0 T075 (NI-6): installed LoRA files for the Image Studio picker.
export const ImageLorasResponse = z
  .object({
    root: z.string(),
    loras: z.array(
      z
        .object({
          id: z.string().regex(/^lora:.+/),
          displayName: z.string().min(1),
          sizeBytes: z.number().int().nonnegative(),
        })
        .strict(),
    ),
  })
  .strict();
export type ImageLorasResponseT = z.infer<typeof ImageLorasResponse>;

// v2.4.8 follow-up: Ollama residency (`/api/ps`) and a warm-up load.
export const ModelsResidentResponse = z.object({
  models: z.array(
    z.object({
      name: z.string(),
      sizeBytes: z.number(),
      sizeVramBytes: z.number(),
      displayName: z.string().optional(),
    }),
  ),
});
export type ModelsResidentResponseT = z.infer<typeof ModelsResidentResponse>;

export const ModelsWarmRequest = z.object({ modelId: z.string().min(1) }).strict();
export type ModelsWarmRequestT = z.infer<typeof ModelsWarmRequest>;
export const ModelsWarmResponse = z.object({ ok: z.boolean(), status: z.number() });
export type ModelsWarmResponseT = z.infer<typeof ModelsWarmResponse>;

export const ModelsDiskUsageResponse = z
  .object({
    usedBytes: z.number(),
    modelBytes: z.number(),
    freeBytes: z.number().nullable(),
    capacityBytes: z.number().nullable(),
    measurementPath: z.string(),
    measuredAt: z.string(),
  })
  .strict();
export type ModelsDiskUsageResponseT = z.infer<typeof ModelsDiskUsageResponse>;

export const ModelsInstallRequest = z
  .object({ id: z.string().min(1) })
  .strict();
export type ModelsInstallRequestT = z.infer<typeof ModelsInstallRequest>;

export const ModelsInstallAccepted = z
  .object({ jobId: z.string().min(1) })
  .strict();
export type ModelsInstallAcceptedT = z.infer<typeof ModelsInstallAccepted>;

export const ModelsInstallEvent = z
  .object({
    kind: z.enum(["progress", "complete", "error"]),
    id: z.string(),
    bytes: z.number().optional(),
    total: z.number().nullable().optional(),
    message: z.string().optional(),
  })
  .strict();
export type ModelsInstallEventT = z.infer<typeof ModelsInstallEvent>;

export const ModelsInstallDrainRequest = z
  .object({ jobId: z.string().min(1) })
  .strict();
export type ModelsInstallDrainRequestT = z.infer<
  typeof ModelsInstallDrainRequest
>;

export const ModelsInstallDrainResponse = z
  .object({ events: z.array(ModelsInstallEvent), done: z.boolean() })
  .strict();
export type ModelsInstallDrainResponseT = z.infer<
  typeof ModelsInstallDrainResponse
>;

export const ModelsInstallCancelRequest = z
  .object({ jobId: z.string().min(1) })
  .strict();
export type ModelsInstallCancelRequestT = z.infer<
  typeof ModelsInstallCancelRequest
>;

// v1.16.0 Phase 1 (adoption item A1) -- local serving gateway. `serving.status`
// reports whether the loopback OpenAI/Anthropic API is enabled and listening,
// plus the base URL + local token the Settings section lets the user copy into
// another tool. `serving.setEnabled` persists the opt-in and reconciles the
// listener (enable -> bind, disable -> close; with it off NO port is bound).
export const ServingEmptyRequest = z.object({}).strict();
export type ServingEmptyRequestT = z.infer<typeof ServingEmptyRequest>;

export const ServingStatusResponse = z
  .object({
    enabled: z.boolean(),
    running: z.boolean(),
    host: z.string().min(1),
    port: z.number().int().positive(),
    baseUrl: z.string().min(1),
    /** The local bearer token. Masked in the UI by default; never logged. */
    token: z.string(),
  })
  .strict();
export type ServingStatusResponseT = z.infer<typeof ServingStatusResponse>;

export const ServingSetEnabledRequest = z
  .object({ enabled: z.boolean() })
  .strict();
export type ServingSetEnabledRequestT = z.infer<
  typeof ServingSetEnabledRequest
>;

// v1.18.0 Phase 5 (OI-A3) -- ACP agent on the shared loopback listener.
export const AcpEmptyRequest = z.object({}).strict();
export type AcpEmptyRequestT = z.infer<typeof AcpEmptyRequest>;

export const AcpStatusResponse = z
  .object({
    enabled: z.boolean(),
    running: z.boolean(),
    host: z.string().min(1),
    port: z.number().int().positive(),
    /** `http://<host>:<port>/acp` -- JSON-RPC endpoint. */
    endpoint: z.string().min(1),
    token: z.string(),
  })
  .strict();
export type AcpStatusResponseT = z.infer<typeof AcpStatusResponse>;

export const AcpSetEnabledRequest = z.object({ enabled: z.boolean() }).strict();
export type AcpSetEnabledRequestT = z.infer<typeof AcpSetEnabledRequest>;

// v1.16.0 Phase 2 (adoption item A2) -- per-model inference analytics for the
// Traces panel. Every metric is nullable on purpose: a backend that reports no
// token counts yields null, never a zero that would silently skew an average.
// `tokenSource` says whether counts were backend-reported, locally estimated, or
// unavailable -- the same "sensor missing" discriminator convention as
// `energyStatus`.
export const MetricsEmptyRequest = z.object({}).strict();
export type MetricsEmptyRequestT = z.infer<typeof MetricsEmptyRequest>;

export const TokenSourceSchema = z.enum([
  "reported",
  "estimated",
  "unavailable",
]);

export const InferenceMetricEntry = z
  .object({
    model: z.string(),
    adapter: z.string().nullable(),
    promptTokens: z.number().nullable(),
    completionTokens: z.number().nullable(),
    tokenSource: TokenSourceSchema,
    ttftMs: z.number().nullable(),
    totalMs: z.number(),
    tokensPerSec: z.number().nullable(),
    memoryBytes: z.number().nullable(),
    at: z.number(),
  })
  .strict();
export type InferenceMetricEntryT = z.infer<typeof InferenceMetricEntry>;

export const PerModelMetricSummary = z
  .object({
    model: z.string(),
    requestCount: z.number(),
    totalTokens: z.number(),
    avgTokensPerSec: z.number().nullable(),
    medianTtftMs: z.number().nullable(),
    lastMemoryBytes: z.number().nullable(),
    lastAt: z.number(),
    allCountsReported: z.boolean(),
  })
  .strict();
export type PerModelMetricSummaryT = z.infer<typeof PerModelMetricSummary>;

export const MetricsInferenceResponse = z
  .object({
    perModel: z.array(PerModelMetricSummary),
    recent: z.array(InferenceMetricEntry),
  })
  .strict();
export type MetricsInferenceResponseT = z.infer<
  typeof MetricsInferenceResponse
>;

// v1.16.0 Phase 3 (adoption item A5) -- document OCR / parsing. A parse is a
// long-running job: accept (-> jobId) -> drain (progress + terminal result) ->
// cancel, following the models-install pattern rather than the diffusion one,
// so the IPC channel never blocks for the length of a multi-page parse.
export const OcrEmptyRequest = z.object({}).strict();
export type OcrEmptyRequestT = z.infer<typeof OcrEmptyRequest>;

/** Which backend serves a request. Absent means "the portable default". */
export const OcrEngineName = z.enum(["rapidocr", "unlimited-ocr", "stub"]);
export type OcrEngineNameT = z.infer<typeof OcrEngineName>;

export const OcrEngineAvailability = z
  .object({ available: z.boolean(), reason: z.string() })
  .strict();

/**
 * Per-engine availability with a REASON, so the desktop can explain why a model
 * is unusable on this host ("needs an NVIDIA GPU", "not installed") instead of
 * failing opaquely.
 */
export const OcrHealthResponse = z
  .object({
    ok: z.boolean(),
    device: z.string(),
    platform: z.string(),
    vramTotalGB: z.number().nullable(),
    engines: z.record(z.string(), OcrEngineAvailability),
  })
  .strict();
export type OcrHealthResponseT = z.infer<typeof OcrHealthResponse>;

// v2.0.0 Phase 1 -- local STT / TTS. Request/response; no job polling.
export const AudioEmptyRequest = z.object({}).strict();
export type AudioEmptyRequestT = z.infer<typeof AudioEmptyRequest>;

export const AudioEngineAvailability = z
  .object({ available: z.boolean(), reason: z.string() })
  .strict();

export const AudioHealthResponse = z
  .object({
    ok: z.boolean(),
    stt: AudioEngineAvailability,
    tts: AudioEngineAvailability,
    platform: z.string(),
  })
  .strict();
export type AudioHealthResponseT = z.infer<typeof AudioHealthResponse>;

export const AudioTranscribeRequest = z
  .object({
    audioBase64: z.string().min(1),
    mimeType: z.string().optional(),
  })
  .strict();
export type AudioTranscribeRequestT = z.infer<typeof AudioTranscribeRequest>;

export const AudioTranscribeResponse = z
  .object({
    transcript: z.string(),
    origin: z.literal("stt_transcript"),
  })
  .strict();
export type AudioTranscribeResponseT = z.infer<typeof AudioTranscribeResponse>;

// v2.14.0: the frozen 8,000-character synthesis cap (gates.md).
export const AudioSpeakRequest = z.object({ text: z.string().min(1).max(8000) }).strict();
export type AudioSpeakRequestT = z.infer<typeof AudioSpeakRequest>;

export const AudioSpeakResponse = z
  .object({
    audioBase64: z.string().min(1),
    mimeType: z.string().min(1),
  })
  .strict();
export type AudioSpeakResponseT = z.infer<typeof AudioSpeakResponse>;

// v2.14.0 T008 -- drain ready segments of a spoken reply, and cancel it.
export const AudioSpeakDrainRequest = z
  .object({
    sessionId: z.string().min(1),
    jobId: z.string().uuid(),
    /** The highest seq already played; -1 for none. Acknowledged segments are released. */
    afterSeq: z.number().int().min(-1),
  })
  .strict();
export type AudioSpeakDrainRequestT = z.infer<typeof AudioSpeakDrainRequest>;

export const AudioSpeakDrainResponse = z
  .object({
    state: z.enum(["unknown", "running", "completed", "cancelled", "error"]),
    segments: z.array(
      z
        .object({
          seq: z.number().int().min(0),
          audioBase64: z.string().min(1),
          mimeType: z.string().min(1),
        })
        .strict(),
    ),
    error: z.string().optional(),
  })
  .strict();
export type AudioSpeakDrainResponseT = z.infer<typeof AudioSpeakDrainResponse>;

export const AudioSpeakCancelRequest = z
  .object({ sessionId: z.string().min(1), jobId: z.string().uuid() })
  .strict();
export type AudioSpeakCancelRequestT = z.infer<typeof AudioSpeakCancelRequest>;

export const AudioSpeakCancelResponse = z.object({ ok: z.literal(true) }).strict();
export type AudioSpeakCancelResponseT = z.infer<typeof AudioSpeakCancelResponse>;

export const OcrParseDocumentRequest = z
  .object({
    /** Base64 payload; a `data:` URL prefix is accepted and stripped. */
    documentBase64: z.string().min(1),
    engine: OcrEngineName.optional(),
    dpi: z.number().int().positive().optional(),
    maxPages: z.number().int().positive().optional(),
  })
  .strict();
export type OcrParseDocumentRequestT = z.infer<typeof OcrParseDocumentRequest>;

export const OcrJobAccepted = z.object({ jobId: z.string().min(1) }).strict();
export type OcrJobAcceptedT = z.infer<typeof OcrJobAccepted>;

export const OcrJobEventEnvelope = z
  .object({
    kind: z.enum(["progress", "complete", "error"]),
    jobId: z.string().min(1),
    page: z.number().int().nonnegative().optional(),
    totalPages: z.number().int().nonnegative().optional(),
    stage: z.string().optional(),
    message: z.string().optional(),
  })
  .strict();
export type OcrJobEventEnvelopeT = z.infer<typeof OcrJobEventEnvelope>;

export const OcrParsedPage = z
  .object({ index: z.number().int().nonnegative(), text: z.string() })
  .strict();

export const OcrParseResult = z
  .object({
    engine: z.string(),
    text: z.string(),
    /** Layout-preserving markdown when the engine produces it. */
    markdown: z.string().nullable(),
    pageCount: z.number().int().nonnegative(),
    pages: z.array(OcrParsedPage),
    /**
     * v2.17.0 T093 (DF-147): the document's own page total before the cap;
     * null when its format has no page boundaries.
     */
    totalPages: z.number().int().nonnegative().nullable().optional(),
    /** True when fewer pages were parsed than `totalPages`. */
    truncated: z.boolean().optional(),
  })
  .strict();
export type OcrParseResultT = z.infer<typeof OcrParseResult>;

export const OcrJobDrainRequest = z
  .object({ jobId: z.string().min(1) })
  .strict();
export type OcrJobDrainRequestT = z.infer<typeof OcrJobDrainRequest>;

export const OcrJobDrainResponse = z
  .object({
    events: z.array(OcrJobEventEnvelope),
    done: z.boolean(),
    result: OcrParseResult.nullable(),
  })
  .strict();
export type OcrJobDrainResponseT = z.infer<typeof OcrJobDrainResponse>;

export const OcrJobCancelRequest = z
  .object({ jobId: z.string().min(1) })
  .strict();
export type OcrJobCancelRequestT = z.infer<typeof OcrJobCancelRequest>;

export const OcrOkResponse = z.object({ ok: z.literal(true) }).strict();
export type OcrOkResponseT = z.infer<typeof OcrOkResponse>;

export const SlashSuggestion = z
  .object({
    name: z.string().min(1),
    description: z.string(),
    template: z.string(),
    namespace: z.enum(["builtin", "user", "nexus-hub"]).optional(),
    skillId: z.string().optional(),
  })
  .strict();
export type SlashSuggestionT = z.infer<typeof SlashSuggestion>;

export const CodingChatAutocompleteRequest = z
  .object({
    input: z.string(),
    preferUpstream: z.boolean().optional(),
  })
  .strict();
export type CodingChatAutocompleteRequestT = z.infer<
  typeof CodingChatAutocompleteRequest
>;

export const CodingChatAutocompleteResponse = z
  .object({ suggestions: z.array(SlashSuggestion) })
  .strict();
export type CodingChatAutocompleteResponseT = z.infer<
  typeof CodingChatAutocompleteResponse
>;

export const McpToolDescriptor = z
  .object({
    name: z.string().min(1),
    description: z.string(),
    inputSchema: z.string(),
    serverId: z.string(),
  })
  .strict();
export type McpToolDescriptorT = z.infer<typeof McpToolDescriptor>;

export const McpListRequest = z.object({}).strict();
export const McpListResponse = z
  .object({ tools: z.array(McpToolDescriptor) })
  .strict();
export type McpListResponseT = z.infer<typeof McpListResponse>;

export const McpInvokeRequest = z
  .object({
    name: z.string().min(1),
    args: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();
export type McpInvokeRequestT = z.infer<typeof McpInvokeRequest>;

export const McpInvokeResponse = z
  .object({
    ok: z.boolean(),
    toolName: z.string(),
    result: z.string().nullable(),
    error: z.string().nullable(),
  })
  .strict();
export type McpInvokeResponseT = z.infer<typeof McpInvokeResponse>;

export const McpRegistryTool = z
  .object({
    name: z.string().min(1),
    exposed: z.boolean(),
    reason: z.enum(["allowed", "user-denied", "policy-denied"]),
    toggleable: z.boolean(),
  })
  .strict();
export type McpRegistryToolT = z.infer<typeof McpRegistryTool>;

export const McpRegistryServer = z
  .object({
    name: z.string().min(1),
    source: z.enum(["user", "hub"]),
    policyVerdict: z.enum(["allow", "drop"]),
    policyReason: z.string(),
    tools: z.array(McpRegistryTool),
  })
  .strict();
export type McpRegistryServerT = z.infer<typeof McpRegistryServer>;

export const McpRegistryListRequest = z.object({}).strict();
export const McpRegistryListResponse = z
  .object({ servers: z.array(McpRegistryServer) })
  .strict();
export type McpRegistryListResponseT = z.infer<typeof McpRegistryListResponse>;

export const McpRegistrySetToolDeniedRequest = z
  .object({
    serverName: z.string().min(1),
    toolName: z.string().min(1),
    denied: z.boolean(),
  })
  .strict();
export type McpRegistrySetToolDeniedRequestT = z.infer<
  typeof McpRegistrySetToolDeniedRequest
>;

export const McpRegistrySetToolDeniedResponse = z
  .object({
    ok: z.boolean(),
    reason: z.string(),
    servers: z.array(McpRegistryServer),
  })
  .strict();
export type McpRegistrySetToolDeniedResponseT = z.infer<
  typeof McpRegistrySetToolDeniedResponse
>;

export const AskInboxState = z.enum([
  "pending",
  "approved",
  "denied",
  "expired",
]);
export const AskInboxRunMode = z.enum(["headless", "scheduled"]);

export const ParkedAskDto = z
  .object({
    id: z.string().min(1),
    state: AskInboxState,
    runMode: AskInboxRunMode,
    createdAt: z.number(),
    expiresAt: z.number(),
    decidedAt: z.number().optional(),
    decisionReason: z.string().optional(),
    toolName: z.string().min(1),
    summary: z.string(),
    detail: z.string(),
    args: z.record(z.string(), z.unknown()),
    risk: z.string().min(1),
    classificationReason: z.string(),
    parkedTier: z.number().int(),
    sessionId: z.string().optional(),
    runId: z.string().min(1),
  })
  .strict();
export type ParkedAskDtoT = z.infer<typeof ParkedAskDto>;

export const AskInboxListRequest = z
  .object({
    state: AskInboxState.optional(),
  })
  .strict();
export const AskInboxListResponse = z
  .object({
    asks: z.array(ParkedAskDto),
  })
  .strict();
export type AskInboxListResponseT = z.infer<typeof AskInboxListResponse>;

export const AskInboxIdRequest = z.object({ id: z.string().min(1) }).strict();
export const AskInboxApproveResponse = z
  .object({
    ok: z.boolean(),
    reason: z.string(),
    replay: z
      .object({
        allowed: z.boolean(),
        reason: z.string(),
        currentTier: z.number().int(),
        floorClamped: z.boolean(),
      })
      .optional(),
    executed: z.literal(false),
  })
  .strict();
export type AskInboxApproveResponseT = z.infer<typeof AskInboxApproveResponse>;

export const AskInboxDenyResponse = z
  .object({
    ok: z.boolean(),
    reason: z.string(),
  })
  .strict();
export const AskInboxPendingCountRequest = z.object({}).strict();
export const AskInboxPendingCountResponse = z
  .object({
    pending: z.number().int().nonnegative(),
  })
  .strict();
export type AskInboxPendingCountResponseT = z.infer<
  typeof AskInboxPendingCountResponse
>;

export const AskSchedulerListRequest = z.object({}).strict();
export const ScheduledRunDto = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    enabled: z.boolean(),
    kind: z.enum(["daily", "interval"]),
    hour: z.number().int().optional(),
    minute: z.number().int().optional(),
    intervalMs: z.number().int().optional(),
    prompt: z.string(),
    promptSource: z.string().optional(),
    workspacePath: z.string().optional(),
  })
  .strict();
export const AskSchedulerListResponse = z
  .object({
    schedules: z.array(ScheduledRunDto),
  })
  .strict();
export type AskSchedulerListResponseT = z.infer<
  typeof AskSchedulerListResponse
>;

export const AskSchedulerSetEnabledRequest = z
  .object({
    id: z.string().min(1),
    enabled: z.boolean(),
  })
  .strict();
export const AskSchedulerSetEnabledResponse = z
  .object({
    ok: z.boolean(),
    schedule: ScheduledRunDto.optional(),
  })
  .strict();

export type SettingsGetRequestT = z.infer<typeof SettingsGetRequest>;

export type SettingsGetResponseT = z.infer<typeof SettingsGetResponse>;

export type SettingsSetRequestT = z.infer<typeof SettingsSetRequest>;

export type SettingsSetResponseT = z.infer<typeof SettingsSetResponse>;

// ---- Credential vault (Phase 5, item 25) ------------------------------------
//
// The desktop credential-management surface reaches the OS-keychain
// `CredentialVault` (core/security) ONLY through these methods. There is no
// config-file write path: `credentials.set` routes straight to the vault, so a
// credential set via the UI lands in the keychain, never in a plaintext file.

export const CredentialsStatusRequest = z.object({}).strict();
export const CredentialsStatusResponse = z
  .object({ available: z.boolean() })
  .strict();
export type CredentialsStatusResponseT = z.infer<
  typeof CredentialsStatusResponse
>;

export const CredentialsListRequest = z
  .object({ integration: z.string().min(1) })
  .strict();
export const CredentialsListResponse = z
  .object({ keys: z.array(z.string()) })
  .strict();
export type CredentialsListResponseT = z.infer<typeof CredentialsListResponse>;

export const CredentialsSetRequest = z
  .object({
    integration: z.string().min(1),
    key: z.string().min(1),
    value: z.string().min(1),
  })
  .strict();
export const CredentialsSetResponse = z
  .object({ ok: z.literal(true) })
  .strict();
export type CredentialsSetResponseT = z.infer<typeof CredentialsSetResponse>;

export const CredentialsDeleteRequest = z
  .object({ integration: z.string().min(1), key: z.string().min(1) })
  .strict();
export const CredentialsDeleteResponse = z
  .object({ removed: z.boolean() })
  .strict();
export type CredentialsDeleteResponseT = z.infer<
  typeof CredentialsDeleteResponse
>;

// v1.10.0 Phase 6 -- Nexus-Hub catalog sync + update detection.
export const SkillsSyncRequest = z
  .object({ tag: z.string().optional() })
  .strict();
export const SkillsSyncResponse = z
  .object({
    tag: z.string(),
    applied: z.boolean(),
    alreadyUpToDate: z.boolean(),
    blocked: z.boolean(),
    summary: z.string(),
    quarantinedCount: z.number().int().nonnegative().optional(),
  })
  .strict();
export type SkillsSyncResponseT = z.infer<typeof SkillsSyncResponse>;

export const SkillsStatusRequest = z.object({}).strict();
export const SkillsStatusResponse = z
  .object({
    installedVersion: z.string().nullable(),
    catalogPresent: z.boolean(),
    sourceRepo: z.string(),
  })
  .strict();
export type SkillsStatusResponseT = z.infer<typeof SkillsStatusResponse>;

export const SkillsUpstreamLatestRequest = z.object({}).strict();
export const SkillsUpstreamLatestResponse = z
  .object({ latestTag: z.string().nullable() })
  .strict();
export type SkillsUpstreamLatestResponseT = z.infer<
  typeof SkillsUpstreamLatestResponse
>;

// v1.12.0 Phase 2 (adoption-ecosystem-2026-07 EM.P2.A) -- the two-call skill
// optimizer preview/apply flow. `preview` runs the optimizer with a capturing
// deny gate (proposes + gate-clears edits, writes NOTHING) and returns proposed
// edits + a session token; `apply` writes the exact previewed edit for one
// proposal id after the human approves it in the app. Approval binds to the
// precise previewed bytes (the app never re-runs the optimizer to apply).
export const SkillsOptimizePreviewRequest = z
  .object({
    skillId: z.string().min(1),
    model: z.string().optional(),
    maxRounds: z.number().int().positive().optional(),
  })
  .strict();
export const SkillsOptimizePreviewResponse = z
  .object({
    token: z.string(),
    proposals: z.array(
      z
        .object({
          id: z.string(),
          skillId: z.string(),
          skillPath: z.string(),
          diff: z.string(),
        })
        .strict(),
    ),
  })
  .strict();
export type SkillsOptimizePreviewResponseT = z.infer<
  typeof SkillsOptimizePreviewResponse
>;

export const SkillsOptimizeApplyRequest = z
  .object({ token: z.string().min(1), proposalId: z.string().min(1) })
  .strict();
export const SkillsOptimizeApplyResponse = z
  .object({ applied: z.boolean(), skillId: z.string(), skillPath: z.string() })
  .strict();
export type SkillsOptimizeApplyResponseT = z.infer<
  typeof SkillsOptimizeApplyResponse
>;

const NotImplementedAny = z.unknown();

interface MethodSchema {
  request: z.ZodTypeAny;
  response: z.ZodTypeAny;
  implemented: boolean;
}

export const METHOD_SCHEMAS: Record<Method, MethodSchema> = {
  ping: { request: PingRequest, response: PingResponse, implemented: true },
  "runtime.desktopPayload": {
    request: DesktopPayloadRequest,
    response: DesktopPayloadResponse,
    implemented: true,
  },
  "models.list": {
    request: ModelsListRequest,
    response: ModelsRegistryListResponse,
    implemented: true,
  },
  "models.install": {
    request: ModelsInstallRequest,
    response: ModelsInstallAccepted,
    implemented: true,
  },
  "models.remove": {
    request: ModelsRemoveRequest,
    response: ModelsOkResponse,
    implemented: true,
  },
  "models.diskUsage": {
    request: ModelsEmptyRequest,
    response: ModelsDiskUsageResponse,
    implemented: true,
  },
  "models.pin": {
    request: ModelsPinRequest,
    response: ModelsOkResponse,
    implemented: true,
  },
  "models.pins": {
    request: ModelsEmptyRequest,
    response: ModelsPinsResponse,
    implemented: true,
  },
  "models.resident": {
    request: ModelsEmptyRequest,
    response: ModelsResidentResponse,
    implemented: true,
  },
  "models.warm": {
    request: ModelsWarmRequest,
    response: ModelsWarmResponse,
    implemented: true,
  },
  "models.install.drainEvents": {
    request: ModelsInstallDrainRequest,
    response: ModelsInstallDrainResponse,
    implemented: true,
  },
  "models.install.cancel": {
    request: ModelsInstallCancelRequest,
    response: ModelsOkResponse,
    implemented: true,
  },
  "serving.status": {
    request: ServingEmptyRequest,
    response: ServingStatusResponse,
    implemented: true,
  },
  "serving.setEnabled": {
    request: ServingSetEnabledRequest,
    response: ServingStatusResponse,
    implemented: true,
  },
  "acp.status": {
    request: AcpEmptyRequest,
    response: AcpStatusResponse,
    implemented: true,
  },
  "acp.setEnabled": {
    request: AcpSetEnabledRequest,
    response: AcpStatusResponse,
    implemented: true,
  },
  "metrics.inference": {
    request: MetricsEmptyRequest,
    response: MetricsInferenceResponse,
    implemented: true,
  },
  "ocr.health": {
    request: OcrEmptyRequest,
    response: OcrHealthResponse,
    implemented: true,
  },
  "ocr.parseDocument": {
    request: OcrParseDocumentRequest,
    response: OcrJobAccepted,
    implemented: true,
  },
  "ocr.job.drainEvents": {
    request: OcrJobDrainRequest,
    response: OcrJobDrainResponse,
    implemented: true,
  },
  "ocr.job.cancel": {
    request: OcrJobCancelRequest,
    response: OcrOkResponse,
    implemented: true,
  },
  "audio.health": {
    request: AudioEmptyRequest,
    response: AudioHealthResponse,
    implemented: true,
  },
  "audio.transcribe": {
    request: AudioTranscribeRequest,
    response: AudioTranscribeResponse,
    implemented: true,
  },
  "audio.speak": {
    request: AudioSpeakRequest,
    response: AudioSpeakResponse,
    implemented: true,
  },
  "audio.speakDrain": {
    request: AudioSpeakDrainRequest,
    response: AudioSpeakDrainResponse,
    implemented: true,
  },
  "audio.speakCancel": {
    request: AudioSpeakCancelRequest,
    response: AudioSpeakCancelResponse,
    implemented: true,
  },
  "coding.startTask": {
    request: NotImplementedAny,
    response: NotImplementedAny,
    implemented: false,
  },
  "coding.session.start": {
    request: CodingSessionStartRequest,
    response: CodingSessionStartResponse,
    implemented: true,
  },
  "coding.session.restartFresh": { request: RestartFresh, response: RestartResult, implemented: true },
  "coding.session.sendMessage": {
    request: CodingSessionSendMessageRequest,
    response: CodingSessionSendMessageResponse,
    implemented: true,
  },
  "coding.session.approvals": {
    request: CodingApprovalListRequest,
    response: CodingApprovalListResponse,
    implemented: true,
  },
  "coding.session.approve": {
    request: CodingApprovalDecisionRequest,
    response: CodingApprovalDecisionResponse,
    implemented: true,
  },
  "coding.session.cancel": {
    request: CodingSessionCancelRequest,
    response: CodingSessionCancelResponse,
    implemented: true,
  },
  "coding.session.list": {
    request: CodingSessionListRequest,
    response: CodingSessionListResponse,
    implemented: true,
  },
  "coding.session.resume": {
    request: CodingSessionResumeRequest,
    response: CodingSessionResumeResponse,
    implemented: true,
  },
  "coding.session.rename": {
    request: CodingSessionRenameRequest,
    response: CodingSessionRenameResponse,
    implemented: true,
  },
  "coding.folders.read": {
    request: CodingFoldersReadRequest,
    response: CodingFoldersReadResponse,
    implemented: true,
  },
  "coding.folders.write": {
    request: CodingFoldersWriteRequest,
    response: CodingFoldersWriteResponse,
    implemented: true,
  },
  "coding.session.delete": {
    request: CodingSessionDeleteRequest,
    response: CodingSessionDeleteResponse,
    implemented: true,
  },
  "sessions.archive": {
    request: SessionDispositionRequest,
    response: SessionDispositionResponse,
    implemented: true,
  },
  "sessions.listArchived": {
    request: SessionsListArchivedRequest,
    response: SessionsListArchivedResponse,
    implemented: true,
  },
  "sessions.restore": {
    request: SessionDispositionRequest,
    response: SessionDispositionResponse,
    implemented: true,
  },
  "coding.memory.snapshot": {
    request: CodingMemorySnapshotRequest,
    response: CodingMemorySnapshotResponse,
    implemented: true,
  },
  "coding.memory.forget.prepare": {
    request: CodingMemoryForgetPrepareRequest,
    response: CodingMemoryForgetPrepareResponse,
    implemented: true,
  },
  "coding.memory.forget.decide": {
    request: CodingMemoryForgetDecisionRequest,
    response: CodingMemoryForgetDecisionResponse,
    implemented: true,
  },
  "memory.maintenance.activity": {
    request: z.object({}).strict(),
    response: z.object({ notified: z.boolean() }).strict(),
    implemented: true,
  },
  "memory.maintenance.status": {
    request: z.object({}).strict(),
    response: z.object({ status: MemoryMaintenanceSnapshot.nullable() }).strict(),
    implemented: true,
  },
  "memory.code.ingest": {
    request: z.object({
      workspacePath: z.string().min(1).optional(),
      tier: z.enum(["standard", "pruned"]).optional(),
    }).strict(),
    response: z.object({
      indexDir: z.string(),
      report: z.object({
        tier: z.enum(["standard", "pruned"]),
        filesIngested: z.number(),
        filesUnchanged: z.number(),
        filesRemoved: z.number(),
        chunksAdded: z.number(),
        astChunks: z.number(),
        sizeChunks: z.number(),
        indexedFiles: z.number(),
        indexedChunks: z.number(),
      }).strict(),
    }).strict(),
    implemented: true,
  },
  "coding.trace.subscribe": {
    request: CodingTraceSubscribeRequest,
    response: CodingTraceSubscribeResponse,
    implemented: true,
  },
  "coding.sessions.list": {
    request: CodingSessionListRequest,
    response: CodingSessionListResponse,
    implemented: true,
  },
  // v1.1.0 Phase 11 (nexus VS Code extension surface) -- declared but not yet
  // wired. The request/response schemas above (CodingChatAutocompleteRequest,
  // McpListRequest, McpInvokeRequest, SettingsGet/SetRequest, and their
  // responses) remain exported for Phase 11 to adopt; until then these are
  // marked unimplemented so `dispatch` reaches the NotImplementedError stub in
  // handlers.ts instead of failing the strict request schema on empty params.
  "chat.session.start": {
    request: ChatSessionStartRequest,
    response: ChatSessionStartResponse,
    implemented: true,
  },
  "chat.session.sendMessage": {
    request: ChatSessionSendMessageRequest,
    response: ChatSessionSendMessageResponse,
    implemented: true,
  },
  "chat.session.cancel": {
    request: ChatSessionCancelRequest,
    response: ChatSessionCancelResponse,
    implemented: true,
  },
  "memory.episodic.record": {
    request: EpisodicMemoryRecordRequest,
    response: EpisodicMemoryRecordResponse,
    implemented: true,
  },
  "memory.episodic.search": {
    request: EpisodicMemorySearchRequest,
    response: EpisodicMemorySearchResponse,
    implemented: true,
  },
  "memory.retrieve": {
    request: MemoryRetrieveRequest,
    response: MemoryRetrieveResponse,
    implemented: true,
  },
  "coding.chat.autocomplete": {
    request: NotImplementedAny,
    response: NotImplementedAny,
    implemented: false,
  },
  "mcp.list": {
    request: McpListRequest,
    response: McpListResponse,
    implemented: true,
  },
  "mcp.invoke": {
    request: McpInvokeRequest,
    response: McpInvokeResponse,
    implemented: true,
  },
  "mcp.registry.list": {
    request: McpRegistryListRequest,
    response: McpRegistryListResponse,
    implemented: true,
  },
  "mcp.registry.setToolDenied": {
    request: McpRegistrySetToolDeniedRequest,
    response: McpRegistrySetToolDeniedResponse,
    implemented: true,
  },
  "ask.inbox.list": {
    request: AskInboxListRequest,
    response: AskInboxListResponse,
    implemented: true,
  },
  "ask.inbox.approve": {
    request: AskInboxIdRequest,
    response: AskInboxApproveResponse,
    implemented: true,
  },
  "ask.inbox.deny": {
    request: AskInboxIdRequest,
    response: AskInboxDenyResponse,
    implemented: true,
  },
  "ask.inbox.pendingCount": {
    request: AskInboxPendingCountRequest,
    response: AskInboxPendingCountResponse,
    implemented: true,
  },
  "ask.scheduler.list": {
    request: AskSchedulerListRequest,
    response: AskSchedulerListResponse,
    implemented: true,
  },
  "ask.scheduler.setEnabled": {
    request: AskSchedulerSetEnabledRequest,
    response: AskSchedulerSetEnabledResponse,
    implemented: true,
  },
  "settings.get": {
    request: SettingsGetRequest,
    response: SettingsGetResponse,
    implemented: true,
  },
  "settings.set": {
    request: SettingsSetRequest,
    response: SettingsSetResponse,
    implemented: true,
  },
  "credentials.status": {
    request: CredentialsStatusRequest,
    response: CredentialsStatusResponse,
    implemented: true,
  },
  "credentials.list": {
    request: CredentialsListRequest,
    response: CredentialsListResponse,
    implemented: true,
  },
  "credentials.set": {
    request: CredentialsSetRequest,
    response: CredentialsSetResponse,
    implemented: true,
  },
  "credentials.delete": {
    request: CredentialsDeleteRequest,
    response: CredentialsDeleteResponse,
    implemented: true,
  },
  "image.generate": {
    request: NotImplementedAny,
    response: NotImplementedAny,
    implemented: false,
  },
  "image.loras": {
    request: ModelsEmptyRequest,
    response: ImageLorasResponse,
    implemented: true,
  },
  "video.generate": {
    request: NotImplementedAny,
    response: NotImplementedAny,
    implemented: false,
  },
  "skills.sync": {
    request: SkillsSyncRequest,
    response: SkillsSyncResponse,
    implemented: true,
  },
  "skills.status": {
    request: SkillsStatusRequest,
    response: SkillsStatusResponse,
    implemented: true,
  },
  "skills.upstreamLatest": {
    request: SkillsUpstreamLatestRequest,
    response: SkillsUpstreamLatestResponse,
    implemented: true,
  },
  "skills.optimize.preview": {
    request: SkillsOptimizePreviewRequest,
    response: SkillsOptimizePreviewResponse,
    implemented: true,
  },
  "skills.optimize.apply": {
    request: SkillsOptimizeApplyRequest,
    response: SkillsOptimizeApplyResponse,
    implemented: true,
  },
  "telemetry.subscribe": {
    request: NotImplementedAny,
    response: NotImplementedAny,
    implemented: false,
  },
  "gpu.sample": {
    request: GpuSampleRequest,
    response: GpuSampleResponse,
    implemented: true,
  },
  "skills.list": {
    request: SkillsListRequest,
    response: SkillsListResponse,
    implemented: true,
  },
  "skills.autoSync.get": {
    request: SkillsAutoSyncGetRequest,
    response: SkillsAutoSyncGetResponse,
    implemented: true,
  },
  "skills.autoSync.set": {
    request: SkillsAutoSyncSetRequest,
    response: SkillsAutoSyncSetResponse,
    implemented: true,
  },
  "commands.list": {
    request: CommandsListRequest,
    response: CommandsListResponse,
    implemented: true,
  },
  "chat.explorer.tree": {
    request: ChatExplorerTreeRequest,
    response: ChatExplorerTreeResponse,
    implemented: true,
  },
  "chat.explorer.createFolder": {
    request: ChatExplorerCreateFolderRequest,
    response: ChatExplorerFolderResponse,
    implemented: true,
  },
  "chat.explorer.setFolderColor": {
    request: ChatExplorerSetFolderColorRequest,
    response: ChatExplorerFolderResponse,
    implemented: true,
  },
  "chat.explorer.renameFolder": {
    request: ChatExplorerRenameFolderRequest,
    response: ChatExplorerFolderResponse,
    implemented: true,
  },
  "chat.explorer.moveFolder": {
    request: ChatExplorerMoveFolderRequest,
    response: ChatExplorerFolderResponse,
    implemented: true,
  },
  "chat.explorer.deleteFolder": {
    request: ChatExplorerIdRequest,
    response: ChatExplorerOkResponse,
    implemented: true,
  },
  "chat.explorer.createChat": {
    request: ChatExplorerCreateChatRequest,
    response: ChatExplorerChatResponse,
    implemented: true,
  },
  "chat.explorer.renameChat": {
    request: ChatExplorerRenameChatRequest,
    response: ChatExplorerChatResponse,
    implemented: true,
  },
  "chat.explorer.moveChat": {
    request: ChatExplorerMoveChatRequest,
    response: ChatExplorerChatResponse,
    implemented: true,
  },
  "chat.explorer.deleteChat": {
    request: ChatExplorerIdRequest,
    response: ChatExplorerOkResponse,
    implemented: true,
  },
  "chat.explorer.setPersona": {
    request: ChatExplorerSetPersonaRequest,
    response: ChatExplorerOkResponse,
    implemented: true,
  },
  "chat.explorer.appendMessage": {
    request: ChatExplorerAppendMessageRequest,
    response: ChatMessageDto,
    implemented: true,
  },
  "chat.transcript.read": { request: TranscriptReadRequest, response: DurableTranscriptResponse, implemented: true },
  "chat.transcript.append": { request: TranscriptWriteRequest, response: TranscriptMutationResponse, implemented: true },
  "chat.transcript.replace": { request: TranscriptWriteRequest, response: TranscriptMutationResponse, implemented: true },
  "chat.transcript.undo": { request: TranscriptUndoRequest, response: TranscriptMutationResponse, implemented: true },
  "chat.explorer.listMessages": {
    request: ChatExplorerListMessagesRequest,
    response: ChatExplorerListMessagesResponse,
    implemented: true,
  },
  "chat.explorer.search": {
    request: ChatExplorerSearchRequest,
    response: ChatExplorerSearchResponse,
    implemented: true,
  },
  "chat.explorer.forkChat": {
    request: ChatExplorerForkRequest,
    response: ChatExplorerChatResponse,
    implemented: true,
  },
  "chat.explorer.setActiveLeaf": {
    request: ChatExplorerSetActiveLeafRequest,
    response: ChatExplorerOkResponse,
    implemented: true,
  },
  "chat.compact": {
    request: ChatCompactRequest,
    response: ChatCompactResponse,
    implemented: true,
  },
  "chat.compact.undo": {
    request: ChatCompactUndoRequest,
    response: ChatCompactResponse,
    implemented: true,
  },
  "chat.generateTitle": {
    request: ChatGenerateTitleRequest,
    response: ChatGenerateTitleResponse,
    implemented: true,
  },
  "studio.session.tree": {
    request: StudioSessionTreeRequest,
    response: StudioSessionTreeResponse,
    implemented: true,
  },
  "studio.session.createFolder": {
    request: StudioSessionCreateFolderRequest,
    response: StudioSessionFolderResponse,
    implemented: true,
  },
  "studio.session.renameFolder": {
    request: StudioSessionRenameFolderRequest,
    response: StudioSessionFolderResponse,
    implemented: true,
  },
  "studio.session.moveFolder": {
    request: StudioSessionMoveFolderRequest,
    response: StudioSessionFolderResponse,
    implemented: true,
  },
  "studio.session.deleteFolder": {
    request: StudioSessionIdRequest,
    response: StudioSessionOkResponse,
    implemented: true,
  },
  "studio.session.createSession": {
    request: StudioSessionCreateSessionRequest,
    response: StudioSessionSessionResponse,
    implemented: true,
  },
  "studio.session.renameSession": {
    request: StudioSessionRenameSessionRequest,
    response: StudioSessionSessionResponse,
    implemented: true,
  },
  "studio.session.moveSession": {
    request: StudioSessionMoveSessionRequest,
    response: StudioSessionSessionResponse,
    implemented: true,
  },
  "studio.session.deleteSession": {
    request: StudioSessionIdRequest,
    response: StudioSessionOkResponse,
    implemented: true,
  },
  "studio.session.appendTurn": {
    request: StudioSessionAppendTurnRequest,
    response: StudioSessionTurnResponse,
    implemented: true,
  },
  "studio.session.listTurns": {
    request: StudioSessionListTurnsRequest,
    response: StudioSessionListTurnsResponse,
    implemented: true,
  },
  "studio.image.media": {
    request: StudioImageMediaRequest,
    response: StudioImageMediaResponse,
    implemented: true,
  },
  "studio.image.edit.open": {
    request: StudioImageEditOpenRequest,
    response: StudioImageEditOpenResponse,
    implemented: true,
  },
  "studio.image.edit.commit": {
    request: StudioImageEditCommitRequest,
    response: StudioImageEditCommitResponse,
    implemented: true,
  },
  "studio.image.edit.revision": {
    request: StudioImageEditRevisionRequest,
    response: StudioImageEditRevisionResponse,
    implemented: true,
  },
  "studio.image.edit.close": {
    request: StudioImageEditCloseRequest,
    response: StudioImageEditCloseResponse,
    implemented: true,
  },
  "studio.image.edit.checkpoints": {
    request: StudioImageEditCheckpointsRequest,
    response: StudioImageEditCheckpointsResponse,
    implemented: true,
  },
  "studio.image.edit.restore": {
    request: StudioImageEditRestoreRequest,
    response: StudioImageEditRestoreResponse,
    implemented: true,
  },
  "studio.image.render.claim": {
    request: StudioImageRenderClaimRequest,
    response: StudioImageRenderClaimResponse,
    implemented: true,
  },
  "studio.image.render.complete": {
    request: StudioImageRenderCompleteRequest,
    response: StudioImageRenderCompleteResponse,
    implemented: true,
  },
  "data.categories": {
    request: DataCategoriesRequest,
    response: DataCategoriesResponse,
    implemented: true,
  },
  "data.export": {
    request: DataExportRequest,
    response: DataExportResponse,
    implemented: true,
  },
  "data.import": {
    request: DataImportRequest,
    response: DataImportResponse,
    implemented: true,
  },
  "data.restoreStatus": {
    request: DataRestoreStatusRequest,
    response: DataRestoreStatusResponse,
    implemented: true,
  },
  "diffusion.health": {
    request: DiffusionEmptyRequest,
    response: DiffusionHealthResponse,
    implemented: true,
  },
  "diffusion.version": {
    request: DiffusionEmptyRequest,
    response: DiffusionVersionResponse,
    implemented: true,
  },
  "diffusion.runtime.status": {
    request: DiffusionEmptyRequest,
    response: MediaRuntimeStateResponse,
    implemented: true,
  },
  "diffusion.runtime.repair": {
    request: DiffusionEmptyRequest,
    response: MediaRuntimeStateResponse,
    implemented: true,
  },
  "diffusion.runtime.cancelRepair": {
    request: DiffusionEmptyRequest,
    response: MediaRuntimeStateResponse,
    implemented: true,
  },
  "diffusion.runtime.openLogLocation": {
    request: DiffusionEmptyRequest,
    response: MediaRuntimeOpenLogResponse,
    implemented: true,
  },
  "diffusion.txt2img": {
    request: DiffusionTxt2ImgRequest,
    response: DiffusionJobAccepted,
    implemented: true,
  },
  "diffusion.img2img": {
    request: DiffusionImg2ImgRequest,
    response: DiffusionJobAccepted,
    implemented: true,
  },
  "diffusion.inpaint": {
    request: DiffusionInpaintRequest,
    response: DiffusionJobAccepted,
    implemented: true,
  },
  "diffusion.outpaint": {
    request: DiffusionOutpaintRequest,
    response: DiffusionJobAccepted,
    implemented: true,
  },
  "diffusion.segment": {
    request: DiffusionSegmentRequest,
    response: DiffusionSegmentResponse,
    implemented: true,
  },
  "diffusion.job.drainEvents": {
    request: DiffusionDrainEventsRequest,
    response: DiffusionDrainEventsResponse,
    implemented: true,
  },
  "diffusion.job.stream": {
    request: DiffusionJobStreamRequest,
    response: DiffusionJobStreamResponse,
    implemented: true,
  },
  "diffusion.job.unsubscribe": {
    request: DiffusionJobUnsubscribeRequest,
    response: DiffusionJobUnsubscribeResponse,
    implemented: true,
  },
  "diffusion.workflow.extract": {
    request: DiffusionWorkflowExtractRequest,
    response: DiffusionWorkflowExtractResponse,
    implemented: true,
  },
  "diffusion.video.text2video": {
    request: DiffusionVideoText2VideoRequest,
    response: DiffusionVideoJobAccepted,
    implemented: true,
  },
  "diffusion.video.image2video": {
    request: DiffusionVideoImage2VideoRequest,
    response: DiffusionVideoJobAccepted,
    implemented: true,
  },
  "diffusion.video.audio2video": {
    request: DiffusionVideoAudio2VideoRequest,
    response: DiffusionVideoJobAccepted,
    implemented: true,
  },
  "diffusion.video.workflow.extract": {
    request: DiffusionVideoWorkflowExtractRequest,
    response: DiffusionVideoWorkflowExtractResponse,
    implemented: true,
  },
  "video.asset.inspect": {
    request: VideoAssetInspectRequest,
    response: VideoAssetInspectResponse,
    implemented: true,
  },
  "video.asset.saveAs": {
    request: VideoAssetSaveAsRequest,
    response: VideoAssetSaveAsResponse,
    implemented: true,
  },
  "video.asset.lastFrame": {
    request: VideoAssetLastFrameRequest,
    response: VideoAssetLastFrameResponse,
    implemented: true,
  },
  "video.output.resolve": {
    request: VideoOutputResolveRequest,
    response: VideoOutputResolveResponse,
    implemented: true,
  },
  "generation.queue.list": {
    request: GenerationQueueListRequest,
    response: GenerationQueueListResponse,
    implemented: true,
  },
  "generation.queue.enqueue": {
    request: GenerationQueueEnqueueRequest,
    response: GenerationQueueEnqueueResponse,
    implemented: true,
  },
  "generation.queue.cancel": {
    request: GenerationQueueCancelRequest,
    response: GenerationQueueCancelResponse,
    implemented: true,
  },
  "generation.queue.reorder": {
    request: GenerationQueueReorderRequest,
    response: GenerationQueueReorderResponse,
    implemented: true,
  },
  "generation.queue.pendingCount": {
    request: GenerationQueuePendingCountRequest,
    response: GenerationQueuePendingCountResponse,
    implemented: true,
  },
  "video.enhancement.capability": {
    request: VideoEnhancementCapabilityRequest,
    response: VideoEnhancementCapabilityResponse,
    implemented: true,
  },
  "video.enhancement.enqueue": {
    request: VideoEnhancementEnqueueRequest,
    response: VideoEnhancementEnqueueResponse,
    implemented: true,
  },
  "video.enhancement.list": {
    request: VideoEnhancementListRequest,
    response: VideoEnhancementListResponse,
    implemented: true,
  },
  "video.enhancement.cancel": {
    request: VideoEnhancementCancelRequest,
    response: VideoEnhancementCancelResponse,
    implemented: true,
  },
  "video.video2xPath.get": {
    request: VideoVideo2xPathGetRequest,
    response: VideoVideo2xPathGetResponse,
    implemented: true,
  },
  "video.video2xPath.set": {
    request: VideoVideo2xPathSetRequest,
    response: VideoVideo2xPathSetResponse,
    implemented: true,
  },
  "generation.scheduler.snapshot": {
    request: GenerationSchedulerSnapshotRequest,
    response: GenerationSchedulerSnapshotResponse,
    implemented: true,
  },
  "generation.scheduler.cancelActive": {
    request: GenerationSchedulerSnapshotRequest,
    response: GenerationSchedulerCancelActiveResponse,
    implemented: true,
  },
  "tuning.status": {
    request: TuningHardwareRequest,
    response: TuningStatusResponse,
    implemented: true,
  },
  "tuning.provision": {
    request: TuningHardwareRequest,
    response: TuningProvisionResponse,
    implemented: true,
  },
  "tuning.preflight": {
    request: TuningEmptyRequest,
    response: TuningPreflightResponse,
    implemented: true,
  },
  "tuning.dataset.build": {
    request: TuningDatasetBuildRequest,
    response: TuningDatasetBuildResponse,
    implemented: true,
  },
  "tuning.job.start": {
    request: TuningJobStartRequest,
    response: TuningJobStartResponse,
    implemented: true,
  },
  "tuning.job.list": {
    request: TuningJobListRequest,
    response: TuningJobListResponse,
    implemented: true,
  },
  "tuning.job.cancel": {
    request: TuningJobCancelRequest,
    response: TuningJobCancelResponse,
    implemented: true,
  },
  "tuning.models.list": {
    request: TuningModelsListRequest,
    response: TuningModelsListResponse,
    implemented: true,
  },
  "audit.list": {
    request: AuditListRequest,
    response: AuditListResponse,
    implemented: true,
  },
  "audit.status": {
    request: AuditStatusRequest,
    response: AuditStatusResponse,
    implemented: true,
  },
  "media.sampleVideoFrames": {
    request: MediaSampleVideoFramesRequest,
    response: MediaSampleVideoFramesResponse,
    implemented: true,
  },
  "coding.parseDocument.status": {
    request: CodingParseDocumentStatusRequest,
    response: CodingParseDocumentStatusResponse,
    implemented: true,
  },
  "coding.parseDocument.setEnabled": {
    request: CodingParseDocumentSetEnabledRequest,
    response: CodingParseDocumentSetEnabledResponse,
    implemented: true,
  },
};

export const NOT_IMPLEMENTED_CODE = -32601;

export class NotImplementedError extends Error {
  readonly code = NOT_IMPLEMENTED_CODE;
  constructor(method: Method) {
    super(
      `NotImplemented: ${method} is declared in the IPC contract but not yet wired.`,
    );
  }
}

export class IpcMethodError extends Error {
  constructor(
    public readonly method: Method,
    message: string,
  ) {
    super(`${method}: ${message}`);
  }
}

export function isMethod(value: string): value is Method {
  return (IPC_METHODS as readonly string[]).includes(value);
}
