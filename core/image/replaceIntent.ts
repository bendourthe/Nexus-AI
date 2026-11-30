/**
 * v2.1.0 Phase 4 -- parse "replace / remove / recolor the X" studio edits.
 * v2.4.2 Phase 3 -- "make that X <color|adj>" is a whole-image restyle (no SAM2).
 */

export type ReplaceAction = "replace" | "remove" | "recolor";
export type ReplaceScope = "object" | "image";

export interface ReplaceIntent {
  readonly action: ReplaceAction;
  readonly object: string;
  readonly replacement?: string;
  readonly ambiguous: boolean;
  readonly scope: ReplaceScope;
}

const REPLACE_RE =
  /\b(replace|swap|change)\s+(?:the\s+|a\s+|an\s+)?(.+?)\s+with\s+(?:a\s+|an\s+|the\s+)?(.+)$/i;
const REMOVE_RE = /\b(remove|erase|delete)\s+(?:the\s+|a\s+|an\s+)?(.+)$/i;
const RECOLOR_RE =
  /\b(recolor|re-colour|recolour|paint)\s+(?:the\s+|a\s+|an\s+)?(.+?)\s+(?:to|as)\s+(.+)$/i;
// v2.4.4 Phase 3.2: allow trailing sentence punctuation. "Make the puppy
// black." parsed as no intent at all, so the send fell through to a plain
// txt2img of the ORIGINAL prompt -- the exact reprint in field screenshot 3.
const MAKE_RESTYLE_RE =
  /\bmake\s+(?:that|the|this)\s+(.+?)\s+(black|white|red|blue|green|yellow|orange|purple|pink|brown|grey|gray|gold|silver|navy|teal|cyan|beige|cream|darker|brighter|dark|bright|night|snowy|vintage|cinematic|warm|cool|golden|moody)\s*[.!?]*\s*$/i;

const AMBIGUOUS = /\b(people|them|these|those|cars|dogs|cats|ones)\b/i;

function objectIntent(
  action: ReplaceAction,
  object: string,
  replacement?: string,
): ReplaceIntent {
  return {
    action,
    object,
    ...(replacement ? { replacement } : {}),
    ambiguous: AMBIGUOUS.test(object),
    scope: "object",
  };
}

export function parseReplaceIntent(text: string): ReplaceIntent | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const replace = trimmed.match(REPLACE_RE);
  if (replace?.[2] && replace[3]) {
    return objectIntent("replace", replace[2].trim(), replace[3].trim());
  }
  const recolor = trimmed.match(RECOLOR_RE);
  if (recolor?.[2] && recolor[3]) {
    return objectIntent("recolor", recolor[2].trim(), recolor[3].trim());
  }
  const restyle = trimmed.match(MAKE_RESTYLE_RE);
  if (restyle?.[1] && restyle[2]) {
    const object = restyle[1].trim();
    return {
      action: "recolor",
      object,
      replacement: restyle[2].trim(),
      ambiguous: AMBIGUOUS.test(object),
      scope: "image",
    };
  }
  const remove = trimmed.match(REMOVE_RE);
  if (remove?.[2]) {
    return objectIntent("remove", remove[2].trim());
  }
  return null;
}

/** Object-local replace/remove/recolor may call SAM2. Whole-image restyles must not. */
export function usesSegment(intent: ReplaceIntent): boolean {
  return intent.scope === "object";
}

export function inpaintPromptFor(intent: ReplaceIntent): string {
  if (intent.action === "remove") return `Remove the ${intent.object} and fill the area naturally`;
  if (intent.action === "recolor") {
    return `Recolor the ${intent.object} to ${intent.replacement ?? "the requested color"}`;
  }
  return `Replace the ${intent.object} with ${intent.replacement ?? "the requested object"}`;
}

/**
 * v2.17.0 T114 (DF-317): follow-up edits are prompted with a DESCRIPTION of
 * the wanted picture. The image models here are conditioned by CLIP-style text
 * encoders that match words to visual features and do not follow instructions:
 * "Change the puppy's fur to black. Do not generate a different puppy." returned
 * the same white puppy, while "A fluffy black puppy sitting on green grass"
 * moved the color. Each edit therefore rewrites the running description of the
 * current picture (the prompt that made it, updated by every edit since).
 */

