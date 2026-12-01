/**
 * v2.17.0 T047 (DF-80, DF-81, DF-191) -- bundled Hub snapshot integrity.
 *
 * Crafted archives prove the extractor's refusals and long-name support; the
 * live block (NEXUS_HUB_SNAPSHOT=<archive> + NEXUS_HUB_SNAPSHOT_SHA + NEXUS_HUB_SNAPSHOT_SRC)
 * round-trips a snapshot produced by the real Python builder from a real
 * Nexus-Hub release catalog, then invokes a command from it with no network.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { extractHubSnapshot, extractTarGz, isRealSha256 } from "../sidecar/src/cli/hubCatalogCli";
import { buildHeadlessRunEnrichment } from "../sidecar/src/coding/headlessRunEnrichment";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
  dirs.push(d);
  return d;
};

/** Build one tar header (ustar) with a correct checksum. */
function header(name: string, size: number, type: string, linkname = "", prefix = ""): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100, 8, "ascii");
  h.write("0000000\0", 108, 8, "ascii");
  h.write("0000000\0", 116, 8, "ascii");
  h.write(size.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  h.write("00000000000\0", 136, 12, "ascii");
  h.write(type, 156, 1, "ascii");
  h.write(linkname, 157, 100, "utf8");
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  h.write(prefix, 345, 155, "utf8");
  h.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return h;
}
const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512, 0)]);
const entry = (name: string, body: string, type = "0", link = "") => {
  const data = Buffer.from(body, "utf8");
  return Buffer.concat([header(name, type === "0" || type === "x" || type === "L" ? data.length : 0, type, link), type === "0" || type === "x" || type === "L" ? pad(data) : Buffer.alloc(0)]);
};
const paxRecord = (key: string, value: string) => {
  const base = ` ${key}=${value}\n`;
  let len = base.length + 1;
  while (String(len).length + base.length !== len) len = String(len).length + base.length;
  return `${len}${base}`;
};
function archive(parts: Buffer[], end = true): string {
  const dir = tmp("tar-");
  const file = path.join(dir, "a.tar.gz");
  fs.writeFileSync(file, gzipSync(Buffer.concat([...parts, ...(end ? [Buffer.alloc(1024, 0)] : [])])));
  return file;
}

describe("extractTarGz", () => {
  it("extracts files and directories", async () => {
    const out = tmp("ex-");
    await extractTarGz(archive([entry("skills/", "", "5"), entry("skills/a/SKILL.md", "hello")]), out);
    expect(fs.readFileSync(path.join(out, "skills", "a", "SKILL.md"), "utf8")).toBe("hello");
  });

  it("keeps a GNU long name and a PAX path intact (no 100-byte truncation)", async () => {
    const out = tmp("ex-");
    const longA = `skills/${"a".repeat(80)}/${"b".repeat(60)}/SKILL.md`;
    const longB = `commands/${"c".repeat(120)}.md`;
    await extractTarGz(
      archive([
        entry("././@LongLink", `${longA}\0`, "L"),
        entry(longA.slice(0, 99), "gnu body"),
        entry("PaxHeaders/x", paxRecord("path", longB), "x"),
        entry(longB.slice(0, 99), "pax body"),
      ]),
      out,
    );
    expect(fs.readFileSync(path.join(out, ...longA.split("/")), "utf8")).toBe("gnu body");
    expect(fs.readFileSync(path.join(out, ...longB.split("/")), "utf8")).toBe("pax body");
  });

  it.each([
    ["symlink", entry("skills/evil", "", "2", "/etc/passwd"), /symlink/],
    ["hardlink", entry("skills/evil", "", "1", "skills/a"), /hardlink/],
    ["sparse", entry("skills/sparse", "", "S"), /unsupported snapshot entry type 'S'/],
    ["fifo", entry("skills/pipe", "", "6"), /unsupported snapshot entry type '6'/],
    ["tar-slip", entry("../escape.md", "x"), /escapes the destination/],
    ["absolute path", entry("/abs/escape.md", "x"), /absolute path/],
  ])("refuses a %s entry", async (_label, part, message) => {
    const out = tmp("ex-");
    await expect(extractTarGz(archive([part]), out)).rejects.toThrow(message);
    expect(fs.existsSync(path.join(path.dirname(out), "escape.md"))).toBe(false);
  });

  it("refuses a corrupted header and a truncated archive", async () => {
    const bad = entry("skills/a.md", "x");
    bad[0] = bad[0]! ^ 0xff;
    await expect(extractTarGz(archive([bad]), tmp("ex-"))).rejects.toThrow(/checksum mismatch/);
    await expect(extractTarGz(archive([entry("skills/a.md", "x")], false), tmp("ex-"))).rejects.toThrow(/truncated/);
  });
});

