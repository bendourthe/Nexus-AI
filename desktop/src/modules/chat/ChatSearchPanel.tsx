import { useEffect } from "react";
import { TopBar, type ChatSearchSource, type MemorySearchAdapter } from "../../components/TopBar";
import { memorySearch } from "../../lib/memorySearch";
import { Button } from "../../components/ui";
import type { ChatExplorerSearchHit } from "./types";

export interface ChatSearchPanelProps {
  chatClient: ChatSearchSource;
  memoryAdapter?: MemorySearchAdapter;
  onOpenChat: (hit: ChatExplorerSearchHit) => void;
  onOpenFolder: (hit: ChatExplorerSearchHit) => void;
  onClose: () => void;
}

/**
 * v2.17.0 T117 (DF-306): the Dashboard search (folders, chats, messages,
 * memories) was the only search and the installed UI never reached it. Chat
 * opens the same search here; a chat or message hit opens that chat.
 */
export function ChatSearchPanel({ chatClient, memoryAdapter = memorySearch, onOpenChat, onOpenFolder, onClose }: ChatSearchPanelProps): JSX.Element {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Search chats and memories"
      data-testid="chat-search-panel"
      style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", justifyContent: "center", alignItems: "flex-start", paddingTop: "10vh", zIndex: 1500 }}
    >
      <div
        style={{
          background: "var(--bg-1)", border: "1px solid var(--border-1)", borderRadius: "var(--radius-lg)",
          padding: "var(--space-3)", width: "min(44rem, 92vw)", display: "flex", gap: "var(--space-2)", alignItems: "flex-start",
        }}
      >
        <div style={{ flex: 1, minWidth: 0 }}>
          <TopBar chatClient={chatClient} memoryAdapter={memoryAdapter} hideActions focusOnMount onChatClick={onOpenChat} onFolderClick={onOpenFolder} />
        </div>
        <Button variant="ghost" data-testid="chat-search-close" onClick={onClose}>Close</Button>
      </div>
    </div>
  );
}
