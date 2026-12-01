import type { HookBus } from "../../../../core/lifecycle/HookBus.js";
import type { LLMClient } from "../../../../modules/coding/llm/types.js";
import {
  createHeadlessOllamaClient,
  createLoadedContextProbe,
} from "../../../../modules/coding/llm/headlessOllamaClient.js";
import type { HeadlessScheduledRun } from "../../../../modules/coding/autonomy/AgentRunScheduler.js";
import { HeadlessAgentSession } from "../../../../modules/coding/runtime/HeadlessAgentSession.js";
import type { HeadlessTool } from "../../../../modules/coding/runtime/headlessTools.js";
import {
  createSidecarHeadlessTools,
  createSidecarInboundScreening,
  type SidecarInboundScreening,
} from "./sidecarHeadlessTools.js";
import { runEnrichedHeadlessSession } from "./headlessRunEnrichment.js";

export interface ScheduledHeadlessRunnerOptions {
  readonly llm?: LLMClient;
  readonly catalogDir?: string;
  readonly hookBus?: HookBus;
  readonly systemInstructions?: string;
  /** v2.17.0 T045: process-wide path-scoped skill catalog (reloaded on sync). */
  readonly scopedSkills?: import("../../../../core/skills/ScopedSkillCatalog.js").ScopedSkillCatalog;
  /** v2.17.0 T051 (DF-174): keep-alive per inference from the host ModelPinRegistry. */
  readonly resolveKeepAlive?: (model: string) => number | string | null;
  /** v2.17.0 T049: reads `nexus.skills.preferUpstream` at the start of each run. */
  readonly preferUpstream?: () => boolean;
  readonly toolsForRun?: (run: HeadlessScheduledRun) => HeadlessTool[];
  readonly log?: (message: string) => void;
  /** v2.17.0 T008: override the default inbound screening (tests). */
  readonly inboundScreening?: SidecarInboundScreening;
}

export function createScheduledHeadlessRunner(
  options: ScheduledHeadlessRunnerOptions = {},
): (run: HeadlessScheduledRun) => Promise<void> {
  const llm = options.llm ?? createHeadlessOllamaClient();
  // Document output is sized from the window the run's model was loaded with.
  const loadedContext = createLoadedContextProbe();
  return async (run) => {
    const model = process.env.NEXUS_SCHEDULER_MODEL ?? process.env.NEXUS_ACP_MODEL ?? "gemma4:e4b";
    const tools =
      options.toolsForRun?.(run) ??
      createSidecarHeadlessTools({ confirm: run.confirm, documentContextTokens: () => loadedContext(model) });
    const screening = options.inboundScreening ?? createSidecarInboundScreening({ log: options.log });
    const session = new HeadlessAgentSession(llm, tools, screening.classifier, {
      ...(screening.disabledBy ? { inboundScreeningDisabledBy: screening.disabledBy } : {}),
      ...(options.resolveKeepAlive ? { resolveKeepAlive: options.resolveKeepAlive } : {}),
    });
    const screeningStatus = session.inboundScreening();
    if (screeningStatus.state !== "active") options.log?.(screeningStatus.summary);
    await runEnrichedHeadlessSession({
      session,
      sessionId: run.runId,
      message: run.prompt,
      workspacePath: run.primaryRoot ?? run.workspacePath,
      workspaceRoots: run.workspaceRoots ?? [run.workspacePath],
      workspaceId: run.workspaceId,
      model,
      baseSystemInstructions: options.systemInstructions,
      catalogDir: options.catalogDir,
      ...(options.scopedSkills ? { scopedSkills: options.scopedSkills } : {}),
      preferUpstream: options.preferUpstream?.() === true,
      hookBus: options.hookBus,
      log: options.log,
    });
  };
}
