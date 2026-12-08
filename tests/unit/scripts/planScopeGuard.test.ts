import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// v2.4.10 Phase 1 (T007), amended in Phase 5.5. The scope guard is the mechanical check
// every phase from 2 onward inherits in place of a prose promise, so the test suite has
// to actually run it; a guard wired only to an npm script nobody invokes is
// documentation, not a gate.
// @ts-expect-error -- plain .mjs helper, no type declarations by design.
import { runScopeGuard, loadContractScope, scopePathProblems } from "../../../scripts/check-plan-scope-guard.mjs";

interface ScopeGuardResult {
  ok: boolean;
  base: { ref: string; sha: string } | null;
  problems: string[];
}

// The guard compares this branch against its integration branch, so it needs a base ref
// to exist. `actions/checkout` defaults to a shallow clone (depth 1) and this repo's
// workflows do not override `fetch-depth`, so on CI neither `develop` nor
// `origin/develop` is present. The guard is fail-closed BY DESIGN and returns
// ok: false there, which is correct for the CLI a developer runs locally but would red
// the build for a purely environmental reason.
//
// So the two properties are asserted separately rather than collapsed into one:
//   1. Fail-closed holds everywhere. An unresolvable base must never yield ok: true.
//      Environment-independent, so it runs on CI and locally alike.
//   2. No guarded path was touched. Only meaningful where a base ref resolved.
//
// This is deliberately NOT "pass if anything happens": when a base resolves, a real
// violation still fails the suite, and when it does not, the reason is asserted to be
// the missing base ref and nothing else.
const contractPath = "docs/releases/v2/v2.17/development/v2.17.0-task-contract.json";
// Pin the first parent of the v2.17 integration merge. The guard resolves
// its merge base with HEAD, so the source branch still uses the point where
// it diverged, while release descendants exclude pre-existing develop changes.
const result = runScopeGuard({ contractPath, baseRef: "6877f7ffdf4382686cc2c43b3180556808537865" }) as ScopeGuardResult;
const baseResolved = result.base !== null;

// QG-22: the v2.17 integration closed at the develop commit merged into main as v2.17.0
// (`v2.17.0^2`, Merge PR #186). A branch that descends from it is later work that the
// v2.17 contract never claimed, so measuring it against that contract reports every
// post-release path as out of scope. The branch-scope assertion therefore applies only
// while HEAD is still inside the v2.17 integration. The contract-integrity and
// fail-closed tests below keep running everywhere. On a shallow clone the commit is
// absent, `--is-ancestor` fails, and the existing fail-closed path covers that case.
const V217_INTEGRATION_CLOSE = "c79f046b125dcb1f8dfb395825f5b9fe02ce2a77";
function isPastV217Integration(): boolean {
  const run = (args: string[]) => spawnSync("git", args, { windowsHide: true, encoding: "utf8" });
  const head = run(["rev-parse", "HEAD"]).stdout.trim();
  return head !== V217_INTEGRATION_CLOSE && run(["merge-base", "--is-ancestor", V217_INTEGRATION_CLOSE, "HEAD"]).status === 0;
}
const pastV217Integration = baseResolved && isPastV217Integration();

