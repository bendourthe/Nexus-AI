/**
 * v2.17.0 T046 (DF-8, DF-24, DF-47, WN-23, DF-236) -- the obligations Nexus
 * consumes from Nexus-Hub, checked against an actual released catalog.
 *
 * The builtin negative check always runs. The release checks run with
 * NEXUS_HUB_RELEASE_DIR pointing at an extracted Nexus-Hub release (for
 * example the v4.14.8 archive); they read the released bodies and invoke Hub
 * commands through the real headless-run dispatch.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildHeadlessRunEnrichment } from "../../desktop/sidecar/src/coding/headlessRunEnrichment.js";

const BUILTIN = path.resolve(__dirname, "../../modules/coding/skills/catalog");
const RELEASE = process.env["NEXUS_HUB_RELEASE_DIR"];
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "hub-consumed-"));
afterAll(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe("builtin catalog does not vendor Hub skills", () => {
  it.each(["agent-presets", "browser-testing-with-devtools", "morning-briefing", "hallmark-design", "html-output-conventions", "deep-research-compilation", "creative-generation"])(
    "%s is not duplicated in the bundled catalog",
    (name) => {
      const found = fs.existsSync(BUILTIN)
        ? fs.readdirSync(BUILTIN, { recursive: true, withFileTypes: true }).filter((e) => e.isDirectory() && e.name === name)
        : [];
      expect(found).toHaveLength(0);
    },
  );
});

describe.skipIf(!RELEASE)("released Nexus-Hub catalog", () => {
  const catalog = () => path.join(RELEASE!, "catalog");
  const skill = (rel: string) => fs.readFileSync(path.join(catalog(), "skills", rel, "SKILL.md"), "utf8");

  it("ships the skills Nexus relies on (DF-8, WN-23, DF-236)", () => {
    expect(skill("workflow/agent-presets")).toMatch(/morning-briefing/);
    expect(fs.existsSync(path.join(catalog(), "skills", "testing", "browser-testing-with-devtools", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(catalog(), "skills", "developer-experience", "hallmark-design", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(catalog(), "skills", "developer-experience", "html-output-conventions", "SKILL.md"))).toBe(true);
  });

  it("carries the four v1.19.1 skill edits in released bodies (DF-24)", () => {
    expect(skill("specialized-domains/deep-research-compilation")).toMatch(/fact-check/i);
    const creative = skill("developer-experience/creative-generation");
    expect(creative).toMatch(/persona card/i);
    expect(creative).toMatch(/Transcript-reasoning prompt patterns/);
    expect(creative).toMatch(/TTS|pacing/);
  });

  it("index and catalog agree (WN-23)", () => {
    const skills = fs.readdirSync(path.join(catalog(), "skills"), { recursive: true }).filter((p) => String(p).endsWith("SKILL.md"));
    const index = JSON.parse(fs.readFileSync(path.join(RELEASE!, "data", "skills.json"), "utf8")) as unknown[] | { skills: unknown[] };
    const count = Array.isArray(index) ? index.length : index.skills.length;
    expect(count).toBe(skills.length);
  });

  it("invokes released Hub commands through the real headless dispatch (DF-47, DF-8)", async () => {
    const review = await buildHeadlessRunEnrichment({ workspacePath: workspace, message: "/review security", catalogDir: catalog() });
    expect(review.skillId).toBe("nexus-hub/review");
    expect(review.skillBody).toMatch(/security audit/i);
    const handoff = await buildHeadlessRunEnrichment({ workspacePath: workspace, message: "/handoff now", catalogDir: catalog() });
    expect(handoff.skillId).toBe("nexus-hub/handoff");
  });
});
