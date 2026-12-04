// v1.7.0 -- Local Chatbot Explorer: the non-agentic chat message handler.
//
// Where the Coding pillar runs a full agent loop, the Chat pillar is a plain
// chatbot: send the conversation to a local model and stream the reply. This
// handler wraps the vscode-free `createHeadlessOllamaClient` (no tools, no
// loop) and maps stream chunks onto the `token` / `done` IPC event union.
// Never throws -- an LLM failure is surfaced as a trailing `done` event.
//
// v2.2.7 Phase 2 -- collect Ollama/OpenAI usage onto the done event. Missing
// usage stays omitted (null at persist), never invented as 0.

import { createHeadlessOllamaClient } from "../../../../modules/coding/llm/headlessOllamaClient.js";
import { redactSecrets } from "../../../../core/observability/redactSecrets.js";
import { createReasoningSplitter, createSpeakableProjector } from "../../../../core/chat/speakable.js";
import type { LLMClient, LLMMessage } from "../../../../modules/coding/llm/types.js";
import type { ChatSessionEventT } from "../protocol.js";
import type { SidecarModelEntry } from "../coding/models.js";
import {
  collectUsage,
  doneUsageFields,
  newUsage,
  reasoningSplitOf,
  turnUsageFromCollected,
} from "../serving/chatCore.js";
import type { VoiceJob } from "./voiceJobs.js";
import { CHAT_CHARS_PER_TOKEN, selectChatContextWindow } from "../../../../core/chat/chatContextWindow.js";
import { imageTokenCost } from "../../../../modules/coding/runtime/imageTokenCost.js";

export interface ChatRunnerInput {
  readonly runId?: string;
  readonly onEvent?: (event: ChatSessionEventT) => void;
  readonly sessionId: string;
  readonly model: SidecarModelEntry;
  /** Full conversation so far (system + prior turns + the new user message). */
  readonly messages: readonly LLMMessage[];
  readonly signal?: AbortSignal;
  /** v2.14.0 T008 -- speak the reply sentence by sentence while it streams. */
  readonly voice?: VoiceJob;
  /** v2.17.0 T057 -- skip the model's reasoning pass (one-shot titling). */
  readonly think?: false;
}


/** Runs one chat turn and returns the mapped IPC event stream. */
export type ChatRunner = (input: ChatRunnerInput) => Promise<readonly ChatSessionEventT[]>;

export interface ChatMessageHandlerOptions {
  /** Override the LLM port (tests inject a scripted client; default: Ollama). */
  readonly llm?: LLMClient;
}

const MAX_REASONING_TEXT_CHARS = 65_536;

/** Image cost when a model has no measured per-image token cost. */
const UNMEASURED_IMAGE_TOKENS = 1_024;

/**
 * v2.17.0 T112 (DF-305): the explicit window for one Chat request, grown along
 * the Chat ladder from the runtime's loaded window and model maximum. A
 * runtime that cannot report them fails the turn rather than letting Ollama
 * silently truncate at its default window.
 */
async function chatRequestWindow(llm: LLMClient, input: ChatRunnerInput): Promise<number> {
  let info;
  try { info = await llm.inspectContextWindow!(input.model.id, input.signal); }
  catch (err) { throw new Error(`Could not determine the context window: ${err instanceof Error ? err.message : String(err)}`); }
  const perImage = imageTokenCost(input.model.id) ?? UNMEASURED_IMAGE_TOKENS;
  let chars = 0, images = 0;
  for (const message of input.messages) {
    chars += message.content.length + 16;
    images += message.images?.length ?? 0;
  }
  return selectChatContextWindow({
    estimatedInputTokens: Math.ceil(chars / CHAT_CHARS_PER_TOKEN) + images * perImage,
    modelMaximum: info.maximumContextTokens,
    loadedTokens: info.loadedContextTokens,
  });
}

/**
 * Build the production chat runner. Streams the conversation through the local
 * model and collects token events; a fresh client call per turn. Errors become
 * a `done` event with an `error: ...` reason so the IPC contract always holds.
 */
