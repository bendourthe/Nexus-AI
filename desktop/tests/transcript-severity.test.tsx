// v2.17.0 T118 (operator ask): errors, warnings and tracebacks in the transcript carry status colors,
// and tool output keeps its line breaks instead of collapsing into one paragraph.
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { STEP_LIMIT_NOTICE, STOPPED_NOTICE, finishPresentation } from "../src/modules/coding/CodingPage";
import { MessageBubble } from "../src/shared/chat/MessageBubble";
import { classifyOutputLine, colorsOutputLines } from "../src/shared/chat/outputSeverity";

const NODE_TEST_OUTPUT = [
  "✖ applies a percentage discount (1.5ms)",
  "ℹ pass 0",
  "ℹ fail 2",
  "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
  "    at TestContext.<anonymous> (file:///C:/work/test/price.test.js:6:10)",
  "[OS process sandbox: unconfined (nexus.coding.execSandbox is off)]",
  "exit code: 1",
].join("\n");

describe("output line severity", () => {
  it("classifies failures, stack frames and warnings", () => {
    expect(NODE_TEST_OUTPUT.split("\n").map(classifyOutputLine)).toEqual(["error", "plain", "error", "error", "frame", "warning", "error"]);
    expect(classifyOutputLine("exit code: 0")).toBe("plain");
    expect(classifyOutputLine("ℹ fail 0")).toBe("plain");
    expect(classifyOutputLine('  File "train.py", line 12, in <module>')).toBe("frame");
  });

  it("colors command output and failed tools but never plain file contents", () => {
    expect(colorsOutputLines({ name: "run_terminal", status: "complete" })).toBe(true);
    expect(colorsOutputLines({ name: "read_file", status: "complete" })).toBe(false);
    expect(colorsOutputLines({ name: "edit_file", status: "error" })).toBe(true);
  });
});

describe("coding turn finish presentation", () => {
  it("colors errors red and gives a silent step-limit stop an amber notice", () => {
    expect(finishPresentation("error", "Context window is full")).toEqual({ tone: "error" });
    expect(finishPresentation("max-iterations", "")).toEqual({ tone: "warning", content: STEP_LIMIT_NOTICE });
    expect(finishPresentation("max-iterations", "Partial work.")).toEqual({ tone: "warning", content: `Partial work.\n\n${STEP_LIMIT_NOTICE}` });
    expect(finishPresentation("aborted", "")).toEqual({ content: STOPPED_NOTICE });
    expect(finishPresentation("aborted", "Partial.")).toEqual({ content: `Partial.\n\n${STOPPED_NOTICE}` });
    expect(finishPresentation("stop", "Done.")).toEqual({});
    expect(finishPresentation(undefined, "")).toEqual({});
  });
});

describe("transcript severity rendering", () => {
  it("labels and edges an errored reply and keeps tool output lines", () => {
    render(
      <MessageBubble
        message={{
          id: "m1",
          role: "assistant",
          content: "Context window is full: estimated input 3218, window 4096.",
          tone: "error",
          toolCards: [
            { callId: "c1", name: "run_terminal", args: '{"command":"node --test"}', result: NODE_TEST_OUTPUT, status: "error" },
            { callId: "c2", name: "read_file", args: '{"path":"src/a.js"}', result: "throw new Error('boom');", status: "complete" },
          ],
        }}
      />,
    );
    expect(screen.getByTestId("message-tone-m1")).toHaveTextContent("Error");
    const bubble = screen.getByTestId("message-bubble-m1");
    // Owner direction: an even tinted border and fill, never a one-sided accent bar.
    expect(bubble.style.borderLeft).toBe("");
    expect(bubble.style.borderColor).toContain("var(--status-err)");
    expect(screen.getByTestId("tool-card-c1")).toHaveAttribute("data-severity", "error");
    expect(screen.getByTestId("tool-card-c1").style.borderLeft).toBe("");
    const result = screen.getByTestId("tool-card-result-c1");
    expect(result.tagName).toBe("PRE");
    expect(result.textContent).toBe(`${NODE_TEST_OUTPUT}\n`);
    expect(result.querySelectorAll('[data-severity="error"]')).toHaveLength(4);
    expect(result.querySelector('[data-severity="frame"]')).not.toBeNull();
    expect(result.querySelector('[data-severity="warning"]')).not.toBeNull();
    expect(screen.getByTestId("tool-card-result-c2").querySelector('[data-severity="error"]')).toBeNull();
    expect(screen.getByTestId("tool-card-c2")).toHaveAttribute("data-severity", "ok");
  });

  it("draws a plain reply without a tone label", () => {
    render(<MessageBubble message={{ id: "m2", role: "assistant", content: "All tests pass." }} />);
    expect(screen.queryByTestId("message-tone-m2")).toBeNull();
  });
});
