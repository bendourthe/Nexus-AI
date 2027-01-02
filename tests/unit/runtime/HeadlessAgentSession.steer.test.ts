import { describe, expect, it, vi } from "vitest";
import {
  HeadlessAgentSession,
  evaluateContinuationInput,
} from "../../../modules/coding/runtime/HeadlessAgentSession.js";
import type { LLMClient, LLMMessage } from "../../../modules/coding/llm/types.js";

function makeStubSession(): HeadlessAgentSession {
  const client: LLMClient = {
    chat: vi.fn(async () => ({ content: "ok" })),
    chatStream: vi.fn(async function* () {
      yield { content: "ok", done: true };
    }),
    listModels: vi.fn(async () => []),
  };
  return new HeadlessAgentSession(client, []);
}

describe("v2.21.11 Phase 4: Steer vs. Follow-up queue, /rewind, and `.` continuation", () => {
  it("delivers steers before follow-ups and keeps follow-ups queued until turn completion", () => {
    const session = makeStubSession();
    session.enqueueFollowUp("run lint after finishing");
    session.enqueueSteer("focus only on src/auth.ts");

    // At a mid-turn loop boundary, steer dequeues first; follow-up stays queued.
    const first = session.dequeueNextTurnMessage("loop");
    expect(first?.kind).toBe("steer");
    expect(first?.text).toBe("focus only on src/auth.ts");

    const secondLoop = session.dequeueNextTurnMessage("loop");
    expect(secondLoop).toBeNull();

    // At turn end, the follow-up dequeues.
    const atEnd = session.dequeueNextTurnMessage("turn-end");
    expect(atEnd?.kind).toBe("followup");
    expect(atEnd?.text).toBe("run lint after finishing");
  });

  it("steerNow() aborts an active stream while preserving completed tool results and defers during compaction", () => {
    const session = makeStubSession();
    const completedToolMsg: LLMMessage = {
      role: "user",
      content: "<|tool_result>{\"ok\":true}<tool_result|>",
    };
    const abortCtrl = new AbortController();

    // While compacting, steerNow defers and never aborts.
    session.setTurnLifecycleState({
      compacting: true,
      activeAbort: abortCtrl,
      completedToolResults: [completedToolMsg],
    });
    const deferred = session.steerNow();
    expect(deferred.deferred).toBe(true);
    expect(deferred.interrupted).toBe(false);
    expect(abortCtrl.signal.aborted).toBe(false);
    expect(session.dequeueNextTurnMessage("loop")).toBeNull();

    // Once compaction finishes, steerNow interrupts cleanly and preserves completed tool results.
    session.setTurnLifecycleState({ compacting: false });
    const interrupted = session.steerNow();
    expect(interrupted.deferred).toBe(false);
    expect(interrupted.interrupted).toBe(true);
    expect(abortCtrl.signal.aborted).toBe(true);
    expect(interrupted.preservedToolResults).toEqual([completedToolMsg]);
  });

  it("rewindToMessage() creates an isolated branch with original attachments and rejects invalid indices", () => {
    const session = makeStubSession();
    const original: LLMMessage[] = [
      { role: "user", content: "first prompt" },
      { role: "assistant", content: "first reply" },
      { role: "user", content: "second prompt" },
      { role: "assistant", content: "second reply" },
    ];

    const outOfRange = session.rewindToMessage(original, 10);
    expect(outOfRange.ok).toBe(false);

    const rewound = session.rewindToMessage(original, 2, {
      2: ["data:image/png;base64,AAA"],
    });
    expect(rewound.ok).toBe(true);
    if (!rewound.ok) return;

    expect(rewound.branchSessionId).toMatch(/^branch-/);
    expect(rewound.branchMessages).toHaveLength(2);
    expect(rewound.restoredText).toBe("second prompt");
    expect(rewound.restoredAttachments).toEqual(["data:image/png;base64,AAA"]);
    // Original session history remains untouched.
    expect(original).toHaveLength(4);
  });

  it("treats bare `.` without attachments as continuation with zero new permissions, and `.` with attachments as normal text", () => {
    const session = makeStubSession();
    const cont = session.continueTurn(".");
    expect(cont.isContinuation).toBe(true);
    expect(cont.grantsNewPermissions).toBe(false);

    const withAttachment = evaluateContinuationInput(".", ["data:image/png;base64,BBB"]);
    expect(withAttachment.isContinuation).toBe(false);
    expect(withAttachment.prompt).toBe(".");
    expect(withAttachment.grantsNewPermissions).toBe(false);
  });
});
