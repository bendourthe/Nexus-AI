/**
 * v2.21.11 Phase 2 (T008) -- Optional outbound domain allowlist parser.
 *
 * Pure, zero filesystem I/O, zero DNS/network calls (mirrors `PermissionsDeny.ts`).
 * Supports exact domains (`docs.python.org`) and wildcard subdomain rules
 * (`*.example.com`) with `#` comments and malformed-line detection.
 *
 * When no allowlist is configured (opt-in firewall off), callers preserve
 * existing behavior. When enabled, any malformed line fails closed.
 */

export interface NetworkAllowRule {
  /** Normalized lowercase pattern (`example.com` or `*.example.com`). */
  readonly pattern: string;
  readonly wildcard: boolean;
  /** Exact suffix matched (`example.com`). */
  readonly domain: string;
  /** 1-based line number in the source allowlist. */
  readonly line: number;
}

export interface NetworkAllowlist {
  readonly enabled: boolean;
  readonly rules: readonly NetworkAllowRule[];
  /** Non-null when a malformed line was detected; fails closed when enabled. */
  readonly malformedLine: number | null;
}

export interface HostAllowEvaluation {
  readonly allowed: boolean;
  readonly host: string;
  readonly matchedRule?: NetworkAllowRule;
  readonly reason?: string;
}

const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isValidDomain(domain: string): boolean {
  if (!domain || domain.length > 253) return false;
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  return labels.every((label) => DOMAIN_LABEL_RE.test(label));
}

function parseAllowRuleLine(rawLine: string): { pattern: string; wildcard: boolean; domain: string } | null {
  const trimmed = rawLine.trim().toLowerCase().replace(/\.+$/, "");
  if (trimmed.length === 0 || trimmed.startsWith("#")) return null;
  if (/\s/.test(trimmed) || trimmed.includes("/") || trimmed.includes(":")) return null;

  if (trimmed.startsWith("*.")) {
    const domain = trimmed.slice(2);
    if (!isValidDomain(domain)) return null;
    return { pattern: `*.${domain}`, wildcard: true, domain };
  }
  if (trimmed.includes("*")) return null;
  if (!isValidDomain(trimmed)) return null;
  return { pattern: trimmed, wildcard: false, domain: trimmed };
}

/** First 1-based malformed line number, or null when every non-comment line is valid. */
export function findMalformedAllowlistLine(content: string): number | null {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    if (parseAllowRuleLine(trimmed) === null) return i + 1;
  }
  return null;
}

/** Parse an outbound domain allowlist body. */
export function parseNetworkAllowlist(
  content: string | null | undefined,
  enabled = true,
): NetworkAllowlist {
  if (!content) {
    return Object.freeze({
      enabled: false,
      rules: Object.freeze([]),
      malformedLine: null,
    });
  }
  const malformedLine = findMalformedAllowlistLine(content);
  const rules: NetworkAllowRule[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const parsed = parseAllowRuleLine(lines[i] ?? "");
    if (parsed === null) continue;
    rules.push(Object.freeze({ ...parsed, line: i + 1 }));
  }
  return Object.freeze({
    enabled,
    rules: Object.freeze(rules),
    malformedLine,
  });
}

function extractHostname(hostOrUrl: string): string | null {
  const trimmed = hostOrUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = trimmed.includes("://") ? new URL(trimmed) : new URL(`https://${trimmed}`);
    return parsed.hostname.toLowerCase().replace(/\.+$/, "") || null;
  } catch {
    return null;
  }
}

/** Evaluate a URL or hostname against an active `NetworkAllowlist`. */
export function evaluateHostAllowlist(
  hostOrUrl: string,
  allowlist: NetworkAllowlist | null | undefined,
): HostAllowEvaluation {
  const host = extractHostname(hostOrUrl) ?? "";
  if (!allowlist || !allowlist.enabled) {
    return Object.freeze({ allowed: true, host });
  }
  if (allowlist.malformedLine !== null) {
    return Object.freeze({
      allowed: false,
      host,
      reason: `Domain allowlist is malformed at line ${allowlist.malformedLine}; failing closed.`,
    });
  }
  if (!host) {
    return Object.freeze({
      allowed: false,
      host,
      reason: "Unable to parse target hostname for domain allowlist check.",
    });
  }
  for (const rule of allowlist.rules) {
    if (rule.wildcard) {
      if (host.endsWith(`.${rule.domain}`) && host.length > rule.domain.length + 1) {
        return Object.freeze({ allowed: true, host, matchedRule: rule });
      }
    } else if (host === rule.domain) {
      return Object.freeze({ allowed: true, host, matchedRule: rule });
    }
  }
  return Object.freeze({
    allowed: false,
    host,
    reason: `Host "${host}" is blocked by the active outbound domain allowlist.`,
  });
}
