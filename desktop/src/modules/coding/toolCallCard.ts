// Tool-call rendering state machine for the desktop Coding module. The
// sidecar emits a stream of `CodingSessionEvent` records; this reducer folds
// them into per-call card descriptors that the UI renders. The reducer is
// pure so it is straightforward to unit-test against canned event sequences.

import type { CodingSessionEventT } from "../../../sidecar/src/protocol";

export type StreamEvent = CodingSessionEventT;

export interface ToolCallCard {
  callId: string;
  name: string;
  args: string;
  result: string | null;
  status?: "running" | "complete" | "interrupted" | "error";
  /** v2.17.0 T051 (DF-84): progress lines while the call runs. */
  progress?: string[];
}

export interface RenderedTurn {
  text: string;
  cards: ToolCallCard[];
  done: boolean;
  finishReason?: string;
}

export function emptyTurn(): RenderedTurn {
  return { text: "", cards: [], done: false };
}

export function applyEvent(state: RenderedTurn, e: StreamEvent): RenderedTurn {
  switch (e.kind) {
    case "token":
      return { ...state, text: state.text + e.text };
    case "requestBudget":
    case "reasoning_delta":
      return state;
    case "toolCallHeader":
      return {
        ...state,
        cards: [
          ...state.cards,
          { callId: e.callId, name: e.name, args: "", result: null, status: "running" },
        ],
      };
    case "toolCallArgDelta": {
      const cards = state.cards.map((c) =>
        c.callId === e.callId ? { ...c, args: c.args + e.delta } : c,
      );
      return { ...state, cards };
    }
    case "toolCallProgress": {
      const cards = state.cards.map((c) =>
        c.callId === e.callId ? { ...c, progress: [...(c.progress ?? []), e.text] } : c,
      );
      return { ...state, cards };
    }
    case "toolCallComplete": {
      const cards = state.cards.map((c) =>
        c.callId === e.callId ? { ...c, result: e.result, status: e.success === false ? "error" as const : "complete" as const } : c,
      );
      return { ...state, cards };
    }
    case "done":
      return { ...state, cards: state.cards.map(card => card.result === null ? { ...card, status: "interrupted" as const } : card), done: true, finishReason: e.finishReason };
  }
}

export function applyEvents(events: readonly StreamEvent[]): RenderedTurn {
  let state = emptyTurn();
  for (const e of events) state = applyEvent(state, e);
  return state;
}
