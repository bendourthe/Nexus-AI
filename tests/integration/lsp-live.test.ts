/**
 * v2.17.0 T039 -- opt-in live LSP qualification (DF-255#4, DF-256#1).
 *
 * Runs only when NEXUS_LSP_LIVE_DIR points at a folder holding pinned,
 * separately provisioned servers:
 *   ts/node_modules/.bin/typescript-language-server(.cmd)
 *   py/Scripts/pylsp(.exe)   or   py/bin/pylsp
 *   ra/rust-analyzer(.exe)
 * Each real server goes through initialize, didOpen, definition, references
 * and shutdown on a two-file project. Nothing is installed by this test.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LspClient, type LspLanguage, type LspServerConfig } from "../../core/coding/lsp/LspClient.js";

const LIVE = process.env["NEXUS_LSP_LIVE_DIR"];
const win = process.platform === "win32";

function firstExisting(...candidates: string[]): string {
  return candidates.find((c) => fs.existsSync(c)) ?? candidates[0]!;
}

function servers(dir: string): Record<LspLanguage, LspServerConfig> {
  return {
    typescript: {
      displayName: "typescript-language-server",
      command: firstExisting(path.join(dir, "ts/node_modules/.bin/typescript-language-server" + (win ? ".cmd" : ""))),
      args: ["--stdio"],
    },
    python: {
      displayName: "python-lsp-server (pylsp)",
      command: firstExisting(path.join(dir, "py/Scripts/pylsp.exe"), path.join(dir, "py/bin/pylsp")),
      args: [],
    },
    rust: {
      displayName: "rust-analyzer",
      command: path.join(dir, "ra/rust-analyzer" + (win ? ".exe" : "")),
      args: [],
    },
  };
}

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "nexus-lsp-live-"));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  return root;
}

const clients: LspClient[] = [];
const roots: string[] = [];
afterAll(async () => {
  for (const c of clients) await c.shutdown();
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

/** Retry a read-only query while the server is still indexing. */
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms: number): Promise<T> {
  const end = Date.now() + ms;
  let last = await fn();
  while (!ok(last) && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 1000));
    last = await fn();
  }
  return last;
}

const cases: { language: LspLanguage; files: Record<string, string>; caller: string; callLine: number; callCol: number; defFile: string }[] = [
  {
    language: "typescript",
    files: {
      "package.json": "{\"name\":\"lsp-live\",\"private\":true}\n",
      "tsconfig.json": "{\"compilerOptions\":{\"strict\":true}}\n",
      "a.ts": "export function helper(): number {\n  return 1;\n}\n",
      "b.ts": "import { helper } from \"./a\";\nexport const value = helper();\n",
    },
    caller: "b.ts",
    callLine: 1,
    callCol: 22,
    defFile: "a.ts",
  },
  {
    language: "python",
    files: {
      "pyproject.toml": "[project]\nname = \"lsp-live\"\nversion = \"0.0.0\"\n",
      "mod_a.py": "def helper():\n    return 1\n",
      "mod_b.py": "from mod_a import helper\n\nvalue = helper()\n",
    },
    caller: "mod_b.py",
    callLine: 2,
    callCol: 9,
    defFile: "mod_a.py",
  },
  {
    language: "rust",
    files: {
      "Cargo.toml": "[package]\nname = \"lsp_live\"\nversion = \"0.0.0\"\nedition = \"2021\"\n\n[lib]\npath = \"src/lib.rs\"\n",
      "src/lib.rs": "mod util;\npub fn value() -> i32 {\n    util::helper()\n}\n",
      "src/util.rs": "pub fn helper() -> i32 {\n    1\n}\n",
    },
    caller: "src/lib.rs",
    callLine: 2,
    callCol: 10,
    defFile: "src/util.rs",
  },
];

describe.skipIf(!LIVE)("live LSP definition and references", () => {
  for (const c of cases) {
    it(`${c.language}: definition and references through a real server`, async () => {
      const root = project(c.files);
      roots.push(root);
      const client = new LspClient({ servers: servers(LIVE!), requestTimeoutMs: 60_000 });
      clients.push(client);
      const callerPath = path.join(root, c.caller);
      const req = {
        language: c.language,
        filePath: callerPath,
        line: c.callLine,
        column: c.callCol,
        fileContents: fs.readFileSync(callerPath, "utf8"),
      };
      // A server may answer with the import binding until the target module
      // is loaded into its project, so wait for the resolved declaration.
      const inDefFile = (uri: string) => decodeURIComponent(uri).replace(/\\/g, "/").endsWith(c.defFile);
      const def = await until(
        () => client.definition(req),
        (r) => r.ok && r.locations.some((l) => inDefFile(l.uri)),
        90_000,
      );
      expect(def.ok, def.ok ? "" : def.error).toBe(true);
      const defFiles = def.ok ? def.locations.map((l) => `${decodeURIComponent(l.uri)}:${l.range.start.line}`) : [];
      expect(defFiles.some((f) => f.replace(/\\/g, "/").split(":").slice(0, -1).join(":").endsWith(c.defFile)), JSON.stringify(defFiles)).toBe(true);
      const refs = await until(
        () => client.references({ ...req, includeDeclaration: true }),
        (r) => r.ok && r.locations.length >= 2,
        90_000,
      );
      expect(refs.ok, refs.ok ? "" : refs.error).toBe(true);
      const files = refs.ok ? refs.locations.map((l) => decodeURIComponent(l.uri).replace(/\\/g, "/")) : [];
      expect(files.some((f) => f.endsWith(c.defFile))).toBe(true);
      expect(files.some((f) => f.endsWith(c.caller))).toBe(true);
      await client.shutdown();
      expect(client.isServerAvailable(c.language)).toBe(true);
    }, 240_000);
  }
});
