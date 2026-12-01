/**
 * v2.4.9 Phase 3 (T019) -- unit tests for the feature-inventory drift gate.
 *
 * The gate exists because `feature_list.json` claimed v0.8.0 against a product
 * shipping 2.4.x and no job read it. These tests hold the two properties that
 * make the gate worth having:
 *
 *   - It fails CLOSED. Malformed JSON, a missing region heading, an empty
 *     region, or a missing file is an error, never a vacuous pass.
 *   - It does not false-pass on changelog prose. README.md carries a ~180-line
 *     "What's new in vX" changelog that names features; a name that appears
 *     only there must not satisfy a region claim.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  analyze,
  analyzeCli,
  cliCommandsInRegion,
  namesInRegion,
  sliceRegion,
} from "../../../scripts/check-feature-drift.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");

const alwaysExists = () => true;
const neverExists = () => false;

/** A minimal README carrying both regions plus a changelog that names features. */
const README = [
  "# Nexus",
  "",
  "## The Four Pillars",
  "",
  "### 1. Agentic AI Coding",
  "Text.",
  "### 2. Local Chatbot Explorer",
  "Text.",
  "",
  "## Project Status",
  "",
  "### What's new in v2.4.1",
  "- GPU scheduler improvements and Motion identity polish.",
  "",
  "## Featured Capabilities",
  "",
  "| Capability | Surface |",
  "|---|---|",
  "| **GPU scheduler** | Prioritizes coding tokens. |",
  "",
  "## Repository Layout",
  "Text.",
].join("\n");

function inventory(features: unknown[], extra: Record<string, unknown> = {}) {
  return JSON.stringify({ ...extra, features });
}

const GOOD_FEATURES = [
  {
    id: "f001",
    name: "Agentic AI Coding",
    region: "readme:four-pillars",
    evidence: "a.ts",
  },
  {
    id: "f002",
    name: "Local Chatbot Explorer",
    region: "readme:four-pillars",
    evidence: "b.ts",
  },
  {
    id: "f003",
    name: "GPU scheduler",
    region: "readme:featured-capabilities",
    evidence: "c.ts",
  },
];

describe("sliceRegion", () => {
  it("stops at the next level-two heading", () => {
    const slice = sliceRegion(README.split("\n"), "## The Four Pillars");
    expect(slice).not.toBeNull();
    expect(slice?.some((l: string) => l.includes("Agentic AI Coding"))).toBe(true);
    expect(slice?.some((l: string) => l.includes("What's new"))).toBe(false);
  });

  it("reports a missing heading instead of returning an empty slice", () => {
    const seen: string[] = [];
    const slice = sliceRegion(README.split("\n"), "## Nope", (m: string) => seen.push(m));
    expect(slice).toBeNull();
    expect(seen.join(" ")).toContain("region heading not found");
  });
});

describe("namesInRegion", () => {
  it("reads numbered headings and bolded table rows, and strips the number", () => {
    const names = namesInRegion([
      "### 1. Agentic AI Coding",
      "### Document parsing (OCR)",
      "| **GPU scheduler** | Prioritizes coding tokens. |",
      "| Capability | Surface |",
      "Prose mentioning GPU scheduler should not match.",
    ]);
    expect(names).toStrictEqual([
      "Agentic AI Coding",
      "Document parsing (OCR)",
      "GPU scheduler",
    ]);
  });
});

