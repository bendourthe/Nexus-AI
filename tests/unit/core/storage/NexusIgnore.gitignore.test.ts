/**
 * v2.17.0 T042 (DF-250) -- the shared ignore engine follows `.gitignore`
 * semantics: negation, wildcards, anchoring, directory-only rules, parent
 * exclusion, source order, and the one shared loader.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isIgnoredDirectory,
  loadIgnoreSet,
  matchesIgnore,
  mergeIgnorePatterns,
  parseIgnoreFile,
} from "../../../../core/storage/NexusIgnore.js";

const ig = (body: string) => parseIgnoreFile(body);

describe("gitignore semantics", () => {
  it("negation re-includes a file an earlier rule excluded; last match wins", () => {
    const p = ig("*.log\n!keep.log\n");
    expect(matchesIgnore("a/run.log", p)).toBe(true);
    expect(matchesIgnore("a/keep.log", p)).toBe(false);
    expect(matchesIgnore("keep.log", ig("!keep.log\n*.log\n"))).toBe(true);
  });

  it("a file under an excluded directory cannot be re-included", () => {
    const p = ig("build/\n!build/keep.ts\n");
    expect(matchesIgnore("build/keep.ts", p)).toBe(true);
    expect(isIgnoredDirectory("build", p)).toBe(true);
  });

  it("star and question mark stay within one segment; double star spans segments", () => {
    expect(matchesIgnore("temp-1/x.ts", ig("temp*"))).toBe(true);
    expect(matchesIgnore("logs/a.txt", ig("logs/*.txt"))).toBe(true);
    expect(matchesIgnore("logs/deep/a.txt", ig("logs/*.txt"))).toBe(false);
    expect(matchesIgnore("logs/deep/a.txt", ig("logs/**/*.txt"))).toBe(true);
    expect(matchesIgnore("a/b/gen/c.ts", ig("**/gen/**"))).toBe(true);
    expect(matchesIgnore("file1.ts", ig("file?.ts"))).toBe(true);
    expect(matchesIgnore("file10.ts", ig("file?.ts"))).toBe(false);
    expect(matchesIgnore("data-b.json", ig("data-[ab].json"))).toBe(true);
    expect(matchesIgnore("data-c.json", ig("data-[!ab].json"))).toBe(true);
    expect(matchesIgnore("data-a.json", ig("data-[!ab].json"))).toBe(false);
  });

  it("a leading or inner slash anchors at the root and covers everything beneath", () => {
    expect(matchesIgnore("out/a.ts", ig("/out"))).toBe(true);
    expect(matchesIgnore("src/out/a.ts", ig("/out"))).toBe(false);
    expect(matchesIgnore("src/out/a.ts", ig("out"))).toBe(true);
    expect(matchesIgnore("docs/gen/a.md", ig("docs/gen"))).toBe(true);
    expect(matchesIgnore("x/docs/gen/a.md", ig("docs/gen"))).toBe(false);
  });

  it("a trailing slash matches directories only", () => {
    const p = ig("cache/\n");
    expect(matchesIgnore("cache/a.ts", p)).toBe(true);
    expect(matchesIgnore("cache", p)).toBe(false);
  });

  it("escapes and comments", () => {
    expect(matchesIgnore("#notes.md", ig("\\#notes.md"))).toBe(true);
    expect(matchesIgnore("!bang.md", ig("\\!bang.md"))).toBe(true);
    expect(matchesIgnore("a.ts", ig("# a.ts"))).toBe(false);
  });

  it("a later source can re-include what an earlier one excluded", () => {
    const merged = mergeIgnorePatterns(ig("*.gen.ts"), ig("!keep.gen.ts"));
    expect(matchesIgnore("src/x.gen.ts", merged)).toBe(true);
    expect(matchesIgnore("src/keep.gen.ts", merged)).toBe(false);
  });
});

describe("loadIgnoreSet", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
  });
  const root = () => {
    const r = fs.mkdtempSync(path.join(os.tmpdir(), "ignore-set-"));
    roots.push(r);
    return r;
  };

  it("combines defaults, .gitignore, .nexusignore and extras in that order", () => {
    const r = root();
    fs.writeFileSync(path.join(r, ".gitignore"), "*.gen.ts\n");
    fs.writeFileSync(path.join(r, ".nexusignore"), "!keep.gen.ts\nscratch/\n");
    const set = loadIgnoreSet(r, { defaults: ["node_modules"], extraExcludes: ["extra-root"] });
    expect(matchesIgnore("node_modules/x/index.js", set)).toBe(true);
    expect(matchesIgnore("src/a.gen.ts", set)).toBe(true);
    expect(matchesIgnore("src/keep.gen.ts", set)).toBe(false);
    expect(matchesIgnore("scratch/a.ts", set)).toBe(true);
    expect(matchesIgnore("extra-root/a.ts", set)).toBe(true);
    expect(matchesIgnore("src/a.ts", set)).toBe(false);
  });

  it("missing ignore files contribute nothing", () => {
    const set = loadIgnoreSet(root(), { defaults: [] });
    expect(matchesIgnore("src/a.ts", set)).toBe(false);
  });

  it("an unreadable ignore file fails with the file and root named", () => {
    const r = root();
    fs.mkdirSync(path.join(r, ".gitignore"));
    expect(() => loadIgnoreSet(r)).toThrow(/^\.gitignore at .+ cannot be read: /);
  });
});
