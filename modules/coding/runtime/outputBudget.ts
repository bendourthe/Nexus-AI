import type { LLMChatRequest } from "../llm/types.js";

/**
 * v2.12.0 Phase 2 -- window-aware tool output.
 *
 * Document tools used to size their output as a fixed share of the context
 * window, so results piled up until the model lost the question. This module
 * sizes each call from the room left: the window minus what the conversation
 * already holds. Both agent loops keep a `TurnLedger`, and both channels'
 * document tools call `remainingBudgetChars`, so the same inputs give the same
 * budget everywhere.
 *
 * No dependency on either loop, the extension, or the sidecar.
 */

/** Conservative fallback when the active context window is unknown. */
export const DEFAULT_CONTEXT_TOKENS = 8192;
export interface ContextSources {
  readonly configuredTokens?: number | null;
  readonly catalogTokens?: number | null;
}
export function resolveEffectiveContextTokens(sources: ContextSources = {}): number {
  for (const value of [sources.configuredTokens, sources.catalogTokens]) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  return DEFAULT_CONTEXT_TOKENS;
}
/** Usage supplied by the agent loop; absence means unknown. */
export function usedTokensParam(parameters: Record<string, unknown>): number | undefined {
  const value = parameters["_usedTokens"];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Characters per token used to turn token counts into character budgets. */
export const CHARS_PER_TOKEN = 4;
/** Tokens left free for the model's answer when a tool sizes its output. */
export const RESERVE_TOKENS = 1024;

/**
 * v2.17.0 T118 (DF-281): a default-budget run may grow its reply room to this
 * multiple of RESERVE_TOKENS. Shared by both coding engines (T138 parity).
 */
export const MAX_REPLY_GROWTH = 4;
/** No document tool returns less than this, even in a nearly full window. */
export const FLOOR_CHARS = 512;
/**
 * A prompt count this close to the window may mean the backend truncated the
 * prompt to fit, so the count understates what was asked; treat it as full.
 */
export const TRUNCATION_MARGIN_TOKENS = 64;
/** Share of the window one `parse_document` result may take, as a section read does. */
export const PARSE_DOCUMENT_CONTEXT_SHARE = 0.25;

/** Fixed-share budget: today's ceiling, used alone when no usage count is known. */
export function budgetChars(contextTokens: number, share: number): number {
  return Math.max(FLOOR_CHARS, Math.floor(contextTokens * CHARS_PER_TOKEN * share));
}

export interface RemainingBudget {
  /** Characters this call may return. */
  readonly chars: number;
  /** True when the room left is at or below the floor; the tool tells the model. */
  readonly nearlyFull: boolean;
}

/**
 * Budget for one tool call: the fixed share as a ceiling, the room left in the
 * window (minus the answer reserve) below that, and the floor beneath both.
 * With no usage count, the fixed share alone, as before v2.12.0.
 */
export function remainingBudgetChars(
  contextTokens: number,
  usedTokens: number | null | undefined,
  share: number,
  floorChars: number = FLOOR_CHARS,
): RemainingBudget {
  const ceiling = budgetChars(contextTokens, share);
  if (typeof usedTokens !== "number" || !Number.isFinite(usedTokens) || usedTokens < 0) {
    return { chars: ceiling, nearlyFull: false };
  }
  const used = usedTokens >= contextTokens - TRUNCATION_MARGIN_TOKENS ? contextTokens : usedTokens;
  const room = (contextTokens - used - RESERVE_TOKENS) * CHARS_PER_TOKEN;
  return { chars: Math.min(ceiling, Math.max(floorChars, room)), nearlyFull: room <= floorChars };
}

/** The sentence a tool appends when it was sized against a nearly full window. */
export const NEARLY_FULL_NOTE =
  "The context window is nearly full: this result was cut to the minimum. Answer from what you have, or ask the user to start a new session.";

/**
 * Cut `text` to at most `chars` characters without splitting a surrogate pair.
 * Returns the kept text and how many characters were withheld.
 */
export function truncateToBudget(text: string, chars: number): { readonly text: string; readonly withheld: number } {
  if (text.length <= chars) return { text, withheld: 0 };
  let end = Math.max(0, chars);
  const code = text.charCodeAt(end - 1);
  if (end > 0 && code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), withheld: text.length - end };
}

