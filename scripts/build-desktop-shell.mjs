import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { captureSourceSnapshot, writeSourceStamp } from "./desktop-source-stamp.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const desktop = path.join(repoRoot, "desktop"), tauriRoot = path.join(desktop, "src-tauri");

/** @param {string[]} args @param {string} option */
function optionValue(args, option) {
  const inline = args.find(value => value.startsWith(option + "="));
  if (inline) return inline.slice(option.length + 1);
  const index = args.indexOf(option);
  return index < 0 ? undefined : args[index + 1];
}

/** Build source first; a stamp is emitted only for a successful release NSIS. */
export function buildDesktopShell(args = process.argv.slice(2)) {
  const before = captureSourceSnapshot(repoRoot);
  const targetDir = process.env.CARGO_TARGET_DIR ? path.resolve(tauriRoot, process.env.CARGO_TARGET_DIR) : path.join(tauriRoot, "target");
  fs.mkdirSync(targetDir, { recursive: true });
  const lock = path.join(targetDir, ".desktop-source-build.lock"), token = randomUUID();
  let fd;
  try { fd = fs.openSync(lock, "wx"); }
  catch (error) { throw new Error(`Desktop build is busy or was interrupted. Check ${lock} before retrying.`, { cause: error }); }
  const bundles = optionValue(args, "--bundles");
  const wantsStamp = process.platform === "win32" && !args.includes("--no-bundle") && !args.includes("--debug") && (!bundles || bundles.split(",").some(value => value === "nsis" || value === "all"));
  const target = optionValue(args, "--target");
  const nsis = path.join(targetDir, ...(target ? [target] : []), "release", "bundle", "nsis");
  /** @type {{original: string, backup: string}[]} */
  const previous = [];
  try {
    fs.writeFileSync(fd, token);
    const require = createRequire(path.join(desktop, "package.json"));
    const cli = require.resolve("@tauri-apps/cli/tauri.js");
    if (wantsStamp && fs.existsSync(nsis)) {
      for (const name of fs.readdirSync(nsis).filter(name => name.endsWith("-setup.exe") && name.includes(`_${before.version}_`))) {
        const original = path.join(nsis, name), backup = `${original}.previous-${token}`;
        fs.renameSync(original, backup);
        previous.push({ original, backup });
      }
    }
    const result = spawnSync(process.execPath, [cli, "build", ...args], { cwd: desktop, windowsHide: true, stdio: "inherit" });
    if (result.error) throw new Error(`Desktop builder could not start: ${result.error.message}`);
    if (result.status !== 0) return result.status ?? 1;
    if (!wantsStamp) return 0;
    const candidates = fs.readdirSync(nsis).filter(name => name.endsWith("-setup.exe") && name.includes(`_${before.version}_`));
    if (candidates.length !== 1) throw new Error(`Expected one current desktop NSIS bundle for ${before.version}; found ${candidates.length}. No source stamp was written.`);
    const candidate = candidates[0];
    if (!candidate) throw new Error("Desktop NSIS candidate is missing.");
    const recorded = writeSourceStamp(repoRoot, path.join(nsis, candidate), before);
    console.log(`Desktop source stamp written: ${recorded.path}`);
    return 0;
  } finally {
    for (const { original, backup } of previous) {
      if (!fs.existsSync(original)) fs.renameSync(backup, original);
      else fs.unlinkSync(backup);
    }
    fs.closeSync(fd);
    if (fs.existsSync(lock) && fs.readFileSync(lock, "utf8") === token) fs.unlinkSync(lock);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = buildDesktopShell(); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
