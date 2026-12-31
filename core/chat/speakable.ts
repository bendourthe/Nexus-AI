/**
 * v2.14.0 T007 -- what a streamed reply shows and what it speaks.
 *
 * Two pure, incremental pieces shared by the extension, desktop Chat and the
 * headless loop (no catalog lookup, no I/O):
 *
 * - `createReasoningSplitter` separates reasoning from visible text. The
 *   caller passes `reasoningOpensInPrompt`: for models whose chat template
 *   opens `<think>` inside the prompt, everything is reasoning until the first
 *   `</think>`, and a stream that never closes it has no visible text. Well-
 *   formed `<think>...</think>` blocks are removed for every model. A tag split
 *   across chunks is held back until it is complete. A `</think>` that arrives
 *   while no reasoning block is open is a stray closer: it is dropped from the
 *   visible text, so it is never shown or spoken.
 *
 *   Nesting is not tracked, on purpose. For `<think>a<think>b</think>c</think>d`
 *   the first closer ends reasoning, so `c` and `d` are visible and the second
 *   closer is dropped as stray. Depth tracking would leave a model whose
 *   template opens reasoning in the prompt, and which also emits its own
 *   `<think>`, with no visible text at all.
 * - `createSpeakableProjector` turns visible text into complete, speakable
 *   sentences: tool-call spans removed, `redactSecrets` applied to the whole
 *   accumulated buffer before any splitting, fenced code and tables replaced
 *   by a short cue, links spoken by label and never by URL.
 *
 * Holdback rule: every secret pattern `redactSecrets` knows is a run without
 * whitespace (PEM blocks excepted, which are held until their END line), so
 * nothing past the last whitespace is ever finalized. A secret split across
 * chunks or across a period is therefore redacted before it can be spoken.
 */

import { redactSecrets } from "../observability/redactSecrets.js";

export const CODE_CUE = "Code is on screen.";
export const TABLE_CUE = "Table is on screen.";
export const LINK_WORD = "link";

const THINK_OPEN = "<think>";
const THINK_CLOSE = "</think>";

/** Case-insensitive index of an ASCII tag (models emit `<Think>` too). */
function findTag(text: string, tag: string): number {
  return text.toLowerCase().indexOf(tag);
}

export interface ReasoningDelta {
  readonly visible: string;
  readonly reasoning: string;
}

export interface ReasoningSplitter {
  push(chunk: string): ReasoningDelta;
  /** Flush held bytes. `reasoningOnly` is true when no visible text ever existed. */
  end(): ReasoningDelta & { readonly reasoningOnly: boolean };
}

/** Longest suffix of `text` that is a proper prefix of `tag`. */
function partialTagSuffix(text: string, tag: string): number {
  const max = Math.min(text.length, tag.length - 1);
  for (let n = max; n > 0; n--) {
    if (tag.startsWith(text.slice(text.length - n).toLowerCase())) return n;
  }
  return 0;
}

export function createReasoningSplitter(options: {
  readonly reasoningOpensInPrompt: boolean;
}): ReasoningSplitter {
  let inReasoning = options.reasoningOpensInPrompt;
  let held = "";
  let sawVisible = false;

  const step = (input: string, final: boolean): ReasoningDelta => {
    let buf = held + input;
    held = "";
    let visible = "";
    let reasoning = "";
    while (buf.length > 0) {
      const tag = inReasoning ? THINK_CLOSE : THINK_OPEN;
      const at = findTag(buf, tag);
      // Outside reasoning, a closer that comes before the next opener is stray.
      const stray = inReasoning ? -1 : findTag(buf, THINK_CLOSE);
      if (stray >= 0 && (at < 0 || stray < at)) {
        visible += buf.slice(0, stray);
        buf = buf.slice(stray + THINK_CLOSE.length);
        continue;
      }
      if (at >= 0) {
        if (inReasoning) reasoning += buf.slice(0, at);
        else visible += buf.slice(0, at);
        buf = buf.slice(at + tag.length);
        inReasoning = !inReasoning;
        continue;
      }
      const keep = final
        ? 0
        : Math.max(partialTagSuffix(buf, tag), inReasoning ? 0 : partialTagSuffix(buf, THINK_CLOSE));
      const body = buf.slice(0, buf.length - keep);
      if (inReasoning) reasoning += body;
      else visible += body;
      held = buf.slice(buf.length - keep);
      break;
    }
    if (visible.length > 0) sawVisible = true;
    return { visible, reasoning };
  };

  return {
    push: (chunk) => step(chunk, false),
    end: () => {
      const delta = step("", true);
      return { ...delta, reasoningOnly: !sawVisible };
    },
  };
}

// --------------------------------------------------------------- projection

const TOOL_SPANS: ReadonlyArray<readonly [open: string, close: string]> = [
  ["<|tool_call>", "<tool_call|>"],
  ["<|tool_call_start|>", "<|tool_call_end|>"],
];
const PEM_OPEN_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_CLOSE_RE = /-----END [A-Z ]*PRIVATE KEY-----/;