/** "restyle it as a watercolor painting", "make it look like an oil painting". */
const STYLE_RE =
  /^\s*(?:please\s+)?(?:(?:restyle|redraw|repaint|render|redo)\s+(?:it|this|that|the\s+(?:image|picture|photo))\s+(?:as|in(?:\s+the\s+style\s+of)?|like)|make\s+(?:it|this|that|the\s+(?:image|picture|photo))\s+look\s+like)\s+(.+?)\s*[.!?]*\s*$/i;

export interface StyleIntent {
  readonly style: string;
}

export function parseStyleIntent(text: string): StyleIntent | null {
  const style = text.match(STYLE_RE)?.[1]?.trim();
  return style ? { style } : null;
}

const HUES = [
  "black", "white", "red", "blue", "green", "yellow", "orange", "purple", "pink", "brown",
  "grey", "gray", "gold", "golden", "silver", "navy", "teal", "cyan", "beige", "cream",
  // Common coat and hair colors, so "a tan puppy" loses "tan" when it turns black.
  "tan", "ginger", "fawn", "blond", "blonde", "chestnut", "auburn", "brindle", "chocolate",
  "violet", "magenta", "turquoise", "maroon",
];
const HUE_RE = new RegExp(`^(?:${HUES.join("|")})$`, "i");
/** A hue word within the last three words before the object ("white fluffy puppy"). */
const LEADING_HUE_RE = new RegExp(`\\b(?:${HUES.join("|")})\\b\\s*(?=(?:[\\w-]+\\s+){0,2}$)`, "i");
/** Comma segments that pull a restyle back toward a photograph. */
const PHOTO_SEGMENT_RE = /^(?:photo|photograph|photorealistic|realistic|hyperrealistic|dslr)$/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** The picture after `object` takes `value` ("black", or a mood such as "snowy"). */
export function describeRecolor(
  description: string | null | undefined,
  object: string,
  value: string,
): string {
  const base = description?.trim() ?? "";
  const color = value.trim();
  if (!base) return `A ${color} ${object}`;
  if (!HUE_RE.test(color)) return `${base}, ${color}`;
  const hit = new RegExp(`\\b${escapeRegExp(object)}\\b`, "i").exec(base);
  if (!hit) return `${base}, with a ${color} ${object}`;
  const head = base.slice(0, hit.index).replace(LEADING_HUE_RE, "");
  return `${head}${color} ${base.slice(hit.index)}`;
}

/** The picture redrawn in `style`, without the words that ask for a photograph. */
export function describeStyle(description: string | null | undefined, style: string): string {
  const subject = (description ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part && !PHOTO_SEGMENT_RE.test(part))
    .join(", ");
  const lead = capitalize(style.trim());
  if (!subject) return lead;
  return `${lead} of ${subject.charAt(0).toLowerCase()}${subject.slice(1)}`;
}

/**
 * The description of the picture a turn produces. `fresh` is false for a
 * follow-up the page sends as a plain edit of the current picture, which keeps
 * the previous description; a new picture takes the text itself.
 */
export function nextImageDescription(
  previous: string | null | undefined,
  text: string,
  options: { readonly fresh?: boolean } = {},
): string {
  const style = parseStyleIntent(text);
  if (style) return describeStyle(previous, style.style);
  const replace = parseReplaceIntent(text);
  if (replace?.action === "recolor" && replace.replacement) {
    return describeRecolor(previous, replace.object, replace.replacement);
  }
  if (replace?.action === "replace" && replace.replacement && previous) {
    const objectRe = new RegExp(`\\b${escapeRegExp(replace.object)}\\b`, "i");
    return objectRe.test(previous)
      ? previous.replace(objectRe, replace.replacement)
      : `${previous}, with ${replace.replacement} instead of the ${replace.object}`;
  }
  if (replace?.action === "remove" && previous) return previous;
  if (options.fresh === false && previous) return previous;
  return text.trim();
}
