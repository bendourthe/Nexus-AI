import { queryHostGpu } from "../telemetry/gpuRuntime.js";
// v1.7.0 -- production coding-agent runner for the desktop sidecar.
//
// Replaces the Phase 3.1 canned `CodingSessionManager.sendMessage` placeholder
// with a REAL agent run over the vscode-free headless runtime (SO001.P1.A):
// createOllamaClient (the loopback LLM port) + the headless tool set + the
// HeadlessAgentSession loop. The session's streaming events are mapped onto the
// sidecar's existing `CodingSessionEvent` IPC union, so the desktop frontend's
// tool-call render code works unchanged.
//
// Workspace: the agent's file/terminal tools are scoped to the session's
// workspace path when the frontend supplies one (start-request `workspacePath`),
// otherwise an explicit runner workspace or NEXUS_WORKSPACE. There is no cwd
// fallback because the packaged sidecar directory is not a user project.
//
// This module lives under desktop/ (excluded from the dependency-cruiser
// boundary check), so importing the concrete Ollama client here is permitted --
// the sidecar is itself a composition root, like NexusCodingRuntime.

import {
  createHeadlessOllamaClient,
} from "../../../../modules/coding/llm/headlessOllamaClient.js";
import type { LLMClient, LLMMessage, LLMOptions } from "../../../../modules/coding/llm/types.js";
import { withHeadlessGuards, type HeadlessDocumentParser, type HeadlessTool } from "../../../../modules/coding/runtime/headlessTools.js";
import {
  createSidecarHeadlessTools,
  createSidecarInboundScreening,
  type SidecarInboundScreening,
} from "./sidecarHeadlessTools.js";
import { HeadlessAgentSession, type HeadlessAgentSessionOptions } from "../../../../modules/coding/runtime/HeadlessAgentSession.js";
import { createHookBus, type HookBus } from "../../../../core/lifecycle/HookBus.js";
import type { CodingSessionEventT } from "../protocol.js";
import type { SidecarModelEntry } from "./models.js";
import { runEnrichedHeadlessSession } from "./headlessRunEnrichment.js";
import { formatForUser } from "../../../../modules/coding/utils/errors.js";
import { isAbsolute } from "node:path";
import type { WorkspaceScope } from "../../../../core/project/WorkspaceScope.js";

import type { HeadlessConfirmFn } from "../../../../modules/coding/runtime/headlessGuards.js";
import { classifyShortImperative, type RoutedCommand } from "../../../../modules/coding/routing/commandRouter.js";

/**
 * v2.17.0 T051 (DF-36): the routed command for this message when the opt-in
 * setting is on and the classifier is confident; otherwise nothing (abstain).
 */
function routedCommandFor(
  message: string,
  enabled: (() => boolean) | undefined,
): { routedCommand?: RoutedCommand } {
  const routed = classifyShortImperative(message, { enabled: enabled?.() === true });
  return routed ? { routedCommand: routed } : {};
}

export interface AgentRunnerInput {
  readonly runId?: string;
  readonly onEvent?: (event: CodingSessionEventT) => void;
  readonly hookBus?: import("../../../../core/lifecycle/HookBus.js").HookBus;
  readonly priorMessages?: readonly LLMMessage[];
  readonly onHistory?: (messages: readonly LLMMessage[]) => void;
  readonly memoryContext?: string;
  readonly llmOptions?: LLMOptions;
  readonly confirm?: HeadlessConfirmFn;
  readonly sessionId: string;
  readonly message: string;
  readonly model: SidecarModelEntry;
  /** Per-session workspace root the tools are scoped to (overrides the default). */
  readonly workspacePath?: string;
  readonly workspaceScope?: WorkspaceScope;
  readonly signal?: AbortSignal;
}

/** Runs one coding turn and returns the mapped IPC event stream. */
export type AgentRunner = (input: AgentRunnerInput) => Promise<readonly CodingSessionEventT[]>;

