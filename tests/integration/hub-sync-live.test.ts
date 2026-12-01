/**
 * v2.17.0 T040 -- opt-in live Nexus-Hub sync qualification (DF-107, MT-48).
 *
 * Runs only with NEXUS_HUB_LIVE=1. Uses the real public upstream
 * (bendourthe/Nexus-Hub) over git and over the HTTPS release archive, into a
 * temporary catalog root. Records source, versions, timing, scan and diff, and
 * proves a failed fetch and a concurrent call cannot replace the catalog.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { NexusHubSyncer, defaultDependencies } from "../../core/skills/NexusHubSyncer.js";
import { readHubVersionManifest } from "../../core/storage/hubVersionManifest.js";
import { buildHeadlessRunEnrichment } from "../../desktop/sidecar/src/coding/headlessRunEnrichment.js";

const LIVE = process.env["NEXUS_HUB_LIVE"] === "1";
/** Optional folder that keeps the timing observations after the temp roots are removed. */
const OUT = process.env["NEXUS_HUB_LIVE_OUT"];
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

function catalogRoot(): string {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "nexus-hub-live-"));
  roots.push(base);
  return path.join(base, ".nexus-ai", "catalog");
}

function commandBodies(root: string): Map<string, string> {
  const dir = path.join(root, "commands");
  const out = new Map<string, string>();
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".md"))) out.set(f, fs.readFileSync(path.join(dir, f), "utf8"));
  return out;
}

export const observations: Record<string, unknown> = {};

describe.skipIf(!LIVE)("live Nexus-Hub sync", () => {
  it("git: pinned clone, then an update to a newer tag, with real scan, diff and apply", async () => {
    const root = catalogRoot();
    const syncer = new NexusHubSyncer({ catalogRoot: root });
    const first = await syncer.sync({ tag: "v4.14.7", apply: true });
    expect(first.source).toBe("git");
    expect(first.applied).toBe(true);
    expect(first.previousVersion).toBeNull();
    expect(first.manifest.skills.length).toBeGreaterThan(50);
    expect(readHubVersionManifest(root)?.version).toBe("4.14.7");
    const before = commandBodies(root);

    const second = await syncer.sync({ tag: "v4.14.8", apply: true });
    expect(second.source).toBe("git");
    expect(second.previousVersion).toBe("4.14.7");
    expect(readHubVersionManifest(root)?.version).toBe("4.14.8");
    const after = commandBodies(root);
    const changed = [...after.keys()].filter((k) => before.has(k) && before.get(k) !== after.get(k));
    Object.assign(observations, {
      git: {
        firstMs: first.elapsedMs, secondMs: second.elapsedMs,
        firstSkills: first.manifest.skills.length, secondSkills: second.manifest.skills.length,
        diff: { added: second.diff.added.length, modified: second.diff.modified.length, removed: second.diff.removed.length },
        scan: second.scan.decision, quarantined: second.quarantined.length,
        manifestVerification: second.manifestVerification,
        changedCommands: changed,
      },
    });
    const third = await syncer.sync({ tag: "v4.14.8", apply: true });
    expect(third.source).toBe("installed");
    expect(third.alreadyUpToDate).toBe(true);
    fs.writeFileSync(path.join(OUT ?? path.dirname(root), "observations-git.json"), JSON.stringify(observations, null, 2));
  }, 600_000);

  it("tarball: with git treated as absent, the real HTTPS release archive is used and named", async () => {
    const root = catalogRoot();
    const syncer = new NexusHubSyncer({ catalogRoot: root, deps: { ...defaultDependencies(), hasGit: async () => false } });
    const result = await syncer.sync({ tag: "v4.14.8", apply: true });
    expect(result.source).toBe("tarball");
    expect(result.applied).toBe(true);
    expect(readHubVersionManifest(root)?.version).toBe("4.14.8");
    expect(result.manifest.skills.length).toBeGreaterThan(50);
    fs.writeFileSync(path.join(OUT ?? path.dirname(root), "observations-tarball.json"), JSON.stringify({ ms: result.elapsedMs, skills: result.manifest.skills.length, scan: result.scan.decision }, null, 2));
  }, 600_000);

  it("after an update, a headless /handoff run carries the new command body", async () => {
    // v4.14.0 -> v4.14.8 changes catalog/commands/handoff.md (GitHub compare).
    const root = catalogRoot();
    const workspace = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "nexus-hub-ws-"));
    roots.push(workspace);
    const syncer = new NexusHubSyncer({ catalogRoot: root });
    const enrich = () => buildHeadlessRunEnrichment({ workspacePath: workspace, message: "/handoff now", catalogDir: root });

    await syncer.sync({ tag: "v4.14.0", apply: true });
    const before = await enrich();
    expect(before.skillId).toBe("nexus-hub/handoff");
    const oldFile = fs.readFileSync(path.join(root, "commands", "handoff.md"), "utf8");

    const update = await syncer.sync({ tag: "v4.14.8", apply: true });
    expect(update.previousVersion).toBe("4.14.0");
    const after = await enrich();
    const newFile = fs.readFileSync(path.join(root, "commands", "handoff.md"), "utf8");
    expect(newFile).not.toBe(oldFile);
    expect(after.skillId).toBe("nexus-hub/handoff");
    expect(after.skillBody).not.toBe(before.skillBody);
    expect(newFile).toContain(after.skillBody!);
    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    fs.writeFileSync(
      path.join(OUT ?? path.dirname(root), "observations-body.json"),
      JSON.stringify({ command: "handoff", fromTag: "v4.14.0", toTag: "v4.14.8", updateMs: update.elapsedMs, beforeBodySha256: sha(before.skillBody!), afterBodySha256: sha(after.skillBody!), afterFileSha256: sha(newFile) }, null, 2),
    );
  }, 600_000);

  it("a failed fetch and a concurrent call never replace the installed catalog", async () => {
    const root = catalogRoot();
    const syncer = new NexusHubSyncer({ catalogRoot: root });
    await syncer.sync({ tag: "v4.14.8", apply: true });
    const skillsBefore = fs.readdirSync(path.join(root, "skills")).length;

    await expect(syncer.sync({ tag: "v0.0.0-does-not-exist", apply: true })).rejects.toThrow(
      /Hub git fetch of v0\.0\.0-does-not-exist failed; the installed catalog is unchanged/,
    );
    expect(readHubVersionManifest(root)?.version).toBe("4.14.8");
    expect(fs.readdirSync(path.join(root, "skills")).length).toBe(skillsBefore);
    expect(fs.existsSync(path.join(path.dirname(root), ".tmp-catalog-v0.0.0-does-not-exist"))).toBe(false);

    const a = syncer.sync({ tag: "v4.14.7", apply: true });
    const b = syncer.sync({ tag: "v4.14.7", apply: true });
    const [ra, rb] = await Promise.all([a, b]);
    expect(rb).toBe(ra);
    expect(readHubVersionManifest(root)?.version).toBe("4.14.7");
  }, 600_000);
});
