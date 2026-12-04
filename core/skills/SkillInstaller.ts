/**
 * v1.1.0 Phase 8.3 -- `nexus skills install/remove` core logic.
 *
 * Heavy lifting that the CLI in `bin/nexus.mjs` wraps:
 *   - `installSkill(spec, opts)` -- validate the spec and URL, fetch at
 *     most 1 MiB within 30 s (re-checking every redirect hop against the
 *     allowlist), verify an optional SHA-256, scan, require a manifest
 *     whose `name` equals the installed name, then publish atomically to
 *     `<skillsRoot>/user/<name>/SKILL.md` under an exclusive write lock.
 *     Refuses links, a revision changed during download, and existing
 *     files unless `overwrite: true` is set. Every refusal writes nothing.
 *   - `removeSkill(spec, opts)` -- delete `<skillsRoot>/user/<name>/`
 *     only when it is an unlinked directory under `<skillsRoot>/user/`.
 *     Upstream-managed (Nexus-Hub) skills are read-only from this CLI.
 *
 * The `Fetcher` injection lets tests supply a controlled source. The
 * default fetcher uses `globalThis.fetch` with manual redirects; an
 * allowlisted `file:` source is read only as the first hop.
 *
 * Closes v1.0.0 carryforward `10.P2.III`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { readRegularFileSync } from "../storage/regularFile.js";

import { PromptInjectionScanner, type ScanResult } from "./PromptInjectionScanner.js";
import { checkInstallUrl, type AllowlistOptions } from "./installAllowlist.js";
import { defaultSkillsRoot } from "./NexusHubSyncer.js";

export interface SkillSpec {
  /** Namespace (e.g. `user`). The installer rejects non-`user` namespaces. */
  readonly namespace: string;
  /** Slug (e.g. `code-quality`). Validated against `^[a-z0-9][a-z0-9._\-]{0,63}$`. */
  readonly name: string;
}

export interface FetchContext {
  readonly signal: AbortSignal;
  readonly allowlistOptions?: AllowlistOptions;
}

export interface Fetcher {
  /**
   * Return the SKILL.md content as text. Implementations must respect
   * a 30 s overall timeout. The CLI wraps the response in `try/catch`
   * and reports an error code on failure.
   */
  fetch(url: string, context?: FetchContext): Promise<string>;
}

export interface InstallOptions {
  /** Optional pinned digest, checked before any catalog write. */
  expectedSha256?: string;
  /** Cancels network work and forbids publication after cancellation. */
  signal?: AbortSignal;
  /** Source URL. Must match the allowlist (`installAllowlist.ts`). */
  url: string;
  /** Override the install root (`~/.nexus/skills/`). */
  skillsRoot?: string;
  /** Allow overwrite of an existing skill at the target path. Defaults to false. */
  overwrite?: boolean;
  /** Inject a fetcher (tests). Defaults to `defaultFetcher()`. */
  fetcher?: Fetcher;
  /** Inject a scanner (tests). Defaults to a fresh `PromptInjectionScanner`. */
  scanner?: PromptInjectionScanner;
  /** Pass-through to `checkInstallUrl`. */
  allowlistOptions?: AllowlistOptions;
}

export interface InstallResult {
  readonly ok: boolean;
  /** Absolute path of the written SKILL.md when `ok === true`. */
  readonly writtenTo?: string;
  /**
   * SHA-256 (hex) over the fetched SKILL.md body -- "hash-on-import", per the
   * Nexus-Hub v3.6.0 `/skills import` hygiene gate. Present whenever the source
   * was fetched (on success and on a scanner block), so the operator can record
   * exactly what content was imported (or rejected). Absent on pre-fetch
   * failures (`wrong-namespace` / `invalid-url` / `path-traversal` / `exists` /
   * `fetch-failed`).
   */
  readonly contentHash?: string;
  /** Scanner verdict (recorded even on success so the CLI can render warnings). */
  readonly scan: ScanResult;
  /** Reason code when `ok === false`. */
  readonly reason?:
    | "invalid-spec"
    | "invalid-url"
    | "fetch-failed"
    | "scanner-blocked"
    | "path-traversal"
    | "exists"
    | "wrong-namespace"
    | "invalid-manifest"
    | "hash-mismatch"
    | "conflict"
    | "write-failed";
  /** Operator-facing detail. */
  readonly message?: string;
}

export interface RemoveOptions {
  /** Override the install root (`~/.nexus/skills/`). */
  skillsRoot?: string;
}

export interface RemoveResult {
  readonly ok: boolean;
  /** Absolute path of the removed directory when `ok === true`. */
  readonly removed?: string;
  readonly reason?:
    | "invalid-spec"
    | "wrong-namespace"
    | "not-found"
    | "outside-user-root"
    | "remove-failed";
  readonly message?: string;
}

