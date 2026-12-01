# Nexus domain glossary

Ubiquitous language only. Architecture lives in `AGENTS.md` and `ARCHITECTURE.md`.

## Document outline

**Definition**: A tree of the headings of one parsed document, with a page range and character range per node, built locally from `parse_document` output and valid only for the content hash it was built from.

**Avoid**: table of contents index, page index, vector index, document map

**Relationships**: Narrower than a parsed document. Not the same as memory retrieval (`HybridRetriever` searches memory rows, an outline navigates one document). Not the same as the code graph (`codegraph_*` indexes symbols).

## Section

**Definition**: The text between one outline node's start and end offsets, read through `document_read_section` with its page range.

**Avoid**: chunk, passage, snippet

**Relationships**: A leaf or branch of a document outline. Not the same as a memory chunk, which has no stored position in the source document.


## Rewrite adaptation

**Definition**: An explicitly frozen text-only instruction set derived from installed editing guidance for one local model request.

**Avoid**: full skill execution, model fine-tune

**Relationships**: Uses editing guidance and produces a candidate rewrite; narrower than the complete installed skill workflow.

## Literal obligation

**Definition**: A fixture-declared exact text and occurrence requirement checked against the decoded rewrite.

**Avoid**: fact guarantee, semantic proof

**Relationships**: A deterministic preservation check, separate from semantic and readability review.

## Carry-forward register

**Definition**: The ledger `docs/v2/v2.12/known-gaps.md` that collected open items from archived minors at the v2.11 and v2.13 closes, one row per item with a link to its archived record.

**Avoid**: master gap list, backlog, index

**Relationships**: A known-gaps ledger. Not complete: it carries 23 of the 205 archived open items by id (measured 2026-10-19). Not the same as the active minor's ledger.

## Archived-only item

**Definition**: An open item in an archived known-gaps ledger that no active ledger or the carry-forward register carries.

**Avoid**: orphan gap, lost gap, dead gap

**Relationships**: The opposite of a superseded entry. Triaged in batches by follow-up plans after v2.15.0.

## Superseded entry

**Definition**: An archived ledger entry whose owed work is carried by a register or active-ledger entry, marked `CLOSED` with a pointer to that entry.

**Avoid**: duplicate, merged gap, migrated duplicate

**Relationships**: Closed for the checker; the work itself stays owed through the entry it points to. Not the same as a migrated entry, which carries a verified "Migrated from" line.

## Legacy cutoff

**Definition**: The oldest minor whose known-gaps ledger the completion checker evaluates; ledgers older than it (v0.7 and v1.0 to v1.3) are historical and do not gate a minor run.

**Avoid**: archive exclusion, ignore list

**Relationships**: A Nexus-Hub checker setting requested in the v2.15.0 handoff. Never used to hide an item a parseable ledger still owes.

## Side-by-side runtime

**Definition**: A second, version-pinned Ollama started from an official release archive on its own loopback port with its own model directory, used for one bounded evaluation and then stopped and deleted, while the host's default Ollama on port 11434 is neither upgraded nor touched.

**Avoid**: Ollama upgrade, second install, sandbox Ollama, test server

**Relationships**: Introduced by the v2.17.0 November model wave plan to unblock DF-129. Not the same as the user's runtime, which only the owner upgrades. Not the same as the OS process sandbox in `modules/coding/sandbox/`.

## Measured gates

**Definition**: The evaluation gates the frozen v2.13 embedding evaluator actually computes from a run (quality, latency, rejection), as opposed to the admission gates it hard-codes to HOLD.

**Avoid**: evaluator PASS, overall disposition, admission result

**Relationships**: Narrower than the evaluator's overall disposition, which can only be FAIL or HOLD. Admission gates (tiers, coexistence, offline, terms, context) are tracked as DF-130. A measured-gates win yields a migration proposal, never an admission.

## Restart fresh

**Definition**: A user-confirmed action that ends a stuck coding session and opens a new one whose first user-role message is a reviewed lessons block, without reverting any files.

**Avoid**: rollback, revert, reset session, retry

**Relationships**: Triggered by a loop-guard halt or by the user. Not the same as clearing a chat (no lessons carry forward) or a git checkpoint restore (no files change).

## Lessons block

**Definition**: A labeled user-role message, at most 400 words, drafted from user turns, assistant turns and tool names and outcomes of one session, screened by the inbound classifier and confirmed by the user before it seeds the next session.

**Avoid**: memory, system note, handoff prompt, reflection

**Relationships**: Narrower than the session transcript; never contains raw tool output or an earlier lessons block. Not the same as the reflection artifact, which is a human-review draft that seeds nothing.

## Query prompt

**Definition**: A fixed instruction string an embedding model's publisher documents for the search-query side, prepended to query text before embedding while stored passages stay raw, so no reindex is needed.

**Avoid**: passage prompt, document prefix, system prompt, instruction tuning

**Relationships**: Narrower than an embedding prompt. Not the same as a passage prompt, which changes every stored vector and therefore requires a reindex migration.

## Headroom gate

**Definition**: A precondition on a measurement that stops it as "Not measurable" when the baseline already scores so close to the ceiling that the preregistered minimum gain cannot be reached on the fixture.

**Avoid**: ceiling check, sanity gate, power check

**Relationships**: Runs before measured gates. A headroom stop records Not measurable, which is not the same as a Loss.

## Launch milestone

**Definition**: A named point in a channel's startup (for example `sidecar.ready` or `ui.input_ready`), recorded once as microseconds from that channel's stated clock origin and written only when `NEXUS_LAUNCH_MARKS=1`.

**Avoid**: startup event, boot step, launch metric, trace span

**Relationships**: narrower than a trace event; not written to `TraceStore`; the launch bench reads milestones, a startup budget sets ceilings on them.

## Territory-restricted license

**Definition**: A model license that grants no rights in named countries or regions, as `tencent-hunyuan-community` does for the European Union, the United Kingdom, and South Korea; acceptable only for opt-in entries with a `licenseNote` naming every excluded territory.

**Avoid**: geo-blocked license, regional license, export-restricted license

**Relationships**: a license posture beside permissive, custom-unrestricted, use-restricted, and commercially capped; not the same as a use restriction, which limits what a user may do rather than where.
