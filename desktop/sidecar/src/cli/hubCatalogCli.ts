// v2.2.0 Phase 3 (3.1) -- headless hub-catalog operations for the installer.
//
// The installer needs to populate `~/.nexus-ai/catalog/` during installation
// (when a network connection is far likelier than at some arbitrary later
// first launch). Rather than reimplement the syncer in Python, the installer
// invokes the sidecar bundle it already provisions:
//
//   node main.js --sync-hub-catalog [--tag vX.Y.Z]
//   node main.js --extract-hub-snapshot <archive.tar.gz> --sha256 <hex>   (required since v2.17.0)
//   node main.js --hub-catalog-status
//
// Each mode prints newline-delimited JSON progress objects on stdout (so the
// installer can render progress and classify failures) and exits nonzero on
// failure. stdout stays machine-readable; human text goes to stderr.

import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import * as path from "node:path";
import { createGunzip } from "node:zlib";

import { NexusHubSyncer } from "../../../../core/skills/NexusHubSyncer.js";
import { catalogRoot, hubLayoutDir, nexusAiHome } from "../../../../core/storage/paths.js";
import { resolveHubLayout } from "../../../../core/storage/hubVersionManifest.js";

export type HubCliEvent =
  | { kind: "progress"; step: string; message: string }
  | { kind: "done"; ok: true; tag: string | null; applied: boolean; source: string }
  | { kind: "error"; ok: false; failureClass: HubFailureClass; message: string };

/**
 * Failure classes the installer maps onto retry / remediation copy. Keeping
 * this explicit prevents the pre-v2.2.0 behavior where any sync problem became
 * an indistinguishable silent "catalog not yet synced" state in the UI.
 */
export type HubFailureClass =
  | "network"
  | "git-unavailable"
  | "scan-quarantine"
  | "checksum"
  | "archive"
  | "unknown";

export function classifyHubFailure(message: string): HubFailureClass {
  const text = (message || "").toLowerCase();
  if (!text) return "unknown";
  if (text.includes("checksum") || text.includes("sha256")) return "checksum";
  if (text.includes("blocked") || text.includes("scanner") || text.includes("quarantine")) {
    return "scan-quarantine";
  }
  if (text.includes("git") && (text.includes("not found") || text.includes("enoent"))) {
    return "git-unavailable";
  }
  if (
    ["network", "enotfound", "econnrefused", "etimedout", "timeout", "dns", "socket", "tls", "fetch"].some(
      (needle) => text.includes(needle),
    )
  ) {
    return "network";
  }
  if (text.includes("tar") || text.includes("gzip") || text.includes("archive")) return "archive";
  return "unknown";
}

export interface HubCliDeps {
  /** Where the catalog subtree lives. Defaults to `~/.nexus-ai/catalog`. */
  readonly catalogDir?: string;
  /** Emit one JSON event (defaults to stdout). */
  readonly emit?: (event: HubCliEvent) => void;
  /** Injectable syncer factory (tests). */
  readonly createSyncer?: (
    catalogDir: string,
  ) => {
    sync(opts: {
      tag?: string;
      apply?: boolean;
    }): Promise<{ tag: string; applied: boolean; alreadyUpToDate?: boolean }>;
  };
}

function defaultEmit(event: HubCliEvent): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

/** True when the catalog subtree already holds a skills directory. */
export function hubCatalogPresent(catalogDir: string): boolean {
  try {
    return existsSync(hubLayoutDir(catalogDir, "skills", resolveHubLayout(catalogDir)));
  } catch {
    return false;
  }
}

async function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(file);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/**
 * Extract a bundled catalog snapshot into the catalog subtree.
 *
 * Atomic: the archive is expanded into a sibling temp dir and only swapped in
 * once every entry is written, so an interrupted extract can never leave a
 * half-written catalog that later reads as "synced".
 *
 * v1.10 removed an earlier bundled baseline because its pins were placeholders;
 * this path therefore REQUIRES a real sha256 and refuses to extract on
 * mismatch rather than trusting the payload.
 */
