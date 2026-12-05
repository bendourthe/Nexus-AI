// @vitest-environment node
import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const desktop = fileURLToPath(new URL("..", import.meta.url));

describe("desktop Tailwind build", () => {
  it("emits canonical utilities through the actual Vite configuration", async () => {
    const scratch = mkdtempSync(path.join(tmpdir(), "nexus-vite-styles-"));
    try {
      const entry = path.join(scratch, "entry.ts");
      const source = (relative: string) => JSON.stringify(path.resolve(desktop, relative).replaceAll("\\", "/"));
      writeFileSync(entry, `import ${source("src/styles/globals.css")};import {StyleguidePage} from ${source("src/pages/Styleguide.tsx")};globalThis.__styleguide = StyleguidePage;`);
      const result = await build({
        root: desktop,
        configFile: path.join(desktop, "vite.config.ts"),
        logLevel: "error",
        build: { write: false, rollupOptions: { input: entry } },
      });
      const outputs = Array.isArray(result) ? result : [result];
      const css = outputs.flatMap(output => "output" in output ? output.output : [])
        .filter(output => output.type === "asset" && output.fileName.endsWith(".css"))
        .map(output => output.type === "asset" ? String(output.source) : "").join("\n");
      expect(css).toContain(".text-fg-muted{color:var(--fg-muted)}");
      expect(css).toContain("min-width:0");
      expect(css).toContain("--motion-duration-fast:.15s");
      expect(css).not.toMatch(/@(theme|source|reference)\b/);
    } finally {
      if (path.dirname(scratch) !== path.resolve(tmpdir()) || !path.basename(scratch).startsWith("nexus-vite-styles-")) throw new Error("Unexpected build test directory");
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});
