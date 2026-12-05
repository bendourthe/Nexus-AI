import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const projects: string[] = [];
afterEach(async () => {
  for (const project of projects.splice(0)) {
    expect(path.dirname(path.resolve(project))).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(project).startsWith("nexus-skill-resolve-")).toBe(true);
    await fs.rm(project, { recursive: true, force: true });
  }
});
async function project() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-skill-resolve-"));
  projects.push(root);
  return root;
}
async function skill(root: string, name: string) {
  const file = path.join(root, name, "SKILL.md");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "---" + String.fromCharCode(10) + "name: sample" + String.fromCharCode(10) + "---" + String.fromCharCode(10) + "Original upstream procedure.");
  return file;
}
function run(args: string[]) {
  return spawnSync(process.execPath, [path.resolve("bin/resolve-skill.mjs"), ...args], { encoding: "utf8", windowsHide: true, timeout: 10000 });
}

describe("read-only installed skill resolver CLI (T015)", () => {
  it("resolves flat and category layouts in roots containing spaces without writing them", async () => {
    const root = path.join(await project(), "installed skills");
    const flat = await skill(root, "plan-review");
    const nested = await skill(path.join(root, "workflow"), "known-gaps-tracker");
    const before = await fs.readFile(nested);
    const result = run(["--root", root, "--json", "plan-review", "known-gaps-tracker"]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).results.map((r: { path: string }) => r.path)).toEqual([flat, nested]);
    expect(await fs.readFile(nested)).toEqual(before);
    expect((await fs.readdir(root)).sort()).toEqual(["plan-review", "workflow"]);
  });

  it("prefers the current exact path and ordered roots over old category or user copies", async () => {
    const root = await project();
    const current = await skill(root, "review");
    await skill(path.join(root, "older"), "review");
    const fallback = path.join(root, "fallback");
    await skill(fallback, "review");
    const result = run(["--root", root, "--root", fallback, "--json", "review"]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).results[0].path).toBe(current);
  });

  it("reports all missing delegates and never substitutes the host installation for explicit roots", async () => {
    const root = await project();
    const result = run(["--root", root, "--required", "--json"]);
    expect(result.status).toBe(1);
    const results = JSON.parse(result.stdout).results as { name: string; status: string }[];
    expect(results.length).toBeGreaterThanOrEqual(19);
    expect(results.every(r => r.status === "unavailable")).toBe(true);
    expect(results.map(r => r.name)).toEqual(expect.arrayContaining(["project-refactor", "review", "functional-verification"]));
  });

  it("reports category ambiguity rather than picking one upstream procedure", async () => {
    const root = await project();
    await skill(path.join(root, "first"), "review");
    await skill(path.join(root, "second"), "review");
    const result = run(["--root", root, "--json", "review"]);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).results[0]).toMatchObject({ status: "ambiguous", candidates: expect.any(Array) });
  });

  it("reports an empty higher-priority procedure instead of silently falling back", async () => {
    const root = await project();
    const file = await skill(root, "review");
    await fs.writeFile(file, "");
    const fallback = path.join(root, "fallback");
    await skill(fallback, "review");
    const result = run(["--root", root, "--root", fallback, "--json", "review"]);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).results[0]).toMatchObject({ status: "unavailable", path: file });
  });

  it.each([{ args: ["../review"] }, { args: ["--unknown"] }, { args: [] }, { args: ["--root"] }])("rejects malformed CLI input $args", ({ args }) => {
    const result = run(args);
    expect(result.status).toBe(2);
    expect(result.stderr.length).toBeGreaterThan(0);
  });

  it("provides self-contained read-only help", () => {
    const result = run(["--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("never copy, install or execute");
    expect(result.stdout).toContain("Exit: 0");
  });
});
