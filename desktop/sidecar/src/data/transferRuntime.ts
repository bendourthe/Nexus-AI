// v2.2.0 Phase 7 (7.4) -- export and import the user's local data.
//
// v2.17.0 T090 (DF-89): the archive is now a real restore, not a staging copy.
//
//   1. Credentials are EXCLUDED unless explicitly opted in, on export and on
//      import alike.
//   2. Live SQLite stores are exported from a consistent online backup, never
//      by copying a database that its owner has open in WAL mode. Preferences
//      are exported from the validated settings store with public keys only,
//      so the local serving secret never leaves the machine.
//   3. The archive is streamed through a capped, strictly validated tar.gz
//      reader (tarStream.ts). Every entry's bytes are hashed and must match
//      the manifest, which lists every entry and is the archive's last entry.
//      An entry must map to a known destination; nothing else is accepted.
//   4. Preview reads and verifies the whole archive and writes nothing.
//   5. Apply verifies first, then takes a pre-import backup, restores
//      preferences through the store (rolled back on any failure) and stages
//      the store files. Stores the running sidecar holds open are swapped in
//      at the next start, before any store opens (pendingRestore.ts), with a
//      journaled rollback.

import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { nexusHome, nexusAiHome } from "../../../../core/storage/paths.js";
import { assertPublicSettingsKey, parseSettingValue, type SettingsValue } from "../../../../core/storage/SettingsValue.js";
import { assertSqliteIntegrity, snapshotSqlite } from "../../../../core/storage/sqliteSnapshot.js";
import type { VersionedSettingsStorePort } from "../../../../core/coding/SettingsBridge.js";
import { PENDING_RESTORE_FILE, type PendingRestore, type PendingRestoreOperation } from "./pendingRestore.js";
import { DEFAULT_TAR_CAPS, TarGzWriter, TarStreamError, readTarGz, type TarCaps, type WrittenEntry } from "./tarStream.js";

export const TRANSFER_SCHEMA_VERSION = 2;

/** One selectable bucket of user data. */
export type TransferCategory = "preferences" | "chats" | "harness" | "generations" | "agentic" | "credentials";

/** Where one piece of a category lives. `entry` is its archive path (POSIX). */
export type TransferItem =
  | { readonly kind: "settings"; readonly entry: string }
  | { readonly kind: "sqlite" | "file" | "tree"; readonly entry: string; readonly path: string };

export interface CategorySpec {
  readonly id: TransferCategory;
  readonly label: string;
  readonly description: string;
  readonly items: (home: string, aiHome: string) => readonly TransferItem[];
  /** Excluded by default; only included on explicit opt-in. */
  readonly sensitive?: boolean;
}

export const CATEGORIES: readonly CategorySpec[] = [
  {
    id: "preferences",
    label: "Preferences",
    description: "Settings (never the local serving secret) and workspace folders.",
    items: (home) => [
      { kind: "settings", entry: "preferences/settings.json" },
      { kind: "file", entry: "preferences/workspaces.json", path: path.join(home, "workspaces.json") },
    ],
  },
  {
    id: "chats",
    label: "Chats and projects",
    description: "Conversations, folders, and personas.",
    items: (home) => [{ kind: "sqlite", entry: "chats/explorer.db", path: path.join(home, "chat", "explorer.db") }],
  },
  {
    id: "harness",
    label: "Skills and commands",
    description: "The Nexus-Hub catalog and your own overlays.",
    items: (_home, aiHome) => [{ kind: "tree", entry: "harness/nexus-ai", path: aiHome }],
  },
  {
    id: "generations",
    label: "Images and videos",
    description: "Generated media and their provenance records.",
    items: (home) => [
      { kind: "sqlite", entry: "generations/studio.db", path: path.join(home, "generations", "studio.db") },
      { kind: "sqlite", entry: "generations/sessions.db", path: path.join(home, "generations", "sessions.db") },
      { kind: "tree", entry: "generations/images", path: path.join(home, "generations", "images") },
      { kind: "tree", entry: "generations/videos", path: path.join(home, "outputs", "videos") },
    ],
  },
  {
    id: "agentic",
    label: "Agentic sessions",
    description: "Coding sessions and their traces.",
    items: (home) => [
      { kind: "file", entry: "agentic/sessions.json", path: path.join(home, "sessions.json") },
      { kind: "sqlite", entry: "agentic/coding-traces.sqlite", path: path.join(home, "coding-traces.sqlite") },
    ],
  },
  {
    id: "credentials",
    label: "Credentials",
    description: "API tokens. Excluded unless you opt in.",
    items: (home) => [{ kind: "tree", entry: "credentials/files", path: path.join(home, "credentials") }],
    sensitive: true,
  },
];