describe("extractHubSnapshot", () => {
  const good = () => archive([entry("skills/", "", "5"), entry("skills/a/SKILL.md", "new body"), entry("nexus-hub-version.json", '{"version":"9.9.9"}')]);
  const sha = (f: string) => createHash("sha256").update(fs.readFileSync(f)).digest("hex");

  it("refuses a missing or placeholder sha256", async () => {
    const home = tmp("home-");
    const a = good();
    expect(isRealSha256("0".repeat(64))).toBe(false);
    for (const digest of [null, "", "0".repeat(64)]) {
      const r = await extractHubSnapshot(a, digest, { catalogDir: path.join(home, "catalog"), emit: () => undefined });
      expect(r).toMatchObject({ ok: false, failureClass: "checksum" });
    }
    expect(fs.existsSync(path.join(home, "catalog"))).toBe(false);
  });

  it("an interrupted (truncated) snapshot leaves the previous catalog intact", async () => {
    const home = tmp("home-");
    const catalogDir = path.join(home, "catalog");
    fs.mkdirSync(path.join(catalogDir, "skills"), { recursive: true });
    fs.writeFileSync(path.join(catalogDir, "skills", "keep.md"), "previous");
    const broken = archive([entry("skills/a/SKILL.md", "new body")], false);
    const r = await extractHubSnapshot(broken, sha(broken), { catalogDir, emit: () => undefined });
    expect(r).toMatchObject({ ok: false });
    expect(fs.readFileSync(path.join(catalogDir, "skills", "keep.md"), "utf8")).toBe("previous");
  });

  it("installs a verified snapshot", async () => {
    const home = tmp("home-");
    const a = good();
    const r = await extractHubSnapshot(a, sha(a), { catalogDir: path.join(home, "catalog"), emit: () => undefined });
    expect(r).toMatchObject({ ok: true, tag: "9.9.9", source: "snapshot" });
  });
});

const SNAP = process.env["NEXUS_HUB_SNAPSHOT"];
describe.skipIf(!SNAP)("real snapshot round trip and offline invocation", () => {
  function tree(root: string): Map<string, string> {
    const out = new Map<string, string>();
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else out.set(path.relative(root, p).replace(/\\/g, "/"), createHash("sha256").update(fs.readFileSync(p)).digest("hex"));
      }
    };
    walk(root);
    return out;
  }

  it("every file of the generated snapshot round-trips byte-identical, and a command runs from it offline", async () => {
    const home = tmp("home-");
    const catalogDir = path.join(home, "catalog");
    const r = await extractHubSnapshot(SNAP!, process.env["NEXUS_HUB_SNAPSHOT_SHA"]!, { catalogDir, emit: () => undefined });
    expect(r).toMatchObject({ ok: true, source: "snapshot" });
    const src = tree(process.env["NEXUS_HUB_SNAPSHOT_SRC"]!);
    const got = tree(catalogDir);
    expect(got.size).toBe(src.size);
    const differ = [...src].filter(([k, v]) => got.get(k) !== v).map(([k]) => k);
    expect(differ).toEqual([]);
    const longest = [...src.keys()].reduce((a, b) => (b.length > a.length ? b : a), "");
    expect(longest.length).toBeGreaterThan(100);

    const ws = tmp("ws-");
    const handoff = await buildHeadlessRunEnrichment({ workspacePath: ws, message: "/handoff now", catalogDir });
    expect(handoff.skillId).toBe("nexus-hub/handoff");
    const out = process.env["NEXUS_HUB_SNAPSHOT_OUT"];
    if (out) fs.writeFileSync(path.join(out, "observations-snapshot.json"), JSON.stringify({ files: src.size, longestPathBytes: longest.length, tag: r.kind === "done" ? r.tag : null }, null, 2));
  }, 120_000);
});
