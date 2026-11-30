// v2.17.0 T138 (DF-298): Stop releases a waiting approval before cancelling the turn.
import { describe, expect, it, vi } from "vitest";

import { ChatMessageRouter, type ChatMessageRouterDeps } from "../../../src/panels/ChatMessageRouter.js";
import { ConfirmationGate } from "../../../modules/coding/tools/ConfirmationGate.js";

describe("ChatMessageRouter cancelStream", () => {
  it("skips the waiting approval at once and then cancels the in-flight turn", async () => {
    const posted: unknown[] = [];
    const gate = new ConfirmationGate((message) => { posted.push(message); });
    const order: string[] = [];
    const cancelInFlight = vi.fn(() => { order.push("cancel"); });
    const router = new ChatMessageRouter({ confirmationGate: gate, controller: { cancelInFlight } } as unknown as ChatMessageRouterDeps);

    const waiting = gate.request("write-b", 'Write file "notes/b.txt"?');
    waiting.then(() => order.push("approval-resolved"));
    await router.handle({ type: "cancelStream" });

    expect(await waiting).toBe(false);
    expect(cancelInFlight).toHaveBeenCalledTimes(1);
    expect(posted).toContainEqual({ type: "confirmationExpired", id: "write-b", reason: "cancelled" });
  });
});
