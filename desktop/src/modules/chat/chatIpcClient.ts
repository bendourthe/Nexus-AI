/**
 * v1.7.0 -- IPC-backed chat-session client for the Local Chatbot Explorer.
 *
 * Talks to the sidecar `chat.session.*` methods (a real local-model chat turn)
 * instead of the Phase 4 in-memory echo stub. The reply is returned as a batch
 * of stream events (token* + done), mirroring the coding session IPC shape.
 */

import { ipcCall, ipcStream } from "../../lib/ipc";
import { sameTranscriptOwner, type TranscriptOwner } from "../../../../core/chat/transcript";
import { ChatSessionEnvelope, ChatSessionSendMessageResponse, type ChatSessionEnvelopeT, type ChatSessionEventT } from "../../../sidecar/src/protocol";

export type ChatStreamEvent = ChatSessionEventT;

export interface ChatStartResult {
  sessionId: string;
  modelId: string;
  createdAt: string;
}

export interface ChatReplayMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ChatSendResult {
  sessionId: string;
  events: ChatStreamEvent[];
  transcriptOwner?: TranscriptOwner;
}

export interface ChatSessionClient {
  start(input: {
    modelId: string;
    chatId?: string;
    title?: string;
    history?: readonly ChatReplayMessage[];
  }): Promise<ChatStartResult>;
  sendMessage(input: {
    sessionId: string;
    userMessageId?: string;
    message: string;
    images?: readonly string[];
    /** v2.14.0 T009 -- have the sidecar speak this reply as it streams. */
    voice?: { jobId: string };
  }, stream?: { signal?: AbortSignal; onEvent?: (frame: ChatSessionEnvelopeT) => void }): Promise<ChatSendResult>;
}

/** Collapse the streamed token events into the assistant reply text. */
export function joinChatReply(events: readonly ChatStreamEvent[]): string {
  return events
    .filter((e): e is { kind: "token"; text: string } => e.kind === "token")
    .map((e) => e.text)
    .join("");
}

/** Collapse only the explicit provider reasoning channel. */
export function joinChatReasoning(events: readonly ChatStreamEvent[]): string {
  return events
    .filter(
      (event): event is { kind: "reasoning_delta"; text: string } =>
        event.kind === "reasoning_delta",
    )
    .map((event) => event.text)
    .join("")
    .slice(0, 65_536);
}

export interface ChatTurnUsage {
  inputTokens: number | null;
  reasoningTokens: number | null;
  outputTokens: number | null;
  /** v2.17.0 T062: present when the provider total was split; "inferred" means estimated parts. */
  reasoningSplit?: "provider" | "inferred";
}

/** Last done-event usage. Missing counters stay null, never invented as 0. */
export function usageFromChatEvents(events: readonly ChatStreamEvent[]): ChatTurnUsage {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event && event.kind === "done") {
      return {
        inputTokens: event.inputTokens ?? null,
        reasoningTokens: event.reasoningTokens ?? null,
        outputTokens: event.outputTokens ?? null,
        ...(event.reasoningSplit ? { reasoningSplit: event.reasoningSplit } : {}),
      };
    }
  }
  return { inputTokens: null, reasoningTokens: null, outputTokens: null };
}

export function createChatIpcClient(): ChatSessionClient {
  return {
    async start(input) {
      const reply = await ipcCall<ChatStartResult>("chat.session.start", {
        modelId: input.modelId,
        ...(input.chatId ? { chatId: input.chatId } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(input.history ? { history: input.history } : {}),
      });
      if (!reply.ok) throw new Error(reply.message);
      return reply.value;
    },
    async sendMessage(input, stream = {}) {
      if (stream.signal?.aborted) throw new Error("Chat turn was aborted before it started");
      let owner: { runId: string; turnId: string } | undefined;
      let transcriptOwner: TranscriptOwner | undefined;
      let terminal = false;
      let invalid: string | null = null;
      const received: ChatStreamEvent[] = [];
      const cancel = (): void => { void ipcCall("chat.session.cancel", { sessionId: input.sessionId, ...(owner ? { runId: owner.runId } : {}) }); };
      stream.signal?.addEventListener("abort", cancel, { once: true });
      try {
      const reply = await ipcStream<ChatSendResult>("chat.session.sendMessage", {
        sessionId: input.sessionId,
        message: input.message,
        ...(input.userMessageId ? { userMessageId: input.userMessageId } : {}),
        ...(input.images && input.images.length > 0 ? { images: input.images } : {}),
        ...(input.voice ? { voice: input.voice } : {}),
      }, (raw) => {
        if (terminal || invalid) return;
        const parsed = ChatSessionEnvelope.safeParse(raw);
        if (!parsed.success || parsed.data.sessionId !== input.sessionId || parsed.data.sequence !== received.length ||
          (owner && (owner.runId !== parsed.data.runId || owner.turnId !== parsed.data.turnId)) ||
          (!owner && parsed.data.event.kind !== "started")) {
          invalid = "The Chat stream lost its turn identity or order. The turn stopped.";
          cancel(); return;
        }
        const frame = parsed.data;
        if ((owner && Boolean(transcriptOwner) !== Boolean(frame.transcriptOwner)) ||
          (transcriptOwner && frame.transcriptOwner && !sameTranscriptOwner(transcriptOwner, frame.transcriptOwner))) {
          invalid = "The Chat stream changed its transcript revision. Reload the chat before retrying.";
          cancel(); return;
        }
        if (!owner) transcriptOwner = frame.transcriptOwner;
        owner ??= { runId: frame.runId, turnId: frame.turnId };
        received.push(frame.event);
        terminal = frame.event.kind === "done";
        if (stream.signal?.aborted) { cancel(); return; }
        try { stream.onEvent?.(frame); }
        catch { invalid = "The Chat stream could not be displayed. The turn stopped."; cancel(); }
      });
      if (!reply.ok) throw new Error(reply.message);
      if (invalid) throw new Error(invalid);
      const response = ChatSessionSendMessageResponse.safeParse(reply.value);
      if (!response.success || response.data.sessionId !== input.sessionId ||
        (received.length > 0 && Boolean(transcriptOwner) !== Boolean(response.data.transcriptOwner)) ||
        (transcriptOwner && response.data.transcriptOwner && !sameTranscriptOwner(transcriptOwner, response.data.transcriptOwner)) ||
        response.data.events.filter((event) => event.kind === "done").length !== 1 || response.data.events.at(-1)?.kind !== "done" ||
        received.some((event, index) => JSON.stringify(event) !== JSON.stringify(response.data.events[index]))) {
        throw new Error("The Chat response did not match its stream. Reopen the chat before retrying.");
      }
      return response.data;
      } finally { stream.signal?.removeEventListener("abort", cancel); }
    },
  };
}
