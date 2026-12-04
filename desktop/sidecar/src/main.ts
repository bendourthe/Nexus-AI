// Nexus sidecar entry point. Reads JSON-RPC 2.0 messages from stdin, one per
// line, dispatches to the handler registry, writes responses to stdout. The
// Rust core (desktop/src-tauri/src/sidecar.rs) owns the lifecycle.

// v2.17.0 T090: must stay the first import -- it finishes a staged data
// restore before any store below is opened.
import "./data/restoreBoot.js";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { CodingSessionManager } from "./coding/sessionManager.js";
import { JsonFileSessionStore } from "./coding/sessionStore.js";
import { createHeadlessAgentRunner } from "./coding/headlessAgentRunner.js";
import { createTierStepBudget } from "./coding/agentStepBudget.js";
import { schedulerBoundLlm } from "./runtime/schedulerBoundLlm.js";
import { configureGpuTelemetry, latestGpuCapacityGB, startGpuTelemetryStream, stopGpuTelemetry } from "./telemetry/gpuRuntime.js";
import { sessionWorkspaceFor } from "./coding/headlessRunEnrichment.js";
import { attachSessionReflectionHook } from "../../../core/lifecycle/SessionReflectionHook.js";
import { attachPreCompactWipHook } from "../../../core/lifecycle/PreCompactHook.js";
import { ScopedSkillCatalog } from "../../../core/skills/ScopedSkillCatalog.js";
import { ModelPinRegistry } from "../../../core/registry/ModelPinRegistry.js";
import { SkillsReloader } from "../../../core/skills/SkillsReloader.js";
import { createScheduledHeadlessRunner } from "./coding/scheduledHeadlessRunner.js";
import {
  SkillOptimizerManager,
  createHeadlessOptimizePreviewRunner,
} from "./coding/skillOptimizerManager.js";
import { createHeadlessOllamaClient } from "../../../modules/coding/llm/headlessOllamaClient.js";
import { AskInbox } from "../../../modules/coding/autonomy/AskInbox.js";
import { AgentRunScheduler } from "../../../modules/coding/autonomy/AgentRunScheduler.js";
import { ChatSessionManager } from "./chat/sessionManager.js";
import { createChatExplorerOps } from "./chat/explorerRuntime.js";
import { createChatMessageHandler } from "./chat/chatMessageHandler.js";
import {
  createDiffusionRuntime,
  MediaRuntimeService,
} from "./diffusion/runtimeFactory.js";
import { createHandlerContext, crossModelPortsFor, dispatch, generateStudioImageForAgent, imageEditOps, imageRenderBridge, resumeStudioQueue } from "./handlers.js";
import { createCrossModelImageTool } from "./coding/crossModelImageTool.js";
import type { HeadlessTool } from "../../../modules/coding/runtime/headlessTools.js";
import {
  beginStudioRuntimeShutdown,
  closeStudioRuntime,
  createStudioRuntime,
} from "./generations/studioRuntime.js";
import { resolveStudioDbPath } from "../../../core/generations/paths.js";
import { createServingRuntime } from "./serving/servingRuntime.js";
import { createJsonCliRoute } from "./controlSurface/jsonCliRoutes.js";
import { createCaptureAccess } from "./controlSurface/captureAccess.js";
import { createEditorRoute } from "./controlSurface/editorRoutes.js";
import { generatedImagesRoot } from "./studio/generatedImages.js";
import { captureNexusWindow } from "./controlSurface/windowCaptureClient.js";
import { createAuditRuntime } from "./audit/runtime.js";
import { createMemoryCompressionRuntime } from "./runtime/memoryCompression.js";
import { createPanelTraceRuntime } from "./coding/panelTraceRuntime.js";
import { InProcessTelemetryBus } from "../../../core/telemetry/TelemetryBus.js";
import { createHookBus } from "../../../core/lifecycle/HookBus.js";
import { SIDECAR_MODELS } from "./coding/models.js";
import { warmUpTreeSitter } from "./treeSitterWarmup.js";
import { applyRuntimeConfigEnv } from "./runtimeConfig.js";
import { existsSync } from "node:fs";
import { NexusHubSyncer } from "../../../core/skills/NexusHubSyncer.js";
import { migrateLegacyCatalogCleanup } from "../../../core/skills/migrateLegacyCatalog.js";
import {
  nexusHome,
  catalogRoot,
  hubLayoutDir,
} from "../../../core/storage/paths.js";
import { resolveHubLayout } from "../../../core/storage/hubVersionManifest.js";
import { WorkspaceScopeStore } from "../../../core/project/WorkspaceScopeStore.js";
import { IdleScheduler } from "./runtime/idleScheduler.js";
import { registerMemoryMaintenance } from "./runtime/memoryMaintenance.js";
import { sharedMemoryStorage } from "./chat/memoryRuntime.js";
import { settingsRuntime } from "./runtime/settingsRuntime.js";
import { applyHubAutoSync } from "./runtime/codingBootstrap.js";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: number;
  method?: string;
  params?: unknown;
}

