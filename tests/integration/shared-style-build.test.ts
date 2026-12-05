import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import postcss from "postcss";
import { SHARED_UTILITIES } from "../../src/panels/webview/sharedUtilities.generated.js";
import { getChatWebviewHtml } from "../../src/panels/webview/scaffold.js";

const root = path.resolve(__dirname, "../..");
const scratch = mkdtempSync(path.join(tmpdir(), "nexus-shared-styles-"));
const run = (args: string[], cwd = root) => spawnSync(process.execPath, args, {
  cwd, encoding: "utf8", windowsHide: true, timeout: 30_000,
});

afterAll(() => {
  if (path.dirname(scratch) !== path.resolve(tmpdir()) || !path.basename(scratch).startsWith("nexus-shared-styles-")) throw new Error("Unexpected test directory");
  rmSync(scratch, { recursive: true, force: true });
});

describe("shared Tailwind production build", () => {
  it("recompiles actual sources to the committed extension stylesheet", () => {
    const result = run(["scripts/build-shared-styles.mjs", "--check"]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("emits the real desktop and webview consumers without an unresolved directive", () => {
    const css = postcss.parse(SHARED_UTILITIES);
    const rules = new Map<string, string>();
    css.walkRules((rule) => { rules.set(rule.selector, rule.toString()); });
    expect(rules.get(".text-fg-muted")).toContain("color:var(--fg-muted)");
    expect(rules.get(".min-w-\\[0px\\]")).toContain("min-width:0");
    expect(SHARED_UTILITIES).not.toMatch(/@(theme|source|reference|import)\b/);
    expect(readFileSync(path.join(root, "desktop/src/pages/Styleguide.tsx"), "utf8")).toContain('className="text-fg-muted"');
  });

  it("projects every canonical variable but no desktop reset or second palette", () => {
    const tokens = postcss.parse(readFileSync(path.join(root, "desktop/src/styles/tokens.css"), "utf8"));
    const expected = new Map<string, string>();
    tokens.walkRules(":root", (rule) => { rule.walkDecls(/^--/, (d) => { expected.set(d.prop, d.value.replaceAll("\r\n", "\n").trim()); }); });
    const actual = new Map<string, string>();
    const compiled = postcss.parse(SHARED_UTILITIES);
    compiled.walkRules(":root", (rule) => { rule.walkDecls((d) => { actual.set(d.prop, d.value.trim()); }); });
    expect(actual).toEqual(expected);
    const selectors: string[] = [];
    compiled.walkRules((rule) => { selectors.push(rule.selector); });
    expect(selectors).not.toContain("html");
    expect(selectors).not.toContain("body");
    expect(SHARED_UTILITIES).not.toContain("color-scheme");
    expect(SHARED_UTILITIES).not.toContain("box-sizing");
    expect(SHARED_UTILITIES).not.toMatch(/--color-(red|blue|slate)-/);
  });

  it("loads the generated CSS through the real nonce-protected scaffold", () => {
    const html = getChatWebviewHtml("utility-proof", "vscode-resource:", "gemma4:e4b");
    expect(html).toContain(`<style nonce="utility-proof">${SHARED_UTILITIES}`);
    expect(html).toContain('id="session-title" class="min-w-[0px]"');
    expect(html).toContain("connect-src 'none'");
    expect(html).not.toContain('<link rel="stylesheet"');
  });

  it("reports unavailable dependencies before creating an output", () => {
    const dir = path.join(scratch, "missing-dependency");
    mkdirSync(path.join(dir, "scripts"), { recursive: true });
    copyFileSync(path.join(root, "scripts/build-shared-styles.mjs"), path.join(dir, "scripts/build-shared-styles.mjs"));
    const result = run(["scripts/build-shared-styles.mjs"], dir);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/Cannot find package '(postcss|@tailwindcss\/postcss)'/);
    expect(existsSync(path.join(dir, "src/panels/webview/sharedUtilities.generated.ts"))).toBe(false);
  });

  it("fails a missing canonical input with its path instead of emitting fallback CSS", () => {
    const dir = path.join(scratch, "missing-input");
    mkdirSync(path.join(dir, "scripts"), { recursive: true });
    copyFileSync(path.join(root, "scripts/build-shared-styles.mjs"), path.join(dir, "scripts/build-shared-styles.mjs"));
    symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"), "junction");
    const result = run(["scripts/build-shared-styles.mjs"], dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Shared style build failed:");
    expect(result.stderr).toContain("tokens.css");
    expect(existsSync(path.join(dir, "src/panels/webview/sharedUtilities.generated.ts"))).toBe(false);
  });

  it("reports malformed canonical CSS before creating output", () => {
    const dir = path.join(scratch, "malformed-input");
    for (const relative of ["scripts", "desktop/src/styles"]) mkdirSync(path.join(dir, relative), { recursive: true });
    copyFileSync(path.join(root, "scripts/build-shared-styles.mjs"), path.join(dir, "scripts/build-shared-styles.mjs"));
    symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"), "junction");
    writeFileSync(path.join(dir, "desktop/src/styles/tokens.css"), ":root {");
    const result = run(["scripts/build-shared-styles.mjs"], dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Unclosed block");
    expect(existsSync(path.join(dir, "src/panels/webview/sharedUtilities.generated.ts"))).toBe(false);
  });

  it("rejects an unknown argument without overwriting the real generated output", () => {
    const output = path.join(root, "src/panels/webview/sharedUtilities.generated.ts");
    const before = readFileSync(output);
    const result = run(["scripts/build-shared-styles.mjs", "--unexpected"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Usage:");
    expect(readFileSync(output)).toEqual(before);
  });

  it("refuses stale generated bytes without overwriting them", () => {
    const dir = path.join(scratch, "stale-output");
    for (const relative of ["scripts", "desktop/src/styles", "src/panels/webview"]) mkdirSync(path.join(dir, relative), { recursive: true });
    for (const relative of ["scripts/build-shared-styles.mjs", "desktop/src/styles/tokens.css", "desktop/src/styles/tailwind.css"]) copyFileSync(path.join(root, relative), path.join(dir, relative));
    symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"), "junction");
    const output = path.join(dir, "src/panels/webview/sharedUtilities.generated.ts");
    copyFileSync(path.join(root, "desktop/src/styles/tokens.css"), output);
    const before = readFileSync(output);
    const result = run(["scripts/build-shared-styles.mjs", "--check"], dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Shared utilities are stale");
    expect(readFileSync(output)).toEqual(before);
  });
});
