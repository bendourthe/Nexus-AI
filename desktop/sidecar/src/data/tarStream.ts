// v2.17.0 T090 (DF-89) -- streaming tar.gz for data transfer.
//
// The writer streams each file into the archive and hashes exactly the bytes
// it wrote. The reader never buffers the decompressed archive: it parses one
// 512-byte header at a time from the gunzip stream and hands each entry's
// bytes to a sink, under explicit caps on compressed bytes, expanded bytes,
// the expansion ratio, one entry's size and the entry count, and it stops on
// an AbortSignal. Every header is validated before its content is accepted:
// strict octal numbers (no sign, no base-256, safe integers), the header
// checksum, the ustar magic, regular files only (links, devices, sparse files
// and PAX/GNU extension headers are refused), safe relative names, zero
// padding, two terminating zero blocks and no truncation.

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { Transform } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";

export class TarStreamError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "TarStreamError";
  }
}

export interface TarCaps {
  readonly maxCompressedBytes: number;
  readonly maxExpandedBytes: number;
  readonly maxEntryBytes: number;
  readonly maxEntries: number;
  /** Refuse when expanded/compressed exceeds this once past `ratioFloorBytes`. */
  readonly maxExpansionRatio: number;
  readonly ratioFloorBytes: number;
}

export const DEFAULT_TAR_CAPS: TarCaps = Object.freeze({
  maxCompressedBytes: 64 * 1024 ** 3,
  maxExpandedBytes: 128 * 1024 ** 3,
  maxEntryBytes: 8 * 1024 ** 3 - 1,
  maxEntries: 500_000,
  maxExpansionRatio: 2_000,
  ratioFloorBytes: 256 * 1024 ** 2,
});

const BLOCK = 512;
const NAME_MAX = 255;

// ---------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------

