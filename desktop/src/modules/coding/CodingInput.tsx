import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FocusEvent,
  type KeyboardEvent,
} from "react";
import { Send, Square } from "lucide-react";
import {
  AccentBeam,
  type AccentBeamAccentToken,
} from "../../components/AccentBeam";
import { MotionSurface, composerMotionCandidates } from "../../motion";
import { DOCUMENT_ACCEPT } from "../../shared/chat/documentAccept";
import {
  fileMatchesAccept,
  isImageDataUrl,
} from "../../shared/chat/MediaComposer";
import {
  clusterIconStyle,
  composerSurfaceStyle,
  docChipStyle,
  removeBtnStyle,
  rightControlsStyle,
} from "../../shared/chat/composerSurfaceStyles";
import {
  filterSlashCommandsWithHub,
  SLASH_COMMANDS,
  type HubCommandDescriptor,
} from "./slashCommands";
import { useHubCommands } from "./useHubCommands";

export interface QueuedComposerItem {
  readonly id: string;
  readonly kind: "steer" | "followup";
  readonly text: string;
}

export interface CodingInputProps {
  disabled?: boolean;
  onSubmit: (text: string, attachments?: readonly string[]) => void;
  /** Traveling beam while a coding turn is in flight. */
  streaming?: boolean;
  /** While a turn is in flight, replaces Send. Hidden when idle. */
  onStop?: () => void;
  /**
   * v2.2.0 Phase 3 (3.3) test seam: pre-resolved hub commands. Production
   * omits this and the composer loads them from the sidecar.
   */
  hubCommands?: readonly HubCommandDescriptor[];
  /** v2.21.11 Phase 4 (T016): pending Steer and Follow-up queue chips. */
  queuedMessages?: readonly QueuedComposerItem[];
  onQueueSteer?: (text: string, attachments?: readonly string[]) => void;
  onQueueFollowUp?: (text: string, attachments?: readonly string[]) => void;
  onSteerNow?: () => void;
  onRemoveQueued?: (id: string) => void;
  onRewind?: (targetIndex?: number) => void;
  onContinueTurn?: () => void;
}

function readFilesAsDataUrls(files: readonly File[]): Promise<string[]> {
  return Promise.all(
    files.map(
      (file) =>
        new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () =>
            resolve(typeof reader.result === "string" ? reader.result : "");
          reader.onerror = () =>
            reject(reader.error ?? new Error("read failed"));
          reader.readAsDataURL(file);
        }),
    ),
  ).then((urls) => urls.filter(Boolean));
}

