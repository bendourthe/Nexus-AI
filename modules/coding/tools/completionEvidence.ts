/**
 * v2.21.6 Phase 4 -- typed completion evidence tracking and verification.
 *
 * Shared by both `AgentLoop` (interactive VS Code) and `HeadlessAgentSession`
 * (desktop sidecar / CLI) so verified completion claims require current,
 * eligible, non-stale tool observations rather than model-provided prose.
 */

import { sha256Hex } from "./approvalIntegrity.js";
import type {
  CompletionEvidenceRef,
  CompletionReport,
  TestRunnerKind,
  ToolCall,
} from "./types.js";

const MUTATING_TOOLS: ReadonlySet<string> = new Set([
  "write_file",
  "create_file",
  "edit_file",
  "delete_file",
]);

export interface ParsedTestRunMetrics {
  readonly runner: TestRunnerKind;
  readonly passedCount: number;
  readonly failedCount: number;
  readonly skippedCount: number;
  readonly executedTests?: readonly string[];
}

/**
 * Parse trusted runner output emitted by `run_terminal`. Unsupported or
 * unrecognized output returns `runner: "unknown"` and is never credited as
 * verified test evidence. Never parses model prose.
 */
export function parseTrustedTestOutput(
  command: string,
  output: string,
): ParsedTestRunMetrics {
  const lowerCmd = command.toLowerCase();

  // Vitest summary: "Tests  12 passed (12)" or "Tests  2 failed | 10 passed | 1 skipped (13)"
  if (lowerCmd.includes("vitest") || /\bnpm\s+(?:run\s+)?test\b/i.test(command) || /Tests\s+\d+\s+(?:passed|failed|skipped)/i.test(output)) {
    const testsLine = output.match(/Tests\s+([^\n\r]+)/i)?.[1];
    if (testsLine) {
      const passed = Number(testsLine.match(/(\d+)\s+passed/i)?.[1] ?? 0);
      const failed = Number(testsLine.match(/(\d+)\s+failed/i)?.[1] ?? 0);
      const skipped = Number(testsLine.match(/(\d+)\s+skipped/i)?.[1] ?? 0);
      return { runner: "vitest", passedCount: passed, failedCount: failed, skippedCount: skipped };
    }
  }

  // Pytest summary: "5 passed, 1 skipped in 0.42s" or "no tests ran"
  if (lowerCmd.includes("pytest") || /\b\d+\s+passed\b.*\bin\s+[\d.]+s/i.test(output) || /no tests ran/i.test(output)) {
    const passed = Number(output.match(/(\d+)\s+passed\b/i)?.[1] ?? 0);
    const failed = Number(output.match(/(\d+)\s+failed\b/i)?.[1] ?? 0);
    const skipped = Number(output.match(/(\d+)\s+skipped\b/i)?.[1] ?? 0);
    if (passed > 0 || failed > 0 || skipped > 0 || /no tests ran/i.test(output)) {
      return { runner: "pytest", passedCount: passed, failedCount: failed, skippedCount: skipped };
    }
  }

  // Cargo test summary: "test result: ok. 4 passed; 0 failed; 1 ignored;"
  const cargoMatch = output.match(/test result:\s*(?:ok|FAILED)\.\s*(\d+)\s+passed;\s*(\d+)\s+failed;\s*(\d+)\s+ignored/i);
  if (cargoMatch) {
    return {
      runner: "cargo",
      passedCount: Number(cargoMatch[1]),
      failedCount: Number(cargoMatch[2]),
      skippedCount: Number(cargoMatch[3]),
    };
  }

  // Go test summary: "--- PASS: TestFoo" / "ok  pkg"
  if (lowerCmd.includes("go test")) {
    const passMatches = output.match(/---\s+PASS:\s+(\S+)/g) ?? [];
    const failMatches = output.match(/---\s+FAIL:\s+(\S+)/g) ?? [];
    const skipMatches = output.match(/---\s+SKIP:\s+(\S+)/g) ?? [];
    return {
      runner: "go",
      passedCount: passMatches.length,
      failedCount: failMatches.length,
      skippedCount: skipMatches.length,
    };
  }

  return { runner: "unknown", passedCount: 0, failedCount: 0, skippedCount: 0 };
}