describe("analyze", () => {
  it("passes when the inventory and both regions agree", () => {
    const result = analyze({
      inventoryRaw: inventory(GOOD_FEATURES),
      readmeRaw: README,
      exists: alwaysExists,
    });
    expect(result.errors).toStrictEqual([]);
    expect(result.ok).toBe(true);
    expect(result.summary.entries).toBe(3);
  });

  it("fails when an evidence path does not resolve", () => {
    const result = analyze({
      inventoryRaw: inventory(GOOD_FEATURES),
      readmeRaw: README,
      exists: neverExists,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toContain("evidence path does not exist");
  });

  it("fails when the README names a feature the inventory does not carry", () => {
    const result = analyze({
      inventoryRaw: inventory(GOOD_FEATURES.slice(0, 2)),
      readmeRaw: README,
      exists: alwaysExists,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toContain(
      'names "GPU scheduler", which has no entry',
    );
  });

  it("fails when the inventory claims a feature the region does not state", () => {
    const result = analyze({
      inventoryRaw: inventory([
        ...GOOD_FEATURES,
        {
          id: "f004",
          name: "Quantum teleport",
          region: "readme:featured-capabilities",
          evidence: "d.ts",
        },
      ]),
      readmeRaw: README,
      exists: alwaysExists,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toContain("not named in README region");
  });

  it("does NOT accept a name that appears only in the changelog", () => {
    // "Motion identity" is named in the changelog prose and nowhere else. A
    // whole-file match would pass this; a region-bounded match must not.
    const result = analyze({
      inventoryRaw: inventory([
        ...GOOD_FEATURES,
        {
          id: "f004",
          name: "Motion identity",
          region: "readme:featured-capabilities",
          evidence: "d.ts",
        },
      ]),
      readmeRaw: README,
      exists: alwaysExists,
    });
    expect(README).toContain("Motion identity"); // present in the file...
    expect(result.ok).toBe(false); // ...but not in the region.
    expect(result.errors.join("\n")).toContain('"Motion identity": not named in README region');
  });

  it("fails closed on malformed JSON", () => {
    const result = analyze({
      inventoryRaw: '{ "features": [',
      readmeRaw: README,
      exists: alwaysExists,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toContain("not valid JSON");
  });

  it("fails closed on a missing inventory or README", () => {
    expect(
      analyze({ inventoryRaw: null, readmeRaw: README, exists: alwaysExists }).ok,
    ).toBe(false);
    expect(
      analyze({ inventoryRaw: inventory(GOOD_FEATURES), readmeRaw: null, exists: alwaysExists }).ok,
    ).toBe(false);
  });

  it("fails closed on an empty features array", () => {
    const result = analyze({
      inventoryRaw: inventory([]),
      readmeRaw: README,
      exists: alwaysExists,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toContain("no `features` array");
  });

  it("fails closed when a region heading is missing entirely", () => {
    const result = analyze({
      inventoryRaw: inventory(GOOD_FEATURES),
      readmeRaw: README.replace("## Featured Capabilities", "## Renamed Section"),
      exists: alwaysExists,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toContain("region heading not found");
  });

  it("fails closed when a region yields no names, rather than passing vacuously", () => {
    const emptied = README.replace(
      "| **GPU scheduler** | Prioritizes coding tokens. |",
      "Nothing here.",
    );
    const result = analyze({
      inventoryRaw: inventory(GOOD_FEATURES),
      readmeRaw: emptied,
      exists: alwaysExists,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toContain("yielded zero feature names");
  });

  it("rejects a reintroduced version field", () => {
    const result = analyze({
      inventoryRaw: inventory(GOOD_FEATURES, { version: "v0.8.0" }),
      readmeRaw: README,
      exists: alwaysExists,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toContain("carries a `version` field");
  });

  it("rejects a duplicate id and an unknown region", () => {
    const result = analyze({
      inventoryRaw: inventory([
        ...GOOD_FEATURES,
        { id: "f001", name: "GPU scheduler", region: "readme:nope", evidence: "e.ts" },
      ]),
      readmeRaw: README,
      exists: alwaysExists,
    });
    expect(result.ok).toBe(false);
    const joined = result.errors.join("\n");
    expect(joined).toContain("duplicate id");
    expect(joined).toContain("unknown region");
  });

  it("rejects an entry missing a required field", () => {
    const result = analyze({
      inventoryRaw: inventory([{ id: "f001", name: "GPU scheduler" }]),
      readmeRaw: README,
      exists: alwaysExists,
    });
    expect(result.ok).toBe(false);
    const joined = result.errors.join("\n");
    expect(joined).toContain("`region`");
    expect(joined).toContain("`evidence`");
  });
});

// v2.17.0 T096 (DF-117 owner decision): the shipped-CLI region and its inventory.
// LEVEL3_README is the original fenced ### region, kept for the slicing and
// fenced-line cases; CLI_README mirrors the v2.16.2 README command table.
const LEVEL3_README = [
  "## Quick Start (developer workflow)",
  "",
  "### CLI tools (already shipped)",
  "",
  "```bash",
  "# Sync the catalog:",
  "nexus skills sync [--tag <tag>] [--apply]",
  "nexus check ...",
  "nexus doctor [--json]             # never mutates disk",
  "```",
  "",
  "Prose naming nexus skills frontier does not count.",
  "",
  "---",
  "",
  "## Roadmap",
  "",
  "```bash",
  "nexus teleport now",
  "```",
].join("\n");

const CLI_README = [
  "## Developer Quick Start",
  "",
  "```bash",
  "npm ci                       # install dependencies",
  "npm run test",
  "```",
  "",
  "**Command line**",
  "",
  "| Command | Purpose |",
  "| --- | --- |",
  "| `nexus skills sync [--tag <tag>] [--apply]` | Sync the catalog |",
  "| `nexus check ...` | Deterministic source checks |",
  "| `nexus doctor [--json]` | Read-only inventory |",
  "",
  "Prose naming nexus skills frontier does not count.",
  "",
  "## Roadmap",
  "",
  "```bash",
  "nexus teleport now",
  "```",
].join("\n");

const DISPATCHER =
  'return runSkillsSync(args.flags);\nconst mod = resolvePath(__dirname, "nexus-check.mjs");\nreturn runDoctor(args.flags);';

const CLI_COMMANDS = [
  { id: "cli001", name: "nexus skills sync", evidence: "bin/nexus.mjs", dispatch: "return runSkillsSync(" },
  { id: "cli002", name: "nexus check", evidence: "bin/nexus-check.mjs", dispatch: 'resolvePath(__dirname, "nexus-check.mjs")' },
  { id: "cli003", name: "nexus doctor", evidence: "bin/nexus.mjs", dispatch: "return runDoctor(" },
];

function cliInventory(commands: unknown[]) {
  return JSON.stringify({ commands });
}

function readTextWith(dispatcher: string | null, missing: string[] = []) {
  return (path: string) => {
    if (missing.includes(path)) return null;
    return path === "bin/nexus.mjs" ? dispatcher : "content";
  };
}

describe("sliceRegion for a level-three heading", () => {
  it("stops at the next ## or ### heading but not at a # comment inside the block", () => {
    const slice = sliceRegion(LEVEL3_README.split("\n"), "### CLI tools (already shipped)");
    expect(slice?.some((l: string) => l.startsWith("# Sync"))).toBe(true);
    expect(slice?.some((l: string) => l.includes("teleport"))).toBe(false);
  });
});

describe("cliCommandsInRegion", () => {
  it("reads nexus commands from fenced lines and drops flags and placeholders", () => {
    const slice = sliceRegion(LEVEL3_README.split("\n"), "### CLI tools (already shipped)");
    expect(cliCommandsInRegion(slice ?? [])).toStrictEqual([
      "nexus skills sync",
      "nexus check",
      "nexus doctor",
    ]);
  });

  it("reads table rows, ignores prose and non-nexus fences, and drops flags", () => {
    const slice = sliceRegion(CLI_README.split("\n"), "## Developer Quick Start");
    expect(cliCommandsInRegion(slice ?? [])).toStrictEqual([
      "nexus skills sync",
      "nexus check",
      "nexus doctor",
    ]);
  });

  it("expands later bare spans in a row into sibling subcommands of the same group", () => {
    const rows = [
      "| `nexus memory audit` / `export` / `import` / `decay --now` | Memory |",
      "| `nexus skills optimize` / `frontier` | Optimizer |",
      "| `npm run test` | Not a nexus command |",
    ];
    expect(cliCommandsInRegion(rows)).toStrictEqual([
      "nexus memory audit",
      "nexus memory export",
      "nexus memory import",
      "nexus memory decay",
      "nexus skills optimize",
      "nexus skills frontier",
    ]);
  });
});

describe("analyzeCli", () => {
  it("passes when the region, the inventory and the dispatcher agree", () => {
    const result = analyzeCli({
      cliInventoryRaw: cliInventory(CLI_COMMANDS),
      readmeRaw: CLI_README,
      readText: readTextWith(DISPATCHER),
    });
    expect(result.errors).toStrictEqual([]);
    expect(result.summary.regions["readme:cli-tools"]).toBe(3);
  });

  it("fails when the dispatcher no longer routes a stated command", () => {
    const result = analyzeCli({
      cliInventoryRaw: cliInventory(CLI_COMMANDS),
      readmeRaw: CLI_README,
      readText: readTextWith(DISPATCHER.replace("return runDoctor(args.flags);", "")),
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toContain('"nexus doctor": bin/nexus.mjs no longer contains its dispatch');
  });

  it("fails when the README states a command the inventory does not carry", () => {
    const result = analyzeCli({
      cliInventoryRaw: cliInventory(CLI_COMMANDS.slice(0, 2)),
      readmeRaw: CLI_README,
      readText: readTextWith(DISPATCHER),
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toContain('states "nexus doctor", which has no entry');
  });

  it("does not accept a command named only in prose or in the Roadmap block", () => {
    const result = analyzeCli({
      cliInventoryRaw: cliInventory([
        ...CLI_COMMANDS,
        { id: "cli004", name: "nexus skills frontier", evidence: "bin/nexus.mjs", dispatch: "return runSkillsSync(" },
        { id: "cli005", name: "nexus teleport now", evidence: "bin/nexus.mjs", dispatch: "return runSkillsSync(" },
      ]),
      readmeRaw: CLI_README,
      readText: readTextWith(DISPATCHER),
    });
    expect(result.ok).toBe(false);
    const joined = result.errors.join("\n");
    expect(joined).toContain('"nexus skills frontier": not stated in README region');
    expect(joined).toContain('"nexus teleport now": not stated in README region');
  });

  it("fails on a missing evidence path, a duplicate id and a missing field", () => {
    const result = analyzeCli({
      cliInventoryRaw: cliInventory([
        ...CLI_COMMANDS,
        { id: "cli001", name: "nexus check", evidence: "bin/nexus.mjs", dispatch: "return runDoctor(" },
        { id: "cli009", name: "nexus doctor" },
      ]),
      readmeRaw: CLI_README,
      readText: readTextWith(DISPATCHER, ["bin/nexus-check.mjs"]),
    });
    expect(result.ok).toBe(false);
    const joined = result.errors.join("\n");
    expect(joined).toContain("evidence path does not exist: bin/nexus-check.mjs");
    expect(joined).toContain("duplicate id `cli001`");
    expect(joined).toContain("duplicate command `nexus check`");
    expect(joined).toContain("`dispatch`");
  });

  it("fails closed on a missing heading, an empty block, a missing dispatcher and bad JSON", () => {
    const base = { cliInventoryRaw: cliInventory(CLI_COMMANDS), readmeRaw: CLI_README, readText: readTextWith(DISPATCHER) };
    expect(analyzeCli({ ...base, readmeRaw: CLI_README.replace("## Developer Quick Start", "## Quick Start") }).errors.join("\n")).toContain(
      "region heading not found",
    );
    expect(
      analyzeCli({ ...base, readmeRaw: CLI_README.replace(/nexus (skills sync|check|doctor)/g, "run") }).errors.join("\n"),
    ).toContain("yielded zero commands");
    expect(analyzeCli({ ...base, readText: readTextWith(null) }).errors.join("\n")).toContain("CLI dispatcher not found");
    expect(analyzeCli({ ...base, cliInventoryRaw: "{" }).errors.join("\n")).toContain("not valid JSON");
    expect(analyzeCli({ ...base, cliInventoryRaw: null }).ok).toBe(false);
    expect(analyzeCli({ ...base, cliInventoryRaw: cliInventory([]) }).errors.join("\n")).toContain("no `commands` array");
  });
});

describe("the repository's own inventory", () => {
  it("agrees with README.md right now", () => {
    const result = analyze({
      inventoryRaw: readFileSync(join(REPO_ROOT, "feature_list.json"), "utf8"),
      readmeRaw: readFileSync(join(REPO_ROOT, "README.md"), "utf8"),
      exists: (p: string) => existsSync(join(REPO_ROOT, p)),
    });
    expect(result.errors).toStrictEqual([]);
  });

  it("states every shipped CLI command the dispatcher still routes", () => {
    const result = analyzeCli({
      cliInventoryRaw: readFileSync(join(REPO_ROOT, "configs/cli-inventory.json"), "utf8"),
      readmeRaw: readFileSync(join(REPO_ROOT, "README.md"), "utf8"),
      readText: (p: string) => (existsSync(join(REPO_ROOT, p)) ? readFileSync(join(REPO_ROOT, p), "utf8") : null),
    });
    expect(result.errors).toStrictEqual([]);
    expect(result.summary.regions["readme:cli-tools"]).toBeGreaterThan(0);
  });
});
