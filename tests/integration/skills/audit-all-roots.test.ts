/**
 * v2.17.0 T050 (DF-261, DF-262) -- `nexus skills audit` spans every loaded
 * root (builtin, user, Nexus-Hub) with namespaced identity, and reports the
 * similarity pass cost against its reopen gate. Runs the real CLI with the
 * real bundled catalog; the Hub root is the extracted release named by
 * NEXUS_HUB_RELEASE_DIR when set, otherwise a small Hub fixture.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const REPO = path.resolve(__dirname, "../../..");
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-roots-")));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

function skill(dir: string, name: string, body: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill\n---\n${body}\n`);
}

function setup(): { env: NodeJS.ProcessEnv; sessions: string; hubSkills: number } {
  const nexusHome = path.join(base, "nexus");
  const aiHome = path.join(base, "nexus-ai");
  const userRoot = path.join(nexusHome, "skills", "user");
  skill(path.join(userRoot, "code-quality"), "code-quality", "My own code quality notes.");
  skill(path.join(userRoot, "my-only-skill"), "my-only-skill", "Only in the user root.");
  const catalog = path.join(aiHome, "catalog");
  const release = process.env["NEXUS_HUB_RELEASE_DIR"];
  if (release) {
    fs.cpSync(path.join(release, "catalog", "skills"), path.join(catalog, "skills"), { recursive: true });
  } else {
    skill(path.join(catalog, "skills", "code-review", "code-quality"), "code-quality", "Hub code quality.");
    skill(path.join(catalog, "skills", "workflow", "hub-only-skill"), "hub-only-skill", "Only in the Hub.");
  }
  fs.writeFileSync(path.join(catalog, "nexus-hub-version.json"), JSON.stringify({ version: "4.14.8" }));
  const sessions = path.join(base, "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  // Structured evidence for the Hub variant only.
  fs.writeFileSync(
    path.join(sessions, "s1.jsonl"),
    JSON.stringify({ kind: "lifecycle.skill.entry", skillId: "nexus-hub/code-quality", isoTime: new Date().toISOString() }) + "\n",
  );
  const hubSkills = fs.readdirSync(path.join(catalog, "skills"), { recursive: true }).filter((p) => String(p).endsWith("SKILL.md")).length;
  const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
  return { env: { ...process.env, NEXUS_HOME: nexusHome, NEXUS_AI_HOME: aiHome, [homeKey]: base }, sessions, hubSkills };
}

describe("nexus skills audit across all roots", () => {
  it("reports unused candidates per root with namespaced identity and measures similarity", () => {
    const { env, sessions, hubSkills } = setup();
    const res = spawnSync(process.execPath, [path.join(REPO, "bin", "nexus.mjs"), "skills", "audit", "--json", "--sessions-root", sessions], {
      cwd: REPO,
      env,
      encoding: "utf8",
      windowsHide: true,
      timeout: 120_000,
    });
    expect(res.status, res.stderr).toBe(0);
    const report = JSON.parse(res.stdout) as {
      unused: Array<{ id: string; source?: string }>;
      duplicates: { similarityCost: { skills: number; comparisons: number; ms: number; minhashReopen: { triggered: boolean; reason: string } } };
      roots: Array<{ source: string; skillCount: number }>;
    };
    const ids = new Set(report.unused.map((u) => u.id));
    // Same name in two roots stays two entries: only the Hub one has evidence.
    expect(ids.has("user/code-quality")).toBe(true);
    expect(ids.has("nexus-hub/code-quality")).toBe(false);
    // Candidates from every root, each tagged with its root.
    expect(report.unused.find((u) => u.id === "user/my-only-skill")?.source).toBe("user");
    expect(report.unused.some((u) => u.source === "builtin")).toBe(true);
    expect(report.unused.some((u) => u.source === "nexus-hub")).toBe(true);
    expect(new Set(report.roots.map((r) => r.source))).toEqual(new Set(["builtin", "user", "nexus-hub"]));
    // Similarity measured on its own, against the recorded gate.
    const cost = report.duplicates.similarityCost;
    expect(cost.skills).toBeGreaterThanOrEqual(hubSkills + 2);
    expect(cost.comparisons).toBe((cost.skills * (cost.skills - 1)) / 2);
    expect(cost.minhashReopen.reason.length).toBeGreaterThan(0);
    const out = process.env["NEXUS_AUDIT_OUT"];
    if (out) fs.writeFileSync(path.join(out, "observations-audit.json"), JSON.stringify({ cost, unused: report.unused.length, roots: report.roots }, null, 2));
  }, 180_000);

  it("--by-root nexus-hub (and the devai-hub alias) scopes the report to the Hub root", () => {
    const { env, sessions } = setup();
    for (const root of ["nexus-hub", "devai-hub"]) {
      const res = spawnSync(process.execPath, [path.join(REPO, "bin", "nexus.mjs"), "skills", "audit", "--json", "--by-root", root, "--sessions-root", sessions], {
        cwd: REPO, env, encoding: "utf8", windowsHide: true, timeout: 120_000,
      });
      expect(res.status, res.stderr).toBe(0);
      const report = JSON.parse(res.stdout) as { unused: Array<{ id: string; source?: string }>; filteredToRoot?: string };
      expect(report.filteredToRoot).toBe("nexus-hub");
      expect(report.unused.length).toBeGreaterThan(0);
      expect(report.unused.every((u) => u.source === "nexus-hub")).toBe(true);
    }
  }, 180_000);
});