/**
 * Words whose trailing period does not end a sentence. Titles count only when
 * capitalized, so the unit "ms." still ends one. "etc." and "No." usually end
 * a sentence, so they are not listed: splitting is the safer mistake.
 */
const ABBREVIATIONS = new Set(["e.g", "i.e", "vs", "fig", "approx", "cf"]);
const TITLES = new Set(["Mr", "Mrs", "Ms", "Dr", "Prof", "Sr", "Jr", "St", "Inc", "Ltd", "Co"]);

/** Remove complete spans; return the index of an unclosed span's start, or -1. */
function stripSpans(text: string, open: string, close: string): { text: string; unclosedAt: number } {
  let out = "";
  let rest = text;
  for (;;) {
    const start = rest.indexOf(open);
    if (start < 0) return { text: out + rest, unclosedAt: -1 };
    const end = rest.indexOf(close, start + open.length);
    if (end < 0) return { text: out + rest.slice(0, start), unclosedAt: out.length + start };
    // A span glued between two non-space characters is joined without a
    // space, so a secret split by a tool call stays one run for redaction.
    const after = rest.slice(end + close.length);
    const glued = /\S$/.test(out + rest.slice(0, start)) && /^\S/.test(after);
    out += rest.slice(0, start) + (glued ? "" : " ");
    rest = after;
  }
}

/** Index of the first unclosed PEM block, or -1. */
function unclosedPem(text: string): number {
  PEM_OPEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PEM_OPEN_RE.exec(text)) !== null) {
    if (!PEM_CLOSE_RE.test(text.slice(m.index + m[0].length))) return m.index;
  }
  return -1;
}