export interface TransferManifest {
  schemaVersion: number;
  appVersion: string;
  createdAt: string;
  categories: Array<{ id: TransferCategory; files: number; bytes: number; sha256: string }>;
  entries: Array<{ name: string; bytes: number; sha256: string }>;
}

export class TransferError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "TransferError";
    this.code = code;
  }
}

/** Test seams; production uses the real home folders and settings store. */
export interface TransferEnvironment {
  readonly home?: string;
  readonly aiHome?: string;
  readonly settings?: VersionedSettingsStorePort & { delete?(key: string): void };
  readonly caps?: TarCaps;
  readonly signal?: AbortSignal;
}

async function settingsPort(env: TransferEnvironment): Promise<VersionedSettingsStorePort & { delete?(key: string): void }> {
  if (env.settings) return env.settings;
  const { createSettingsRuntime } = await import("../runtime/settingsRuntime.js");
  const runtime = createSettingsRuntime(env.home ? { home: env.home } : {});
  return { ...runtime.port, delete: (key: string) => void runtime.store.delete(key) };
}

function homes(env: TransferEnvironment): { home: string; aiHome: string } {
  return { home: env.home ?? nexusHome(), aiHome: env.aiHome ?? nexusAiHome() };
}

/** Regular files under `root`, skipping links, `node_modules` and `.git`. */
function walk(root: string): Array<{ rel: string; abs: string; size: number }> {
  const out: Array<{ rel: string; abs: string; size: number }> = [];
  const visit = (dir: string, rel: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (name === "node_modules" || name === ".git") continue;
      const abs = path.join(dir, name);
      let st;
      try { st = lstatSync(abs); } catch { continue; }
      const childRel = rel ? `${rel}/${name}` : name;
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) visit(abs, childRel);
      else if (st.isFile()) out.push({ rel: childRel, abs, size: st.size });
    }
  };
  if (existsSync(root) && lstatSync(root).isDirectory()) visit(root, "");
  return out;
}

function publicSettings(snapshot: Readonly<Record<string, SettingsValue>>): Record<string, SettingsValue> {
  const out: Record<string, SettingsValue> = {};
  for (const [key, value] of Object.entries(snapshot)) {
    try {
      assertPublicSettingsKey(key);
      out[key] = value;
    } catch {
      // Non-public keys (the serving secret) never enter an archive.
    }
  }
  return out;
}

export interface ExportInput {
  readonly categories: readonly TransferCategory[];
  readonly outPath: string;
  /** Must be true for `credentials` to be included at all. */
  readonly includeCredentials?: boolean;
  readonly appVersion?: string;
}

export interface ExportResult {
  readonly path: string;
  readonly bytes: number;
  readonly manifest: TransferManifest;
  /** Categories the caller asked for that held nothing. */
  readonly empty: readonly TransferCategory[];
}

export async function exportData(input: ExportInput, env: TransferEnvironment = {}): Promise<ExportResult> {
  // v2.17.0 T086: a bare file name would land in the sidecar's working folder,
  // which the user never chose. Refuse before anything is collected or written.
  if (!path.isAbsolute(input.outPath)) {
    throw new TransferError("relative-path", "Choose where to save the export: the destination must be a full path.");
  }
  const requested = new Set(input.categories);
  if (requested.has("credentials") && input.includeCredentials !== true) {
    // Never let a category this sensitive ride along on a default.
    requested.delete("credentials");
  }
  const { home, aiHome } = homes(env);
  const manifest: TransferManifest = {
    schemaVersion: TRANSFER_SCHEMA_VERSION,
    appVersion: input.appVersion ?? "unknown",
    createdAt: new Date().toISOString(),
    categories: [],
    entries: [],
  };
  const empty: TransferCategory[] = [];
  mkdirSync(path.dirname(input.outPath), { recursive: true });
  const tmp = `${input.outPath}.partial`;
  const scratch = mkdtempSync(path.join(tmpdir(), "nexus-export-"));
  const writer = new TarGzWriter(tmp);
  try {
    for (const spec of CATEGORIES) {
      if (!requested.has(spec.id)) continue;
      const written: WrittenEntry[] = [];
      for (const item of spec.items(home, aiHome)) {
        if (item.kind === "settings") {
          const settings = publicSettings((await settingsPort(env)).snapshot());
          if (Object.keys(settings).length > 0) written.push(await writer.addBuffer(item.entry, Buffer.from(JSON.stringify(settings, null, 2), "utf8")));
        } else if (item.kind === "sqlite") {
          if (!existsSync(item.path)) continue;
          const copy = path.join(scratch, `${written.length}-${path.basename(item.path)}`);
          await snapshotSqlite(item.path, copy);
          written.push(await writer.addFile(item.entry, copy, statSync(copy).size, env.signal));
        } else if (item.kind === "file") {
          if (!existsSync(item.path) || !lstatSync(item.path).isFile()) continue;
          written.push(await writer.addFile(item.entry, item.path, statSync(item.path).size, env.signal));
        } else {
          for (const file of walk(item.path)) written.push(await writer.addFile(`${item.entry}/${file.rel}`, file.abs, file.size, env.signal));
        }
      }
      if (written.length === 0) {
        empty.push(spec.id);
        continue;
      }
      manifest.entries.push(...written.map((w) => ({ name: w.name, bytes: w.bytes, sha256: w.sha256 })));
      manifest.categories.push({
        id: spec.id,
        files: written.length,
        bytes: written.reduce((sum, w) => sum + w.bytes, 0),
        sha256: categoryDigest(written),
      });
    }
    await writer.addBuffer("manifest.json", Buffer.from(JSON.stringify(manifest, null, 2), "utf8"));
    await writer.finish();
    renameSync(tmp, input.outPath);
  } catch (error) {
    writer.abort();
    rmSync(tmp, { force: true });
    throw error;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return { path: input.outPath, bytes: statSync(input.outPath).size, manifest, empty };
}

function categoryDigest(entries: ReadonlyArray<{ name: string; sha256: string }>): string {
  const hash = createHash("sha256");
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) hash.update(`${entry.name}\0${entry.sha256}\n`);
  return hash.digest("hex");
}

