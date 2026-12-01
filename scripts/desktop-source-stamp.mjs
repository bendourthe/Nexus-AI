import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";

export const SOURCE_STAMP_FILENAME = "desktop-source-stamp.json";
export const SOURCE_POLICY_PATH = "desktop/payload-source-inputs.json";

/** @param {string} file */
export function sha256File(file) {
  const fd = fs.openSync(file, "r"), digest = createHash("sha256"), buffer = Buffer.alloc(65_536);
  try {
    let count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) digest.update(buffer.subarray(0, count));
    return digest.digest("hex");
  } finally { fs.closeSync(fd); }
}

/** @param {unknown} value @param {string} field @returns {string[]} */
function strings(value, field) {
  if (!Array.isArray(value) || value.length === 0 || value.some(item => typeof item !== "string" || !item || /[\u0000-\u001f]/.test(item))) throw new Error(`Desktop source policy has invalid ${field}.`);
  return value.map(item => String(item));
}

/** @param {string} repoRoot */
export function readSourcePolicy(repoRoot) {
  /** @type {unknown} */
  const raw = JSON.parse(fs.readFileSync(path.join(repoRoot, SOURCE_POLICY_PATH), "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !("schemaVersion" in raw) || raw.schemaVersion !== 1 ||
    !("paths" in raw) || !("extensions" in raw) || !("skipDirs" in raw) || Object.keys(raw).length !== 4) throw new Error("Desktop source policy is missing or unsupported. Restore its checked source inputs.");
  const policy = { paths: strings(raw.paths, "paths"), extensions: strings(raw.extensions, "extensions"), skipDirs: strings(raw.skipDirs, "skipDirs") };
  for (const name of policy.paths) {
    if (path.isAbsolute(name) || name.includes(":") || name.includes("\\") || name.split("/").some(part => !part || part === "." || part === "..")) throw new Error("Desktop source policy paths must stay inside the repository.");
  }
  return policy;
}

/** @param {string} repoRoot @param {string[]} args */
function git(repoRoot, args) {
  const result = spawnSync("git", args, { cwd: repoRoot, windowsHide: true, encoding: "utf8" });
  if (result.error || result.status === null || result.status > 1) throw new Error(`Desktop source Git identity is unavailable: ${result.error?.message ?? result.stderr.trim()}`);
  return result;
}

/** @param {string} repoRoot */
export function captureSourceSnapshot(repoRoot) {
  const root = fs.realpathSync(repoRoot), policy = readSourcePolicy(root);
  const extensions = new Set(policy.extensions), skips = new Set(policy.skipDirs);
  /** @type {Map<string, {path: string, sha256: string}>} */
  const files = new Map();
  /** @param {string} target */
  function visit(target) {
    const relative = path.relative(root, fs.realpathSync(target));
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("Desktop source input resolves outside the repository.");
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) throw new Error(`Desktop source input is a link: ${path.relative(root, target)}. Use regular source files.`);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
        const child = path.join(target, entry.name), childPath = path.relative(root, child).split(path.sep).join("/");
        if (!skips.has(entry.name) && !skips.has(childPath)) visit(child);
      }
    } else if (stat.isFile() && extensions.has(path.extname(target).toLowerCase())) {
      const name = path.relative(root, target).split(path.sep).join("/");
      if (/[\u0000-\u001f]/.test(name)) throw new Error("Desktop source paths cannot contain control characters.");
      files.set(name, { path: name, sha256: sha256File(target) });
    }
  }
  for (const input of policy.paths) visit(path.join(root, input));
  const entries = [...files.values()].sort((a, b) => Buffer.compare(Buffer.from(a.path, "utf8"), Buffer.from(b.path, "utf8")));
  if (!entries.length) throw new Error("Desktop source input manifest is empty.");
  /** @type {unknown} */
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  if (!pkg || typeof pkg !== "object" || !("version" in pkg) || typeof pkg.version !== "string" || !pkg.version) throw new Error("Desktop product version is missing from package.json.");
  const head = git(root, ["rev-parse", "HEAD"]);
  if (head.status !== 0 || !/^[a-f0-9]{40,64}$/.test(head.stdout.trim())) throw new Error("Desktop source requires an existing Git commit identity.");
  const tracked = new Set(git(root, ["ls-files", "-z"]).stdout.split("\0"));
  const dirty = git(root, ["diff", "--quiet", "HEAD", "--", ...policy.paths]).status !== 0 || entries.some(entry => !tracked.has(entry.path));
  return { version: pkg.version, sourceSha256: createHash("sha256").update(JSON.stringify(entries), "utf8").digest("hex"), files: entries, gitHead: head.stdout.trim(), dirty };
}

/** @param {string} repoRoot @param {string} bundle @param {ReturnType<typeof captureSourceSnapshot>} before */
export function writeSourceStamp(repoRoot, bundle, before) {
  const current = captureSourceSnapshot(repoRoot);
  if (current.sourceSha256 !== before.sourceSha256 || current.version !== before.version || current.gitHead !== before.gitHead) throw new Error("Desktop source changed during the build. No source stamp was written. Rebuild the current source.");
  const stat = fs.statSync(bundle);
  if (!stat.isFile() || stat.size === 0) throw new Error("Desktop bundle is missing or empty; no source stamp was written.");
  const payloadSha256 = sha256File(bundle);
  const stamp = { schemaVersion: 1, version: before.version, platform: process.platform, sourceSha256: before.sourceSha256, sourceFiles: before.files,
    gitHead: before.gitHead, uncommittedSource: before.dirty, payloadName: path.basename(bundle), payloadSha256, payloadBytes: stat.size, builtAt: new Date().toISOString() };
  const output = path.join(path.dirname(bundle), SOURCE_STAMP_FILENAME), pending = `${output}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(pending, JSON.stringify(stamp, null, 2) + "\n", { flag: "wx" });
    if (sha256File(bundle) !== payloadSha256) throw new Error("Desktop bundle changed while its source stamp was being committed. Rebuild and retry.");
    fs.renameSync(pending, output);
  } finally { if (fs.existsSync(pending)) fs.unlinkSync(pending); }
  return { path: output, stamp };
}
