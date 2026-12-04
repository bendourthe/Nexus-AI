// ---------------------------------------------------------------------------
// v1.7.0 SO001.P1.A -- the production AgentDriver.
//
// Adapts the vscode-free `HeadlessAgentSession` to the `AgentDriver` seam the
// `GoldenTaskRunner` consumes in live mode, so the golden suite (and the
// optimizer rollout / candidate scorer built on it) can drive the real agent
// loop against a snapshot in plain Node. This closes the Phase 1 deferral: the
// runner no longer needs a test-injected fake driver to run live.
//
// The driver optionally carries a `skillBody` override so the optimizer can
// evaluate a candidate skill edit without writing a file (the composition root
// constructs one driver per candidate; see OptimizerRollout / CandidateScorer).
// ---------------------------------------------------------------------------

import type {
  AgentDriver,
  AgentDriverContext,
  AgentRunOutcome,
} from "../evaluation/GoldenTaskRunner.js";
import type { LLMClient, LLMOptions } from "../llm/types.js";
import type { ToolFormatName } from "../../../core/registry/ModelCatalog.js";
import { createHeadlessTools, type HeadlessTool } from "./headlessTools.js";
import { HeadlessAgentSession, type HeadlessAgentEvent } from "./HeadlessAgentSession.js";
import { createWorkspaceApproval, type WorkspaceApprovalOptions } from "./workspaceApproval.js";

export interface HeadlessAgentDriverOptions {
  /** Vendor-neutral LLM port (constructed by a composition root). */
  readonly llm: LLMClient;
  /** Registry model id to run against. */
  readonly model: string;
  /** Override the tool set (defaults to the full headless tool set). */
  readonly tools?: HeadlessTool[];
  /** Extra base instructions folded into the system prompt. */
  readonly systemInstructions?: string;
  /** Optional candidate skill body injected into the system prompt (optimizer). */
  readonly skillBody?: string;
  /** Injectable clock for deterministic duration in tests (default: Date.now). */
  readonly now?: () => number;
  /** Optional per-run event sink (the desktop sidecar streams these). */
  readonly onEvent?: (event: HeadlessAgentEvent) => void;
  /** v2.14.0 T013 -- sampler options sent with every model request. */
  readonly llmOptions?: LLMOptions;
  /** v2.14.0 T013 -- override the catalog's tool-call codec (trial models). */
  readonly toolFormat?: ToolFormatName;
  /**
   * v2.17.0 T099 -- explicit opt-in for evaluation runs in a throwaway copy.
   * Without it, CONFIRM-tier tools are refused because no one can approve them.
   * With it, each run gets its own approver bound to that run's workdir (see
   * workspaceApproval.ts). Not combinable with `tools`, which carry their own
   * guards.
   */
  readonly workspaceApproval?: WorkspaceApprovalOptions;
}

/**
 * Production `AgentDriver` over the headless runtime. Construct once per model
 * (or per candidate skill body); `run` is invoked by the `GoldenTaskRunner`.
 */
export class HeadlessAgentDriver implements AgentDriver {
  private readonly _session: HeadlessAgentSession;
  private readonly _opts: HeadlessAgentDriverOptions;
  private readonly _now: () => number;

  constructor(opts: HeadlessAgentDriverOptions) {
    if (opts.workspaceApproval && opts.tools) {
      throw new Error("HeadlessAgentDriver: workspaceApproval cannot be combined with custom tools; pass guards on those tools instead.");
    }
    this._session = new HeadlessAgentSession(opts.llm, opts.tools ?? createHeadlessTools());
    this._opts = opts;
    this._now = opts.now ?? (() => Date.now());
  }

  async run(ctx: AgentDriverContext): Promise<AgentRunOutcome> {
    if (!this._opts.workspaceApproval) return this._runWith(this._session, ctx);
    // One approver, tool set and session per run, so an approval can never
    // reach a workdir other than the one this run was given.
    const approval = createWorkspaceApproval(this._opts.workspaceApproval);
    const session = new HeadlessAgentSession(
      this._opts.llm,
      createHeadlessTools({ guards: { confirm: approval.confirm, ...(ctx.signal ? { signal: ctx.signal } : {}) } }),
    );
    return approval.during(ctx.workdir, () => this._runWith(session, ctx));
  }

  private async _runWith(session: HeadlessAgentSession, ctx: AgentDriverContext): Promise<AgentRunOutcome> {
    const start = this._now();
    const result = await session.run({
      task: ctx.task.description,
      workdir: ctx.workdir,
      model: this._opts.model,
      systemInstructions: this._opts.systemInstructions,
      skillBody: this._opts.skillBody,
      maxIterations: ctx.task.maxIterations,
      signal: ctx.signal,
      onEvent: this._opts.onEvent,
      ...(this._opts.llmOptions ? { llmOptions: this._opts.llmOptions } : {}),
      ...(this._opts.toolFormat ? { toolFormat: this._opts.toolFormat } : {}),
    });
    const totalDurationMs = Math.max(0, this._now() - start);
    return {
      metrics: {
        totalDurationMs,
        toolStepCount: result.toolCalls,
        llmCallCount: result.llmCalls,
      },
      ...(result.finishReason === "error" && result.error !== undefined
        ? { error: result.error }
        : {}),
    };
  }
}