export interface ImportInput {
  readonly archivePath: string;
  /** Read and verify the whole archive without writing anything. */
  readonly dryRun?: boolean;
  readonly categories?: readonly TransferCategory[];
  /** Must be true for archived credentials to be restored. */
  readonly includeCredentials?: boolean;
}

export interface ImportResult {
  readonly manifest: TransferManifest;
  readonly applied: readonly TransferCategory[];
  readonly skipped: readonly TransferCategory[];
  readonly dryRun: boolean;
  /** Pre-import backup of what the import replaces (absent on a dry run). */
  readonly backupPath: string | null;
  /** True when store files are staged and the swap happens at the next start. */
  readonly restartRequired: boolean;
  readonly attemptId: string | null;
}

/** The destination of an archive entry, or null when it maps to no known store. */
function destinationOf(name: string, home: string, aiHome: string): { category: CategorySpec; item: TransferItem; rest: string } | null {
  const category = CATEGORIES.find((c) => name.startsWith(`${c.id}/`));
  if (!category) return null;
  for (const item of category.items(home, aiHome)) {
    if (item.kind === "tree" ? name.startsWith(`${item.entry}/`) : name === item.entry) {
      return { category, item, rest: item.kind === "tree" ? name.slice(item.entry.length + 1) : "" };
    }
  }
  return null;
}

const MANIFEST_LIMIT = 64 * 1024 * 1024;

