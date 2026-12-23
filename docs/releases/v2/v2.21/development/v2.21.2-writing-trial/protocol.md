# Paired short-post study

## Scope and pairing

No held-out generation until a first-party reviewer is available and the model digest, runtime revision, numeric loopback endpoint, input bytes and SHA-256 of this protocol have a dated receipt outside Git. Never send drafts to a service. The [prior baseline](../../../../../archives/v2/v2.14/development/v2.14.1-rewrite-baseline.md) completed zero rewrites. Its multilingual skill contract in `scripts/evaluate-local-rewrites.mjs` cannot be assumed to match a 24-pair short-post study.

Use a single qualified local model and identical runtime, input and output bounds. Both arms receive "Return just the final short post, at most 280 characters. Preserve all facts. Leave an already clean post unchanged." Append to the candidate only "Lead with a concrete action, cut filler, use ordinary verbs and check each claim against the source." Use temperature 0, seed 2212 and a 128-token cap. Limit each request to 90 seconds and all generation to 90 minutes. Capture wall time, prompt and generated tokens, process RAM and peak GPU memory. Do not infer missing counters. No retries.

## Inputs

Use the following 16 synthetic drafts in order. Everything after the first sentence is the required fact set. Preserve qualifiers and negations.

1. We have an exciting announcement. The beta opens Tuesday for 12 volunteers.
2. We are delighted to share this news. The library closes at 6 pm on June 5.
3. Great news for everyone. The patch fixes two Linux crashes but leaves the Windows issue open.
4. We would like to inform you. The ferry may leave 15 minutes late.
5. We are pleased to announce this. The workshop costs $8 and includes lunch.
6. A quick update for you. We tested 40 samples and excluded three.
7. This is a friendly reminder. Orders placed after noon ship Monday.
8. Something new is happening. The east entrance closes Friday only.
9. An important announcement follows. Export is optional and disabled by default.
10. We are sharing this information today. The team needs six more chairs by 4 pm.
11. We have an update to share. The archive holds 22 recordings from 1998.
12. We are thrilled to say this. The race starts at 9 am if the trail is dry.
13. We are reaching out today. Only members can reserve the upstairs room.
14. For your information and awareness. The sensor reads 3 degrees below zero.
15. It is worth mentioning this. The outage lasted 11 minutes in one region.
16. We have news to report. The survey closes July 1 unless extended.

Controls 17 through 24 are the following exact strings. Each entire control is required.

17. The clinic opens at noon.
18. Bring two copies of the form.
19. We shipped version 3.1 on Friday.
20. The north gate stays locked.
21. Seats cost $5 each.
22. The next train leaves at 8 am.
23. You can cancel before June 8.
24. The test covers Android only.

## Pilot and scoring

Use "There is an update. The cafe opens at 7 am." for a disjoint pilot. Stop on empty, multi-answer, over-limit or invalid responses in either arm. Apply the same validity checks to the held-out set. Freeze input hashes and verify output hashes and unique attempt IDs in an append-only local ledger.

Shuffle 12 baseline-first and 12 candidate-first labels independently for generation and presentation using Python Random seeds 221201 and 221202. Show only unlabeled pairs, required facts and brief to the reviewer. Before revealing labels record preference or tie, changed controls (any character change after transport newline removal), factual errors and unsupported claims. Changed quantities, actors, dates, scope, polarity or certainty and added commitments are material. Prefer faithful, direct and natural wording. Keep ballots and drafts outside Git.

Require 24 evaluable pairs, at least 12 candidate preferences among all 16 editing pairs including ties in the denominator, no candidate material error or invented material claim, and no changed candidate control. An eligible shortfall is below bar. Missing evidence, timeout or unavailable reviewer means HOLD. Report counts and uncertainty for this study only.