export function isTestEvidenceEligible(
  ev: Extract<CompletionEvidenceRef, { kind: "test_run" }>,
  opts: {
    readonly expectedRunId?: string;
    readonly expectedProjectId?: string;
    readonly currentEpoch: number;
    readonly expectedFilter?: string;
  },
): { readonly eligible: boolean; readonly reason?: string } {
  if (opts.expectedRunId && ev.runId && ev.runId !== opts.expectedRunId) {
    return { eligible: false, reason: "Cross-run test evidence rejected." };
  }
  if (opts.expectedProjectId && ev.projectId && ev.projectId !== opts.expectedProjectId) {
    return { eligible: false, reason: "Cross-project test evidence rejected." };
  }
  if (ev.mutationEpoch < opts.currentEpoch) {
    return { eligible: false, reason: "Test evidence was invalidated by a subsequent file mutation." };
  }
  if (ev.runner === "unknown") {
    return { eligible: false, reason: "Unsupported or unrecognized test runner output cannot verify completion." };
  }
  if (ev.timedOut || ev.cancelled) {
    return { eligible: false, reason: "Timed-out or cancelled test run cannot verify completion." };
  }
  if (ev.exitCode !== 0 || ev.failedCount > 0) {
    return { eligible: false, reason: `Test run failed (exitCode=${ev.exitCode}, failed=${ev.failedCount}).` };
  }
  if (ev.passedCount <= 0) {
    return {
      eligible: false,
      reason:
        ev.skippedCount > 0
          ? `Test run exited 0 with all tests skipped (${ev.skippedCount} skipped, 0 passed).`
          : "Test run exited 0 with 0 executed/passed tests.",
    };
  }
  if (opts.expectedFilter && !ev.command.includes(opts.expectedFilter)) {
    return {
      eligible: false,
      reason: `Test run filter mismatch: expected "${opts.expectedFilter}" in "${ev.command}".`,
    };
  }
  return { eligible: true };
}

export class CompletionEvidenceTracker {
  private _mutationEpoch = 0;
  private _mutatedPaths = new Set<string>();
  private _evidence: CompletionEvidenceRef[] = [];
  private _failedToolCalls = 0;
  private _succeededToolCalls = 0;

  constructor(
    private readonly _scope: { readonly projectId?: string; readonly runId?: string } = {},
  ) {}

  get mutationEpoch(): number {
    return this._mutationEpoch;
  }

  recordToolOutcome(
    call: Pick<ToolCall, "id" | "operationId" | "tool" | "parameters">,
    result: {
      readonly success: boolean;
      readonly output: string;
      readonly error?: string;
      readonly evidence?: CompletionEvidenceRef;
    },
  ): void {
    const operationId = call.operationId ?? call.id;
    if (result.success) {
      this._succeededToolCalls += 1;
    } else {
      this._failedToolCalls += 1;
    }

    if (MUTATING_TOOLS.has(call.tool) && result.success) {
      this._mutationEpoch += 1;
      const target = call.parameters["path"];
      if (typeof target === "string" && target.length > 0) {
        this._mutatedPaths.add(target);
      }
      return;
    }

    if (result.evidence) {
      this._evidence.push(result.evidence);
      return;
    }

    if (call.tool === "read_file" && result.success) {
      const target = call.parameters["path"];
      if (typeof target === "string" && target.length > 0) {
        this._evidence.push({
          kind: "file_readback",
          projectId: this._scope.projectId,
          runId: this._scope.runId,
          operationId,
          observedAt: Date.now(),
          mutationEpoch: this._mutationEpoch,
          path: target,
          sha256: sha256Hex(result.output),
        });
      }
      return;
    }

    if (call.tool === "run_terminal") {
      const command = typeof call.parameters["command"] === "string" ? call.parameters["command"] : "";
      const parsed = parseTrustedTestOutput(command, result.output);
      const timedOut = /timed out/i.test(result.output) || /timed out/i.test(result.error ?? "");
      const cancelled = /cancel|aborted/i.test(result.error ?? "");
      this._evidence.push({
        kind: "test_run",
        projectId: this._scope.projectId,
        runId: this._scope.runId,
        operationId,
        observedAt: Date.now(),
        mutationEpoch: this._mutationEpoch,
        command,
        runner: parsed.runner,
        exitCode: result.success ? 0 : 1,
        passedCount: parsed.passedCount,
        failedCount: parsed.failedCount,
        skippedCount: parsed.skippedCount,
        timedOut,
        cancelled,
      });
    }
  }