const SPEC_NAME = /^[a-z0-9][a-z0-9._\-]{0,63}$/i;

/**
 * Parse `<namespace>/<name>` into a structured spec. Returns `null`
 * when the input is malformed.
 */
export function parseSkillSpec(spec: string): SkillSpec | null {
  if (typeof spec !== "string") return null;
  const trimmed = spec.trim();
  const slash = trimmed.indexOf("/");
  if (slash < 1 || slash === trimmed.length - 1) return null;
  const namespace = trimmed.slice(0, slash);
  const name = trimmed.slice(slash + 1);
  if (!validName(namespace)) return null;
  if (!validName(name)) return null;
  return { namespace, name };
}

/**
 * Resolve the absolute directory a `user/<name>` skill must live in.
 * The path is clamped so a `name` containing `..` segments cannot
 * escape the user root.
 */
export function userSkillDir(skillsRoot: string, spec: SkillSpec): string {
  const userRoot = path.resolve(skillsRoot, "user");
  const candidate = path.resolve(userRoot, spec.name);
  return candidate;
}

/** Path-clamp check: `candidate` must be a descendant of `root`. */
export function isPathInside(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative !== "" &&
    !relative.startsWith("..") &&
    !path.isAbsolute(relative)
  );
}

/**
 * Default fetcher. Uses `globalThis.fetch` (Node 20+ ships it). A 30 s
 * overall timeout aborts the request via `AbortController`. The `file://`
 * scheme is handled separately so the test fixtures can install from
 * disk without spinning up a server.
 */
export function defaultFetcher(): Fetcher {
  return {
    async fetch(url: string, context?: FetchContext): Promise<string> {
      const signal = context?.signal ?? AbortSignal.timeout(30_000);
      const allowlistOptions = context?.allowlistOptions;
      let current = url;
      for (let hop = 0; hop <= 5; hop++) {
        signal.throwIfAborted();
        const allow = checkInstallUrl(current, allowlistOptions);
        if (!allow.ok) throw new Error(allow.reason ?? "Install source refused");
        const parsed = new URL(current);
        if (parsed.protocol === "file:") {
          if (hop !== 0) throw new Error("Redirect to a local file is not allowed");
          const handle = await fs.promises.open(parsed, "r");
          try {
            const stat = await handle.stat();
            if (!stat.isFile() || stat.size > MAX_SKILL_BYTES) {
              throw new Error("Skill source must be a regular file of at most 1 MiB");
            }
            return await handle.readFile({ encoding: "utf8", signal });
          } finally {
            await handle.close();
          }
        }
        const res = await fetch(current, {
          signal,
          redirect: "manual",
          headers: { "User-Agent": "nexus-skills-install" },
        });
        if ([301, 302, 303, 307, 308].includes(res.status)) {
          await res.body?.cancel();
          const location = res.headers.get("location");
          if (!location || hop === 5) throw new Error("Install redirect limit or missing Location");
          const next = new URL(location, current);
          if (next.protocol !== "https:") throw new Error("Install redirects must remain HTTPS");
          current = next.href;
          continue;
        }
        if (!res.ok) {
          await res.body?.cancel();
          throw new Error("Skill fetch returned HTTP " + res.status);
        }
        const reader = res.body?.getReader();
        if (!reader) throw new Error("Skill response has no body");
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        try {
          while (true) {
            signal.throwIfAborted();
            const chunk = await reader.read();
            if (chunk.done) break;
            bytes += chunk.value.byteLength;
            if (bytes > MAX_SKILL_BYTES) throw new Error("Skill source exceeds 1 MiB");
            chunks.push(chunk.value);
          }
          return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      }
      throw new Error("Install redirect limit exceeded");
    },
  };
}

const MAX_SKILL_BYTES = 1024 * 1024;

function validSpec(spec: SkillSpec): boolean {
  return !!spec && typeof spec.namespace === "string" && typeof spec.name === "string"
    && validName(spec.namespace) && validName(spec.name);
}

function validName(name: string): boolean {
  return SPEC_NAME.test(name) && !name.endsWith(".")
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
}

/** Refuse links in existing ancestors, including Windows directory junctions. */
function assertUnlinked(target: string): void {
  const absolute = path.resolve(target);
  const volume = path.parse(absolute).root;
  let current = volume;
  for (const part of absolute.slice(volume.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(current); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1)) {
      throw new Error("Skill destination contains a link: " + current);
    }
    if (current !== absolute && !stat.isDirectory()) throw new Error("Skill ancestor is not a directory");
  }
}