export interface HeadlessAgentRunnerOptions {
  readonly contextTokens?: HeadlessAgentSessionOptions["contextTokens"];
  /** v2.17.0 T118: per-run step budget (the hardware tier's, as in VS Code). */
  readonly maxIterations?: () => Promise<number> | number;
  readonly retrieveMemory?: (input: AgentRunnerInput) => Promise<string | undefined>;
  readonly memoryCompress?: (input: AgentRunnerInput) => Promise<import("../../../../core/memory/MemorySlashCommands.js").SlashCommandRender>;
  readonly confirm?: HeadlessConfirmFn;
  /** Override the LLM port (tests inject a scripted client; default: Ollama). */
  readonly llm?: LLMClient;
  /** Override the tool set (default: the sidecar headless tool set). */
  readonly tools?: HeadlessTool[];
  /** Default working directory when a session supplies none (default: NEXUS_WORKSPACE). */
  readonly workspace?: string;
  /** Extra base instructions folded into the system prompt. */
  readonly systemInstructions?: string;
  /** v2.17.0 T045: process-wide path-scoped skill catalog (reloaded on sync). */
  readonly scopedSkills?: import("../../../../core/skills/ScopedSkillCatalog.js").ScopedSkillCatalog;
  /** v2.17.0 T049: reads `nexus.skills.preferUpstream`; called at the start of every run. */
  readonly preferUpstream?: () => boolean;
  /**
   * v2.17.0 T051 (DF-84): tools that run another model mid-task (for example
   * `generate_image`), built for the run's coding model; empty when the
   * opt-in setting is off. Called once per run.
   */
  readonly crossModelTools?: (agenticModelId: string) => HeadlessTool[];
  /** v2.17.0 T051 (DF-36): reads `nexus.coding.commandRouter.enabled` (default off) per run. */
  readonly commandRouterEnabled?: () => boolean;
  /** v2.17.0 T051 (DF-174): keep-alive per inference from the host ModelPinRegistry. */
  readonly resolveKeepAlive?: (model: string) => number | string | null;
  /** v1.20.0 Phase 1 (A1): forwarded when the default tool set is used. */
  readonly documentParser?: HeadlessDocumentParser;
  readonly parseDocumentEnabled?: boolean;
  readonly catalogDir?: string;
  readonly hookBus?: HookBus;
  readonly log?: (message: string) => void;
  /** v2.17.0 T008: override the default inbound screening (tests). */
  readonly inboundScreening?: SidecarInboundScreening;
}

export function resolveWorkspace(
  perSession: string | undefined,
  explicit: string | undefined,
): string {
  const selected = perSession?.trim() || explicit?.trim() || process.env["NEXUS_WORKSPACE"]?.trim();
  if (!selected) throw new Error("workspacePath is required for a coding session");
  if (!isAbsolute(selected)) {
    throw new Error("workspacePath must be an absolute path");
  }
  if (selected.split(/[\\/]/).includes("..")) {
    throw new Error("workspacePath must not contain parent traversal");
  }
  return selected;
}

/**
 * Build the production agent runner. Constructed once by the sidecar
 * composition root and injected into `CodingSessionManager`; each call runs a
 * fresh `HeadlessAgentSession` turn and collects its events. Never throws --
 * an LLM/tool failure is surfaced as a trailing `done` event with reason
 * `error`, so the IPC contract (an event array) always holds.
 */