interface JsonRpcResponseOk {
  jsonrpc: "2.0";
  id: number;
  result: unknown;
}

interface JsonRpcResponseErr {
  jsonrpc: "2.0";
  id: number | null;
  error: { code: number; message: string };
}

// v2.2.0 Phase 1 (1.3): apply the installer-written runtime contract BEFORE
// any runtime construction below reads process.env. Explicit env always wins;
// a missing runtime.json (dev checkout) is a silent no-op.
const appliedRuntimeEnv = applyRuntimeConfigEnv(process.env);
if (appliedRuntimeEnv.length > 0) {
  process.stderr.write(
    `[nexus-sidecar] runtime.json applied: ${appliedRuntimeEnv.join(", ")}\n`,
  );
}

// v1.7.0: drive the Coding pillar with the real headless agent runtime (the
// agent's tools are scoped to the session's workspacePath, or NEXUS_WORKSPACE.
// Tests and bare `createHandlerContext()` callers keep the placeholder.
const telemetry = new InProcessTelemetryBus();
const hookBus = createHookBus(telemetry);
// v2.17.0 T044 (DF-251/DF-210): attach the reflection and pre-compact WIP
// hooks once per sidecar process (module scope runs once; a restart is a new
// process with a new bus). Reflections go to <nexusHome>/reflections/ and never
// modify AGENTS.md; the WIP probe uses the session's own workspace.
const lifecycleHooks = [
  attachSessionReflectionHook(hookBus),
  attachPreCompactWipHook(hookBus, { cwdForSession: sessionWorkspaceFor }),
];
// v2.17.0 T045 (DF-195/DF-218/DF-249): one process-wide path-scoped skill
// catalog over the Hub and user roots (kept apart), reloaded by the ACTIVE
// pointer watcher so a sync-apply reaches the next inference of a running app.
const scopedSkills = new ScopedSkillCatalog([
  { source: "nexus-hub", dir: join(catalogRoot(), "skills") },
  { source: "user", dir: join(nexusHome(), "skills", "user") },
]);
const skillsReloader = new SkillsReloader({
  catalogRoot: catalogRoot(),
  catalog: scopedSkills,
  onReload: (version) => process.stderr.write(`[nexus-sidecar] skills reloaded (Hub ${version ?? "none"})\n`),
  onError: (err) => process.stderr.write(`[nexus-sidecar] skills reload failed; keeping the previous set: ${err instanceof Error ? err.message : String(err)}\n`),
});
skillsReloader.start();
// v2.17.0 T051 (DF-174): one persisted pin registry (`nexus.llm.modelPins`)
// for every coding inference: a pinned model is sent keep_alive -1 so it stays
// resident; any other model gets OLLAMA_KEEP_ALIVE or the 5m default.
const modelPins = new ModelPinRegistry({ settings: settingsRuntime().store });
void modelPins.hydrate().catch((err: unknown) => {
  process.stderr.write(`[nexus-sidecar] model pins not loaded; none are pinned this run: ${err instanceof Error ? err.message : String(err)}\n`);
});
const resolveKeepAlive = (model: string): number | string => modelPins.keepAliveFor(model);
// v2.17.0 T051 (DF-84): opt-in (`nexus.coding.crossModelTools.enabled`, default
// off) generate_image tool; read per run so a settings change applies to the
// next run. `ctx` is the composition context created below.
const crossModelTools = (agenticModelId: string): HeadlessTool[] =>
  settingsRuntime().port.get("nexus.coding.crossModelTools.enabled") === true
    ? [createCrossModelImageTool({
        agenticModelId,
        ports: crossModelPortsFor(ctx),
        generate: (input) => generateStudioImageForAgent(ctx, input),
      })]
    : [];