export async function importData(input: ImportInput, env: TransferEnvironment = {}): Promise<ImportResult> {
  if (!path.isAbsolute(input.archivePath)) {
    throw new TransferError("relative-path", "Choose the archive to import: the archive must be a full path.");
  }
  if (!existsSync(input.archivePath)) throw new TransferError("archive-missing", `no archive at ${input.archivePath}`);
  const { home, aiHome } = homes(env);
  const dryRun = input.dryRun === true;
  const attemptId = randomUUID();
  const stagingRoot = path.join(home, "import-staging", attemptId);
  const filesRoot = path.join(stagingRoot, "files");
  const explicit = input.categories ? new Set(input.categories) : null;
  const restoreCredentials = input.includeCredentials === true;
  const wants = (id: TransferCategory): boolean =>
    (explicit ? explicit.has(id) : true) && (id !== "credentials" || restoreCredentials);

  const seen: Array<{ name: string; bytes: number; sha256: string }> = [];
  let manifestBytes: Buffer | null = null;
  try {
    await readTarGz(input.archivePath, async (header) => {
      if (manifestBytes) throw new TransferError("manifest-not-last", "archive has entries after its manifest");
      if (header.name === "manifest.json") {
        if (header.size > MANIFEST_LIMIT) throw new TransferError("manifest-unreadable", "manifest.json is too large");
        const parts: Buffer[] = [];
        return { write: (chunk: Buffer) => void parts.push(chunk), end: () => { manifestBytes = Buffer.concat(parts); } };
      }
      const destination = destinationOf(header.name, home, aiHome);
      if (!destination) throw new TransferError("unknown-entry", `archive contains data with no known destination: ${header.name}`);
      const hash = createHash("sha256");
      const stage = !dryRun && wants(destination.category.id);
      const target = path.resolve(filesRoot, ...header.name.split("/"));
      if (!target.startsWith(filesRoot + path.sep)) throw new TransferError("path-escape", `archive entry escapes the target: ${header.name}`);
      let out: ReturnType<typeof createWriteStream> | null = null;
      if (stage) {
        mkdirSync(path.dirname(target), { recursive: true });
        out = createWriteStream(target, { flags: "wx" });
      }
      let bytes = 0;
      return {
        write: async (chunk: Buffer) => {
          bytes += chunk.length;
          hash.update(chunk);
          if (out && !out.write(chunk)) await new Promise<void>((resolve, reject) => { out!.once("drain", resolve); out!.once("error", reject); });
        },
        end: async () => {
          if (out) await new Promise<void>((resolve, reject) => { out!.end(() => resolve()); out!.once("error", reject); });
          seen.push({ name: header.name, bytes, sha256: hash.digest("hex") });
        },
      };
    }, { caps: env.caps ?? DEFAULT_TAR_CAPS, ...(env.signal ? { signal: env.signal } : {}) });
  } catch (error) {
    discardStaging(stagingRoot);
    if (error instanceof TransferError) throw error;
    if (error instanceof TarStreamError) {
      throw new TransferError(error.code === "cancelled" ? "cancelled" : "archive-invalid", error.message);
    }
    throw new TransferError("archive-unreadable", `archive could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    const manifest = verifiedManifest(manifestBytes, seen);
    const applied = manifest.categories.map((c) => c.id).filter(wants);
    const skipped = manifest.categories.map((c) => c.id).filter((id) => !applied.includes(id));
    if (dryRun) return { manifest, applied, skipped, dryRun: true, backupPath: null, restartRequired: false, attemptId: null };
    return await applyVerified({ manifest, applied, skipped, attemptId, stagingRoot, filesRoot, home, aiHome, env, restoreCredentials });
  } catch (error) {
    discardStaging(stagingRoot);
    throw error;
  }
}

/** Remove an attempt's staging folder, and the import area itself when nothing else is in it. */
function discardStaging(stagingRoot: string): void {
  rmSync(stagingRoot, { recursive: true, force: true });
  try {
    rmdirSync(path.dirname(stagingRoot));
  } catch {
    // Not empty (a pending restore or last-restore.json) or already gone.
  }
}

function verifiedManifest(raw: Buffer | null, seen: ReadonlyArray<{ name: string; bytes: number; sha256: string }>): TransferManifest {
  if (!raw) throw new TransferError("manifest-missing", "archive has no manifest.json");
  let manifest: TransferManifest;
  try {
    manifest = JSON.parse(raw.toString("utf8")) as TransferManifest;
  } catch {
    throw new TransferError("manifest-unreadable", "manifest.json is not valid JSON");
  }
  if (manifest.schemaVersion !== TRANSFER_SCHEMA_VERSION) {
    throw new TransferError(
      "schema-mismatch",
      `archive schema ${String(manifest.schemaVersion)} cannot be restored by this version (expected ${TRANSFER_SCHEMA_VERSION}); export it again from the current Nexus.`,
    );
  }
  if (!Array.isArray(manifest.entries) || !Array.isArray(manifest.categories)) {
    throw new TransferError("manifest-unreadable", "manifest.json does not list its entries");
  }
  const listed = new Map(manifest.entries.map((e) => [e.name, e]));
  if (listed.size !== manifest.entries.length || listed.size !== seen.length) {
    throw new TransferError("checksum-mismatch", "archive entries do not match its manifest");
  }
  for (const entry of seen) {
    const claim = listed.get(entry.name);
    if (!claim || claim.bytes !== entry.bytes || claim.sha256 !== entry.sha256) {
      throw new TransferError("checksum-mismatch", `archive entry does not match its manifest checksum: ${entry.name}`);
    }
  }
  for (const category of manifest.categories) {
    if (!CATEGORIES.some((c) => c.id === category.id)) throw new TransferError("unknown-category", `archive lists unknown data: ${String(category.id)}`);
    const members = seen.filter((e) => e.name.startsWith(`${category.id}/`));
    if (members.length !== category.files || categoryDigest(members) !== category.sha256) {
      throw new TransferError("checksum-mismatch", `category checksum does not match: ${category.id}`);
    }
  }
  if (seen.some((e) => !manifest.categories.some((c) => e.name.startsWith(`${c.id}/`)))) {
    throw new TransferError("checksum-mismatch", "archive has entries outside its listed categories");
  }
  return manifest;
}

async function applyVerified(args: {
  manifest: TransferManifest;
  applied: TransferCategory[];
  skipped: TransferCategory[];
  attemptId: string;
  stagingRoot: string;
  filesRoot: string;
  home: string;
  aiHome: string;
  env: TransferEnvironment;
  restoreCredentials: boolean;
}): Promise<ImportResult> {
  const { manifest, applied, skipped, attemptId, stagingRoot, filesRoot, home, aiHome, env } = args;
  const pendingFile = path.join(home, "import-staging", PENDING_RESTORE_FILE);
  if (existsSync(pendingFile)) {
    throw new TransferError("restore-pending", "Another restore is waiting for Nexus to restart. Restart Nexus, then import again.");
  }
  // Build the swap plan from what was staged, and check every staged database.
  const operations: PendingRestoreOperation[] = [];
  let preferences: Record<string, unknown> | null = null;
  for (const id of applied) {
    const spec = CATEGORIES.find((c) => c.id === id)!;
    for (const item of spec.items(home, aiHome)) {
      const staged = path.join(filesRoot, ...item.entry.split("/"));
      if (!existsSync(staged)) continue;
      if (item.kind === "settings") {
        try {
          preferences = JSON.parse(readFileSync(staged, "utf8")) as Record<string, unknown>;
        } catch {
          throw new TransferError("archive-invalid", "preferences/settings.json is not valid JSON");
        }
        continue;
      }
      if (item.kind === "sqlite") {
        try {
          assertSqliteIntegrity(staged);
        } catch (error) {
          throw new TransferError("archive-invalid", `${item.entry} is not a sound database: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      operations.push({ category: id, kind: item.kind, staged, target: item.path });
    }
  }
  const settings = preferences ? await settingsPort(env) : null;
  const plannedSettings = preferences ? validatedSettings(preferences) : [];

  const backupPath = path.join(home, "backups", `pre-import-${Date.now()}.tar.gz`);
  await exportData({ categories: applied, outPath: backupPath, appVersion: manifest.appVersion, includeCredentials: args.restoreCredentials }, env);

  if (settings) applySettings(settings, plannedSettings);

  if (operations.length > 0) {
    const pending: PendingRestore = {
      schemaVersion: 1,
      attemptId,
      createdAt: new Date().toISOString(),
      stagingRoot,
      backupPath,
      categories: applied,
      operations,
    };
    writeFileSync(`${pendingFile}.tmp`, JSON.stringify(pending, null, 2));
    renameSync(`${pendingFile}.tmp`, pendingFile);
  } else {
    discardStaging(stagingRoot);
  }
  return { manifest, applied, skipped, dryRun: false, backupPath, restartRequired: operations.length > 0, attemptId };
}