function revision(target: string): string | null {
  try {
    const { stat, bytes } = readRegularFileSync(target, MAX_SKILL_BYTES);
    return [stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs, createHash("sha256").update(bytes).digest("hex")].join(":");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("Existing skill is not a bounded regular file", { cause: error });
  }
}

/**
 * Accept the same single-line metadata subset as the production skill loader.
 * The manifest `name` must equal the installed name: consumers that identify
 * a skill by its manifest would otherwise see an alias of another skill.
 */
function validManifest(content: string, expectedName: string): boolean {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (!match || !match[2]?.trim() || content.includes("\0")) return false;
  const meta: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    if (Object.hasOwn(meta, key)) return false;
    meta[key] = line.slice(colon + 1).trim();
  }
  return typeof meta.name === "string" && validName(meta.name) && meta.name === expectedName
    && !!meta.description && !["''", '""', "|", ">"].includes(meta.description);
}

/** A separate process cannot publish/remove the same name during a commit. */
function acquireWriteLock(userRoot: string, name: string): () => void {
  const lock = path.join(userRoot, "." + name.toLowerCase() + ".write-lock");
  const fd = fs.openSync(lock, "wx", 0o600);
  return () => { fs.closeSync(fd); fs.unlinkSync(lock); };
}

async function fetchBounded(fetcher: Fetcher, url: string, opts: InstallOptions): Promise<string> {
  const controller = new AbortController();
  const cancel = (): void => controller.abort(new Error("Skill install cancelled"));
  opts.signal?.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(() => controller.abort(new Error("Skill fetch timed out after 30 seconds")), 30_000);
  let rejectAbort: (() => void) | undefined;
  try {
    if (opts.signal?.aborted) cancel();
    controller.signal.throwIfAborted();
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(controller.signal.reason);
      controller.signal.addEventListener("abort", rejectAbort, { once: true });
    });
    return await Promise.race([
      fetcher.fetch(url, { signal: controller.signal, allowlistOptions: opts.allowlistOptions }),
      aborted,
    ]);
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener("abort", cancel);
    if (rejectAbort) controller.signal.removeEventListener("abort", rejectAbort);
  }
}

/**
 * Install a single SKILL.md from the supplied URL. Pure async surface:
 * the caller (CLI) renders the result to stdout/stderr.
 */
