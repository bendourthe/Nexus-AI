import { useState, type CSSProperties } from "react";

/** v2.17.0 T112 (DF-300): small pill buttons matching the Context pill, not unstyled browser buttons. */
function pillButton(disabled: boolean): CSSProperties {
  return {
    height: "2rem",
    padding: "0 0.75rem",
    borderRadius: "999px",
    border: "1px solid color-mix(in srgb, var(--fg-0) 14%, transparent)",
    background: "color-mix(in srgb, var(--bg-1) 80%, transparent)",
    color: "var(--fg-0)",
    fontSize: "var(--text-xs)",
    whiteSpace: "nowrap",
    cursor: disabled ? "default" : "pointer",
    opacity: disabled ? 0.45 : 1,
  };
}

export interface CompactControlProps {
  readonly visible: boolean;
  readonly streaming: boolean;
  readonly disabledReason?: string | null;
  readonly turnsToSummarise?: number;
  readonly onCompact: () => void;
  readonly onUndo: () => void;
  readonly canUndo: boolean;
}

export function CompactControl({
  visible,
  streaming,
  disabledReason,
  turnsToSummarise = 0,
  onCompact,
  onUndo,
  canUndo,
}: CompactControlProps): JSX.Element | null {
  const [armed, setArmed] = useState(false);
  if (!visible) return null;
  const reason = streaming ? "a reply is still streaming" : (disabledReason ?? null);
  const disabled = reason !== null;
  return (
    <div data-testid="compact-control" style={{ display: "inline-flex", alignItems: "center", gap: "var(--space-2)", flexShrink: 0 }}>
      {armed ? (
        <p role="status" style={{ margin: 0, fontSize: "var(--text-xs)", color: "var(--fg-1)" }}>
          This will summarise {turnsToSummarise} older turns. The recent turns stay as they are.
        </p>
      ) : null}
      <button
        type="button"
        aria-label={reason ? `Compact thread, unavailable: ${reason}` : "Compact thread"}
        disabled={disabled}
        style={pillButton(disabled)}
        onClick={() => {
          if (!armed) {
            setArmed(true);
            return;
          }
          setArmed(false);
          onCompact();
        }}
      >
        Compact thread
      </button>
      <button type="button" aria-label="Undo compaction" disabled={!canUndo} onClick={onUndo} style={pillButton(!canUndo)}>
        Undo compaction
      </button>
    </div>
  );
}