function validatedSettings(raw: Record<string, unknown>): Array<{ key: string; value: SettingsValue }> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new TransferError("archive-invalid", "preferences/settings.json is not an object");
  return Object.entries(raw).map(([key, value]) => {
    try {
      assertPublicSettingsKey(key);
      return { key, value: parseSettingValue(key, value) };
    } catch (error) {
      throw new TransferError("archive-invalid", `archived setting ${key} is not valid: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}

/** Write every setting with a revision check; on any failure put back what was changed. */
function applySettings(port: VersionedSettingsStorePort & { delete?(key: string): void }, planned: ReadonlyArray<{ key: string; value: SettingsValue }>): void {
  const done: Array<{ key: string; existed: boolean; value: SettingsValue | undefined }> = [];
  try {
    for (const { key, value } of planned) {
      const before = port.readVersioned(key);
      const result = port.compareAndSet(key, value, before.revision);
      if (result.state === "conflict") throw new TransferError("settings-conflict", `setting ${key} changed during the restore`);
      done.push({ key, existed: before.exists, value: before.value });
    }
  } catch (error) {
    for (const change of done.reverse()) {
      if (change.existed && change.value !== undefined) port.set(change.key, change.value);
      else port.delete?.(change.key);
    }
    throw error instanceof TransferError ? error : new TransferError("settings-failed", `preferences were not restored: ${String(error)}`);
  }
}

/** The last restore applied at startup, if any, and whether one is waiting. */
export async function restoreStatus(env: TransferEnvironment = {}): Promise<{ pending: boolean; last: unknown }> {
  const { home } = homes(env);
  const { lastRestoreOutcome } = await import("./pendingRestore.js");
  return { pending: existsSync(path.join(home, "import-staging", PENDING_RESTORE_FILE)), last: lastRestoreOutcome(home) };
}