export function CodingInput({
  disabled,
  onSubmit,
  streaming = false,
  onStop,
  hubCommands,
  queuedMessages = [],
  onQueueSteer,
  onQueueFollowUp,
  onSteerNow,
  onRemoveQueued,
  onRewind,
  onContinueTurn,
}: CodingInputProps): JSX.Element {
  const [value, setValue] = useState("");
  const [attachments, setAttachments] = useState<string[]>([]);
  const [focused, setFocused] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const discovered = useHubCommands(hubCommands);
  const suggestions = useMemo(() => {
    if (!value.startsWith("/")) return [];
    return filterSlashCommandsWithHub(value, discovered.commands, discovered.preferUpstream === true);
  }, [value, discovered.commands, discovered.preferUpstream]);

  const canSubmit =
    !disabled && (value.trim().length > 0 || attachments.length > 0);
  const canStop = Boolean(streaming && onStop);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);

  const addFiles = async (files: FileList | null): Promise<void> => {
    if (!files || files.length === 0) return;
    const accepted = Array.from(files).filter((f) =>
      fileMatchesAccept(f, DOCUMENT_ACCEPT),
    );
    if (accepted.length === 0) return;
    const urls = await readFilesAsDataUrls(accepted);
    setAttachments((prev) => [...prev, ...urls]);
  };

  const submit = (): void => {
    const trimmed = value.trim();
    if (canStop) {
      if (trimmed.length > 0 && onQueueSteer) {
        onQueueSteer(trimmed, attachments);
        setValue("");
        setAttachments([]);
      } else if (
        trimmed.length === 0 &&
        queuedMessages.some((m) => m.kind === "steer") &&
        onSteerNow
      ) {
        onSteerNow();
      }
      return;
    }
    if (!canSubmit) return;
    if (trimmed === "." && attachments.length === 0 && onContinueTurn) {
      onContinueTurn();
      setValue("");
      return;
    }
    if (/^\/rewind(?:\s+\d+)?$/i.test(trimmed) && onRewind) {
      const arg = trimmed.slice("/rewind".length).trim();
      onRewind(arg ? Number.parseInt(arg, 10) : undefined);
      setValue("");
      return;
    }
    onSubmit(trimmed, attachments);
    setValue("");
    setAttachments([]);
  };

  const handleKey = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === "Escape" && canStop) {
      e.preventDefault();
      onStop?.();
      if (queuedMessages.length > 0) {
        const restored = queuedMessages.map((m) => m.text).join("\n");
        setValue((prev) => (prev.trim() ? `${prev}\n${restored}` : restored));
      }
      return;
    }
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && canStop && onQueueFollowUp) {
      e.preventDefault();
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        onQueueFollowUp(trimmed, attachments);
        setValue("");
        setAttachments([]);
      }
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  const handleChange = (e: ChangeEvent<HTMLTextAreaElement>): void => {
    setValue(e.target.value);
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file && fileMatchesAccept(file, DOCUMENT_ACCEPT)) files.push(file);
    }
    if (files.length > 0) {
      e.preventDefault();
      void readFilesAsDataUrls(files).then((urls) =>
        setAttachments((prev) => [...prev, ...urls]),
      );
    }
  };

  const onDrop = (e: DragEvent<HTMLDivElement>): void => {
    e.preventDefault();
    setDragActive(false);
    void addFiles(e.dataTransfer?.files ?? null);
  };

  const pickSuggestion = (idx: number): void => {
    const cmd = suggestions[idx];
    if (!cmd) return;
    setValue(cmd.template);
  };

  const candidates = useMemo(
    () => composerMotionCandidates({ streaming, focused }),
    [streaming, focused],
  );

  return (
    <MotionSurface surfaceId="coding-composer" candidates={candidates}>
      <div
        data-testid="coding-input"
        data-drag-active={dragActive}
        onFocus={() => setFocused(true)}
        onBlur={(e: FocusEvent<HTMLDivElement>) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null))
            setFocused(false);
        }}
        onDragOver={(e) => {
          e.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={onDrop}
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "var(--space-2)",
        }}
      >
        {suggestions.length > 0 && (
          <ul
            data-testid="coding-input-suggestions"
            aria-label="Slash command suggestions"
            style={{
              listStyle: "none",
              margin: 0,
              padding: "var(--space-2)",
              backgroundColor: "var(--bg-1)",
              border: "1px solid var(--border-1)",
              borderRadius: "var(--radius-md)",
              display: "flex",
              flexDirection: "column",
              gap: "var(--space-1)",
              maxHeight: "18rem",
              overflowY: "auto",
            }}
          >
            {suggestions.map((s, i) => (
              <li key={s.name}>
                <button
                  type="button"
                  data-testid={`slash-${s.name}`}
                  onClick={() => pickSuggestion(i)}
                  style={{
                    width: "100%",
                    textAlign: "left",
                    background: "transparent",
                    color: "var(--fg-0)",
                    border: "none",
                    padding: "var(--space-1) var(--space-2)",
                    cursor: "pointer",
                  }}
                >
                  <strong>/{s.name}</strong>
                  {s.namespace === "nexus-hub" && (
                    <span
                      data-testid={`slash-${s.name}-source`}
                      style={{
                        marginLeft: "var(--space-2)",
                        fontSize: "var(--text-xs)",
                        color: "var(--accent-coding)",
                      }}
                    >
                      Nexus-Hub
                    </span>
                  )}
                  <span
                    style={{
                      color: "var(--fg-muted)",
                      marginLeft: "var(--space-2)",
                    }}
                  >
                    {s.description}
                  </span>
                </button>
              </li>
            ))}
            {!discovered.catalogPresent && value.startsWith("/") && (
              <li
                data-testid="slash-no-catalog-hint"
                style={{
                  color: "var(--fg-muted)",
                  fontSize: "var(--text-xs)",
                  padding: "var(--space-1) var(--space-2)",
                }}
              >
                Built-in commands only. Install the Nexus-Hub harness in
                Settings &gt; Skills for more.
              </li>
            )}
          </ul>
        )}
        {queuedMessages.length > 0 && (
          <div
            data-testid="coding-input-queue"
            aria-label="Queued messages"
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: "var(--space-2)",
            }}
          >
            {queuedMessages.map((item) => (
              <div
                key={item.id}
                data-testid={`coding-queue-chip-${item.kind}`}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "var(--space-2)",
                  padding: "2px 8px",
                  borderRadius: "var(--radius-md)",
                  border: "1px solid var(--border-1)",
                  backgroundColor: "var(--bg-1)",
                  fontSize: "var(--text-xs)",
                  color: "var(--fg-0)",
                }}
              >
                <strong>{item.kind === "steer" ? "Steer" : "Follow-up"}</strong>
                <span>{item.text}</span>
                <button
                  type="button"
                  aria-label={`Edit queued ${item.kind}`}
                  onClick={() => {
                    setValue(item.text);
                    onRemoveQueued?.(item.id);
                  }}
                  style={{
                    background: "transparent",
                    border: "none",
                    color: "var(--fg-muted)",
                    cursor: "pointer",
                    padding: 0,
                  }}
                >
                  Edit
                </button>
                <button
                  type="button"
                  aria-label={`Remove queued ${item.kind}`}
                  onClick={() => onRemoveQueued?.(item.id)}
                  style={{
                    background: "transparent",
                    border: "none",
                    color: "var(--fg-muted)",
                    cursor: "pointer",
                    padding: 0,
                  }}
                >
                  x
                </button>
              </div>
            ))}
          </div>
        )}
        {attachments.length > 0 && (
          <div
            data-testid="coding-input-thumbs"
            style={{ display: "flex", flexWrap: "wrap", gap: "var(--space-2)" }}
          >
            {attachments.map((src, i) => (
              <div
                key={i}
                data-testid={`coding-input-thumb-${i}`}
                style={{ position: "relative" }}
              >
                {isImageDataUrl(src) ? (
                  <img
                    src={src}
                    alt="Pending attachment"
                    style={{
                      width: 64,
                      height: 64,
                      objectFit: "cover",
                      borderRadius: "var(--radius-sm)",
                    }}
                  />
                ) : (
                  <div
                    data-testid={`coding-input-doc-${i}`}
                    title="Attached document"
                    style={docChipStyle}
                  >
                    DOC
                  </div>
                )}
                <button
                  type="button"
                  aria-label="Remove attachment"
                  data-testid={`coding-input-remove-${i}`}
                  onClick={() =>
                    setAttachments((prev) => prev.filter((_, idx) => idx !== i))
                  }
                  style={removeBtnStyle}
                >
                  x
                </button>
              </div>
            ))}
          </div>
        )}
        {/*
        v2.2.3 Phase 2 (2.2): the beam wraps the INNER typing surface and is
        always the brand cyan, not the coding pillar pink. It is the only
        focus/streaming ring.
      */}
        <AccentBeam
          mode={streaming ? "traveling" : "breathing"}
          playing={Boolean(streaming || focused)}
          accentToken={BEAM_ACCENT}
          radiusToken={BEAM_RADIUS}
          strength={streaming ? 0.9 : 0.7}
          surfaceId="coding-composer-beam"
          data-testid="coding-composer-beam"
        >
          <div data-testid="coding-input-surface" style={composerSurfaceStyle}>
            <input
              ref={fileInputRef}
              type="file"
              accept={DOCUMENT_ACCEPT}
              multiple
              data-testid="coding-input-file"
              onChange={(e) => {
                void addFiles(e.target.files);
                e.target.value = "";
              }}
              style={{ display: "none" }}
            />
            <textarea
              ref={textareaRef}
              data-testid="coding-input-textarea"
              aria-label="Coding chat input"
              value={value}
              disabled={disabled}
              onChange={handleChange}
              onKeyDown={handleKey}
              onPaste={onPaste}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              placeholder={`Ask anything, or attach a PDF, image, or Office file. Type / for commands (${SLASH_COMMANDS.length} available).`}
              rows={1}
              style={inFieldTextareaStyle}
            />
            <div data-testid="coding-input-actions" style={rightControlsStyle}>
              <button
                type="button"
                aria-label="Add attachments"
                data-testid="coding-input-add"
                disabled={disabled}
                onClick={() => fileInputRef.current?.click()}
                style={clusterIconStyle}
              >
                +
              </button>
              {canStop ? (
                <button
                  type="button"
                  aria-label="Stop"
                  data-testid="coding-input-stop"
                  onClick={() => onStop?.()}
                  style={submitStyle}
                >
                  <Square size={16} aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  aria-label="Send"
                  data-testid="coding-input-submit"
                  disabled={!canSubmit}
                  onClick={submit}
                  style={submitStyle}
                >
                  <Send size={16} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </AccentBeam>
      </div>
    </MotionSurface>
  );
}

