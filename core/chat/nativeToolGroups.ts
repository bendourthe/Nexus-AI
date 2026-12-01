interface NativeGroupMessage {
  readonly role: string;
  readonly tool_calls?: readonly { readonly id?: string; readonly function: { readonly name: string } }[];
  readonly tool_name?: string;
  readonly tool_call_id?: string;
}

/** Validate a complete native batch before converting or committing it. */
export function assertNativeToolGroups(history: readonly NativeGroupMessage[], options: { allowLegacyToolLabels?: boolean } = {}): void {
  const pending = new Map<string, string>();
  const seen = new Set<string>();
  for (const message of history) {
    if (pending.size && message.role !== "tool") throw new Error("Incomplete native tool-call group.");
    if (message.tool_calls?.length) {
      if (message.role !== "assistant" || pending.size) throw new Error("Incomplete native tool-call group.");
      for (const call of message.tool_calls) {
        if (!call.id || seen.has(call.id)) throw new Error("Missing or duplicate native tool-call id.");
        seen.add(call.id);
        pending.set(call.id, call.function.name);
      }
    }
    if (message.role === "tool") {
      const id = message.tool_call_id;
      if (!id || !pending.has(id) || pending.get(id) !== message.tool_name) throw new Error("Orphan or mismatched native tool result.");
      pending.delete(id);
    } else if (message.tool_name !== undefined || message.tool_call_id !== undefined) {
      if (!(options.allowLegacyToolLabels && message.role === "user" && message.tool_call_id === undefined && !message.tool_calls?.length)) throw new Error("Native tool result ownership belongs to a tool message.");
    }
  }
  if (pending.size) throw new Error("Incomplete native tool-call group.");
}