export async function extractHubSnapshot(
  archivePath: string,
  expectedSha256: string | null,
  deps: HubCliDeps = {},
): Promise<HubCliEvent> {
  const catalogDir = deps.catalogDir ?? catalogRoot(nexusAiHome());
  const emit = deps.emit ?? defaultEmit;

  if (!existsSync(archivePath)) {
    return { kind: "error", ok: false, failureClass: "archive", message: `snapshot not found: ${archivePath}` };
  }
  // v2.17.0 T047 (DF-80/DF-191): an unverified snapshot cannot back the
  // offline guarantee, so a missing or placeholder digest is refused.
  if (!isRealSha256(expectedSha256)) {
    return {
      kind: "error",
      ok: false,
      failureClass: "checksum",
      message: "snapshot has no real sha256 (missing or placeholder); refusing to extract an unverified catalog",
    };
  }
  emit({ kind: "progress", step: "verify", message: "verifying the catalog snapshot checksum" });
  const actual = await sha256File(archivePath);
  if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
    return {
      kind: "error",
      ok: false,
      failureClass: "checksum",
      message: `snapshot checksum mismatch (expected ${expectedSha256.slice(0, 12)}..., got ${actual.slice(0, 12)}...)`,
    };
  }

  const parent = path.dirname(catalogDir);
  let staging: string | undefined;
  try {
    mkdirSync(parent, { recursive: true });
    staging = mkdtempSync(path.join(parent, ".catalog-staging-"));
    emit({ kind: "progress", step: "extract", message: "extracting the bundled catalog snapshot" });
    await extractTarGz(archivePath, staging);

    // The archive may hold either the catalog contents directly or a single
    // top-level directory; normalize both to "contents".
    const root = singleChildDir(staging) ?? staging;
    const backup = `${catalogDir}.previous-${process.pid}`;
    const hadCatalog = existsSync(catalogDir);
    if (hadCatalog) renameSync(catalogDir, backup);
    mkdirSync(parent, { recursive: true });
    try {
      renameSync(root, catalogDir);
    } catch (err) {
      // v2.17.0 T047: a failed swap restores the previous catalog.
      if (hadCatalog) renameSync(backup, catalogDir);
      throw err;
    }
    rmSync(backup, { recursive: true, force: true });
    return { kind: "done", ok: true, tag: readSnapshotTag(catalogDir), applied: true, source: "snapshot" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { kind: "error", ok: false, failureClass: classifyHubFailure(message), message };
  } finally {
    if (staging) rmSync(staging, { recursive: true, force: true });
  }
}

function singleChildDir(dir: string): string | null {
  try {
    const entries = require("node:fs").readdirSync(dir, { withFileTypes: true }) as Array<{
      name: string;
      isDirectory(): boolean;
    }>;
    const dirs = entries.filter((e) => e.isDirectory());
    if (dirs.length === 1 && entries.length === 1) return path.join(dir, dirs[0]!.name);
    return null;
  } catch {
    return null;
  }
}

function readSnapshotTag(catalogDir: string): string | null {
  try {
    const manifest = JSON.parse(
      readFileSync(path.join(catalogDir, "nexus-hub-version.json"), "utf8"),
    ) as { version?: string };
    return manifest.version ?? null;
  } catch {
    return null;
  }
}

/** Parse PAX extended-header records (`<len> key=value\n`). */
function parsePax(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < data.length) {
    const space = data.indexOf(0x20, i);
    if (space < 0) break;
    const len = Number(data.subarray(i, space).toString("utf8"));
    if (!Number.isInteger(len) || len <= 0 || i + len > data.length) throw new Error("malformed PAX header in the snapshot");
    const record = data.subarray(space + 1, i + len - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    i += len;
  }
  return out;
}

function cString(field: Buffer): string {
  const nul = field.indexOf(0);
  return field.subarray(0, nul < 0 ? field.length : nul).toString("utf8");
}

/**
 * Tar.gz extractor for the bundled Hub snapshot (no external dependency in the
 * sidecar bundle). v2.17.0 T047 (DF-81): honors PAX (`x`/`g`) and GNU long
 * names (`L`/`K`) instead of truncating paths over 100 bytes; verifies each
 * header checksum; refuses symlinks, hardlinks, sparse files and any other
 * entry type rather than skipping them silently; denies absolute paths and
 * tar-slip. A catalog snapshot only ever holds regular files and directories.
 */
