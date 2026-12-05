/**
 * v2.17.0 T041 (DF-237) -- the pre-commit dependency boundary check rejects a
 * staged core/ -> modules/ import and allows a clean tree, using the real
 * dependency-cruiser config against a temporary fixture tree.
 */

import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const HOOK = path.resolve(__dirname, "../../../scripts/hooks/check-staged-deps.mjs");

function fixture(coreSource: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "staged-deps-"));
  fs.mkdirSync(path.join(root, "core"), { recursive: true });
  fs.mkdirSync(path.join(root, "modules", "coding"), { recursive: true });
  fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler" } }));
  fs.writeFileSync(path.join(root, "modules", "coding", "thing.ts"), "export const thing = 1;\n");
  fs.writeFileSync(path.join(root, "core", "shared.ts"), coreSource);
  return root;
}

function run(root: string, files: string[]) {
  return spawnSync(process.execPath, [HOOK, ...files], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, NEXUS_DEPS_ROOT: root },
    timeout: 120_000,
  });
}

describe("check-staged-deps", () => {
  it("rejects a staged core file that imports a module", () => {
    const root = fixture('import { thing } from "../modules/coding/thing";\nexport const shared = thing;\n');
    try {
      const res = run(root, ["core/shared.ts"]);
      expect(res.status).toBe(1);
      expect(res.stdout + res.stderr).toContain("no-core-from-modules");
      expect(res.stderr).toContain("BLOCKED: dependency boundary violation");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("allows a clean core file", () => {
    const root = fixture("export const shared = 2;\n");
    try {
      expect(run(root, ["core/shared.ts"]).status).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("skips the check when no staged code file changed", () => {
    const root = fixture('import { thing } from "../modules/coding/thing";\nexport const shared = thing;\n');
    try {
      expect(run(root, ["docs/notes.md", "README.md"]).status).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
