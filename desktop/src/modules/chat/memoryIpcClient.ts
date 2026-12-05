import type { EpisodicEventInput, EpisodicMemory } from "../../../../core/memory/MemoryHub";
import { ipcCall } from "../../lib/ipc";
import { MemoryRetrieveRequest, MemoryRetrieveResponse, type MemoryRetrieveHitT } from "../../../../core/memory/search";

export type ChatEpisodicMemory = Pick<EpisodicMemory, "record">;

export interface ChatMemoryHubClient {
  readonly episodic: ChatEpisodicMemory;
  retrieve(query: string, options?: { scopeId?: string | null; limit?: number }): Promise<readonly MemoryRetrieveHitT[]>;
}

export interface EpisodicSearchHit {
  readonly id: string;
  readonly content: string;
  readonly source?: string;
  readonly capturedAt: string;
  readonly scopeId?: string | null;
}

export function createIpcChatMemoryHub(): ChatMemoryHubClient {
  return {
    async retrieve(query, options = {}) {
      const request = MemoryRetrieveRequest.parse({ query, ...options });
      const reply = await ipcCall<unknown>("memory.retrieve", request);
      if (!reply.ok) throw new Error(reply.message);
      const response = MemoryRetrieveResponse.safeParse(reply.value);
      if (!response.success) throw new Error("Memory search returned invalid data. Restart the local app and retry.", { cause: response.error });
      return response.data.hits;
    },
    episodic: {
      async record(event: EpisodicEventInput): Promise<void> {
        const reply = await ipcCall<{ ok: true }>("memory.episodic.record", {
          id: event.id,
          content: event.content,
          ...(event.source ? { source: event.source } : {}),
          ...(event.scopeId !== undefined ? { scopeId: event.scopeId } : {}),
          ...(event.sourceSessionId ? { sourceSessionId: event.sourceSessionId } : {}),
        });
        if (!reply.ok) throw new Error(reply.message);
      },
    },
  };
}

export async function searchIpcEpisodicMemory(input: {
  query: string;
  limit?: number;
  scopeId?: string | null;
}): Promise<readonly EpisodicSearchHit[]> {
  const reply = await ipcCall<{ hits: EpisodicSearchHit[] }>(
    "memory.episodic.search",
    input,
  );
  if (!reply.ok) throw new Error(reply.message);
  return reply.value.hits;
}
