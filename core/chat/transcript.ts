import { z } from "zod";
import { assertNativeToolGroups } from "./nativeToolGroups.js";
import { redactSecrets } from "../observability/redactSecrets.js";

const Id = z.string().min(1).max(200).refine(value => !/[\u0000-\u001f]/.test(value));
const Revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/** A revision belongs to one continuation in a verified branch family. */
export const TranscriptOwnerSchema = z.object({
  rootChatId: Id,
  chatId: Id,
  parentChatId: Id.nullable(),
  parentMessageId: Id.nullable(),
  continuationId: Id,
  activeLeafChatId: Id,
  familyRevision: Revision,
  revision: Revision,
}).strict();
export type TranscriptOwner = z.infer<typeof TranscriptOwnerSchema>;

const NativeMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.string(),
  images: z.array(z.string()).optional(),
  tool_calls: z.array(z.object({
    id: Id,
    function: z.object({ name: Id, arguments: z.record(z.string(), z.json()) }).strict(),
  }).strict()).min(1).optional(),
  tool_name: Id.optional(),
  tool_call_id: Id.optional(),
}).strict();
export type TranscriptNativeMessage = z.infer<typeof NativeMessageSchema>;
export const TranscriptNativeHistorySchema = z.array(NativeMessageSchema).max(10_000);

/** Native history enters as untrusted JSON and must remain a complete batch. */
export function parseTranscriptNativeHistory(input: unknown): readonly TranscriptNativeMessage[] {
  const parsed = TranscriptNativeHistorySchema.parse(input);
  assertNativeToolGroups(parsed);
  const serialized = JSON.stringify(parsed);
  if (new TextEncoder().encode(serialized).byteLength > 1_048_576) throw new TypeError("Native transcript exceeds the bounded storage payload.");
  // Redaction retains the JSON structure and identifiers. Validate again so a
  // redactor change can never silently commit malformed native ownership.
  const redacted = TranscriptNativeHistorySchema.parse(JSON.parse(redactSecrets(serialized)));
  assertNativeToolGroups(redacted);
  return redacted;
}

export function sameTranscriptOwner(a: TranscriptOwner, b: TranscriptOwner): boolean {
  return a.rootChatId === b.rootChatId && a.chatId === b.chatId && a.parentChatId === b.parentChatId &&
    a.parentMessageId === b.parentMessageId && a.continuationId === b.continuationId &&
    a.activeLeafChatId === b.activeLeafChatId && a.familyRevision === b.familyRevision && a.revision === b.revision;
}

export class TranscriptStorageError extends Error {
  readonly code = -32031;
  constructor(cause: unknown) {
    super("Transcript storage is unavailable or busy. The previous transcript was retained. Reload and retry.", { cause });
    this.name = "TranscriptStorageError";
  }
}

export class TranscriptConflictError extends Error {
  readonly code = -32032;
  constructor() {
    super("The transcript changed during this turn. The reply was not saved. Reload the chat before retrying.");
    this.name = "TranscriptConflictError";
  }
}