/**
 * The `parse_document` result in both channels: the header, the (already
 * redacted) body cut to the remaining budget, and plain notes after the body
 * saying how much was withheld and whether the window is nearly full.
 */
export function sizeParsedDocument(
  header: string,
  body: string,
  contextTokens: number,
  usedTokens: number | null | undefined,
): string {
  const budget = remainingBudgetChars(contextTokens, usedTokens, PARSE_DOCUMENT_CONTEXT_SHARE);
  const cut = truncateToBudget(body, budget.chars);
  const notes = [
    cut.withheld > 0
      ? `[parse_document output truncated: ${cut.withheld} characters withheld to fit the context window. Use a smaller max_pages to read fewer pages.]`
      : "",
    budget.nearlyFull ? NEARLY_FULL_NOTE : "",
  ].filter((l) => l.length > 0);
  return `${header}${cut.text}${notes.length > 0 ? `\n\n${notes.join("\n")}` : ""}`;
}

/** Final-chunk counters, as Ollama (`prompt_eval_count`) or an OpenAI-shaped runtime (`usage`) reports them. */
export interface TurnCounters {
  readonly prompt_eval_count?: number;
  readonly eval_count?: number;
  readonly usage?: { readonly prompt_tokens?: number; readonly completion_tokens?: number };
}

function finiteCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Per-turn token ledger. After each model turn the loop reports the prompt the
 * backend counted and the response it generated; afterwards every message the
 * loop appends (a tool result) is recorded. `usedTokens` is then the reported
 * count plus what was appended since, or the caller's character estimate of the
 * whole history, whichever is larger: an estimate catches a backend that sends
 * no count, or one that counts only the uncached part of the prompt.
 */
export class TurnLedger {
  private reported: number | null = null;
  private appendedChars = 0;
  private lastPrompt: number | null = null;

  /** Call once per completed model turn with the final chunk's counters. */
  turnCompleted(counters: TurnCounters | undefined, responseChars: number): void {
    const prompt = finiteCount(counters?.prompt_eval_count) ?? finiteCount(counters?.usage?.prompt_tokens);
    const response =
      finiteCount(counters?.eval_count) ??
      finiteCount(counters?.usage?.completion_tokens) ??
      Math.ceil(responseChars / CHARS_PER_TOKEN);
    // A turn without a count keeps the earlier report: the estimate still applies.
    if (prompt !== null) {
      this.lastPrompt = prompt;
      this.reported = prompt + response;
      this.appendedChars = 0;
    } else if (this.reported !== null) {
      this.appendedChars += responseChars;
    }
  }

  /** Call for every message appended after the last reported turn. */
  record(chars: number): void {
    if (this.reported !== null) this.appendedChars += Math.max(0, chars);
  }

  /** Tokens already in the window for the next call, given the history's total characters. */
  usedTokens(historyChars: number): number {
    const estimate = Math.ceil(Math.max(0, historyChars) / CHARS_PER_TOKEN);
    if (this.reported === null) return estimate;
    return Math.max(this.reported + Math.ceil(this.appendedChars / CHARS_PER_TOKEN), estimate);
  }

  /** Keep document tools on their fixed share until a backend prompt count is known. */
  toolBudgetTokens(historyChars: number): number | undefined {
    return this.reported === null ? undefined : this.usedTokens(historyChars);
  }

  possiblyTruncated(contextTokens: number): boolean {
    return this.lastPrompt !== null && this.lastPrompt >= contextTokens - TRUNCATION_MARGIN_TOKENS;
  }

  reset(): void {
    this.reported = null;
    this.appendedChars = 0;
    this.lastPrompt = null;
  }
}


export type RequestContextSource = "configured" | "loaded" | "model-configured" | "cold-request";