/*
 * v2.2.3 Phase 2 (2.2): the beam is the only focus ring, always brand cyan;
 * the surface keeps one static hairline (no focused pink border).
 */
const BEAM_ACCENT = "--accent-chatbot" satisfies AccentBeamAccentToken;
const BEAM_RADIUS = "--radius-lg" as const;

const inFieldTextareaStyle: CSSProperties = {
  display: "block",
  width: "100%",
  boxSizing: "border-box",
  paddingLeft: "var(--space-3, 8px)",
  paddingRight: 84,
  paddingTop: "var(--space-3, 8px)",
  paddingBottom: "var(--space-3, 8px)",
  backgroundColor: "transparent",
  color: "var(--fg-0)",
  border: "none",
  outline: "none",
  fontFamily: "var(--font-mono)",
  fontSize: "var(--text-sm)",
  resize: "none",
  maxHeight: "9rem",
  overflowY: "auto",
};

/* v2.2.3 Phase 2 (2.2): send icon is neutral fg, never a pillar hue. */
const submitStyle: CSSProperties = {
  width: 32,
  height: 32,
  padding: 0,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  backgroundColor: "transparent",
  color: "var(--fg-0)",
  border: "none",
  borderRadius: "var(--radius-md)",
  cursor: "pointer",
};