export function createHeadlessAgentRunner(
  options: HeadlessAgentRunnerOptions = {},
): AgentRunner {
  const llm = options.llm ?? createHeadlessOllamaClient();
  const unknownNotified = new Set<string>();
  const hookBus = options.hookBus ?? createHookBus();

  return async (input) => {
    if (input.signal?.aborted) return [{ kind: "done", finishReason: "aborted" }] as const;
    if (/^\/memory-compress(?:\s|$)/.test(input.message)) {
      const result: import("../../../../core/memory/MemorySlashCommands.js").SlashCommandRender = options.memoryCompress ? await options.memoryCompress(input) : { ok: false, status: "/memory-compress: the file compressor is unavailable in this session." };
      const events: CodingSessionEventT[] = [{ kind: "token", text: result.status + (result.body ? "\n" + result.body : "") }, { kind: "done", finishReason: result.ok ? "done" : input.signal?.aborted ? "aborted" : "error" }];
      for (const event of events) input.onEvent?.(event);
      return events;
    }
    let effectiveContextTokens: number | null = null;
    const tools = [
      ...(options.tools ?? createSidecarHeadlessTools({
        confirm: input.confirm ?? options.confirm,
        signal: input.signal,
        documentParser: options.documentParser,
        parseDocumentEnabled: options.parseDocumentEnabled,
        documentContextTokens: () => effectiveContextTokens,
      })),
      // v2.17.0 T051 (DF-84): opt-in cross-model tools for this run's model,
      // behind the same deny-file, hook and confirmation guards.
      ...(options.crossModelTools?.(input.model.id) ?? []).map((tool) =>
        withHeadlessGuards(tool, { confirm: input.confirm ?? options.confirm, signal: input.signal })),
    ];
    // v2.17.0 T008: the same default inbound screening as VS Code; a disabled
    // or missing classifier is logged as such, never reported as screening.
    const screening = options.inboundScreening ?? createSidecarInboundScreening({ log: options.log });
    const session = new HeadlessAgentSession(llm, tools, screening.classifier, {
      contextTokens: options.contextTokens,
      freeVramBytes: async () => {
        const gb = (await queryHostGpu())?.freeVramGB;
        return gb && gb > 0 ? Math.floor(gb * 2 ** 30) : null;
      },
      claimUnknownNotice: () => {
        if (unknownNotified.has(input.sessionId)) return false;
        if (unknownNotified.size >= 1024) unknownNotified.delete(unknownNotified.values().next().value ?? "");
        unknownNotified.add(input.sessionId);
        return true;
      },
      ...(screening.disabledBy ? { inboundScreeningDisabledBy: screening.disabledBy } : {}),
      ...(options.resolveKeepAlive ? { resolveKeepAlive: options.resolveKeepAlive } : {}),
    });
    const screeningStatus = session.inboundScreening();
    if (screeningStatus.state !== "active") options.log?.(screeningStatus.summary);
    const events: CodingSessionEventT[] = [];
    const emit = (event: CodingSessionEventT): void => {
      events.push(event);
      input.onEvent?.(event);
    };
    let toolSeq = 0;
    let lastCallId = "";
    // v2.17.0 T049 (DF-198): this run's selected skill; a new run starts with none.
    let selectedSkill: { id: string; namespace: "builtin" | "user" | "nexus-hub" } | null = null;
    try {
      const workspace = input.workspaceScope?.primaryRoot ?? resolveWorkspace(input.workspacePath, options.workspace);
      const workspaceRoots = Object.freeze([
        ...(input.workspaceScope?.workspaceRoots ?? [workspace]),
      ]);
      const result = await runEnrichedHeadlessSession({
        session,
        sessionId: input.sessionId,
        message: input.message,
        workspacePath: workspace,
        workspaceRoots,
        workspaceId: input.workspaceScope?.workspaceId,
        model: input.model.id,
        priorMessages: input.priorMessages,
        onHistory: input.onHistory,
        memoryContext: input.memoryContext ?? await options.retrieveMemory?.(input),
        llmOptions: input.llmOptions,
        ...(options.maxIterations ? { maxIterations: await options.maxIterations() } : {}),
        ...(options.systemInstructions
          ? { baseSystemInstructions: options.systemInstructions }
          : {}),
        ...(options.catalogDir ? { catalogDir: options.catalogDir } : {}),
        ...(options.scopedSkills ? { scopedSkills: options.scopedSkills } : {}),
        preferUpstream: options.preferUpstream?.() === true,
        ...routedCommandFor(input.message, options.commandRouterEnabled),
        onSkillSelected: (skill) => {
          selectedSkill = skill ? { id: skill.id, namespace: skill.namespace } : null;
        },
        hookBus: input.hookBus ? {
          on: hookBus.on.bind(hookBus),
          onAny: hookBus.onAny.bind(hookBus),
          emit(event) {
            hookBus.emit(event);
            if (event.kind === "lifecycle.loop.halted" && input.hookBus !== hookBus) input.hookBus?.emit(event);
          },
        } : hookBus,
        ...(options.log ? { log: options.log } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        onEvent: (event) => {
          switch (event.kind) {
            case "requestBudget":
              effectiveContextTokens = event.budget.contextWindowTokens;
              emit({ kind: "requestBudget", budget: event.budget });
              break;
            case "token":
              emit({ kind: "token", text: event.text });
              break;
            case "reasoning":
              // v2.17.0 T138 (DF-292): shown collapsed in the transcript; the protocol caps one event at 16 KiB.
              for (let at = 0; at < event.text.length; at += 16_384) {
                emit({ kind: "reasoning_delta", text: event.text.slice(at, at + 16_384) });
              }
              break;
            case "toolCall": {
              toolSeq += 1;
              lastCallId = event.callId ?? `${input.runId ?? input.sessionId}:tc-${toolSeq}`;
              emit({ kind: "toolCallHeader", callId: lastCallId, name: event.name, ...(selectedSkill ? { skill: selectedSkill } : {}) });
              emit({
                kind: "toolCallArgDelta",
                callId: lastCallId,
                delta: JSON.stringify(event.args),
              });
              break;
            }
            case "toolProgress":
              emit({ kind: "toolCallProgress", callId: event.callId, text: event.text.slice(0, 2_000) });
              break;
            case "toolResult":
              emit({
                kind: "toolCallComplete",
                callId: event.callId ?? lastCallId,
                result: event.output,
                success: event.success,
              });
              break;
            case "done":
              break;
            case "compaction":
              options.log?.(`Compacted ${event.elided} old tool result(s), saving ${event.charactersSaved} characters.`);
              break;
          }
        },
      });
      if (result.finishReason === "error" && result.error) emit({ kind: "token", text: formatForUser(result.error) + (result.instructionSource ? "\nInstruction source: " + result.instructionSource : "") });
      emit({ kind: "done", finishReason: result.finishReason });
    } catch (error) {
      if (input.signal?.aborted) {
        emit({ kind: "done", finishReason: "aborted" });
        return events;
      }
      emit({
        kind: "token",
        text: `Could not run coding session: ${error instanceof Error ? error.message : String(error)}`,
      });
      emit({ kind: "done", finishReason: "error" });
    }
    return events;
  };
}
