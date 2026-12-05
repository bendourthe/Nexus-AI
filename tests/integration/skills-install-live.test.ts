/**
 * Opt-in live HTTPS qualification of `nexus skills install/list/remove`.
 *
 * Runs only when NEXUS_LIVE_SKILL_INSTALL=1 because it contacts
 * raw.githubusercontent.com. The source is pinned to a published commit and
 * a SHA-256, and every write goes to a temporary NEXUS_HOME.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const LIVE = process.env["NEXUS_LIVE_SKILL_INSTALL"] === "1";
const CLI = path.resolve(__dirname, "..", "..", "bin", "nexus.mjs");
const BASE = "https://raw.githubusercontent.com/bendourthe/Nexus-AI/d3505880814cafd7dca9491d843ca29c7776f43b/modules/coding/skills/catalog/analyze-codebase";
const SHA256 = "de60c9f9645a84bc701aae3d94804d23b89f5a85f03aedcb33a8090266127b24";

let home: string;

function cli(...args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      env: { ...process.env, NEXUS_HOME: home, NEXUS_AI_HOME: path.join(home, "hub") },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
      windowsHide: true,
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failed.status ?? -1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}

function files(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
}

describe.skipIf(!LIVE)("live HTTPS skill install (opt-in)", () => {
  beforeAll(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-live-skill-")); });
  afterAll(() => { fs.rmSync(home, { recursive: true, force: true }); });

  it("installs the pinned source, lists it, keeps it on a failed update, and removes it", () => {
    const installed = cli("skills", "install", "user/analyze-codebase", "--from", `${BASE}/SKILL.md`, "--sha256", SHA256, "--json");
    expect(installed.status).toBe(0);
    const target = JSON.parse(installed.stdout).writtenTo as string;
    expect(createHash("sha256").update(fs.readFileSync(target)).digest("hex")).toBe(SHA256);

    const listed = cli("skills", "list", "--namespace", "user", "--json");
    expect(JSON.parse(listed.stdout.trim())).toEqual({ name: "analyze-codebase", namespace: "user", contentHash: SHA256 });

    const failedUpdate = cli("skills", "install", "user/analyze-codebase", "--from", `${BASE}/MISSING-SKILL.md`, "--overwrite", "--json");
    expect(failedUpdate.status).toBe(1);
    expect(failedUpdate.stderr).toContain("fetch-failed");
    expect(createHash("sha256").update(fs.readFileSync(target)).digest("hex")).toBe(SHA256);
    expect(files(path.join(home, "skills"))).toEqual([path.join("user", "analyze-codebase", "SKILL.md")]);

    expect(cli("skills", "remove", "nexus-hub/analyze-codebase", "--json").status).toBe(2);
    expect(cli("skills", "remove", "user/analyze-codebase", "--json").status).toBe(0);
    expect(files(path.join(home, "skills"))).toEqual([]);
  });

  it("refuses a blocked host and a wrong digest with zero writes", () => {
    expect(cli("skills", "install", "user/blocked", "--from", "https://evil.example/SKILL.md", "--json").status).toBe(1);
    expect(cli("skills", "install", "user/digest", "--from", `${BASE}/SKILL.md`, "--sha256", "0".repeat(64), "--json").status).toBe(1);
    expect(files(path.join(home, "skills"))).toEqual([]);
  });
});