const sessions = new CodingSessionManager({
  // v2.17.0 T043 (DF-188): each inference takes the shared GPU slot only while
  // it streams; tool calls between inferences run outside the scheduler.
  agentRunner: createHeadlessAgentRunner({ hookBus, scopedSkills, resolveKeepAlive, maxIterations: createTierStepBudget(), commandRouterEnabled: () => settingsRuntime().port.get("nexus.coding.commandRouter.enabled") === true, crossModelTools, preferUpstream: () => settingsRuntime().port.get("nexus.skills.preferUpstream") === true, llm: schedulerBoundLlm(createHeadlessOllamaClient(), () => studio.scheduler, { moduleId: "coding" }), memoryCompress: createMemoryCompressionRuntime({ memory: sharedMemoryStorage, settings: () => settingsRuntime().port }) }),
  store: new JsonFileSessionStore(),
});
const workspaceStore = new WorkspaceScopeStore();
// v1.7.0: route Image Studio + Video Lab to the real Python diffusion runtime
// (set NEXUS_DIFFUSION_INMEMORY=1 for a no-GPU dev/test host).
const mediaRuntime = new MediaRuntimeService();
const diffusion = createDiffusionRuntime(process.env, { mediaRuntimeService: mediaRuntime });
// v1.7.0: drive the Local Chatbot Explorer with a real local-model chat stream.
const chat = new ChatSessionManager({
  runner: createChatMessageHandler(),
  transcripts: { readTranscript: chatId => createChatExplorerOps().readTranscript(chatId) },
  retrieveMemory: async (input) => {
    const { chatMemoryRuntime } = await import("./chat/memoryRuntime.js");
    const result = await chatMemoryRuntime().searchForChat(input);
    return result.hits.map((hit) => hit.content);
  },
});
// v1.12.0 EM.P2.A: the skill-optimizer preview/apply manager. The preview runner
// needs the golden task corpus + a local model, so it is wired only when the
// golden tasks dir is resolvable (NEXUS_GOLDEN_TASKS_DIR); otherwise the manager
// is left unconfigured and `skills.optimize.preview` reports "not configured"
// (never crashes). Skill files resolve under the Nexus-Hub catalog layout. This
// live path is verified with the running app + a local model, not in CI.
const goldenTasksDir = process.env.NEXUS_GOLDEN_TASKS_DIR;
const skillOptimizer = goldenTasksDir
  ? new SkillOptimizerManager({
      runner: createHeadlessOptimizePreviewRunner({
        llm: createHeadlessOllamaClient(),
        defaultModel: process.env.NEXUS_OPTIMIZER_MODEL ?? "gemma4:e4b",
        snapshotRoot:
          process.env.NEXUS_GOLDEN_SNAPSHOT_DIR ??
          join(goldenTasksDir, "..", "snapshots"),
        tasksDir: goldenTasksDir,
        artifactsDir: join(nexusHome(), "skilloptimizer", "artifacts"),
        resolveSkillPath: (id) =>
          join(catalogRoot(), "skills", id.split("/").pop() ?? id, "SKILL.md"),
      }),
    })
  : new SkillOptimizerManager();
