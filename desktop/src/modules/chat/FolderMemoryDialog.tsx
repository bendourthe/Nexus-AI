import { useEffect } from "react";
import { Button } from "../../components/ui";
import { ConfirmDialog } from "../../shared/ui/ConfirmDialog";
import { MemoryPanel } from "../coding/panels/MemoryPanel";
import { useMemoryForget } from "../coding/useMemoryForget";

/** Owner key the sidecar resolves to a Chat folder's memory scope. */
export function chatFolderMemoryOwner(folderId: string): string {
  return `chat-folder:${folderId}`;
}

export interface FolderMemoryDialogProps {
  folder: { id: string; name: string };
  onClose: () => void;
}

/**
 * v2.17.0 T112 (DF-304): Chat records each turn into its folder's memory
 * scope, but the only Forget surface was the Agents Memory tab, which never
 * shows Chat memories. This view lists the folder's memories and reuses the
 * Agents Forget flow (approve, reject, cancel, expiry) unchanged. Closing the
 * view cancels a pending confirmation.
 */
export function FolderMemoryDialog({ folder, onClose }: FolderMemoryDialogProps): JSX.Element {
  const memory = useMemoryForget(chatFolderMemoryOwner(folder.id), true);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !memory.approval) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [memory.approval, onClose]);
  return (
    <>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Memory for ${folder.name}`}
        data-testid="chat-folder-memory"
        style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1500 }}
      >
        <div
          style={{
            background: "var(--bg-1)", border: "1px solid var(--border-1)", borderRadius: "var(--radius-lg)",
            padding: "var(--space-4)", width: "min(40rem, 92vw)", maxHeight: "80vh", overflowY: "auto",
            display: "flex", flexDirection: "column", gap: "var(--space-2)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--space-2)" }}>
            <span style={{ fontSize: "var(--text-sm)", color: "var(--fg-muted)" }}>Folder: {folder.name}</span>
            <Button variant="ghost" data-testid="chat-folder-memory-close" onClick={onClose}>Close</Button>
          </div>
          <MemoryPanel snapshot={memory.snapshot} error={memory.error} busy={memory.busy} onForget={memory.forget} />
        </div>
      </div>
      {memory.approval ? (
        <ConfirmDialog
          testId="chat-memory-forget"
          title="Forget Memory"
          confirmLabel="Forget"
          cancelLabel="Cancel"
          onConfirm={() => void memory.decide("approve")}
          onCancel={() => void memory.decide("cancel")}
          body={<><p>{memory.approval.description}</p><p>{memory.approval.detail}</p><Button variant="ghost" onClick={() => void memory.decide("reject")}>Reject</Button></>}
        />
      ) : null}
    </>
  );
}
