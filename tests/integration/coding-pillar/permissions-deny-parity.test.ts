/**
 * v2.17.0 T006 (WN-24) -- one `.nexus/permissions.deny` verdict per call in
 * every channel. The same real deny file and the same calls go through the
 * VS Code `ToolRegistry` (live roots) and the default headless tools used by
 * the CLI, optimizer and golden driver (and wrapped by the desktop sidecar).
 * Handlers that would cause effects are spies or injected executors; the deny
 * decision itself is the shipping gate in both channels.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BrowserDriver } from "../../../modules/coding/browser/types.js";
import { createHeadlessTools, type HeadlessExec } from "../../../modules/coding/runtime/headlessTools.js";
import { ToolRegistry } from "../../../modules/coding/tools/ToolRegistry.js";
import type { ToolName } from "../../../modules/coding/tools/types.js";

const DENY = [
  "# operator rules",
  "read_file: secret/**",
  "write_file: build/**",
  "run_terminal: git push *",
  "browser_navigate: https://evil.example/*",
].join("\n");

interface Case {
  readonly label: string;
  readonly tool: string;
  readonly args: (root: string) => Record<string, unknown>;
  readonly denied: boolean;
}

const CASES: readonly Case[] = [
  { label: "read allowed path", tool: "read_file", args: () => ({ path: "notes/a.md" }), denied: false },
  { label: "read denied path", tool: "read_file", args: () => ({ path: "secret/b.md" }), denied: true },
  { label: "read denied absolute path", tool: "read_file", args: (root) => ({ path: path.join(root, "secret", "b.md") }), denied: true },
  { label: "write denied path", tool: "write_file", args: () => ({ path: "build/out.txt", content: "x" }), denied: true },
  { label: "write allowed path", tool: "write_file", args: () => ({ path: "src/out.txt", content: "x" }), denied: false },
  { label: "terminal denied command", tool: "run_terminal", args: () => ({ command: "git push origin main" }), denied: true },
  { label: "terminal touches denied write path", tool: "run_terminal", args: () => ({ command: "echo x > build/out.txt" }), denied: true },
  { label: "terminal allowed command", tool: "run_terminal", args: () => ({ command: "git status" }), denied: false },
  { label: "browser denied url", tool: "browser_navigate", args: () => ({ url: "https://evil.example/login" }), denied: true },
  { label: "browser allowed url", tool: "browser_navigate", args: () => ({ url: "https://docs.example/start" }), denied: false },
];

const DENY_TEXT = /permissions\.deny/;

describe("permissions.deny parity across VS Code and headless channels (T006)", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-deny-parity-"));
    for (const dir of ["notes", "secret", "build", "src", ".nexus"]) fs.mkdirSync(path.join(root, dir));
    fs.writeFileSync(path.join(root, "notes", "a.md"), "notes");
    fs.writeFileSync(path.join(root, "secret", "b.md"), "private");
    fs.writeFileSync(path.join(root, ".nexus", "permissions.deny"), DENY);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  async function vscodeVerdicts(): Promise<Record<string, boolean>> {
    const registry = new ToolRegistry();
    const handlers = new Map<string, ReturnType<typeof vi.fn>>();
    for (const tool of new Set(CASES.map((c) => c.tool))) {
      const execute = vi.fn(async () => ({ id: "", success: true, output: "ran" }));
      handlers.set(tool, execute);
      registry.register(tool as ToolName, { execute });
    }
    registry.setPermissionsDenyRoots(() => [root]);
    const verdicts: Record<string, boolean> = {};
    for (const c of CASES) {
      const before = handlers.get(c.tool)!.mock.calls.length;
      const result = await registry.execute({ id: "1", tool: c.tool as ToolName, parameters: c.args(root) });
      const ran = handlers.get(c.tool)!.mock.calls.length > before;
      verdicts[c.label] = !result.success && DENY_TEXT.test(result.error ?? "") && !ran;
    }
    return verdicts;
  }

  async function headlessVerdicts(): Promise<{ verdicts: Record<string, boolean>; exec: ReturnType<typeof vi.fn>; driver: Record<string, ReturnType<typeof vi.fn>> }> {
    const exec = vi.fn<Parameters<HeadlessExec>, ReturnType<HeadlessExec>>(async () => ({ code: 0, stdout: "ok", stderr: "" }));
    const page = { url: "", title: "", text: "" };
    const driver = {
      navigate: vi.fn(async () => page),
      click: vi.fn(async () => page),
      type: vi.fn(async () => page),
      snapshot: vi.fn(async () => page),
      close: vi.fn(async () => undefined),
    };
    const tools = createHeadlessTools({
      guards: { confirm: async () => true },
      exec,
      browserEnabled: true,
      browserDriver: { userDataDir: path.join(root, "browser"), ...driver } as unknown as BrowserDriver,
    });
    const verdicts: Record<string, boolean> = {};
    for (const c of CASES) {
      const tool = tools.find((t) => t.name === c.tool);
      expect(tool, c.tool).toBeDefined();
      const result = await tool!.execute(c.args(root), { workdir: root, workspaceRoots: [root] });
      verdicts[c.label] = !result.success && DENY_TEXT.test(result.error ?? "");
    }
    return { verdicts, exec, driver };
  }

  it("returns the same verdict for every call in both channels", async () => {
    const expected = Object.fromEntries(CASES.map((c) => [c.label, c.denied]));
    const vscode = await vscodeVerdicts();
    const { verdicts: headless, exec, driver } = await headlessVerdicts();

    expect(vscode).toEqual(expected);
    expect(headless).toEqual(expected);
    // Denied calls had no effect in the headless channel either.
    expect(exec.mock.calls.map((call) => call[0])).toEqual(["git status"]);
    expect(driver.navigate.mock.calls.map((call) => call[0])).toEqual(["https://docs.example/start"]);
    expect(fs.existsSync(path.join(root, "build", "out.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(root, "src", "out.txt"), "utf8")).toBe("x");
  });

  it("applies a deny file edit to the very next headless call", async () => {
    const [read] = createHeadlessTools({ guards: { confirm: async () => true } }).filter((t) => t.name === "read_file");
    const ctx = { workdir: root, workspaceRoots: [root] };
    expect((await read!.execute({ path: "notes/a.md" }, ctx)).success).toBe(true);
    fs.appendFileSync(path.join(root, ".nexus", "permissions.deny"), "\nread_file: notes/**\n");
    const denied = await read!.execute({ path: "notes/a.md" }, ctx);
    expect(denied.success).toBe(false);
    expect(denied.error).toContain("permissions.deny line 6");
  });

  it("refuses before the approval prompt in the headless channel", async () => {
    const confirm = vi.fn(async () => true);
    const [write] = createHeadlessTools({ guards: { confirm } }).filter((t) => t.name === "write_file");
    const result = await write!.execute({ path: "build/out.txt", content: "x" }, { workdir: root, workspaceRoots: [root] });
    expect(result.success).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });
});
