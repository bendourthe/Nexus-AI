# Attempt 1: Void

**Started**: 2026-11-27T00:21:58Z. **Stopped**: 2026-11-27T01:07Z by the operator; the Windows runner loop survived the stop and began candidate run 3, which was terminated at about 01:10Z.

**Why void**: Every editing tool call was refused with "Tool ... requires approval, but this host cannot prompt." Since v2.17.0 Phase 1 (commit 0ae0908d) a headless host with no approval callback refuses CONFIRM-tier tools, and `nexus golden run --mode live` supplied none. Agents could read but not edit, so both arms scored near zero (candidate 0 and 0, holder 2, against about 20 in v2.14). The results measure the broken harness, not the models.

**Not used**: No number from this attempt enters the judgement. The frozen gate would have returned a meaningless PASS (0 is within 2 of 2).

**Fix**: v2.17.0 T099 added an explicit per-run workspace approver (`modules/coding/runtime/workspaceApproval.ts`, `HeadlessAgentDriver` option `workspaceApproval`), owner-approved on 2026-11-27. After the fix two failing tasks passed live on the holder.

**Files**: the metrics, results and log of runs candidate 1-2 and holder 1-2 (holder 2 was interrupted).
