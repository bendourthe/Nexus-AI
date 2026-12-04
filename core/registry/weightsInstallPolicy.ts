/**
 * v2.17.0 T083 (WN-14b) -- the in-app weights install validates every path it
 * will write before any filesystem or network effect.
 *
 * `install(spec)` accepts a spec that is not in the catalog, which skipped the
 * catalog's weights validation entirely. A hostile or malformed spec could then
 * write outside `weights/<id>/` (`../x`), reach a drive, share or device
 * (`C:x`, `//host/share`, `CON`), hide data in an alternate stream (`a:b`), or
 * point two entries at one file. Every rule here is checked up front, so a
 * refused spec creates no folder and fetches nothing.
 */

import * as path from "node:path";

import type { ModelSpec, ModelWeightsFile } from "./catalog.js";

/** A spec refused before any install effect; `detail` names the offending value. */
export class WeightsInstallRefused extends Error {
  readonly code = "weights-install-refused" as const;

  constructor(
    readonly modelId: string,
    readonly detail: string,
  ) {
    super(`NexusModelRegistry: refusing to install ${modelId}: ${detail}. No file was written or downloaded.`);
    this.name = "WeightsInstallRefused";
  }
}

const SHA256 = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SEGMENT = /^[A-Za-z0-9._ +()@=-]+$/;
// CON, PRN, AUX, NUL, COM1-9, LPT1-9 (also with an extension) name devices on Windows.
const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
const MAX_PATH_CHARS = 512;

/** Why `relative` is not a safe repo-relative weights path, or null when it is. */
export function unsafeWeightsPath(relative: unknown, reserved: readonly string[] = []): string | null {
  if (typeof relative !== "string" || relative.length === 0) return "the path is empty or not a string";
  if (relative.length > MAX_PATH_CHARS) return `the path is longer than ${MAX_PATH_CHARS} characters`;
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
  if (/[\u0000-\u001f\u007f]/.test(relative)) return "the path contains a control character";
  if (relative.includes("\\")) return "the path uses a backslash";
  if (relative.includes(":")) return "the path names a drive or a data stream (\":\")";
  if (relative.startsWith("/")) return "the path is absolute";
  const segments = relative.split("/");
  for (const segment of segments) {
    if (segment === "") return "the path has an empty segment";
    if (segment === "." || segment === "..") return "the path leaves the model folder";
    if (!SEGMENT.test(segment)) return `the segment ${JSON.stringify(segment)} has an unsupported character`;
    if (/[. ]$/.test(segment)) return `the segment ${JSON.stringify(segment)} ends with a dot or space`;
    if (DEVICE.test(segment)) return `the segment ${JSON.stringify(segment)} is a Windows device name`;
  }
  if (reserved.some((name) => segments[0]!.toLowerCase() === name.toLowerCase())) {
    return `the path ${JSON.stringify(relative)} is reserved for the install itself`;
  }
  return null;
}

function checkPin(modelId: string, where: string, repo: unknown, revision: unknown): void {
  if (repo !== undefined && (typeof repo !== "string" || !REPO.test(repo))) {
    throw new WeightsInstallRefused(modelId, `${where} has a malformed repo ${JSON.stringify(repo)}`);
  }
  if (revision !== undefined && (typeof revision !== "string" || !COMMIT.test(revision))) {
    throw new WeightsInstallRefused(modelId, `${where} has a revision that is not a 40-hex commit`);
  }
}

/**
 * Validate a weights-files spec completely, returning the files it will
 * install. `workDir` is the folder the files land in; every destination must
 * resolve inside it. `reserved` names top-level entries the install writes
 * itself (the model-id marker).
 */
export function validateWeightsInstall(
  spec: ModelSpec,
  workDir: string,
  reserved: readonly string[],
): readonly ModelWeightsFile[] {
  const id = spec.id;
  const safeId = id.replace(/[^A-Za-z0-9._-]/g, "-");
  if (safeId === "" || /^\.+$/.test(safeId) || safeId.startsWith(".")) {
    throw new WeightsInstallRefused(id, "its id maps to an unusable weights folder name");
  }
  checkPin(id, "source", spec.source.repo, spec.source.revision);
  const files = spec.weights?.files;
  if (!Array.isArray(files) || files.length === 0) {
    throw new WeightsInstallRefused(id, "weights.files is missing or empty");
  }
  const seen = new Map<string, string>();
  const root = path.resolve(workDir);
  for (const [index, file] of files.entries()) {
    if (file === null || typeof file !== "object") {
      throw new WeightsInstallRefused(id, `weights.files[${index}] is not an object`);
    }
    const problem = unsafeWeightsPath(file.path, reserved);
    if (problem) throw new WeightsInstallRefused(id, `weights.files[${index}]: ${problem}`);
    if (typeof file.sha256 !== "string" || !SHA256.test(file.sha256)) {
      throw new WeightsInstallRefused(id, `weights file ${file.path} has a malformed sha256`);
    }
    if ((file.repo === undefined) !== (file.revision === undefined)) {
      throw new WeightsInstallRefused(id, `weights file ${file.path} must pin repo and revision together`);
    }
    checkPin(id, `weights file ${file.path}`, file.repo, file.revision);
    // Windows and macOS default volumes compare names without case.
    const key = file.path.toLowerCase();
    const clash = seen.get(key);
    if (clash !== undefined) {
      throw new WeightsInstallRefused(id, `weights files ${clash} and ${file.path} name the same destination`);
    }
    for (const [other, original] of seen) {
      if (other.startsWith(`${key}/`) || key.startsWith(`${other}/`)) {
        throw new WeightsInstallRefused(id, `weights file ${file.path} conflicts with ${original} (a file and a folder of one name)`);
      }
    }
    seen.set(key, file.path);
    const dest = path.resolve(root, ...file.path.split("/"));
    if (!dest.startsWith(root + path.sep)) {
      throw new WeightsInstallRefused(id, `weights file ${file.path} resolves outside the model folder`);
    }
  }
  return files;
}
