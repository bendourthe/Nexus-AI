import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});
import * as os from "node:os";
import * as path from "node:path";
import { installSkill, removeSkill, type Fetcher } from "../../../../core/skills/SkillInstaller.js";

const content = "---\nname: example\ndescription: Explain the supplied example.\n---\nSummarize the example in one sentence.\n";
const url = "https://raw.githubusercontent.com/owner/repo/main/SKILL.md";
const spec = { namespace: "user", name: "example" };
const roots: string[] = [];
function tmp(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-skill-boundary-"));
  roots.push(root);
  return root;
}
function injected(body = content): Fetcher {
  return { fetch: async () => body };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("skill install trust and atomicity", () => {
  it.each(["../../escape", "CON", "example.", "example/sub"])("rejects structured unsafe names %s before fetching or writing", async (name) => {
    const root = tmp();
    const fetcher = { fetch: vi.fn(async () => content) };
    const result = await installSkill({ ...spec, name }, { url, skillsRoot: root, fetcher });
    expect(result).toMatchObject({ ok: false, reason: "invalid-spec" });
    expect(fetcher.fetch).not.toHaveBeenCalled();
    expect(fs.readdirSync(root)).toEqual([]);
    expect(removeSkill({ ...spec, name }, { skillsRoot: root })).toMatchObject({ ok: false, reason: "invalid-spec" });
  });

  it.each(["https://raw.githubusercontent.com@evil.example/SKILL.md", "https://secret@raw.githubusercontent.com/SKILL.md", "https://raw.githubusercontent.com:8443/SKILL.md"])("refuses source authority %s", async (source) => {
    const root = tmp();
    const result = await installSkill(spec, { url: source, skillsRoot: root, fetcher: injected() });
    expect(result).toMatchObject({ ok: false, reason: "invalid-url" });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it.each(["", "# no frontmatter", "---\nname: example\n---\nbody", "---\nname: example\ndescription: explain\n---\n", "---\nname: code-quality\ndescription: explain\n---\nAlias body.\n"])("refuses unusable or aliased manifests before creating directories", async (body) => {
    const root = tmp();
    const result = await installSkill(spec, { url, skillsRoot: root, fetcher: injected(body) });
    expect(result).toMatchObject({ ok: false, reason: "invalid-manifest" });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it("refuses a bad pinned content hash with no mutation", async () => {
    const root = tmp();
    const result = await installSkill(spec, { url, skillsRoot: root, fetcher: injected(), expectedSha256: "0".repeat(64) });
    expect(result).toMatchObject({ ok: false, reason: "hash-mismatch" });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it("validates every redirect before contacting the next host", async () => {
    const root = tmp();
    const network = vi.fn(async (_url: string, _options?: RequestInit) => new Response(null, { status: 302, headers: { Location: "https://evil.example/SKILL.md" } }));
    vi.stubGlobal("fetch", network);
    const result = await installSkill(spec, { url, skillsRoot: root });
    expect(result).toMatchObject({ ok: false, reason: "fetch-failed" });
    expect(network).toHaveBeenCalledTimes(1);
    expect(network.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it("follows an allowed HTTPS redirect and scans its body", async () => {
    const root = tmp();
    const network = vi.fn().mockResolvedValueOnce(new Response(null, { status: 307, headers: { Location: "https://github.com/owner/SKILL.md" } })).mockResolvedValueOnce(new Response(content));
    vi.stubGlobal("fetch", network);
    const result = await installSkill(spec, { url, skillsRoot: root });
    expect(result.ok).toBe(true);
    expect(network.mock.calls.map((args) => args[0])).toEqual([url, "https://github.com/owner/SKILL.md"]);
    expect(fs.readFileSync(result.writtenTo!, "utf8")).toBe(content);
  });

  it("bounds redirect loops and excessive response bodies", async () => {
    const root = tmp();
    const network = vi.fn(async () => new Response(null, { status: 302, headers: { Location: url } }));
    vi.stubGlobal("fetch", network);
    expect((await installSkill(spec, { url, skillsRoot: root })).ok).toBe(false);
    expect(network.mock.calls.length).toBeLessThanOrEqual(6);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x".repeat(1024 * 1024 + 1))));
    expect((await installSkill(spec, { url, skillsRoot: root })).ok).toBe(false);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it("cancels an unresponsive fetcher while preserving the prior skill", async () => {
    const root = tmp();
    const dir = path.join(root, "user", "example");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), content);
    const controller = new AbortController();
    const pending = installSkill(spec, { url, skillsRoot: root, overwrite: true, signal: controller.signal, fetcher: { fetch: () => new Promise(() => {}) } });
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, reason: "fetch-failed" });
    expect(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8")).toBe(content);
    expect(fs.readdirSync(path.join(root, "user"))).toEqual(["example"]);
  });

  it("rejects linked destinations for install and remove and preserves the external bytes", async () => {
    const root = tmp();
    const outside = tmp();
    fs.writeFileSync(path.join(outside, "SKILL.md"), content);
    fs.mkdirSync(path.join(root, "user"));
    fs.symlinkSync(outside, path.join(root, "user", "example"), process.platform === "win32" ? "junction" : "dir");
    const result = await installSkill(spec, { url, skillsRoot: root, overwrite: true, fetcher: injected() });
    expect(result).toMatchObject({ ok: false, reason: "path-traversal" });
    expect(removeSkill(spec, { skillsRoot: root })).toMatchObject({ ok: false, reason: "outside-user-root" });
    expect(fs.readFileSync(path.join(outside, "SKILL.md"), "utf8")).toBe(content);
  });

  it("rechecks links introduced while a fetch is pending", async () => {
    const root = tmp();
    const outside = tmp();
    let finish!: (value: string) => void;
    const pending = installSkill(spec, { url, skillsRoot: root, fetcher: { fetch: () => new Promise<string>((resolve) => { finish = resolve; }) } });
    fs.mkdirSync(path.join(root, "user"));
    fs.symlinkSync(outside, path.join(root, "user", "example"), process.platform === "win32" ? "junction" : "dir");
    finish(content);
    expect(await pending).toMatchObject({ ok: false, reason: "path-traversal" });
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it("preserves a newer install completed during an older overwrite", async () => {
    const root = tmp();
    const dir = path.join(root, "user", "example");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), content);
    let finish!: (value: string) => void;
    const pending = installSkill(spec, { url, skillsRoot: root, overwrite: true, fetcher: { fetch: () => new Promise<string>((resolve) => { finish = resolve; }) } });
    const newer = content + "\nNewer revision.\n";
    expect((await installSkill(spec, { url, skillsRoot: root, overwrite: true, fetcher: injected(newer) })).ok).toBe(true);
    finish(content + "\nOlder revision.\n");
    expect(await pending).toMatchObject({ ok: false, reason: "conflict" });
    expect(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8")).toBe(newer);
  });

  it("preserves the previous skill if atomic replacement fails", async () => {
    const root = tmp();
    const dir = path.join(root, "user", "example");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), content);
    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("disk unavailable"); });
    const result = await installSkill(spec, { url, skillsRoot: root, overwrite: true, fetcher: injected(content + "\nNew revision.\n") });
    expect(result).toMatchObject({ ok: false, reason: "write-failed" });
    expect(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8")).toBe(content);
    expect(fs.readdirSync(dir)).toEqual(["SKILL.md"]);
    expect(fs.readdirSync(path.join(root, "user"))).toEqual(["example"]);
  });
});