// v1.16.0 Phase 1 (adoption item A1): the loopback serving gateway. Constructed
// eagerly so the same instance backs both the `serving.*` IPC and the startup
// reconcile below. OpenAI `/v1` stays off until `nexus.serving.enabled` is
// true; JSON CLI still binds the listener.
const askInbox = new AskInbox({
  filePath: join(nexusHome(), "ask-inbox.json"),
});
const serving = createServingRuntime({ askInbox });
let scheduledRunsActive = 0;
const scheduledRunner = createScheduledHeadlessRunner({ hookBus, scopedSkills, resolveKeepAlive, preferUpstream: () => settingsRuntime().port.get("nexus.skills.preferUpstream") === true, llm: schedulerBoundLlm(createHeadlessOllamaClient(), () => studio.scheduler, { moduleId: "coding" }) });
const scheduler = new AgentRunScheduler({
  inbox: askInbox,
  workspacePath: process.env.NEXUS_WORKSPACE ?? process.cwd(),
  workspaceRoots: [process.env.NEXUS_WORKSPACE ?? process.cwd()],
  primaryRoot: process.env.NEXUS_WORKSPACE ?? process.cwd(),
  filePath: join(nexusHome(), "agent-schedules.json"),
  runHeadless: async run => {
    scheduledRunsActive++; idleScheduler.notifyActivity();
    try { await scheduledRunner(run); } finally { scheduledRunsActive--; }
  },
});
scheduler.start();
const ctx = createHandlerContext(
  { pid: process.pid, platform: process.platform },
  sessions,
  diffusion,
  undefined,
  undefined,
  chat,
  skillOptimizer,
  serving,
);
ctx.askInbox = askInbox;
ctx.mediaRuntime = mediaRuntime;
ctx.workspaceStore = workspaceStore;
ctx.scheduler = scheduler;
ctx.telemetry = telemetry;
const panelTrace = createPanelTraceRuntime({ path: join(nexusHome(), "coding-traces.sqlite"), telemetry, ownsSession: sessionId => {
  try { sessions.memoryContext(sessionId); return true; } catch { return false; }
} });
ctx.panelTrace = panelTrace;
const studio = createStudioRuntime({
  dbPath: resolveStudioDbPath(),
  telemetry,
  // v2.17.0 T043: the VRAM ceiling is the GPU's measured capacity, not a
  // fixed 24 GB.
  vramProvider: () => latestGpuCapacityGB() ?? 24,
});
ctx.studio = studio;
// v2.17.0 T043 (DF-78/DF-187): the GPU sample reports the scheduler's active
// model and its queue (scheduler queue plus the waiting studio backlog) on the
// shared bus, from a long-lived nvidia-smi stream where the GPU has one.
configureGpuTelemetry({
  telemetry,
  activeJob: () => {
    const snap = studio.scheduler.snapshot();
    // Waiting studio jobs only: a running one is already the scheduler's active job.
    return { modelId: snap.active?.modelId ?? null, queuedJobs: snap.queued.length + studio.queue.list(["queued"]).length };
  },
});
void startGpuTelemetryStream().catch(() => undefined);
ctx.generatedImagesRoot = generatedImagesRoot();
ctx.audit = createAuditRuntime({ credentials: ctx.credentials, telemetry }).log;
const idleScheduler = new IdleScheduler({ tickIntervalMs: 1000, canRun: () => {
  const gpu = studio.scheduler.snapshot();
  return !sessions.hasActiveRuns && !chat.hasActiveRuns && scheduledRunsActive === 0 && gpu.active === null && gpu.queued.length === 0;
} });
ctx.memoryMaintenance = registerMemoryMaintenance({ scheduler: idleScheduler, memory: sharedMemoryStorage, settings: settingsRuntime().port, hookBus });
// v2.17.0 T040: the weekly Nexus-Hub auto-sync worker follows the persisted
// setting at startup and after every toggle (it was only defined before).
ctx.modelPins = modelPins;
ctx.applyHubAutoSync = () => applyHubAutoSync(settingsRuntime().store, idleScheduler);
void ctx.applyHubAutoSync().catch((err) => {
  process.stderr.write(`[nexus-sidecar] Nexus-Hub auto-sync not scheduled: ${err instanceof Error ? err.message : String(err)}\n`);
});
idleScheduler.start();
let rpcReader: ReturnType<typeof createInterface> | null = null;
let acceptingRequests = true;
let shutdownPromise: Promise<void> | null = null;
// v2.17.0 T066: the VS Code extension's proxy calls these same handlers.
// Mounted before the JSON CLI route, which answers every other /nexus path.
serving.gateway.surface.mount(
  createEditorRoute({
    pid: process.pid,
    dispatch: (method, params, extra) =>
      dispatch(method, params, { ...ctx, signal: extra.signal, notify: extra.notify }),
  }),
);
serving.gateway.surface.mount(
  createJsonCliRoute({
    sessions,
    studio,
    workspaceStore,
    listModels: async () =>
      SIDECAR_MODELS.map((m) => ({ id: m.id, displayName: m.displayName })),
    captureWindow: (request) => captureNexusWindow(request),
    // v2.17.0 T078: a window capture needs a grant a human approved in this Ask inbox.
    captureAccess: createCaptureAccess({ askInbox }),
    imageEdit: () => imageEditOps(ctx),
  }),
);