/** Shared pre-inference allocation report; estimates are never labelled provider token counts. */
export interface RequestBudgetV1 {
  readonly memoryNotice?: string;
  readonly version: 1;
  readonly contextWindowTokens: number;
  readonly contextSource: RequestContextSource;
  readonly estimatedInputTokens: number;
  readonly reservedOutputTokens: number;
  readonly framingReserveTokens: number;
  readonly totalReservedTokens: number;
  readonly serializedRequestBytes: number;
  readonly serializedMessagesBytes: number;
  readonly serializedNativeToolsBytes: number;
  readonly requestSha256: string;
  readonly inputIdentities: {
    readonly policySha256: string;
    readonly skillSha256: string;
    readonly memorySha256: string;
    readonly historySha256: string;
    readonly toolContractsSha256: string;
  };
  readonly accuracy: "estimated";
  readonly fits: boolean;
  /**
   * v2.17.0 T063 (DF-98): estimated tokens per input category. `task` is the
   * rest of the estimated input (the task message and this run's turns).
   */
  readonly categoryTokens?: {
    readonly policy: number;
    readonly skill: number;
    readonly memory: number;
    readonly history: number;
    readonly tools: number;
    readonly task: number;
  };
}

export interface AllocatedRequestBudget {
  readonly request: LLMChatRequest;
  readonly serializedWireBody: string;
  readonly budget: Omit<RequestBudgetV1, "requestSha256" | "inputIdentities">;
}

/** Refuse an uncertain completed turn before accepting text or dispatching tools. */
export function responseIntegrityError(
  allocation: AllocatedRequestBudget,
  counters: TurnCounters | undefined,
): string | undefined {
  const prefix = "Prompt integrity could not be verified: ";
  const recovery = " No answer or tool calls were accepted. Reduce optional context or select a supported larger window and retry.";
  if (!counters) return prefix + "the stream ended without terminal metadata." + recovery;
  const promptCounts = [counters.prompt_eval_count, counters.usage?.prompt_tokens].filter((value) => value !== undefined);
  const completionCounts = [counters.eval_count, counters.usage?.completion_tokens].filter((value) => value !== undefined);
  if ([...promptCounts, ...completionCounts].some((value) => !Number.isSafeInteger(value) || value! < 0) ||
    (promptCounts.length === 2 && promptCounts[0] !== promptCounts[1]) ||
    (completionCounts.length === 2 && completionCounts[0] !== completionCounts[1])) {
    return prefix + "the runtime returned invalid or inconsistent token counters." + recovery;
  }
  const budget = allocation.budget;
  const prompt = promptCounts[0];
  if (prompt !== undefined) {
    if (prompt >= budget.contextWindowTokens - TRUNCATION_MARGIN_TOKENS ||
      prompt + Math.max(budget.reservedOutputTokens, completionCounts[0] ?? 0) + budget.framingReserveTokens > budget.contextWindowTokens) {
      return prefix + "returned prompt counters are near capacity or exceed the complete request budget; truncation is possible." + recovery;
    }
  } else if (budget.serializedRequestBytes + budget.reservedOutputTokens + budget.framingReserveTokens > budget.contextWindowTokens) {
    // With no provider count, use at most one token per UTF-8 byte, including
    // native schemas, plus framing. The normal 4-byte estimate is insufficient.
    return prefix + "prompt counters are missing and the complete serialized request exceeds the conservative byte bound." + recovery;
  }
  return undefined;
}

function freezeRequestJson(value: unknown): void {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freezeRequestJson(child);
  Object.freeze(value);
}

function requestJson(value: unknown): string {
  const text = JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "function" || typeof item === "symbol" || typeof item === "bigint" ||
      (typeof item === "number" && !Number.isFinite(item))) {
      throw new Error("Request contains data whose token cost cannot be established.");
    }
    return item;
  });
  if (text === undefined) throw new Error("Request has no serializable token-bearing body.");
  return text;
}

