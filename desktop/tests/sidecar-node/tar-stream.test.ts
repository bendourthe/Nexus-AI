// @vitest-environment node
/**
 * v2.17.0 T090 (DF-89): the transfer archive reader streams, caps and
 * validates. Hostile archives are refused quickly, without buffering the
 * expanded archive and without blocking the event loop.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createWriteStream } from "node:fs";
import { createGzip, gzipSync } from "node:zlib";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DEFAULT_TAR_CAPS, TarGzWriter, parseTarOctal, readTarGz, tarHeader, type TarCaps } from "../../sidecar/src/data/tarStream.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), "nexus-tar-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const SMALL: TarCaps = { ...DEFAULT_TAR_CAPS, maxExpandedBytes: 8 * 1024 * 1024, maxEntryBytes: 4 * 1024 * 1024, maxEntries: 50, ratioFloorBytes: 1024 * 1024, maxExpansionRatio: 200 };

function reseal(header: Buffer): Buffer {
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return header;
}

function entry(name: string, content: Buffer, mutate?: (header: Buffer) => void): Buffer {
  const header = tarHeader(name, content.length);
  if (mutate) { mutate(header); reseal(header); }
  const pad = Buffer.alloc((512 - (content.length % 512)) % 512);
  return Buffer.concat([header, content, pad]);
}

function archive(parts: Buffer[], end = true): string {
  const file = path.join(dir, `a-${Math.random().toString(36).slice(2)}.tar.gz`);
  writeFileSync(file, gzipSync(Buffer.concat([...parts, ...(end ? [Buffer.alloc(1024)] : [])])));
  return file;
}

async function names(file: string, caps: TarCaps = SMALL): Promise<string[]> {
  const out: string[] = [];
  await readTarGz(file, (h) => { out.push(h.name); return { write: () => {}, end: () => {} }; }, { caps });
  return out;
}

describe("readTarGz", () => {
  it("round-trips what the writer streamed, including a long name in the ustar prefix", async () => {
    const file = path.join(dir, "w.tar.gz");
    const writer = new TarGzWriter(file);
    const long = `generations/images/${"session-".repeat(12)}/frame.png`;
    const a = await writer.addBuffer("chats/explorer.db", Buffer.from("db"));
    const b = await writer.addBuffer(long, Buffer.alloc(1300, 7));
    await writer.finish();
    const seen: Array<{ name: string; bytes: number }> = [];
    await readTarGz(file, (h) => {
      let bytes = 0;
      return { write: (c) => { bytes += c.length; }, end: () => { seen.push({ name: h.name, bytes }); } };
    });
    expect(seen).toEqual([{ name: a.name, bytes: 2 }, { name: b.name, bytes: 1300 }]);
  });

  it.each([
    ["a negative octal size", (h: Buffer) => h.write("-1000\0\0\0\0\0\0\0", 124, "ascii"), /octal/],
    ["a base-256 size", (h: Buffer) => { h[124] = 0x80; }, /binary encoding/],
    ["a symbolic link", (h: Buffer) => h.write("2", 156, "ascii"), /not a regular file/],
    ["a hard link", (h: Buffer) => h.write("1", 156, "ascii"), /not a regular file/],
    ["a PAX header", (h: Buffer) => h.write("x", 156, "ascii"), /not a regular file/],
    ["a GNU long name", (h: Buffer) => h.write("L", 156, "ascii"), /not a regular file/],
    ["a sparse file", (h: Buffer) => h.write("S", 156, "ascii"), /not a regular file/],
    ["a non-ustar header", (h: Buffer) => h.write("gnu  ", 257, "ascii"), /ustar/],
  ])("refuses %s", async (_label, mutate, message) => {
    await expect(names(archive([entry("chats/a.db", Buffer.from("x"), mutate)]))).rejects.toThrow(message);
  });

  it("refuses a header whose checksum does not match", async () => {
    const bad = entry("chats/a.db", Buffer.from("x"));
    bad[10] = 0x41;
    await expect(names(archive([bad]))).rejects.toMatchObject({ code: "bad-checksum" });
  });

  it.each(["../escape", "/abs/x", "chats/../../x", "chats\\x", "C:x", "chats//x", "chats/./x"])("refuses the unsafe name %j", async (name) => {
    const header = tarHeader("chats/placeholder", 1);
    header.fill(0, 0, 100);
    header.write(name, 0, "utf8");
    reseal(header);
    await expect(names(archive([Buffer.concat([header, Buffer.from("x"), Buffer.alloc(511)])]))).rejects.toMatchObject({ code: "path-escape" });
  });

  // v2.17.0 T127 (adversarial D4): names Windows maps to a device or silently
  // renames, and `.git` (which export never writes), are refused.
  it.each(["chats/NUL", "chats/con.txt", "chats/COM1", "chats/lpt9.log", "chats/a.", "chats/b ", "harness/x/.git/config", ".git/hooks/pre-commit"])(
    "refuses the platform-unsafe name %j",
    async (name) => {
      const header = tarHeader("chats/placeholder", 1);
      header.fill(0, 0, 100);
      header.write(name, 0, "utf8");
      reseal(header);
      await expect(names(archive([Buffer.concat([header, Buffer.from("x"), Buffer.alloc(511)])]))).rejects.toMatchObject({ code: "path-escape" });
    },
  );

  it("refuses entries whose names differ only in case, which would overwrite each other on disk", async () => {
    await expect(names(archive([entry("chats/Readme", Buffer.from("1")), entry("chats/readme", Buffer.from("2"))]))).rejects.toMatchObject({ code: "duplicate-entry" });
  });

  it("still accepts ordinary names that only resemble reserved ones", async () => {
    await expect(names(archive([entry("chats/console.txt", Buffer.from("1")), entry("chats/null-check", Buffer.from("2")), entry("chats/.gitignore", Buffer.from("3"))]))).resolves.toBeDefined();
  });

  it("refuses duplicate entries, non-zero padding, trailing data and a missing end marker", async () => {
    await expect(names(archive([entry("chats/a", Buffer.from("1")), entry("chats/a", Buffer.from("2"))]))).rejects.toMatchObject({ code: "duplicate-entry" });
    const padded = entry("chats/a", Buffer.from("1"));
    padded[600] = 9;
    await expect(names(archive([padded]))).rejects.toMatchObject({ code: "bad-padding" });
    await expect(names(archive([entry("chats/a", Buffer.from("1")), Buffer.alloc(1024), Buffer.from("junk".padEnd(512, "!"))], false))).rejects.toMatchObject({ code: "trailing-data" });
    await expect(names(archive([entry("chats/a", Buffer.from("1"))], false))).rejects.toMatchObject({ code: "truncated" });
  });

  it("refuses a truncated compressed stream", async () => {
    const file = archive([entry("chats/a", Buffer.alloc(4000, 3))]);
    const whole = (await import("node:fs")).readFileSync(file);
    writeFileSync(file, whole.subarray(0, whole.length - 30));
    await expect(names(file)).rejects.toThrow();
  });

  it("caps the entry count and one entry's size", async () => {
    const many = Array.from({ length: 51 }, (_, i) => entry(`chats/${i}`, Buffer.from("x")));
    await expect(names(archive(many))).rejects.toMatchObject({ code: "too-many-entries" });
    const big = tarHeader("chats/big", 1);
    big.write("00040000000\0", 124, "ascii"); // 8 MiB declared
    reseal(big);
    await expect(names(archive([big]))).rejects.toMatchObject({ code: "too-large" });
  });

  it("stops a decompression bomb early, stays responsive, and honors abort", async () => {
    // 256 MiB of zeros inside one entry compresses to a few hundred KB.
    const bomb = path.join(dir, "bomb.tar.gz");
    const size = 256 * 1024 * 1024;
    const header = tarHeader("chats/zeros", Math.min(size, DEFAULT_TAR_CAPS.maxEntryBytes));
    async function* zeros(): AsyncGenerator<Buffer> {
      yield header;
      const block = Buffer.alloc(1024 * 1024);
      for (let i = 0; i < size / block.length; i += 1) yield block;
      yield Buffer.alloc(1024);
    }
    await pipeline(Readable.from(zeros()), createGzip(), createWriteStream(bomb));
    let worstGap = 0;
    let last = Date.now();
    const timer = setInterval(() => { const now = Date.now(); worstGap = Math.max(worstGap, now - last); last = now; }, 10);
    const started = Date.now();
    try {
      await expect(names(bomb, { ...DEFAULT_TAR_CAPS, maxExpandedBytes: 32 * 1024 * 1024 })).rejects.toMatchObject({ code: "too-large" });
      await expect(names(bomb, { ...DEFAULT_TAR_CAPS, ratioFloorBytes: 16 * 1024 * 1024, maxExpansionRatio: 100 })).rejects.toThrow(/compression ratio/);
      const controller = new AbortController();
      const reading = readTarGz(bomb, () => ({ write: () => {}, end: () => {} }), { signal: controller.signal });
      setTimeout(() => controller.abort(), 30);
      await expect(reading).rejects.toMatchObject({ code: "cancelled" });
    } finally {
      clearInterval(timer);
    }
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(worstGap).toBeLessThan(500);
  }, 60_000);
});

describe("parseTarOctal", () => {
  it.each([
    ["00000000012\0", 10],
    ["         12\0", 10],
    ["12 \0\0\0\0\0\0\0\0\0", 10],
  ])("reads %j", (text, value) => {
    const b = Buffer.alloc(12);
    b.write(text, 0, "latin1");
    expect(parseTarOctal(b, 0, 12, "size")).toBe(value);
  });

  it.each(["-1000\0", "0x10\0", "12a\0", "1 2\0", "\0\0\0\0", "8\0"])("refuses %j", (text) => {
    const b = Buffer.alloc(12);
    b.write(text, 0, "latin1");
    expect(() => parseTarOctal(b, 0, 12, "size")).toThrow();
  });
});