const requestControllers = new Map<number, AbortController>();

function write(payload: JsonRpcResponseOk | JsonRpcResponseErr | { jsonrpc: "2.0"; method: string; requestId: number; params: unknown }): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function handleLine(line: string): Promise<void> {
  let req: JsonRpcRequest;
  try {
    req = JSON.parse(line) as JsonRpcRequest;
  } catch {
    write({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "ParseError" },
    });
    return;
  }
  const id = typeof req.id === "number" ? req.id : null;
  const method = req.method;
  if (method === "$/cancelRequest") {
    const cancelledId = (req.params as { id?: unknown } | undefined)?.id;
    if (typeof cancelledId === "number") requestControllers.get(cancelledId)?.abort();
    return;
  }
  if (typeof method !== "string") {
    write({
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "InvalidRequest" },
    });
    return;
  }
  const controller = new AbortController();
  if (["coding.session.start", "coding.session.sendMessage", "chat.session.start", "chat.session.sendMessage", "settings.set", "coding.memory.forget.prepare", "coding.memory.forget.decide", "scheduler.fireNow", "diffusion.image.generate", "diffusion.video.generate", "tuning.job.start"].includes(method)) idleScheduler.notifyActivity();
  if (id !== null) requestControllers.set(id, controller);
  try {
    const result = await dispatch(method, req.params, {
      ...ctx, signal: controller.signal,
      notify: (eventMethod, params) => {
        if (id !== null && !controller.signal.aborted) write({ jsonrpc: "2.0", method: eventMethod, requestId: id, params });
      },
    });
    if (id !== null) {
      write({ jsonrpc: "2.0", id, result });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code =
      err instanceof Error &&
      "code" in err &&
      typeof (err as { code?: unknown }).code === "number"
        ? (err as { code: number }).code
        : -32603;
    write({ jsonrpc: "2.0", id, error: { code, message } });
  } finally {
    if (id !== null && requestControllers.get(id) === controller) requestControllers.delete(id);
  }
}

