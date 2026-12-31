# Known Gaps - v2.19

**Project**: Nexus AI Studio
**Status**: in-progress
**Last updated**: 2026-12-20
**Open items**: 3

The [prior register](../v2.18/known-gaps.md) retains the earlier items, including QG-21. This register records only new work from the [coordinator review](development/v2.19.0-coordinator-deltas.md).

## v2.19.0

### Summary

| Category | Open | Resolved |
|---|---|---|
| Not implemented (NI) | 0 | 0 |
| Deferred (DF) | 1 | 0 |
| Bugs / regressions (BG) | 0 | 0 |
| Warnings (WN) | 0 | 0 |
| Missing tests / coverage gaps (MT) | 2 | 0 |
| Quality-gate gaps (QG) | 0 | 0 |

### Open Items

#### Deferred

##### DF-219001 - Desktop web access

- **Source phase**: Phase 2
- **Plan reference**: `docs/releases/v2/v2.19/plans/v2.19.0-adoption-local-agent-firecrawl-emeans-inkling.md`
- **Reason**: The November 24 decision limits page fetching to the extension. The desktop coding session has no fetch_page tool.
- **Suggested next step**: The coding maintainer should reuse the shared extractor, screen every headless inbound origin with a heuristic fallback, require desktop confirmation at the DANGEROUS tier, default the tool to off and bound calls per session.

#### Missing tests / coverage gaps

##### MT-219001 - M5 usage review

- **Source phase**: Phase 1
- **Plan reference**: `docs/releases/v2/v2.19/plans/v2.19.0-adoption-local-agent-firecrawl-emeans-inkling.md`
- **Reason**: Synthetic checks cannot demonstrate use of Restart fresh and fetch_page during real work.
- **Suggested next step**: At v2.21 the maintainer should check for a lessons file from a stuck session and counts of fetched output read in real work. If unused, remove the restart action and halt event. Retain the extractor only if the tool is used.

##### MT-219002 - Final installed restart and extraction checks

- **Source phase**: Phase 5
- **Plan reference**: `docs/releases/v2/v2.19/plans/v2.19.0-adoption-local-agent-firecrawl-emeans-inkling.md`
- **Reason**: The [local verification](development/v2.19.0-last-phase-evidence.md) exercises the draft. The final installed extension and desktop package still need verification.
- **Suggested next step**: Before promotion the release coordinator should check restart in both channels, the non-Git case, restored activity warnings and bounded code extraction in the installed extension.

### Resolved

None recorded.
