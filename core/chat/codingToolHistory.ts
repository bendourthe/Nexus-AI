import { z } from "zod";
import { redactSecrets } from "../observability/redactSecrets.js";
import { parseTranscriptNativeHistory, TranscriptNativeHistorySchema } from "./transcript.js";

const Id = z.string().min(1).max(200).refine(value => !/[\u0000-\u001f]/.test(value)).refine(value => redactSecrets(value) === value);
export const CodingToolCardSchema = z.object({
  callId: Id, name: Id, args: z.string().max(16_384), result: z.string().max(65_536).nullable(),
  status: z.enum(["running", "complete", "interrupted", "error"]),
}).strict();
export type CodingToolCard = z.infer<typeof CodingToolCardSchema>;
export const CodingToolHistorySchema = z.object({
  version: z.literal(1), cards: z.array(CodingToolCardSchema).max(64),
  messages: TranscriptNativeHistorySchema.max(256),
}).strict().superRefine((history, ctx) => {
  try {
    parseTranscriptNativeHistory(history.messages);
    if (history.messages.some(message => message.role === "system")) throw new Error("Tool history cannot introduce system instructions.");
    const names = new Map(history.messages.flatMap(message => (message.tool_calls ?? []).map(call => [call.id, call.function.name] as const)));
    const seen = new Set<string>();
    for (const card of history.cards) {
      if (seen.has(card.callId)) throw new Error("Duplicate saved tool-card id.");
      seen.add(card.callId);
      if (names.has(card.callId) && names.get(card.callId) !== card.name) throw new Error("Tool card does not match native call ownership.");
      if (card.status === "complete" && card.result === null) throw new Error("Completed tool card is missing its result.");
    }
    if (new TextEncoder().encode(JSON.stringify(history)).byteLength > 1_048_576) throw new Error("Coding tool history exceeds the storage limit.");
  } catch (error) { ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : "Invalid coding tool history" }); }
});
export type CodingToolHistory = z.infer<typeof CodingToolHistorySchema>;

export function parseCodingToolHistory(input: unknown): CodingToolHistory {
  const parsed = CodingToolHistorySchema.parse(input);
  return CodingToolHistorySchema.parse(JSON.parse(redactSecrets(JSON.stringify(parsed))));
}