// v1.10.0 Phase 6 (T031): on sidecar startup, run the one-shot legacy-cache
// cleanup (removes ~/.nexus/skills/devai-hub) and, if the Nexus-Hub catalog is
// not yet populated at ~/.nexus-ai/catalog/, fetch it. Best-effort + non-fatal:
// an offline host stays in the "catalog not yet synced" state until the next
// successful sync. Fire-and-forget, so it never blocks JSON-RPC handling.
async function firstLaunchCatalog(): Promise<void> {
  try {
    migrateLegacyCatalogCleanup(nexusHome());
  } catch {
    // Cleanup is best-effort; never block startup.
  }
  const root = catalogRoot();
  const skillsDir = hubLayoutDir(root, "skills", resolveHubLayout(root));
  if (existsSync(skillsDir)) return; // already synced
  try {
    const result = await new NexusHubSyncer({}).sync({ apply: true });
    process.stderr.write(
      `[nexus-sidecar] Nexus-Hub catalog: fetched ${result.tag}${result.applied ? "" : " (not applied)"}\n`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[nexus-sidecar] Nexus-Hub catalog: not yet synced (${msg})\n`,
    );
  }
}

/**
 * v1.16.0 Phase 1: close the serving-gateway listener before exiting. Bounded by
 * a short timer because the Rust supervisor (`desktop/src-tauri/src/sidecar.rs`)
 * may hard-kill us anyway -- a hung close must never wedge shutdown.
 */
function shutdown(): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  acceptingRequests = false;
  ctx.memoryMaintenance?.dispose();
  idleScheduler.stop();
  skillsReloader.stop();
  stopGpuTelemetry();
  for (const hook of lifecycleHooks) hook.dispose();
  for (const controller of requestControllers.values()) controller.abort();
  sessions.disconnectApprovals();
  ctx.memoryConfirmation.closed = true;
  ctx.memoryConfirmation.coordinator?.dispose();
  chat.disconnect();
  const reader = rpcReader;
  shutdownPromise = Promise.resolve().then(async () => {
    reader?.removeAllListeners("line");
    reader?.removeAllListeners("close");
    reader?.close();
    scheduler.stop();
    imageRenderBridge.close();
    beginStudioRuntimeShutdown(studio);
    await ctx.videoEnhancement?.stopActive();
    await ctx.videoEnhancement?.cleanupMedia();
    await closeStudioRuntime(studio);
    try {
      await Promise.race([
        serving.gateway.stop(),
        new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref()),
      ]);
    } catch {
      // Best-effort: exit regardless.
    }
    panelTrace.dispose();
    process.exit(0);
  });
  return shutdownPromise;
}

function main(): void {
  // v1.5.0 Phase 6 (T022.P3.A): warm up the Tree-sitter codegraph scanner from
  // the bundled wasm dir so codegraph scans use the parse path, not the regex
  // fallback. Fire-and-forget; logs to stderr (stdout is the JSON-RPC channel)
  // and never blocks message handling -- initTreeSitter is graceful.
  void warmUpTreeSitter().then((ready) => {
    process.stderr.write(
      `[nexus-sidecar] tree-sitter codegraph scanner: ${ready ? "ready" : "unavailable (regex fallback)"}\n`,
    );
  });

  // v1.10.0 Phase 6: best-effort Nexus-Hub catalog cleanup + first-launch fetch.
  void firstLaunchCatalog();

  // v1.16.0 Phase 1: reconcile the serving gateway with its persisted opt-in, so
  // a user who left it enabled gets the listener back on relaunch. Best-effort
  // and non-fatal -- a bad host or a taken port must not stop the sidecar.
  void serving.sync().then(
    (status) => {
      if (!status.running) return;
      process.stderr.write(
        `[nexus-sidecar] local serving gateway: ${status.enabled ? "routes on" : "JSON CLI on"} ${status.running ? "listening" : "not listening"}\n`,
      );
    },
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[nexus-sidecar] local serving gateway not started: ${msg}\n`,
      );
    },
  );

  rpcReader = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rpcReader.on("line", (line) => {
    if (!acceptingRequests || !line.trim()) return;
    void handleLine(line);
  });
  rpcReader.on("close", () => {
    void shutdown();
  });
  // v2.2.1: the shell waits for this line (or 500ms of liveness) before the
  // first JSON-RPC write. Import-time crashes never reach here; try_wait
  // then reports sidecar-exited instead of Windows 232.
  process.stderr.write("[nexus-sidecar] ready\n");
  // v2.17.0 T114 (DF-321): finish the batch work a restart re-queued.
  if (resumeStudioQueue(ctx)) process.stderr.write("[nexus-sidecar] resumed queued studio jobs\n");
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

main();