function splitName(name: string): { prefix: string; name: string } {
  const bytes = Buffer.byteLength(name, "utf8");
  if (bytes <= 100) return { prefix: "", name };
  if (bytes > NAME_MAX) throw new TarStreamError("entry-name-too-long", `archive entry name too long: ${name}`);
  for (let cut = name.lastIndexOf("/"); cut > 0; cut = name.lastIndexOf("/", cut - 1)) {
    const prefix = name.slice(0, cut), rest = name.slice(cut + 1);
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(rest, "utf8") <= 100 && rest) return { prefix, name: rest };
  }
  throw new TarStreamError("entry-name-too-long", `archive entry name cannot be stored: ${name}`);
}

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, "0")}\0`;
}

export function tarHeader(name: string, size: number): Buffer {
  if (!Number.isSafeInteger(size) || size < 0 || size > DEFAULT_TAR_CAPS.maxEntryBytes) {
    throw new TarStreamError("entry-too-large", `archive entry too large: ${name}`);
  }
  const parts = splitName(name);
  const header = Buffer.alloc(BLOCK);
  header.write(parts.name, 0, "utf8");
  header.write(octal(0o644, 8), 100, "ascii");
  header.write(octal(0, 8), 108, "ascii");
  header.write(octal(0, 8), 116, "ascii");
  header.write(octal(size, 12), 124, "ascii");
  header.write(octal(Math.floor(Date.now() / 1000), 12), 136, "ascii");
  header.fill(0x20, 148, 156);
  header.write("0", 156, "ascii");
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  header.write(parts.prefix, 345, "utf8");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return header;
}

export interface WrittenEntry {
  readonly name: string;
  readonly bytes: number;
  readonly sha256: string;
}

/** Streams entries into `<path>`; the caller renames it into place when `finish` resolves. */
export class TarGzWriter {
  private readonly gzip = createGzip();
  private readonly out: ReturnType<typeof createWriteStream>;
  private readonly closed: Promise<void>;
  private failure: Error | null = null;

  constructor(path: string) {
    this.out = createWriteStream(path);
    this.gzip.pipe(this.out);
    this.closed = new Promise((resolve, reject) => {
      const fail = (error: Error): void => { this.failure = error; reject(error); };
      this.gzip.on("error", fail);
      this.out.on("error", fail);
      this.out.on("close", () => resolve());
    });
    this.closed.catch(() => undefined);
  }

  private async write(chunk: Buffer): Promise<void> {
    if (this.failure) throw this.failure;
    if (!this.gzip.write(chunk)) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = (): void => { this.gzip.off("error", onError); resolve(); };
        const onError = (error: Error): void => { this.gzip.off("drain", onDrain); reject(error); };
        this.gzip.once("drain", onDrain);
        this.gzip.once("error", onError);
      });
    }
  }

  private async pad(size: number): Promise<void> {
    const pad = (BLOCK - (size % BLOCK)) % BLOCK;
    if (pad) await this.write(Buffer.alloc(pad));
  }

  async addBuffer(name: string, content: Buffer): Promise<WrittenEntry> {
    await this.write(tarHeader(name, content.length));
    if (content.length) await this.write(content);
    await this.pad(content.length);
    return { name, bytes: content.length, sha256: createHash("sha256").update(content).digest("hex") };
  }

  /** Stream a file whose size must not change while it is written. */
  async addFile(name: string, file: string, size: number, signal?: AbortSignal): Promise<WrittenEntry> {
    await this.write(tarHeader(name, size));
    const hash = createHash("sha256");
    let written = 0;
    for await (const chunk of createReadStream(file, { signal }) as AsyncIterable<Buffer>) {
      written += chunk.length;
      if (written > size) throw new TarStreamError("file-changed", `file changed while it was exported: ${name}`);
      hash.update(chunk);
      await this.write(chunk);
    }
    if (written !== size) throw new TarStreamError("file-changed", `file changed while it was exported: ${name}`);
    await this.pad(size);
    return { name, bytes: size, sha256: hash.digest("hex") };
  }

  async finish(): Promise<void> {
    await this.write(Buffer.alloc(BLOCK * 2));
    this.gzip.end();
    await this.closed;
  }

  abort(): void {
    this.gzip.destroy();
    this.out.destroy();
  }
}

// ---------------------------------------------------------------------------
// Reader
// ---------------------------------------------------------------------------

export interface TarEntryHeader {
  readonly name: string;
  readonly size: number;
}

export interface TarEntrySink {
  write(chunk: Buffer): Promise<void> | void;
  end(): Promise<void> | void;
}

export interface TarReadSummary {
  readonly entries: number;
  readonly compressedBytes: number;
  readonly expandedBytes: number;
}

function field(header: Buffer, start: number, length: number): string {
  const raw = header.subarray(start, start + length);
  const end = raw.indexOf(0);
  return (end === -1 ? raw : raw.subarray(0, end)).toString("utf8");
}

/** A tar number: optional leading spaces, octal digits, then NUL/space padding only. */
export function parseTarOctal(header: Buffer, start: number, length: number, what: string): number {
  const raw = header.subarray(start, start + length);
  if ((raw[0] ?? 0) & 0x80) throw new TarStreamError("bad-header", `${what} uses an unsupported binary encoding`);
  const text = raw.toString("latin1");
  const match = /^ *([0-7]+)[ \0]*$/.exec(text);
  if (!match) throw new TarStreamError("bad-header", `${what} is not a valid octal number`);
  const value = Number.parseInt(match[1]!, 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new TarStreamError("bad-header", `${what} is out of range`);
  return value;
}

function checksumOf(header: Buffer): number {
  let sum = 0;
  for (let i = 0; i < BLOCK; i += 1) sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
  return sum;
}

/** Windows device names, with or without an extension (`NUL`, `con.txt`, `COM1`). */
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;

export function safeEntryName(name: string): boolean {
  if (!name || Buffer.byteLength(name, "utf8") > NAME_MAX) return false;
  if (/[\u0000-\u001f\\:]/.test(name) || name.startsWith("/") || name.endsWith("/")) return false;
  // v2.17.0 T127 (adversarial D4): refuse parts Windows maps to a device or
  // silently renames (trailing dot or space), and `.git`, which export never writes.
  return name.split("/").every((part) =>
    part !== "" && part !== "." && part !== ".." &&
    !WINDOWS_DEVICE_NAME.test(part) && !/[. ]$/u.test(part) && part.toLowerCase() !== ".git",
  );
}

function parseHeader(header: Buffer): TarEntryHeader {
  const declared = parseTarOctal(header, 148, 8, "header checksum");
  if (declared !== checksumOf(header)) throw new TarStreamError("bad-checksum", "archive header checksum does not match");
  if (!header.subarray(257, 262).equals(Buffer.from("ustar"))) throw new TarStreamError("bad-header", "archive entry is not a ustar header");
  const type = header[156]!;
  if (type !== 0x30 && type !== 0) {
    throw new TarStreamError("unsupported-entry", `archive entry type '${String.fromCharCode(type)}' is not a regular file`);
  }
  const prefix = field(header, 345, 155), base = field(header, 0, 100);
  const name = prefix ? `${prefix}/${base}` : base;
  if (!safeEntryName(name)) throw new TarStreamError("path-escape", `archive entry name is not a safe relative path: ${JSON.stringify(name)}`);
  const size = parseTarOctal(header, 124, 12, "entry size");
  parseTarOctal(header, 136, 12, "entry time");
  return { name, size };
}

/**
 * Stream `file` (tar.gz) through `onEntry`. Rejects with TarStreamError on any
 * cap, validation or truncation failure, and with code `cancelled` on abort.
 */
export async function readTarGz(
  file: string,
  onEntry: (header: TarEntryHeader) => Promise<TarEntrySink> | TarEntrySink,
  options: { caps?: TarCaps; signal?: AbortSignal } = {},
): Promise<TarReadSummary> {
  const caps = options.caps ?? DEFAULT_TAR_CAPS;
  let compressed = 0;
  let expanded = 0;
  let failure: Error | null = null;
  const source = createReadStream(file);
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      compressed += chunk.length;
      if (compressed > caps.maxCompressedBytes) callback(new TarStreamError("too-large", "archive exceeds the compressed size limit"));
      else callback(null, chunk);
    },
  });
  const gunzip = createGunzip();
  const stop = (error: Error): void => {
    failure ??= error;
    source.destroy();
    counter.destroy();
    gunzip.destroy();
  };
  source.on("error", stop);
  counter.on("error", stop);
  const onAbort = (): void => stop(new TarStreamError("cancelled", "archive reading was cancelled"));
  if (options.signal?.aborted) onAbort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  source.pipe(counter).pipe(gunzip);

  const seen = new Set<string>();
  let entries = 0;
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let state: "header" | "content" | "padding" | "end" = "header";
  let zeroBlocks = 0;
  let remaining = 0;
  let padding = 0;
  let sink: TarEntrySink | null = null;

  const take = (count: number): Buffer => {
    const out = Buffer.concat(pending, pendingBytes);
    pending = out.length > count ? [out.subarray(count)] : [];
    pendingBytes = out.length - count;
    return out.subarray(0, count);
  };

  try {
    for await (const chunk of gunzip as AsyncIterable<Buffer>) {
      if (failure) throw failure;
      expanded += chunk.length;
      if (expanded > caps.maxExpandedBytes) throw new TarStreamError("too-large", "archive exceeds the expanded size limit");
      if (expanded > caps.ratioFloorBytes && expanded > compressed * caps.maxExpansionRatio) {
        throw new TarStreamError("too-large", "archive expands beyond the allowed compression ratio");
      }
      pending.push(chunk);
      pendingBytes += chunk.length;
      for (;;) {
        if (state === "content") {
          if (remaining === 0) { await sink!.end(); sink = null; state = "padding"; continue; }
          if (pendingBytes === 0) break;
          const piece = take(Math.min(remaining, pendingBytes));
          remaining -= piece.length;
          await sink!.write(piece);
          continue;
        }
        if (state === "padding") {
          if (padding === 0) { state = "header"; continue; }
          if (pendingBytes === 0) break;
          const piece = take(Math.min(padding, pendingBytes));
          padding -= piece.length;
          if (piece.some((byte) => byte !== 0)) throw new TarStreamError("bad-padding", "archive entry padding is not zero");
          continue;
        }
        if (pendingBytes < BLOCK) break;
        const header = take(BLOCK);
        if (state === "end") {
          if (header.some((byte) => byte !== 0)) throw new TarStreamError("trailing-data", "archive has data after its end marker");
          continue;
        }
        if (header.every((byte) => byte === 0)) {
          zeroBlocks += 1;
          if (zeroBlocks === 2) state = "end";
          continue;
        }
        if (zeroBlocks) throw new TarStreamError("bad-header", "archive has an entry after an end block");
        const parsed = parseHeader(header);
        if (parsed.size > caps.maxEntryBytes) throw new TarStreamError("too-large", `archive entry exceeds the size limit: ${parsed.name}`);
        if (++entries > caps.maxEntries) throw new TarStreamError("too-many-entries", "archive has too many entries");
        // Case-insensitive: on Windows and macOS `Readme` and `readme` are one file,
        // so the second would silently replace the first (v2.17.0 T127, adversarial D4).
        const key = parsed.name.toLowerCase();
        if (seen.has(key)) throw new TarStreamError("duplicate-entry", `archive repeats an entry: ${parsed.name}`);
        seen.add(key);
        sink = await onEntry(parsed);
        remaining = parsed.size;
        padding = (BLOCK - (parsed.size % BLOCK)) % BLOCK;
        state = "content";
      }
    }
    if (failure) throw failure;
    // The loop body changes `state`; read it through a widened name.
    const finalState: string = state;
    if (finalState !== "end") throw new TarStreamError("truncated", "archive ended before its end marker");
    return { entries, compressedBytes: compressed, expandedBytes: expanded };
  } catch (error) {
    stop(error instanceof Error ? error : new Error(String(error)));
    const reason = failure ?? error;
    if (reason instanceof TarStreamError) throw reason;
    throw new TarStreamError("unreadable", `archive could not be read: ${reason instanceof Error ? reason.message : String(reason)}`);
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }
}