  evaluate(opts: { readonly expectedFilter?: string; readonly requireTestEvidence?: boolean } = {}): CompletionReport {
    if (this._mutationEpoch === 0 && this._evidence.length === 0 && this._failedToolCalls === 0) {
      return {
        status: "conversation",
        reason: "No workspace mutations or test claims; ordinary conversation.",
        mutationEpoch: this._mutationEpoch,
        eligibleEvidence: [],
        invalidatedEvidenceCount: 0,
        unresolvedFailures: 0,
      };
    }

    const eligible: CompletionEvidenceRef[] = [];
    let invalidatedCount = 0;
    const rejectionReasons: string[] = [];

    for (const ev of this._evidence) {
      if (this._scope.runId && ev.runId && ev.runId !== this._scope.runId) {
        invalidatedCount += 1;
        rejectionReasons.push("Cross-run evidence rejected.");
        continue;
      }
      if (this._scope.projectId && ev.projectId && ev.projectId !== this._scope.projectId) {
        invalidatedCount += 1;
        rejectionReasons.push("Cross-project evidence rejected.");
        continue;
      }
      if (ev.mutationEpoch < this._mutationEpoch) {
        invalidatedCount += 1;
        rejectionReasons.push("Earlier evidence invalidated by subsequent file mutation.");
        continue;
      }
      if (ev.kind === "test_run") {
        const check = isTestEvidenceEligible(ev, {
          expectedRunId: this._scope.runId,
          expectedProjectId: this._scope.projectId,
          currentEpoch: this._mutationEpoch,
          expectedFilter: opts.expectedFilter,
        });
        if (check.eligible) {
          eligible.push(ev);
        } else {
          invalidatedCount += 1;
          if (check.reason) rejectionReasons.push(check.reason);
        }
      } else {
        eligible.push(ev);
      }
    }

    const hasTestEvidence = eligible.some((e) => e.kind === "test_run");
    const hasFileEvidence = eligible.some((e) => e.kind === "file_readback");
    const satisfied = opts.requireTestEvidence ? hasTestEvidence : (hasTestEvidence || hasFileEvidence);

    if (satisfied && this._failedToolCalls === 0) {
      return {
        status: "verified",
        reason: hasTestEvidence
          ? "Current trusted test runner evidence passed after the latest workspace mutation."
          : "Current file read-back evidence observed after the latest workspace mutation.",
        mutationEpoch: this._mutationEpoch,
        eligibleEvidence: eligible,
        invalidatedEvidenceCount: invalidatedCount,
        unresolvedFailures: 0,
      };
    }

    if ((satisfied || this._succeededToolCalls > 0) && this._failedToolCalls > 0) {
      return {
        status: "partial",
        reason:
          rejectionReasons[0] ??
          `Partial outcome: ${this._succeededToolCalls} tool call(s) succeeded and ${this._failedToolCalls} failed.`,
        mutationEpoch: this._mutationEpoch,
        eligibleEvidence: eligible,
        invalidatedEvidenceCount: invalidatedCount,
        unresolvedFailures: this._failedToolCalls,
      };
    }

    return {
      status: "unverified",
      reason:
        rejectionReasons[0] ??
        "Workspace mutations occurred without current eligible read-back or passing test evidence.",
      mutationEpoch: this._mutationEpoch,
      eligibleEvidence: eligible,
      invalidatedEvidenceCount: invalidatedCount,
      unresolvedFailures: this._failedToolCalls,
    };
  }
}
