/**
 * v2.17.0 T045 (DF-195, DF-218) -- a real sync-apply (NexusHubSyncer's
 * folder swap) reaches a running process: the real SkillsReloader, watching
 * the ACTIVE pointer with real fs.watch, reloads the real ScopedSkillCatalog,
 * and the next selection carries the changed body. Measures the time from
 * the end of apply to the reload.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NexusHubSyncer, resetHubSyncFlightForTests, type SyncDependencies } from "../../../core/skills/NexusHubSyncer.js";
import { ScopedSkillCatalog } from "../../../core/skills/ScopedSkillCatalog.js";
import { SkillsReloader } from "../../../core/skills/SkillsReloader.js";

const dirs: string[] = [];
const stops: (() => void)[] = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
  resetHubSyncFlightForTests();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function copyDir(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

function upstream(body: string): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hub-up-")));
  dirs.push(root);
  const dir = path.join(root, "catalog", "skills", "dev", "frontend");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: frontend\ndescription: x\npathScope.include: [src/ui/**]\n---\n${body}\n`);
  return root;
}

function deps(fixture: () => string): SyncDependencies {
  const copy = async (_tag: string, dest: string) => copyDir(fixture(), dest);
  return { resolveLatestTag: async () => "v1.0.0", sparseClone: copy, tarballFetch: copy, hasGit: async () => true };
}

describe("ACTIVE pointer reload after a real sync-apply", () => {
  it("a running catalog serves the changed body after the folder swap", async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hub-home-")));
    dirs.push(home);
    const catalogRoot = path.join(home, ".nexus-ai", "catalog");
    let current = upstream("BODY VERSION ONE");
    const syncer = new NexusHubSyncer({ catalogRoot, deps: deps(() => current), upstream: "test/Fixture" });
    await syncer.sync({ tag: "v1.0.0", apply: true });

    const catalog = new ScopedSkillCatalog([{ source: "nexus-hub", dir: path.join(catalogRoot, "skills") }]);
    expect(catalog.select("src/ui/a.tsx").text).toContain("BODY VERSION ONE");
    const reloads: number[] = [];
    const reloader = new SkillsReloader({ catalogRoot, catalog, onReload: () => reloads.push(Date.now()) });
    reloader.start();
    stops.push(() => reloader.stop());
    await new Promise((r) => setTimeout(r, 300));

    current = upstream("BODY VERSION TWO");
    await syncer.sync({ tag: "v1.0.1", apply: true });
    const appliedAt = Date.now();
    for (let i = 0; i < 50 && !catalog.select("src/ui/a.tsx").text.includes("VERSION TWO"); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(catalog.select("src/ui/a.tsx").text).toContain("BODY VERSION TWO");
    expect(reloads.length).toBeGreaterThan(0);
    const latency = reloads[0]! - appliedAt;
    expect(latency).toBeLessThan(1_000);

    // A second sync keeps working: the pointer watch was re-armed on the new file.
    current = upstream("BODY VERSION THREE");
    await syncer.sync({ tag: "v1.0.2", apply: true });
    for (let i = 0; i < 50 && !catalog.select("src/ui/a.tsx").text.includes("VERSION THREE"); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(catalog.select("src/ui/a.tsx").text).toContain("BODY VERSION THREE");
    const out = process.env["NEXUS_T045_OUT"];
    if (out) fs.writeFileSync(path.join(out, "observations-reload.json"), JSON.stringify({ reloadLatencyMs: latency, reloads: reloads.length }, null, 2));
  }, 30_000);

  it("a missing catalog falls back to watching the parent and picks up the first sync", async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hub-home-")));
    dirs.push(home);
    fs.mkdirSync(path.join(home, ".nexus-ai"));
    const catalogRoot = path.join(home, ".nexus-ai", "catalog");
    const catalog = new ScopedSkillCatalog([{ source: "nexus-hub", dir: path.join(catalogRoot, "skills") }]);
    expect(catalog.list()).toHaveLength(0);
    const reloader = new SkillsReloader({ catalogRoot, catalog });
    reloader.start();
    stops.push(() => reloader.stop());
    const current = upstream("FIRST INSTALL BODY");
    await new NexusHubSyncer({ catalogRoot, deps: deps(() => current), upstream: "test/Fixture" }).sync({ tag: "v1.0.0", apply: true });
    for (let i = 0; i < 50 && catalog.list().length === 0; i += 1) await new Promise((r) => setTimeout(r, 50));
    expect(catalog.select("src/ui/a.tsx").text).toContain("FIRST INSTALL BODY");
  }, 30_000);
});