/** Allocate the same immutable request and provider body that inference will consume. */
export function allocateRequestBudget(input: {
  readonly request: LLMChatRequest;
  readonly contextTokens: number;
  readonly outputTokens: number;
  readonly contextSource: RequestContextSource;
  readonly minimumInputTokens?: number;
  readonly serialize?: (request: LLMChatRequest) => Readonly<Record<string, unknown>>;
  /**
   * v2.17.0 T138 (DF-297): measured tokens one image costs this model
   * (`imageTokenCost`). Without it, a request carrying images is refused.
   */
  readonly imageTokens?: number;
}): AllocatedRequestBudget {
  if (!Number.isSafeInteger(input.contextTokens) || input.contextTokens <= 0 ||
    !Number.isSafeInteger(input.outputTokens) || input.outputTokens <= 0 || input.outputTokens >= input.contextTokens) {
    throw new Error("Context and reply limits must be verified positive token counts. Select a supported window and retry.");
  }
  const imageCount = input.request.messages.reduce((sum, message) => sum + (message.images?.length ?? 0), 0);
  if (imageCount > 0 && !(Number.isSafeInteger(input.imageTokens) && (input.imageTokens ?? 0) > 0)) {
    throw new Error("Image token cost is unknown for this coding request. Remove optional images or use a qualified vision path.");
  }
  const request = JSON.parse(requestJson(input.request)) as LLMChatRequest;
  freezeRequestJson(request);
  const wire = input.serialize?.(request) ?? request as unknown as Readonly<Record<string, unknown>>;
  if (!wire || typeof wire !== "object" || !Array.isArray(wire.messages) || wire.messages.length !== request.messages.length) {
    throw new Error("Provider serialization did not retain the complete message contract.");
  }
  for (let index = 0; index < request.messages.length; index += 1) {
    const original = request.messages[index]!;
    const actual = wire.messages[index] as { role?: unknown; content?: unknown; tool_calls?: unknown } | null;
    if (!actual || actual.content !== original.content ||
      (actual.role !== original.role && !(original.role === "tool" && actual.role === "user")) ||
      (original.tool_calls?.length && requestJson(actual.tool_calls) !== requestJson(original.tool_calls))) {
      throw new Error("Provider serialization changed required history or policy. Use a supported history format and retry.");
    }
  }
  if (request.tools?.length && requestJson(wire.tools) !== requestJson(request.tools)) {
    throw new Error("Provider serialization changed selected tool contracts. Refresh tools and retry.");
  }
  const serializedWireBody = requestJson(wire);
  const encoder = new TextEncoder();
  // DF-297: image bytes are base64 data, not prompt text. They are left out of
  // the byte estimate and counted at their measured token cost instead, and the
  // conservative one-token-per-byte bound counts each image at that cost too.
  const imageReserve = imageCount * (input.imageTokens ?? 0);
  const countedWire = imageCount > 0
    ? { ...wire, messages: (wire.messages as readonly Record<string, unknown>[]).map(({ images: _images, ...rest }) => rest) }
    : wire;
  const serializedRequestBytes = encoder.encode(requestJson(countedWire)).length + imageReserve;
  const serializedMessagesBytes = encoder.encode(requestJson(countedWire.messages)).length + imageReserve;
  const serializedNativeToolsBytes = wire.tools === undefined ? 0 : encoder.encode(requestJson(wire.tools)).length;
  const minimum = input.minimumInputTokens ?? 0;
  if (!Number.isFinite(minimum) || minimum < 0) throw new Error("Invalid prior token accounting; reallocate the request.");
  const estimatedInputTokens = Math.max(Math.ceil((serializedRequestBytes - imageReserve) / CHARS_PER_TOKEN) + imageReserve, Math.ceil(minimum));
  const framingReserveTokens = 64 + request.messages.length * 8 + (request.tools?.length ?? 0) * 8;
  const totalReservedTokens = estimatedInputTokens + input.outputTokens + framingReserveTokens;
  return { request, serializedWireBody, budget: {
    version: 1, contextWindowTokens: input.contextTokens, contextSource: input.contextSource,
    estimatedInputTokens, reservedOutputTokens: input.outputTokens, framingReserveTokens,
    totalReservedTokens, serializedRequestBytes, serializedMessagesBytes, serializedNativeToolsBytes,
    accuracy: "estimated", fits: totalReservedTokens <= input.contextTokens,
  } };
}
