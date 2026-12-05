/**
 * v2.17.0 T041 (DF-59) -- opt-in live check with the REAL synced Nexus-Hub
 * hook `git-guardrails` (not a fixture), selected and granted for a temporary
 * workspace, dispatched through the sidecar's run_terminal tool.
 *
 * Runs only with NEXUS_HUB_HOOK_LIVE=1 and a synced catalog at
 * ~/.nexus-ai/catalog/hooks. The catalog hooks folder is copied into a
 * temporary home, so the user's grants and catalog are never touched.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { grantHubHook } from "../../core/skills/HubHookRunner.js";
import { createHeadlessTools } from "../../modules/coding/runtime/headlessTools.js";

const REAL_HOOKS = path.join(os.homedir(), ".nexus-ai", "catalog", "hooks");
const LIVE = process.env["NEXUS_HUB_HOOK_LIVE"] === "1" && fs.existsSync(REAL_HOOKS);
const HOME_KEY = process.platform === "win32" ? "USERPROFILE" : "HOME";

describe.skipIf(!LIVE)("live Hub hook through run_terminal", () => {
  let base: string;
  let workspace: string;
  let prevHome: string | undefined;
  const observed: Record<string, unknown> = {};

  beforeAll(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hub-hook-live-")));
    const hooks = path.join(base, "home", ".nexus-ai", "catalog", "hooks");
    fs.mkdirSync(hooks, { recursive: true });
    fs.cpSync(REAL_HOOKS, hooks, { recursive: true });
    workspace = path.join(base, "workspace");
    fs.mkdirSync(path.join(workspace, ".nexus"), { recursive: true });
    fs.writeFileSync(path.join(workspace, ".nexus", "hooks.json"), JSON.stringify({ preToolUse: ["git-guardrails"] }));
    prevHome = process.env[HOME_KEY];
    process.env[HOME_KEY] = path.join(base, "home");
    const grant = grantHubHook(workspace, "git-guardrails");
    observed["grant"] = { file: path.basename(grant.file), sha256: grant.sha256, interpreter: grant.interpreter };
  });

  afterAll(() => {
    if (prevHome === undefined) delete process.env[HOME_KEY];
    else process.env[HOME_KEY] = prevHome;
    const out = process.env["NEXUS_HUB_HOOK_LIVE_OUT"];
    if (out) fs.writeFileSync(path.join(out, "observations-hook.json"), JSON.stringify(observed, null, 2));
    fs.rmSync(base, { recursive: true, force: true });
  });

  const terminal = () =>
    createHeadlessTools({ guards: { confirm: async () => true } }).find((t) => t.name === "run_terminal")!;

  it("the real git-guardrails hook blocks a force push before it runs", async () => {
    const started = Date.now();
    const result = await terminal().execute({ command: "git push --force origin main" }, { workdir: workspace });
    observed["forcePush"] = { success: result.success, error: result.error, ms: Date.now() - started };
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/hook "git-guardrails" blocked the call/);
  }, 60_000);

  it("the real git-guardrails hook allows a harmless git command", async () => {
    const started = Date.now();
    const result = await terminal().execute({ command: "git --version" }, { workdir: workspace });
    observed["gitVersion"] = { success: result.success, output: String(result.output).slice(0, 80), ms: Date.now() - started };
    expect(result.success).toBe(true);
    expect(String(result.output)).toMatch(/git version/);
  }, 60_000);
});