export function createChatMessageHandler(
  options: ChatMessageHandlerOptions = {},
): ChatRunner {
  const llm = options.llm ?? createHeadlessOllamaClient();
  return async (input) => {
    const events: ChatSessionEventT[] = [];
    const emit = (event: ChatSessionEventT): void => { events.push(event); input.onEvent?.(event); };
    const usage = newUsage();
    let thinking = "";
    // v2.4.8 Phase 1 (T002): the visible reply is accumulated so the provider
    // total can be split between reasoning and output by text proportion.
    let reply = "";
    let reasoningCaptured = 0;
    const voice = input.voice;
    // v2.14.0 T012: a model whose template opens reasoning in the prompt has
    // its content split into visible text and reasoning before display. Every
    // other model's token stream is passed through exactly as before.
    const display = input.model.reasoningOpensInPrompt
      ? createReasoningSplitter({ reasoningOpensInPrompt: true })
      : null;
    // Speech also drops well-formed think blocks from unflagged models.
    const speechSplitter = voice && !display ? createReasoningSplitter({ reasoningOpensInPrompt: false }) : null;
    const projector = voice ? createSpeakableProjector() : null;
    const addReasoning = (text: string): void => {
      thinking += text;
      const safeDelta = redactSecrets(text).slice(0, Math.max(MAX_REASONING_TEXT_CHARS - reasoningCaptured, 0));
      if (safeDelta) {
        emit({ kind: "reasoning_delta", text: safeDelta });
        reasoningCaptured += safeDelta.length;
      }
    };
    const addVisible = (text: string): void => {
      if (!text) return;
      reply += text;
      emit({ kind: "token", text });
      if (projector) speak(projector.push(speechSplitter ? speechSplitter.push(text).visible : text));
    };
    const speak = (sentences: readonly string[]): void => {
      for (const sentence of sentences) voice?.pushSentence(sentence);
    };
    try {
      let providerDone = false;
      if (input.signal?.aborted) throw new Error("aborted");
      const numCtx = llm.inspectContextWindow ? await chatRequestWindow(llm, input) : undefined;
      if (input.signal?.aborted) throw new Error("aborted");
      for await (const chunk of llm.streamChat(
        {
          model: input.model.id,
          messages: [...input.messages],
          stream: true,
          ...(numCtx !== undefined ? { options: { num_ctx: numCtx } } : {}),
          // v2.14.0 (owner decision, Phase 2 rework): a spoken reply skips the
          // model's hidden reasoning pass, which delayed the first visible
          // token by 16-21 s on the 16 GB tier. Typed turns are unchanged.
          ...(voice || input.think === false ? { think: false } : {}),
        },
        input.signal,
      )) {
        if (input.signal?.aborted) throw new Error("aborted");
        collectUsage(chunk, usage);
        if (chunk.message?.tool_calls?.length) throw new Error("A non-agentic Chat reply cannot invoke tools");
        const thinkDelta = chunk.message?.thinking ?? "";
        if (thinkDelta) addReasoning(thinkDelta);
        const delta = chunk.message?.content ?? "";
        if (delta) {
          if (display) {
            const split = display.push(delta);
            if (split.reasoning) addReasoning(split.reasoning);
            addVisible(split.visible);
          } else {
            addVisible(delta);
          }
        }
        if (chunk.done) {
          if (chunk.done_reason === "length") throw new Error("Chat reply reached the provider output limit");
          providerDone = true; break;
        }
      }
      if (input.signal?.aborted) throw new Error("aborted");
      if (!providerDone) throw new Error("Chat response ended without terminal metadata");
      if (display) {
        const rest = display.end();
        if (rest.reasoning) addReasoning(rest.reasoning);
        addVisible(rest.visible);
      }
      if (projector) {
        if (speechSplitter) speak(projector.push(speechSplitter.end().visible));
        speak(projector.end());
        voice?.endReply();
      }
      emit({
        kind: "done",
        finishReason: "stop",
        ...doneUsageFields(turnUsageFromCollected(usage, thinking, reply)),
        ...reasoningSplitOf(usage, thinking),
      });
    } catch (err) {
      // A cancelled turn stops synthesis and further sentences; any other
      // failure ends the voice job with a terminal error.
      if (input.signal?.aborted) voice?.cancel();
      else voice?.fail("the reply failed before it finished");
      emit({
        kind: "done",
        finishReason: input.signal?.aborted ? "aborted" : `error: ${redactSecrets(err instanceof Error ? err.message : String(err))}`,
        ...doneUsageFields(turnUsageFromCollected(usage, thinking, reply)),
        ...reasoningSplitOf(usage, thinking),
      });
    }
    return events;
  };
}
