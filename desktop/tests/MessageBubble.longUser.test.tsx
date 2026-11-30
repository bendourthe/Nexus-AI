// v2.17.0 T117 (owner request): a long pasted user message shows a preview
// with a toggle instead of filling the transcript.
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MessageBubble, isLongUserText } from "../src/shared/chat/MessageBubble";

const long = "Note 1 records a shipment. ".repeat(200);

describe("long user messages", () => {
  it("collapses a long user message and expands it on request", () => {
    render(<MessageBubble message={{ id: "u1", role: "user", content: long }} />);
    const toggle = screen.getByTestId("message-long-toggle-u1");
    expect(toggle.textContent).toMatch(/Show full message \(5,400 characters\)/);
    expect(screen.getByTestId("message-long-u1").textContent!.length).toBeLessThan(800);
    fireEvent.click(toggle);
    expect(screen.getByTestId("message-long-u1").dataset.expanded).toBe("true");
    expect(screen.getByTestId("message-long-u1").textContent).toContain(long.trim().slice(-40));
  });

  it("gives the loading block the bar's fixed width instead of the caption's (DF-309)", () => {
    render(<MessageBubble message={{ id: "p1", role: "assistant", content: "", pending: true, progress: { step: 0, total: 0, stage: "loading" } }} />);
    const bar = screen.getByTestId("model-load-progress-p1");
    expect(bar.parentElement?.style.width).toBe("22rem");
    expect(bar.parentElement?.style.maxWidth).toBe("100%");
  });

  it("leaves short user messages and assistant replies untouched", () => {
    expect(isLongUserText("Short question?")).toBe(false);
    expect(isLongUserText(Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n"))).toBe(true);
    render(<MessageBubble message={{ id: "a1", role: "assistant", content: long }} />);
    expect(screen.queryByTestId("message-long-a1")).toBeNull();
  });
});
