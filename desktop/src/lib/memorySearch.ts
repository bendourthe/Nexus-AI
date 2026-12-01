import type { MemorySearchAdapter } from "../components/TopBar";
import { createIpcChatMemoryHub } from "../modules/chat/memoryIpcClient";

const hub = createIpcChatMemoryHub();

/** Dashboard searches the same root-owned rows as the live MemoryHub port. */
export const memorySearch: MemorySearchAdapter = {
  search: (query, limit = 10) => hub.retrieve(query, { scopeId: null, limit }),
};
