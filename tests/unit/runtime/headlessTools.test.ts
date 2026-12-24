import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createHeadlessTools,
  resolveInsideWorkdir,
  resolveInsideWorkspaceRoots,
  type HeadlessExec,
  type HeadlessTool,
} from "../../../modules/coding/runtime/headlessTools.js";

// These tool-behavior fixtures provide explicit approval; host absence is tested in headlessGuards.
function createApprovedTools(options: Parameters<typeof createHeadlessTools>[0] = {}): HeadlessTool[] {
  return createHeadlessTools({ guards: { confirm: async () => true }, ...options });
}

let workdir: string;

beforeEach(async () => {
  workdir = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-headless-tools-"));
});

afterEach(async () => {
  await fsp.rm(workdir, { recursive: true, force: true });
});

function tool(tools: HeadlessTool[], name: string): HeadlessTool {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool named ${name}`);
  return t;
}

describe("resolveInsideWorkdir", () => {
  it("resolves a relative path inside the root", () => {
    const abs = resolveInsideWorkdir(workdir, "sub/file.ts");
    expect(abs.startsWith(fs.realpathSync(workdir))).toBe(true);
  });

  it("throws on a parent-traversal escape", () => {
    expect(() => resolveInsideWorkdir(workdir, "../escape.ts")).toThrow(/outside/);
  });

  it("throws on an absolute path outside the root", () => {
    const outside = path.join(os.tmpdir(), "nexus-outside-xyz.ts");
    expect(() => resolveInsideWorkdir(workdir, outside)).toThrow(/outside/);
  });

  it("throws on an empty path", () => {
    expect(() => resolveInsideWorkdir(workdir, "")).toThrow(/required/);
  });

  it("uses the primary root for relative paths and permits an absolute secondary root", async () => {
    const second = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-headless-second-"));
    try {
      expect(resolveInsideWorkspaceRoots(workdir, [workdir, second], "relative.txt"))
        .toBe(path.join(fs.realpathSync(workdir), "relative.txt"));
      expect(resolveInsideWorkspaceRoots(workdir, [workdir, second], path.join(second, "absolute.txt")))
        .toBe(path.join(fs.realpathSync(second), "absolute.txt"));
    } finally {
      await fsp.rm(second, { recursive: true, force: true });
    }
  });

  it("resolves symlinks before rejecting an escape from all selected roots", async () => {
    const outside = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-headless-outside-"));
    const link = path.join(workdir, "outside-link");
    try {
      await fsp.symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
      expect(() => resolveInsideWorkspaceRoots(workdir, [workdir], path.join(link, "escape.txt")))
        .toThrow(/outside the selected workspace roots/);
    } finally {
      await fsp.rm(outside, { recursive: true, force: true });
    }
  });
});

describe("createHeadlessTools -- file tools", () => {
  it("exposes the canonical tool vocabulary", () => {
    const names = createApprovedTools().map((t) => t.name).sort();
    expect(names).toEqual(
      [
        "create_file",
        "delete_file",
        "edit_file",
        "grep_codebase",
        "hash_file",
        "list_directory",
        "read_file",
        "run_terminal",
        "watch_path",
        "write_file",
      ].sort(),
    );
  });

  it("write_file then read_file round-trips through a nested dir", async () => {
    const tools = createApprovedTools();
    const w = await tool(tools, "write_file").execute(
      { path: "src/a.ts", content: "hello" },
      { workdir },
    );
    expect(w.success).toBe(true);
    const r = await tool(tools, "read_file").execute({ path: "src/a.ts" }, { workdir });
    expect(r.success).toBe(true);
    expect(r.output).toBe("hello");
  });

  it("create_file fails when the file already exists", async () => {
    const tools = createApprovedTools();
    await tool(tools, "create_file").execute({ path: "x.ts", content: "1" }, { workdir });
    const again = await tool(tools, "create_file").execute(
      { path: "x.ts", content: "2" },
      { workdir },
    );
    expect(again.success).toBe(false);
  });

  it("edit_file replaces the first occurrence and fails when old_text is absent", async () => {
    const tools = createApprovedTools();
    await tool(tools, "write_file").execute({ path: "e.ts", content: "TODO here" }, { workdir });
    const edited = await tool(tools, "edit_file").execute(
      { path: "e.ts", old_text: "TODO", new_text: "DONE" },
      { workdir },
    );
    expect(edited.success).toBe(true);
    const r = await tool(tools, "read_file").execute({ path: "e.ts" }, { workdir });
    expect(r.output).toBe("DONE here");
    const miss = await tool(tools, "edit_file").execute(
      { path: "e.ts", old_text: "NOPE", new_text: "X" },
      { workdir },
    );
    expect(miss.success).toBe(false);
  });

  it("delete_file removes a file and errors on a missing one", async () => {
    const tools = createApprovedTools();
    await tool(tools, "write_file").execute({ path: "d.ts", content: "1" }, { workdir });
    const del = await tool(tools, "delete_file").execute({ path: "d.ts" }, { workdir });
    expect(del.success).toBe(true);
    expect(fs.existsSync(path.join(workdir, "d.ts"))).toBe(false);
    const again = await tool(tools, "delete_file").execute({ path: "d.ts" }, { workdir });
    expect(again.success).toBe(false);
  });

  it("list_directory lists entries and defaults to the root", async () => {
    const tools = createApprovedTools();
    await tool(tools, "write_file").execute({ path: "f.ts", content: "1" }, { workdir });
    await fsp.mkdir(path.join(workdir, "dir"));
    const listed = await tool(tools, "list_directory").execute({}, { workdir });
    expect(listed.success).toBe(true);
    expect(listed.output).toContain("- f.ts");
    expect(listed.output).toContain("d dir");
  });

  it("grep_codebase finds a literal match and skips node_modules", async () => {
    const tools = createApprovedTools();
    await tool(tools, "write_file").execute(
      { path: "src/hit.ts", content: "const needle = 1;" },
      { workdir },
    );
    await fsp.mkdir(path.join(workdir, "node_modules", "pkg"), { recursive: true });
    await fsp.writeFile(path.join(workdir, "node_modules", "pkg", "z.ts"), "needle", "utf8");
    const res = await tool(tools, "grep_codebase").execute({ pattern: "needle" }, { workdir });
    expect(res.output).toContain("src/hit.ts:1");
    expect(res.output).not.toContain("node_modules");
  });

  it("refuses a traversal write (fail-closed)", async () => {
    const tools = createApprovedTools();
    const res = await tool(tools, "write_file").execute(
      { path: "../escape.ts", content: "x" },
      { workdir },
    );
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/outside/);
  });

  it("writes to a selected secondary root but rejects it after removal from the snapshot", async () => {
    const second = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-headless-write-second-"));
    try {
      const tools = createApprovedTools();
      const target = path.join(second, "secondary.txt");
      const allowed = await tool(tools, "write_file").execute(
        { path: target, content: "ok" },
        { workdir, workspaceRoots: Object.freeze([workdir, second]) },
      );
      expect(allowed.success).toBe(true);
      const removed = await tool(tools, "write_file").execute(
        { path: target, content: "blocked" },
        { workdir, workspaceRoots: Object.freeze([workdir]) },
      );
      expect(removed.success).toBe(false);
      expect(removed.error).toMatch(/outside the selected workspace roots/);
    } finally {
      await fsp.rm(second, { recursive: true, force: true });
    }
  });
});

describe("createHeadlessTools -- run_terminal", () => {
  it("reports success on exit code 0 via the injected exec", async () => {
    const exec: HeadlessExec = async (command, cwd) => ({
      code: 0,
      stdout: `ran ${command} in ${path.basename(cwd)}`,
      stderr: "",
    });
    const tools = createApprovedTools({ exec });
    const res = await tool(tools, "run_terminal").execute({ command: "echo hi" }, { workdir });
    expect(res.success).toBe(true);
    expect(res.output).toContain("stdout:");
    expect(res.output).toContain("exit code: 0");
  });

  it("reports failure on a non-zero exit code", async () => {
    const exec: HeadlessExec = async () => ({ code: 1, stdout: "", stderr: "boom" });
    const tools = createApprovedTools({ exec });
    const res = await tool(tools, "run_terminal").execute({ command: "false" }, { workdir });
    expect(res.success).toBe(false);
    expect(res.output).toContain("stderr:");
  });

  it("caps oversized terminal output", async () => {
    const exec: HeadlessExec = async () => ({ code: 0, stdout: "A".repeat(5000), stderr: "" });
    const tools = createApprovedTools({ exec, byteCap: 1000 });
    const res = await tool(tools, "run_terminal").execute({ command: "x" }, { workdir });
    expect(res.output).toContain("[truncated");
  });

  it("allows terminal cwd in a selected secondary root and forwards the immutable root set", async () => {
    const second = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-terminal-second-"));
    try {
      let seenCwd = "";
      let seenRoots: readonly string[] = [];
      const exec: HeadlessExec = async (_command, cwd, _signal, _timeout, roots) => {
        seenCwd = cwd;
        seenRoots = roots ?? [];
        return { code: 0, stdout: "", stderr: "" };
      };
      const roots = Object.freeze([workdir, second]);
      const res = await tool(createApprovedTools({ exec }), "run_terminal").execute(
        { command: "pwd", cwd: second },
        { workdir, workspaceRoots: roots },
      );
      expect(res.success).toBe(true);
      expect(seenCwd).toBe(fs.realpathSync(second));
      expect(seenRoots).toEqual(roots);
    } finally {
      await fsp.rm(second, { recursive: true, force: true });
    }
  });
});

describe("createHeadlessTools -- parse_document", () => {
  it("omits parse_document when no parser is supplied", () => {
    expect(createApprovedTools().map((t) => t.name)).not.toContain("parse_document");
  });

  it("omits parse_document when the flag is off even if a parser exists", () => {
    const tools = createApprovedTools({
      parseDocumentEnabled: false,
      documentParser: {
        parse: async () => ({ engine: "stub", text: "t", markdown: null, pageCount: 1 }),
      },
    });
    expect(tools.map((t) => t.name)).not.toContain("parse_document");
  });

  it("hands the parser base64 only and redacts secrets in the output", async () => {
    const seen: string[] = [];
    const tools = createApprovedTools({
      documentParser: {
        parse: async (documentBase64) => {
          seen.push(documentBase64);
          return {
            engine: "stub",
            text: "Key: ghp_0123456789abcdefghijklmnopqrstuvwxyz end",
            markdown: null,
            pageCount: 1,
          };
        },
      },
    });
    await fsp.writeFile(path.join(workdir, "invoice.pdf"), "%PDF-1.7 fake");
    const res = await tool(tools, "parse_document").execute({ path: "invoice.pdf" }, { workdir });
    expect(res.success).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(Buffer.from("%PDF-1.7 fake").toString("base64"));
    expect(res.output).not.toContain("ghp_0123456789abcdef");
  });

  // v2.17.0 T093 (DF-147): the headless twin states truncation the same way.
  it("states the true total when the page cap stopped the parse", async () => {
    const tools = createApprovedTools({
      documentParser: {
        parse: async () => ({
          engine: "stub",
          text: "Chapter one.",
          markdown: null,
          pageCount: 50,
          pagesParsed: 50,
          totalPages: 230,
          partial: true,
        }),
      },
    });
    await fsp.writeFile(path.join(workdir, "book.pdf"), "%PDF-1.7 fake");
    const res = await tool(tools, "parse_document").execute({ path: "book.pdf" }, { workdir });
    expect(res.output).toContain("(50 of 230 page(s); truncated at the page cap)");
  });
});

describe("createHeadlessTools -- credential isolation (v2.21.6 T003)", () => {
  const probeCmd =
    'node -e "process.stdout.write(JSON.stringify({sentinel:Boolean(process.env.NEXUS_SYNTHETIC_API_KEY),safe:Boolean(process.env.NEXUS_SAFE_CONTROL)}))"';

  it("scrubs matched keys from real headless child processes by default while keeping safe controls", async () => {
    const sentinel = `synth-headless-${Date.now()}`;
    process.env.NEXUS_SYNTHETIC_API_KEY = sentinel;
    process.env.NEXUS_SAFE_CONTROL = "safe-present";
    try {
      const tools = createApprovedTools({ compressTerminalOutput: false });
      const res = await tool(tools, "run_terminal").execute({ command: probeCmd }, { workdir });
      expect(res.success).toBe(true);
      expect(res.output).toContain('"sentinel":false');
      expect(res.output).toContain('"safe":true');
      expect(res.output).not.toContain(sentinel);
    } finally {
      delete process.env.NEXUS_SYNTHETIC_API_KEY;
      delete process.env.NEXUS_SAFE_CONTROL;
    }
  });

  it("exposes the sentinel only when envScrub is explicitly disabled (negative control)", async () => {
    const sentinel = `synth-headless-off-${Date.now()}`;
    process.env.NEXUS_SYNTHETIC_API_KEY = sentinel;
    process.env.NEXUS_SAFE_CONTROL = "safe-present";
    try {
      const tools = createApprovedTools({ compressTerminalOutput: false, envScrub: false });
      const res = await tool(tools, "run_terminal").execute({ command: probeCmd }, { workdir });
      expect(res.success).toBe(true);
      expect(res.output).toContain('"sentinel":true');
      expect(res.output).toContain('"safe":true');
    } finally {
      delete process.env.NEXUS_SYNTHETIC_API_KEY;
      delete process.env.NEXUS_SAFE_CONTROL;
    }
  });

  it("honors envScrubAllowlist for explicitly permitted keys", async () => {
    process.env.NEXUS_SYNTHETIC_API_KEY = "allowlisted-synth";
    process.env.NEXUS_SAFE_CONTROL = "safe-present";
    try {
      const tools = createApprovedTools({
        compressTerminalOutput: false,
        envScrubAllowlist: ["NEXUS_SYNTHETIC_API_KEY"],
      });
      const res = await tool(tools, "run_terminal").execute({ command: probeCmd }, { workdir });
      expect(res.success).toBe(true);
      expect(res.output).toContain('"sentinel":true');
      expect(res.output).toContain('"safe":true');
    } finally {
      delete process.env.NEXUS_SYNTHETIC_API_KEY;
      delete process.env.NEXUS_SAFE_CONTROL;
    }
  });

  it("redacts synthetic secret-shaped fixtures in headless terminal stdout, stderr, and error", async () => {
    const fakePat = "ghp_" + "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8";
    const fakeAws = "AKIA" + "IOSFODNN7EXAMPLE";
    const fakeExec: HeadlessExec = async () => ({
      code: 1,
      stdout: `token=${fakePat}`,
      stderr: `aws=${fakeAws}`,
    });
    const tools = createApprovedTools({ exec: fakeExec, compressTerminalOutput: false });
    const res = await tool(tools, "run_terminal").execute({ command: "echo test" }, { workdir });
    expect(res.success).toBe(false);
    expect(res.output).not.toContain(fakePat);
    expect(res.output).not.toContain(fakeAws);
  });
});

describe("createHeadlessTools -- approval target integrity (v2.21.6 T013)", () => {
  it("preserves a competing external edit when target changes while awaiting approval", async () => {
    const file = path.join(workdir, "race.ts");
    await fsp.writeFile(file, "original", "utf8");
    const tools = createHeadlessTools({
      guards: {
        confirm: async () => {
          // Independent writer changes the file while approval is pending.
          await fsp.writeFile(file, "newer external work", "utf8");
          return true;
        },
      },
    });
    const res = await tool(tools, "write_file").execute(
      { path: "race.ts", content: "stale proposed write" },
      { workdir },
    );
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/changed while awaiting approval/i);
    expect(await fsp.readFile(file, "utf8")).toBe("newer external work");
  });

  it("allows an unchanged edit once after approval", async () => {
    const file = path.join(workdir, "clean.ts");
    await fsp.writeFile(file, "const a = 1;\n", "utf8");
    const tools = createApprovedTools();
    const res = await tool(tools, "edit_file").execute(
      { path: "clean.ts", old_text: "const a = 1;", new_text: "const a = 2;" },
      { workdir },
    );
    expect(res.success).toBe(true);
    expect(await fsp.readFile(file, "utf8")).toBe("const a = 2;\n");
  });

  it("refuses create_file when target is created while awaiting approval", async () => {
    const file = path.join(workdir, "raced-new.ts");
    const tools = createHeadlessTools({
      guards: {
        confirm: async () => {
          await fsp.writeFile(file, "external creator", "utf8");
          return true;
        },
      },
    });
    const res = await tool(tools, "create_file").execute(
      { path: "raced-new.ts", content: "agent content" },
      { workdir },
    );
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/created while awaiting approval/i);
    expect(await fsp.readFile(file, "utf8")).toBe("external creator");
  });
});
