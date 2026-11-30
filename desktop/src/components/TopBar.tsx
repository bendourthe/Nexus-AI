/**
 * v1.0.0 Phase 4.5 -- functional dashboard top bar with search.
 *
 * Replaces the Phase 1 placeholder search field with a debounced search
 * that queries (a) the `ChatExplorerClient` for folders + chats and (b) an
 * optional memory adapter for memory entries. Results render in a dropdown
 * grouped by `Folders | Chats | Memories`. Keyboard shortcut `Ctrl+K`
 * focuses the input; `Esc` closes the dropdown.
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { Bell, Search, Settings as SettingsIcon } from "lucide-react";
import type {
  Chat,
  ChatExplorerSearchHit,
  Folder,
} from "../modules/chat/types";
import type { SyncChatExplorerClient } from "../modules/chat/chatExplorerClient";

export interface MemorySearchHit {
  id: string;
  content: string;
  chatId?: string;
  source?: string;
  layer?: "semantic" | "episodic";
  origin?: { source: string; confidence: number | null };
}

export interface MemorySearchAdapter {
  search(query: string, limit?: number): Promise<readonly MemorySearchHit[]>;
}

/**
 * v2.17.0 T060: any chat search, local or over IPC. The app's explorer
 * adapter answers asynchronously; the in-memory client answers at once.
 */
export interface ChatSearchSource {
  search(
    query: string,
    limit?: number,
  ): readonly ChatExplorerSearchHit[] | Promise<readonly ChatExplorerSearchHit[]>;
}

export interface TopBarProps {
  /** Optional chat explorer; falls back to an empty result list. */
  chatClient?: SyncChatExplorerClient | ChatSearchSource;
  /** Optional memory adapter; when absent the Memories group is hidden. */
  memoryAdapter?: MemorySearchAdapter;
  /** Debounce in milliseconds before invoking search. Default 200. */
  debounceMs?: number;
  /** Click handler for a folder hit. */
  onFolderClick?: (folder: ChatExplorerSearchHit) => void;
  /** Click handler for a chat hit. */
  onChatClick?: (chat: ChatExplorerSearchHit) => void;
  /** Click handler for a memory hit. */
  onMemoryClick?: (memory: MemorySearchHit) => void;
  /** Click handler for the gear icon. */
  onSettingsClick?: () => void;
  /** Slot for additional buttons (e.g. notifications). */
  extraButtons?: ReactNode;
  /** Override the gear's test id (default `top-bar-gear`). */
  settingsTestId?: string;
  /** v2.17.0 T117 (DF-306): search only, without the bell and gear (Chat search panel). */
  hideActions?: boolean;
  /** Focus the input once on mount (from an effect, not the autoFocus attribute). */
  focusOnMount?: boolean;
}

interface SearchResults {
  folders: readonly ChatExplorerSearchHit[];
  chats: readonly ChatExplorerSearchHit[];
  /** v2.17.0 T060: hits inside chat transcripts. */
  messages: readonly ChatExplorerSearchHit[];
  memories: readonly MemorySearchHit[];
}

const EMPTY_RESULTS: SearchResults = { folders: [], chats: [], messages: [], memories: [] };

/** "(branch of X)" when a hit belongs to a branch continuation. */
function branchLabel(hit: ChatExplorerSearchHit): string {
  if (!hit.forkedFromChatId) return "";
  return ` (branch of ${hit.parentTitle ?? "a removed chat"})`;
}

