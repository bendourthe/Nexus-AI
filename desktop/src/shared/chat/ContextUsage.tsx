import type { ContextAccount } from "../../../../core/chat/contextAccounting";

/**
 * v2.17.0 T117 (owner request 2026-11-29): one plain line, shown only when
 * at least half the window is used (the same threshold as Compact thread).
 * It used to list raw accounting labels ("prompt: unknown unaccounted: 5363
 * total: 5363 remaining: 27405") whenever any count was unaccounted. The
 * breakdown stays available as the line's tooltip.
 */
export function ContextUsage({ account }: { readonly account: ContextAccount }): JSX.Element | null {
  if (!account.pressure || account.total === null) return null;
  const window = account.remaining === null ? null : account.total + account.remaining;
  const breakdown = [
    ...account.lines.map((line) => `${line.name}: ${line.tokens === "unknown" ? "unknown" : line.tokens.toLocaleString()}`),
    `not itemized: ${account.unaccounted.toLocaleString()}`,
    ...(account.cacheRead !== null ? [`cache read: ${account.cacheRead.toLocaleString()}`] : []),
    ...(account.cacheCreation !== null ? [`cache creation: ${account.cacheCreation.toLocaleString()}`] : []),
  ].join("\n");
  return (
    <span
      data-testid="context-pressure"
      title={breakdown}
      style={{ flexShrink: 0, whiteSpace: "nowrap", fontSize: "var(--text-xs)", color: "var(--fg-1)" }}
    >
      {window === null
        ? `${account.total.toLocaleString()} tokens used`
        : `${account.total.toLocaleString()} of ${window.toLocaleString()} tokens used`}
    </span>
  );
}
