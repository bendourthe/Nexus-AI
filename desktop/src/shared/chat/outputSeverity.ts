/**
 * v2.17.0 T118 (operator ask): tool output and failed turns read as one grey
 * paragraph. These rules give a card and each output line a severity so the
 * transcript can color errors, warnings and stack frames.
 *
 * Line colors apply only to command output and to failed tools. File contents
 * are never line-colored: source code that merely mentions `Error` is not one.
 */

import type { ToolCard } from "./types";

export type OutputSeverity = "error" | "warning" | "frame" | "plain";
export type CardSeverity = "error" | "warning" | "ok" | "running";

const ERROR_LINE = /(\b(error|exception|traceback|fatal|failed|failure)\b|ERR_[A-Z_]+|✖|✗|^\s*not ok\b|\bexit code:? [1-9]\d*|^\s*ℹ fail [1-9])/i;
const WARNING_LINE = /(\bwarn(ing)?\b|\bdeprecat|\[output compressed|sandbox: unconfined)/i;
const FRAME_LINE = /^\s*(at\s+\S|File ".*", line \d+)/;
const COMMAND_TOOL = /terminal|shell|command|bash|exec|run_/i;

export function classifyOutputLine(line: string): OutputSeverity {
  if (FRAME_LINE.test(line)) return "frame";
  if (ERROR_LINE.test(line)) return "error";
  if (WARNING_LINE.test(line)) return "warning";
  return "plain";
}

export function cardSeverity(card: Pick<ToolCard, "status">): CardSeverity {
  if (card.status === "error") return "error";
  if (card.status === "interrupted") return "warning";
  if (card.status === "running") return "running";
  return "ok";
}

/** True when a card's result lines should carry severity colors. */
export function colorsOutputLines(card: Pick<ToolCard, "name" | "status">): boolean {
  return card.status === "error" || COMMAND_TOOL.test(card.name);
}

export const SEVERITY_COLOR: Record<Exclude<OutputSeverity, "plain">, string> = {
  error: "var(--status-err)",
  warning: "var(--status-warn)",
  frame: "var(--fg-muted)",
};