export function TopBar({
  chatClient,
  memoryAdapter,
  debounceMs = 200,
  onFolderClick,
  onChatClick,
  onMemoryClick,
  onSettingsClick,
  extraButtons,
  settingsTestId = "top-bar-gear",
  hideActions = false,
  focusOnMount = false,
}: TopBarProps): JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusOnMount) inputRef.current?.focus();
  }, [focusOnMount]);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResults>(EMPTY_RESULTS);
  const [open, setOpen] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [chatLoading, setChatLoading] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [resolvedQuery, setResolvedQuery] = useState("");
  const [selectedMemory, setSelectedMemory] = useState<MemorySearchHit | null>(null);

  useEffect(() => {
    const handler = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        inputRef.current?.focus();
        setOpen(true);
      }
      if (e.key === "Escape") {
        setOpen(false);
        setSelectedMemory(null);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    setSelectedMemory(null);
    setMemoryError(null);
    setResolvedQuery("");
    setMemoryLoading(Boolean(trimmed && open && memoryAdapter));
    setChatLoading(Boolean(trimmed && open && chatClient));
    setChatError(null);
    setResults(EMPTY_RESULTS);
    if (!trimmed || !open) {
      setResults(EMPTY_RESULTS);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      if (!cancelled) setResolvedQuery(trimmed);
      // v2.17.0 T060: the explorer may answer over IPC; a later query's
      // results never land on an earlier one (cancelled on change).
      void Promise.resolve()
        .then(() => chatClient?.search(trimmed) ?? [])
        .then((explorerHits) => {
          if (cancelled) return;
          setResults((prev) => ({
            ...prev,
            folders: explorerHits.filter((h) => h.kind === "folder"),
            chats: explorerHits.filter((h) => h.kind === "chat"),
            messages: explorerHits.filter((h) => h.kind === "message"),
          }));
        })
        .catch((error: unknown) => {
          if (!cancelled) {
            setChatError(error instanceof Error ? error.message : "Chat search is unavailable. Retry.");
          }
        })
        .finally(() => {
          if (!cancelled) setChatLoading(false);
        });
      if (memoryAdapter) {
        void Promise.resolve().then(() => memoryAdapter.search(trimmed, 10)).then((memories) => {
          if (!cancelled) {
            setResults((prev) => ({ ...prev, memories }));
          }
        }).catch((error: unknown) => {
          if (!cancelled) {
            setMemoryError(error instanceof Error ? error.message : "Memory search is unavailable. Retry.");
            setResults(prev => ({ ...prev, memories: [] }));
          }
        }).finally(() => { if (!cancelled) setMemoryLoading(false); });
      } else if (!cancelled) {
        setResults((prev) => ({ ...prev, memories: [] }));
      }
    }, debounceMs);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [chatClient, debounceMs, memoryAdapter, query, open]);

  const handleFolder = useCallback(
    (hit: ChatExplorerSearchHit) => {
      onFolderClick?.(hit);
      setOpen(false);
    },
    [onFolderClick],
  );

  const handleChat = useCallback(
    (hit: ChatExplorerSearchHit) => {
      onChatClick?.(hit);
      setOpen(false);
    },
    [onChatClick],
  );

  const handleMemory = useCallback(
    (hit: MemorySearchHit) => {
      setSelectedMemory(hit);
      onMemoryClick?.(hit);
      if (onMemoryClick) setOpen(false);
    },
    [onMemoryClick],
  );

  const visibleResults = resolvedQuery === query.trim() ? results : EMPTY_RESULTS;
  const selectedSource = selectedMemory?.origin?.source === "llm_extracted" ? "Model extraction" : selectedMemory?.origin?.source.replaceAll("_", " ");
  const totalHits =
    visibleResults.folders.length +
    visibleResults.chats.length +
    visibleResults.messages.length +
    visibleResults.memories.length;

  return (
    <div data-testid="top-bar" style={containerStyle}>
      <label style={inputWrapperStyle}>
        <Search size={16} aria-hidden />
        <input
          ref={inputRef}
          data-testid="top-bar-search-input"
          aria-label="Search folders, chats, and memories"
          placeholder="Search folders, chats, memories (Ctrl+K)"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          style={inputStyle}
        />
      </label>
      {hideActions ? null : (
        <>
          {extraButtons ?? (
            <button
              type="button"
              aria-label="Notifications"
              data-testid="top-bar-bell"
              style={iconButtonStyle}
            >
              <Bell size={18} aria-hidden />
            </button>
          )}
          <button
            type="button"
            aria-label="Settings"
            data-testid={settingsTestId}
            onClick={onSettingsClick}
            style={iconButtonStyle}
          >
            <SettingsIcon size={18} aria-hidden />
          </button>
        </>
      )}

      {open && query.trim().length > 0 && (
        <div data-testid="top-bar-dropdown" style={dropdownStyle}>
          {memoryError && <p role="alert" data-testid="top-bar-memory-error">Memory search unavailable: {memoryError}</p>}
          {memoryLoading && <p role="status">Searching memories...</p>}
          {selectedMemory && <section aria-label="Selected memory" data-testid="top-bar-selected-memory" style={{ padding: "var(--space-3)", overflowWrap: "anywhere" }}>
            <p style={{ whiteSpace: "pre-wrap" }}>{selectedMemory.content}</p>
            {selectedMemory.origin && <p>Source: {selectedSource}; confidence: {selectedMemory.origin.confidence ?? "unknown"}</p>}
          </section>}
          {chatError && <p role="alert" data-testid="top-bar-chat-error">Chat search unavailable: {chatError}</p>}
          {totalHits === 0 && !memoryLoading && !memoryError && !chatLoading && !chatError ? (
            <p
              data-testid="top-bar-empty"
              style={{ padding: "var(--space-3)", color: "var(--fg-muted)", margin: 0 }}
            >
              No matches.
            </p>
          ) : (
            <>
              <ResultGroup
                label="Folders"
                testId="top-bar-group-folders"
                items={visibleResults.folders.map((hit) => ({
                  key: hit.id,
                  label: hit.name,
                  testId: `top-bar-folder-${hit.id}`,
                  onClick: () => handleFolder(hit),
                }))}
              />
              <ResultGroup
                label="Chats"
                testId="top-bar-group-chats"
                items={visibleResults.chats.map((hit) => ({
                  key: hit.id,
                  label: `${hit.name}${branchLabel(hit)}`,
                  testId: `top-bar-chat-${hit.id}`,
                  onClick: () => handleChat(hit),
                }))}
              />
              <ResultGroup
                label="Messages"
                testId="top-bar-group-messages"
                items={visibleResults.messages.map((hit) => ({
                  key: `${hit.id}:${hit.messageId ?? ""}`,
                  label: `${hit.snippet ?? ""} - in ${hit.name}${branchLabel(hit)}`,
                  testId: `top-bar-message-${hit.messageId ?? hit.id}`,
                  onClick: () => handleChat(hit),
                }))}
              />
              {memoryAdapter && (
                <ResultGroup
                  label="Memories"
                  testId="top-bar-group-memories"
                  items={visibleResults.memories.map((hit) => ({
                    key: `${hit.layer ?? "memory"}:${hit.id}`,
                    label: hit.content,
                    testId: `top-bar-memory-${hit.id}`,
                    onClick: () => handleMemory(hit),
                  }))}
                />
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

interface ResultGroupItem {
  key: string;
  label: string;
  testId: string;
  onClick: () => void;
}

function ResultGroup({
  label,
  testId,
  items,
}: {
  label: string;
  testId: string;
  items: readonly ResultGroupItem[];
}): JSX.Element | null {
  if (items.length === 0) return null;
  return (
    <section data-testid={testId} style={groupStyle}>
      <header style={{ color: "var(--fg-muted)", fontSize: "var(--text-xs)", padding: "var(--space-1) var(--space-3)" }}>
        {label}
      </header>
      <ul style={listStyle}>
        {items.map((item) => (
          <li key={item.key}>
            <button
              type="button"
              data-testid={item.testId}
              onClick={item.onClick}
              style={itemButtonStyle}
            >
              {item.label}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Helper used by callers that want to inject the chat-explorer client into a
 * `MemorySearchAdapter` for the Memories group.
 */
export function makeChatMemoryAdapter(options: {
  search: (query: string, limit: number) => Promise<readonly MemorySearchHit[]>;
}): MemorySearchAdapter {
  return {
    async search(query: string, limit = 10) {
      return options.search(query, limit);
    },
  };
}

export type FolderHit = ChatExplorerSearchHit & { kind: "folder" };
export type ChatHit = ChatExplorerSearchHit & { kind: "chat" };
export type { Chat, Folder };

const containerStyle: CSSProperties = {
  position: "relative",
  display: "flex",
  alignItems: "center",
  gap: "var(--space-3)",
};

const inputWrapperStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "var(--space-2)",
  backgroundColor: "var(--bg-1)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-md)",
  padding: "var(--space-2) var(--space-3)",
  color: "var(--fg-muted)",
};

const inputStyle: CSSProperties = {
  background: "transparent",
  border: "none",
  color: "var(--fg-1)",
  outline: "none",
  fontSize: "var(--text-sm)",
  width: 280,
};

const iconButtonStyle: CSSProperties = {
  background: "transparent",
  border: "none",
  color: "var(--fg-1)",
  cursor: "pointer",
};

const dropdownStyle: CSSProperties = {
  position: "absolute",
  top: "calc(100% + var(--space-2))",
  right: 0,
  width: 360,
  backgroundColor: "var(--bg-1)",
  border: "1px solid var(--border-1)",
  borderRadius: "var(--radius-md)",
  boxShadow: "var(--shadow-md)",
  zIndex: 50,
  display: "flex",
  flexDirection: "column",
};

const groupStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
};

const listStyle: CSSProperties = {
  listStyle: "none",
  padding: 0,
  margin: 0,
};

const itemButtonStyle: CSSProperties = {
  width: "100%",
  textAlign: "left",
  background: "transparent",
  border: "none",
  color: "var(--fg-0)",
  cursor: "pointer",
  padding: "var(--space-2) var(--space-3)",
  fontSize: "var(--text-sm)",
};