export async function installSkill(
  spec: SkillSpec,
  opts: InstallOptions,
): Promise<InstallResult> {
  if (!validSpec(spec)) return { ok: false, scan: { decision: "pass", findings: [] }, reason: "invalid-spec", message: "Expected a safe namespace/name" };
  if (opts.expectedSha256 && !/^[a-f0-9]{64}$/i.test(opts.expectedSha256)) return { ok: false, scan: { decision: "pass", findings: [] }, reason: "hash-mismatch", message: "Expected SHA-256 must have 64 hexadecimal characters" };
  if (spec.namespace !== "user") {
    return {
      ok: false,
      scan: { decision: "pass", findings: [] },
      reason: "wrong-namespace",
      message: `install only writes under 'user/'; got namespace '${spec.namespace}'`,
    };
  }

  const allow = checkInstallUrl(opts.url, opts.allowlistOptions);
  if (!allow.ok) {
    return {
      ok: false,
      scan: { decision: "pass", findings: [] },
      reason: "invalid-url",
      message: allow.reason ?? "URL rejected by allowlist",
    };
  }

  const skillsRoot = opts.skillsRoot ?? defaultSkillsRoot();
  const dir = userSkillDir(skillsRoot, spec);
  const userRoot = path.resolve(skillsRoot, "user");
  if (!isPathInside(dir, userRoot)) {
    return {
      ok: false,
      scan: { decision: "pass", findings: [] },
      reason: "path-traversal",
      message: `target ${dir} escapes ${userRoot}`,
    };
  }

  const targetFile = path.join(dir, "SKILL.md");
  let priorRevision: string | null;
  try { assertUnlinked(targetFile); priorRevision = revision(targetFile); } catch (error) { return { ok: false, scan: { decision: "pass", findings: [] }, reason: "path-traversal", message: error instanceof Error ? error.message : String(error) }; }
  if (!opts.overwrite && fs.existsSync(targetFile)) {
    return {
      ok: false,
      scan: { decision: "pass", findings: [] },
      reason: "exists",
      message: `${targetFile} already exists; pass --overwrite to replace it`,
    };
  }

  const fetcher = opts.fetcher ?? defaultFetcher();
  let content: string;
  try {
    content = await fetchBounded(fetcher, opts.url, opts);
  } catch (err) {
    return {
      ok: false,
      scan: { decision: "pass", findings: [] },
      reason: "fetch-failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }

  if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_SKILL_BYTES) {
    return { ok: false, scan: { decision: "pass", findings: [] }, reason: "invalid-manifest", message: "Skill source must be UTF-8 text of at most 1 MiB" };
  }
  const contentHash = createHash("sha256").update(content, "utf-8").digest("hex");
  if (opts.expectedSha256 && contentHash !== opts.expectedSha256.toLowerCase()) {
    return { ok: false, contentHash, scan: { decision: "pass", findings: [] }, reason: "hash-mismatch", message: "Skill content does not match the expected SHA-256" };
  }
  const scanner = opts.scanner ?? new PromptInjectionScanner();
  let scan: ScanResult;
  try {
    scan = scanner.scanText(content, spec.namespace + "/" + spec.name + "/SKILL.md");
  } catch {
    return { ok: false, contentHash, scan: { decision: "block", findings: [] }, reason: "scanner-blocked", message: "Injection scanner failed; existing skill retained" };
  }
  if (scan.decision !== "pass" && scan.decision !== "warn") {
    return { ok: false, contentHash, scan, reason: "scanner-blocked", message: "Injection scanner blocked the install" };
  }
  if (!validManifest(content, spec.name)) {
    return { ok: false, contentHash, scan, reason: "invalid-manifest", message: `Skill requires name '${spec.name}', a description and a nonempty Markdown body` };
  }
  let release: (() => void) | undefined;
  let temp: string | undefined;
  try {
    assertUnlinked(targetFile);
    if (opts.signal?.aborted) return { ok: false, contentHash, scan, reason: "fetch-failed", message: "Skill install cancelled" };
    if (revision(targetFile) !== priorRevision) {
      return { ok: false, contentHash, scan, reason: "conflict", message: "Skill changed during download; retry against the current revision" };
    }
    fs.mkdirSync(userRoot, { recursive: true });
    assertUnlinked(userRoot);
    release = acquireWriteLock(userRoot, spec.name);
    assertUnlinked(targetFile);
    if (revision(targetFile) !== priorRevision) {
      return { ok: false, contentHash, scan, reason: "conflict", message: "Skill changed before publication; retry" };
    }
    fs.mkdirSync(dir, { recursive: true });
    temp = path.join(dir, ".SKILL-" + randomUUID() + ".tmp");
    fs.writeFileSync(temp, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    assertUnlinked(targetFile);
    fs.renameSync(temp, targetFile);
    temp = undefined;
    return { ok: true, writtenTo: targetFile, contentHash, scan };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, contentHash, scan, reason: detail.includes("link") ? "path-traversal" : "write-failed", message: detail };
  } finally {
    // A cleanup failure must not replace the install outcome already decided.
    if (temp) { try { fs.unlinkSync(temp); } catch { /* temp stays beside the retained skill */ } }
    try { release?.(); } catch { /* a stale lock refuses the next writer explicitly */ }
  }
}

/**
 * Remove a previously-installed user skill. Refuses to act on any
 * namespace other than `user/` -- the Nexus-Hub baseline rotates via
 * `nexus skills sync` and is read-only here. Idempotent in the
 * not-found case (`reason: "not-found"`, `ok: false`).
 */
export function removeSkill(
  spec: SkillSpec,
  opts: RemoveOptions = {},
): RemoveResult {
  if (!validSpec(spec)) return { ok: false, reason: "invalid-spec", message: "Expected a safe namespace/name" };
  if (spec.namespace !== "user") {
    return {
      ok: false,
      reason: "wrong-namespace",
      message: `remove only acts on 'user/'; the Nexus-Hub baseline is read-only from this CLI`,
    };
  }
  const skillsRoot = opts.skillsRoot ?? defaultSkillsRoot();
  const userRoot = path.resolve(skillsRoot, "user");
  const dir = userSkillDir(skillsRoot, spec);
  if (!isPathInside(dir, userRoot)) {
    return {
      ok: false,
      reason: "outside-user-root",
      message: `target ${dir} escapes ${userRoot}`,
    };
  }
  try { assertUnlinked(dir); } catch (error) { return { ok: false, reason: "outside-user-root", message: error instanceof Error ? error.message : String(error) }; }
  if (!fs.existsSync(dir)) {
    return {
      ok: false,
      reason: "not-found",
      message: `${dir} does not exist`,
    };
  }
  let release: (() => void) | undefined;
  try {
    release = acquireWriteLock(userRoot, spec.name);
    assertUnlinked(dir);
    if (!fs.lstatSync(dir).isDirectory()) return { ok: false, reason: "outside-user-root", message: "Skill target is not a directory" };
    fs.rmSync(dir, { recursive: true });
    return { ok: true, removed: dir };
  } catch (error) {
    return { ok: false, reason: "remove-failed", message: error instanceof Error ? error.message : String(error) };
  } finally {
    try { release?.(); } catch { /* a stale lock refuses the next writer explicitly */ }
  }
}