describe("declared plan scope guard", () => {
  it.each(["..", ".", "../outside.json", "nested\\outside.json", String.fromCharCode(0)])("rejects an unsafe contract reference %j before reading it", (reference) => {
    const dir = mkdtempSync(join(tmpdir(), "scope-reference-control-"));
    try {
      const control = JSON.parse(readFileSync(contractPath, "utf8"));
      control.mutableProgressFile = reference;
      const file = join(dir, "control.json");
      writeFileSync(file, JSON.stringify(control));
      expect(() => loadContractScope(file)).toThrow("invalid contract reference");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("rejects altered contract and annex bytes without approval claims", () => {
    const dir = mkdtempSync(join(tmpdir(), "scope-binding-control-"));
    try {
      const annex = Buffer.from("{}"), file = join(dir, "control.json");
      const control = { schemaVersion: 2, immutableContract: true, criteriaAnnexPathBase: "contract-directory", criteriaAnnexFile: "annex.json", mutableProgressFile: "progress.json", criteriaAnnexSha256: createHash("sha256").update(annex).digest("hex"), writeClaims: ["core/"] };
      const bytes = JSON.stringify(control);
      writeFileSync(file, bytes);
      writeFileSync(join(dir, "annex.json"), annex);
      writeFileSync(join(dir, "progress.json"), JSON.stringify({ taskContractSha256: "altered-control" }));
      expect(() => loadContractScope(file)).toThrow("task contract hash differs");
      writeFileSync(join(dir, "progress.json"), JSON.stringify({ taskContractSha256: createHash("sha256").update(bytes).digest("hex") }));
      expect(loadContractScope(file).claims).toEqual(["core/"]);
      writeFileSync(join(dir, "annex.json"), "changed-control");
      expect(() => loadContractScope(file)).toThrow("criteria annex hash differs");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  // v2.17.0 T130 (QG-23, owner decision 2026-11-30): an owner-approved amendment adds write
  // claims without changing the frozen contract bytes. It is bound by hash from the progress
  // record and names the exact contract hash it amends.
  it("adds hash-bound amendment claims and rejects a tampered or mismatched amendment", () => {
    const dir = mkdtempSync(join(tmpdir(), "scope-amendment-control-"));
    try {
      const annex = Buffer.from("{}"), file = join(dir, "control.json");
      const control = { schemaVersion: 2, immutableContract: true, criteriaAnnexPathBase: "contract-directory", criteriaAnnexFile: "annex.json", mutableProgressFile: "progress.json", criteriaAnnexSha256: createHash("sha256").update(annex).digest("hex"), writeClaims: ["core/"] };
      const bytes = JSON.stringify(control), contractSha = createHash("sha256").update(bytes).digest("hex");
      writeFileSync(file, bytes);
      writeFileSync(join(dir, "annex.json"), annex);
      const amendment = JSON.stringify({ schemaVersion: 1, contractSha256: contractSha, addedWriteClaims: ["docs/adr/", "SECURITY.md"] });
      const amendmentSha = createHash("sha256").update(amendment).digest("hex");
      writeFileSync(join(dir, "amendment.json"), amendment);
      const progress = (sha: string) => JSON.stringify({ taskContractSha256: contractSha, taskContractAmendments: [{ file: "amendment.json", sha256: sha }] });
      writeFileSync(join(dir, "progress.json"), progress(amendmentSha));
      expect(loadContractScope(file).claims).toEqual(["core/", "docs/adr/", "SECURITY.md"]);
      writeFileSync(join(dir, "progress.json"), progress("0".repeat(64)));
      expect(() => loadContractScope(file)).toThrow("amendment hash differs");
      const other = JSON.stringify({ schemaVersion: 1, contractSha256: "f".repeat(64), addedWriteClaims: ["x/"] });
      writeFileSync(join(dir, "amendment.json"), other);
      writeFileSync(join(dir, "progress.json"), progress(createHash("sha256").update(other).digest("hex")));
      expect(() => loadContractScope(file)).toThrow("amendment names a different contract");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("fails closed for an explicit missing base even when other local bases exist", () => {
    expect(runScopeGuard({ contractPath, baseRef: "refs/heads/missing-scope-control" }).ok).toBe(false);
  });
  it("retains historical comparator protection in the default v2.4.10 mode", () => {
    expect(scopePathProblems(new Set(["core/registry/modelDisplayPolicy.ts"]))).toEqual([
      expect.stringContaining("v2.4.10 plan changes the tier INPUT"),
    ]);
  });

  it("checks current paths against the actual frozen contract without permitting undeclared paths", () => {
    const scope = loadContractScope(contractPath);
    expect(scope.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(scopePathProblems(new Set(["core/registry/modelDisplayPolicy.ts"]), scope)).toEqual([]);
    expect(scopePathProblems(new Set(["undeclared-control-file.txt"]), scope)).toEqual([
      expect.stringContaining("absent from the frozen task contract"),
    ]);
  });

  it("is fail-closed: an unresolvable base ref never reports success", () => {
    if (baseResolved) {
      expect(result.base?.sha).toMatch(/^[0-9a-f]{40}$/);
    } else {
      expect(result.ok).toBe(false);
      expect(result.problems.join(" ")).toContain("FAIL-CLOSED");
    }
  });

  it.skipIf(pastV217Integration)("touches no out-of-scope path on this branch", () => {
    if (!baseResolved) {
      // Shallow checkout: there is nothing to diff against. Recorded rather than
      // silently passing, so a reader knows which of the two branches ran.
      expect(result.problems.every((p) => p.includes("FAIL-CLOSED"))).toBe(true);
      return;
    }
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
  });
});