export async function extractTarGz(archivePath: string, destDir: string): Promise<void> {
  const { writeFileSync, mkdirSync: mkdir } = await import("node:fs");
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    createReadStream(archivePath)
      .pipe(createGunzip())
      .on("data", (c: Buffer) => chunks.push(c))
      .on("end", () => resolve())
      .on("error", reject);
  });
  const buf = Buffer.concat(chunks);
  const root = path.resolve(destDir);

  let offset = 0;
  let longName: string | null = null;
  let pax: Record<string, string> = {};
  let ended = false;
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) {
      ended = true;
      break;
    }
    // Header checksum: sum of all bytes with the checksum field read as spaces.
    const stored = parseInt(cString(header.subarray(148, 156)).trim(), 8);
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
    if (!Number.isFinite(stored) || stored !== sum) throw new Error(`corrupt tar header at byte ${offset} (checksum mismatch)`);

    const typeFlag = String.fromCharCode(header[156] ?? 0);
    const sizeField = cString(header.subarray(124, 136)).trim();
    let size = parseInt(sizeField, 8);
    if (!Number.isFinite(size) || size < 0) throw new Error(`corrupt tar header at byte ${offset} (size)`);
    if (pax["size"] !== undefined && (typeFlag === "0" || typeFlag === "\0")) size = Number(pax["size"]);
    const dataStart = offset + 512;
    if (dataStart + size > buf.length) throw new Error("truncated snapshot archive");
    const data = buf.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / 512) * 512;

    if (typeFlag === "x") {
      pax = parsePax(data);
      continue;
    }
    if (typeFlag === "g") continue; // global PAX defaults carry no path for us
    if (typeFlag === "L") {
      longName = cString(data);
      continue;
    }
    if (typeFlag === "K") continue; // long link name: links are refused below anyway

    const rawName = cString(header.subarray(0, 100));
    const prefix = cString(header.subarray(345, 500));
    const name = pax["path"] ?? longName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    longName = null;
    pax = {};

    if (typeFlag === "1" || typeFlag === "2") {
      throw new Error(`snapshot entry is a ${typeFlag === "1" ? "hardlink" : "symlink"}, which a catalog never contains: ${name}`);
    }
    if (typeFlag !== "0" && typeFlag !== "\0" && typeFlag !== "5") {
      throw new Error(`unsupported snapshot entry type '${typeFlag}' for ${name}`);
    }
    if (path.isAbsolute(name) || /^[A-Za-z]:/.test(name)) throw new Error(`archive entry has an absolute path: ${name}`);
    // Reject any entry that would escape the destination (tar-slip).
    const target = path.resolve(root, name);
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new Error(`archive entry escapes the destination: ${name}`);
    }
    if (typeFlag === "5") {
      mkdir(target, { recursive: true });
    } else {
      mkdir(path.dirname(target), { recursive: true });
      writeFileSync(target, data, { flag: "wx", mode: 0o600 });
    }
  }
  if (!ended) throw new Error("truncated snapshot archive (no end-of-archive marker)");
}

/** A real digest: 64 hex characters, not the all-zero placeholder. */
export function isRealSha256(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value) && !/^0{64}$/.test(value);
}

/** Run a real sync against the upstream repo. */
export async function syncHubCatalog(
  tag: string | undefined,
  deps: HubCliDeps = {},
): Promise<HubCliEvent> {
  const catalogDir = deps.catalogDir ?? catalogRoot(nexusAiHome());
  const emit = deps.emit ?? defaultEmit;
  emit({ kind: "progress", step: "sync", message: "fetching the Nexus-Hub catalog" });
  try {
    const syncer =
      deps.createSyncer?.(catalogDir) ?? new NexusHubSyncer({ catalogRoot: catalogDir });
    const result = await syncer.sync({ ...(tag ? { tag } : {}), apply: true });
    // Apply can succeed with per-skill quarantine. Fail closed only when the
    // catalog was not swapped (scanner crash / network) and we are not already
    // on this tag.
    if (!result.applied && !result.alreadyUpToDate) {
      return {
        kind: "error",
        ok: false,
        failureClass: "scan-quarantine",
        message: `catalog ${result.tag} was fetched but not applied (blocked by the content scan)`,
      };
    }
    return { kind: "done", ok: true, tag: result.tag, applied: result.applied, source: "upstream" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { kind: "error", ok: false, failureClass: classifyHubFailure(message), message };
  }
}

/**
 * Entry point invoked from `main.ts` when a hub-catalog CLI flag is present.
 * Returns the process exit code, or null when no hub flag was passed (so the
 * sidecar continues into normal JSON-RPC mode).
 */
export async function runHubCatalogCli(
  argv: readonly string[],
  deps: HubCliDeps = {},
): Promise<number | null> {
  const emit = deps.emit ?? defaultEmit;
  const arg = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };

  // An explicit target must be honoured. Without it every invocation writes to
  // the real ~/.nexus-ai/catalog, which makes the destructive extract path
  // impossible to exercise safely from a test or a dry run.
  const catalogOverride = arg("--catalog-dir") ?? process.env["NEXUS_HUB_CATALOG_DIR"];
  const scoped: HubCliDeps = catalogOverride
    ? { ...deps, catalogDir: deps.catalogDir ?? catalogOverride }
    : deps;

  if (argv.includes("--hub-catalog-status")) {
    const catalogDir = scoped.catalogDir ?? catalogRoot(nexusAiHome());
    const present = hubCatalogPresent(catalogDir);
    emit({
      kind: "done",
      ok: true,
      tag: present ? readSnapshotTag(catalogDir) : null,
      applied: false,
      source: present ? "installed" : "absent",
    });
    return 0;
  }

  if (argv.includes("--extract-hub-snapshot")) {
    const archive = arg("--extract-hub-snapshot");
    if (!archive) {
      emit({ kind: "error", ok: false, failureClass: "archive", message: "--extract-hub-snapshot needs a path" });
      return 1;
    }
    const event = await extractHubSnapshot(archive, arg("--sha256") ?? null, scoped);
    emit(event);
    return event.kind === "done" ? 0 : 1;
  }

  if (argv.includes("--sync-hub-catalog")) {
    const event = await syncHubCatalog(arg("--tag"), scoped);
    emit(event);
    return event.kind === "done" ? 0 : 1;
  }

  return null;
}