const isTableLine = (line: string): boolean => /^\s*\|/.test(line);
const isFence = (line: string): boolean => /^\s*(```|~~~)/.test(line);

/**
 * Speakable text of a markdown prefix. In non-final mode the prefix must
 * already be cut at a safe point; unclosed fences and trailing tables are
 * dropped (held), in final mode they become their cue.
 */
function projectBlocks(text: string, final: boolean): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (isFence(line)) {
      let j = i + 1;
      while (j < lines.length && !isFence(lines[j]!)) j++;
      if (j >= lines.length && !final) break; // unclosed fence: hold it back
      out.push(CODE_CUE);
      i = j + 1;
      continue;
    }
    if (isTableLine(line)) {
      let j = i;
      while (j < lines.length && isTableLine(lines[j]!)) j++;
      if (j >= lines.length && !final) break; // the table may continue
      out.push(TABLE_CUE);
      i = j;
      continue;
    }
    out.push(line);
    i++;
  }
  return out.join("\n");
}

/** Inline markdown to plain speech: links by label, no URLs or markup. */
function projectInline(text: string): string {
  return (
    text
      // Images first, then links: speak the alt text or label only.
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/<https?:\/\/[^>\s]*>/g, LINK_WORD)
      .replace(/\bhttps?:\/\/[^\s)>\]]+/g, LINK_WORD)
      .replace(/\bwww\.[^\s)>\]]+/g, LINK_WORD)
      .replace(/`([^`]*)`/g, "$1")
      .replace(/^\s{0,3}#{1,6}\s+/gm, "")
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
      .replace(/(\*\*|__|\*|_)(?=\S)([^*_]+?)\1/g, "$2")
  );
}

/**
 * Underscore runs that open or close a word become spaces before redaction:
 * as emphasis (`_KEY_`, `__ghp_...__`) they sit against the secret, where the
 * redaction patterns' word boundary cannot match. Underscores inside a word
 * (`ghp_`, `snake_case`) are kept.
 */
function unwrapUnderscores(text: string): string {
  return text
    .replace(/(^|[^A-Za-z0-9_])_+(?=[A-Za-z0-9])/g, "$1 ")
    .replace(/([A-Za-z0-9])_+(?=$|[^A-Za-z0-9_])/g, "$1 ");
}

/** Split speech into sentences; the last element may be incomplete. */
export function splitSentences(text: string): string[] {
  const sentences: string[] = [];
  let start = 0;
  const re = /([.!?])(["')\]]*)(\s+)|\n\s*\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1]) {
      const before = text.slice(start, m.index);
      const lastWord = /([A-Za-z.]+)$/.exec(before)?.[1] ?? "";
      const bare = lastWord.replace(/\.$/, "");
      if (m[1] === "." && (ABBREVIATIONS.has(bare.toLowerCase()) || TITLES.has(bare))) continue;
      if (m[1] === "." && /^[A-Za-z]$/.test(lastWord)) continue; // initials: "J. Smith"
    }
    const end = m.index + (m[1] ? m[1].length + m[2]!.length : 0);
    const sentence = text.slice(start, end).replace(/\s+/g, " ").trim();
    if (sentence) sentences.push(sentence);
    start = m.index + m[0].length;
  }
  sentences.push(text.slice(start).replace(/\s+/g, " ").trim());
  return sentences;
}

/**
 * Longest sentence handed to synthesis. The runtime refuses more than 8,000
 * characters per request, and a shorter piece starts speaking sooner.
 */
export const MAX_SPOKEN_SENTENCE_CHARS = 1000;

/** Split an over-long sentence at whitespace, greedily from its start. */
function capSentence(sentence: string): string[] {
  const pieces: string[] = [];
  let rest = sentence;
  while (rest.length > MAX_SPOKEN_SENTENCE_CHARS) {
    const cut = rest.lastIndexOf(" ", MAX_SPOKEN_SENTENCE_CHARS);
    const at = cut > 0 ? cut : MAX_SPOKEN_SENTENCE_CHARS;
    pieces.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  pieces.push(rest);
  return pieces;
}

/**
 * v2.17.0 T092 (DF-126): the reply's first clause is spoken on its own, so the
 * first audio does not wait for the model to finish a long first sentence.
 * Only the first sentence is split, at its first comma followed by a space,
 * and only when that clause has at least two words and no markup that could
 * still change while the sentence is being written. The rule depends on the
 * sentence text alone, so streaming and final projection split it identically.
 */
const LEAD_IN_MARKUP = /[[\]()`*_<>|#~\\]|https?:|www\./i;
/** Minimum clause length before splitting sentence 0 on a semicolon or colon (v2.21.7 T018). */
const MIN_SECONDARY_LEAD_IN_CHARS = 16;

/** Linear: it runs on every streamed chunk while the first sentence grows. */
function splitLeadIn(sentence: string): string[] {
  const delim = sentence.search(/[,;:]\s/);
  if (delim < 0) return [sentence];
  const ch = sentence[delim];
  const clause = sentence.slice(0, delim + 1);
  const rest = sentence.slice(delim + 1).trimStart();
  if (rest.length === 0 || LEAD_IN_MARKUP.test(clause) || !/\S\s+\S/.test(clause)) return [sentence];
  if ((ch === ";" || ch === ":") && clause.length < MIN_SECONDARY_LEAD_IN_CHARS) return [sentence];
  return [clause, rest];
}

/** The safe prefix of the accumulated visible text, in raw coordinates. */
function safePrefix(raw: string): string {
  let limit = raw.length;
  for (const [open, close] of TOOL_SPANS) {
    const { unclosedAt } = stripSpans(raw, open, close);
    if (unclosedAt >= 0) {
      // stripSpans reports in stripped coordinates; find the raw open position.
      limit = Math.min(limit, raw.lastIndexOf(open));
    }
  }
  const pem = unclosedPem(raw);
  if (pem >= 0) limit = Math.min(limit, pem);
  // Never finalize the trailing non-whitespace run: it may be a partial secret.
  const head = raw.slice(0, limit);
  const lastSpace = Math.max(head.lastIndexOf(" "), head.lastIndexOf("\n"), head.lastIndexOf("\t"));
  return lastSpace >= 0 ? head.slice(0, lastSpace + 1) : "";
}

/** Speakable sentences of `raw`; with `final` false only the stable prefix. */
export function speakableSentences(raw: string, final: boolean): string[] {
  let text = final ? raw : safePrefix(raw);
  for (const [open, close] of TOOL_SPANS) text = stripSpans(text, open, close).text;
  if (final) {
    const pem = unclosedPem(text);
    if (pem >= 0) text = text.slice(0, pem);
  }
  const redacted = redactSecrets(unwrapUnderscores(text));
  // Redact again after projection: stripping emphasis such as `_KEY_` can
  // expose a secret the first pass could not match at a word boundary.
  const spoken = redactSecrets(projectInline(projectBlocks(redacted, final)));
  const sentences = splitSentences(spoken);
  // A lead-in is complete once its comma is followed by more text, even while
  // the first sentence is still open (then the sentence is the last element).
  if (sentences.length > 0) sentences.splice(0, 1, ...splitLeadIn(sentences[0]!));
  // In streaming mode the last element is still open: only the complete
  // pieces of an over-long open sentence are spoken yet.
  const done = final ? sentences : sentences.slice(0, -1);
  const pieces = done.flatMap(capSentence);
  if (!final) pieces.push(...capSentence(sentences[sentences.length - 1] ?? "").slice(0, -1));
  return pieces.filter((s) => s.length > 0);
}

export interface SpeakableProjector {
  /** Add visible text; returns sentences that became complete and safe. */
  push(visibleDelta: string): string[];
  /** The stream ended: returns every remaining speakable sentence. */
  end(): string[];
  /** Everything emitted so far, in order (for the spoken-text gate). */
  readonly emitted: readonly string[];
}

export function createSpeakableProjector(): SpeakableProjector {
  let raw = "";
  const emitted: string[] = [];
  const take = (sentences: string[]): string[] => {
    const fresh = sentences.slice(emitted.length);
    emitted.push(...fresh);
    return fresh;
  };
  return {
    push(delta) {
      raw += delta;
      return take(speakableSentences(raw, false));
    },
    end() {
      return take(speakableSentences(raw, true));
    },
    get emitted() {
      return emitted;
    },
  };
}

/** The whole speakable projection of a finished reply (T010 gate V-7). */
export function speakableProjection(visibleText: string): string {
  return speakableSentences(visibleText, true).join(" ");
}
