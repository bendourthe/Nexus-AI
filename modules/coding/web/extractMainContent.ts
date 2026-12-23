import { parse, HTMLElement, NodeType, type Node } from "node-html-parser";

type Result = { markdown: string; truncated: boolean; reason?: "empty" | "not-html" | "parse-failed" };
type Stats = { length: number; links: number; heading: boolean };
const skip = /^(script|style|noscript|template|svg|iframe|object|embed|dialog|nav|header|footer|aside|form)$/;
const blocks = /^(div|section|article|main|body|blockquote|td)$/;
const marker = /^\s*\[(?:Tool |UNTRUSTED CONTENT)/i;
const clean = (s: string): string => s.split(/[\r\n]+/).filter(line => !marker.test(line)).join("\n");
const escapeText = (s: string): string => clean(s).replace(/([\\*_`{}\[\]()<>#!|~+\-])/g, "\\$1").replace(/\s+/g, " ");

function hidden(el: HTMLElement, tag: string): boolean {
  const style = (el.getAttribute("style") ?? "").replace(/\s/g, "");
  return skip.test(tag) || (tag === "details" && !el.hasAttribute("open")) ||
    el.hasAttribute("hidden") || el.getAttribute("aria-hidden")?.toLowerCase() === "true" ||
    /^(navigation|banner|contentinfo|complementary)$/i.test(el.getAttribute("role") ?? "") ||
    /(?:^|;)(?:display:none|visibility:hidden|(?:font-size|opacity):0(?:\.0+)?(?:[a-z%]+)?)(?:!important)?(?:;|$)/i.test(style);
}

function link(el: HTMLElement, base: string): string {
  const href = el.getAttribute("href");
  if (!href || href.length > 2048) return "";
  try {
    const url = new URL(href, base);
    const safe = url.href.replace(/[()\s]/g, encode => "%" + encode.charCodeAt(0).toString(16));
    return /^https?:$/.test(url.protocol) && safe.length <= 2048 ? safe : "";
  } catch { return ""; }
}

export function extractMainContent(html: string, opts: { maxChars: number; baseUrl: string; contentType?: string }): Result {
  const fail = (reason: Result["reason"]): Result => ({ markdown: "", truncated: false, reason });
  try {
    const end = performance.now() + 250;
    if (!html.trim()) return fail("empty");
    const mime = opts.contentType?.split(";")[0]?.trim().toLowerCase();
    if (mime ? !["text/html", "application/xhtml+xml"].includes(mime) : !/<[a-z!]/i.test(html.slice(0,1024))) return fail("not-html");
    if (Buffer.byteLength(html) > 5 * 1024 * 1024) return fail("parse-failed");
    let count = 0;
    const opening = /<[a-z]/gi;
    while (opening.test(html)) if (++count > 50000) return fail("parse-failed");
    const root = parse(html, { comment: false });
    const nodes: Node[] = [];
    const stack: [Node, number][] = [[root, 0]];
    const stats = new Map<Node, Stats>();
    let title = "";
    while (stack.length) {
      const [node, depth] = stack.pop()!;
      if (depth > 256 || nodes.length >= 50000 || performance.now() > end) return fail("parse-failed");
      if (node instanceof HTMLElement) {
        const tag = node.rawTagName?.toLowerCase() ?? "";
        if (hidden(node, tag)) continue;
        if (tag === "title") {
          title ||= clean(node.text).replace(/#/g, "").replace(/\s+/g, " ").trim().slice(0,150);
          continue;
        }
      }
      nodes.push(node);
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push([node.childNodes[i]!, depth+1]);
    }
    let fallback: Node = root;
    let score = 0;
    for (let i = nodes.length-1; i >= 0; i--) {
      const node = nodes[i]!;
      const tag = node instanceof HTMLElement ? node.rawTagName?.toLowerCase() ?? "" : "";
      const info = { length: node.nodeType === NodeType.TEXT_NODE ? node.text.trim().length : 0, links: 0, heading: tag === "h1" };
      for (const child of node.childNodes) {
        const s = stats.get(child);
        if (!s) continue;
        info.length += s.length;
        info.links += s.links;
        info.heading ||= s.heading;
      }
      if (tag === "a") info.links = info.length;
      stats.set(node, info);
      const density = info.length / (1 + info.links);
      if (blocks.test(tag) && density > score) { score = density; fallback = node; }
    }
    const selected = nodes.filter(n => n instanceof HTMLElement && stats.get(n)!.length > 400 &&
      (n.rawTagName?.toLowerCase() === "main" || n.rawTagName?.toLowerCase() === "article" || n.getAttribute("role") === "main"));
    const roots = selected.length ? selected : [fallback];
    const output = ["Source: " + opts.baseUrl + "\n\n"];
    if (title && !roots.some(n => stats.get(n)?.heading)) output.push("# " + escapeText(title) + "\n\n");
    const seen = new Set<Node>();
    const codeSpans = new Map<number, { open: string; close: string }>();
    function render(node: Node, raw = false): void {
      if (seen.has(node) || !stats.has(node)) return;
      if (performance.now() > end) throw new Error("Extraction timed out");
      seen.add(node);
      if (!(node instanceof HTMLElement)) {
        output.push(raw ? clean(node.text) : escapeText(node.text));
        return;
      }
      const tag = node.rawTagName?.toLowerCase() ?? "";
      if (!raw && (tag === "pre" || tag === "code")) {
        const start = output.length;
        node.childNodes.forEach(c => render(c, true));
        const code = clean(output.splice(start).join(""));
        let size = tag === "pre" ? 3 : 1;
        for (const match of code.matchAll(/`+/g)) size = Math.max(size,match[0].length+1);
        const fence = "`".repeat(size);
        const open = tag === "pre" ? "\n\n" + fence + "\n" : fence + " ";
        const close = tag === "pre" ? "\n" + fence : " " + fence;
        codeSpans.set(output.length, { open, close });
        output.push(open + code + close + (tag === "pre" ? "\n\n" : ""));
        return;
      }
      const href = !raw && tag === "a" ? link(node,opts.baseUrl) : "";
      const block = !raw && (blocks.test(tag) || /^(p|h[1-6]|li|br|tr)$/.test(tag));
      if (block) output.push("\n");
      if (!raw && /^h[1-6]$/.test(tag)) output.push("#".repeat(Number(tag[1]))+" ");
      if (!raw && tag === "li") output.push("- ");
      if (href) output.push("[");
      node.childNodes.forEach(c => render(c,raw));
      if (href) output.push("]("+href+")");
      if (block) output.push("\n");
    }
    roots.forEach(n => render(n));
    const markdown = output.join("").trimEnd();
    if (performance.now() > end) return fail("parse-failed");
    if (markdown.length <= opts.maxChars) return { markdown, truncated: false };
    let offset = 0;
    for (const [index, part] of output.entries()) {
      if (offset + part.length > opts.maxChars) {
        const span = codeSpans.get(index);
        if (span && opts.maxChars < offset + part.trimEnd().length) {
          const end = opts.maxChars - span.close.length;
          const clipped = end <= offset + span.open.length
            ? markdown.slice(0, offset).trimEnd()
            : markdown.slice(0, end) + span.close;
          return { markdown: clipped, truncated: true };
        }
        break;
      }
      offset += part.length;
    }
    return { markdown: markdown.slice(0, opts.maxChars), truncated: true };
  } catch { return fail("parse-failed"); }
}
