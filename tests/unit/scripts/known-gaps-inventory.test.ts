/**
 * v2.15.0 Phase 1 (T002) -- the known-gaps inventory and the pinned checker adapter.
 *
 * The inventory is read through the completion checker's own parser, which is
 * not in this repository. These tests feed it the checker's view of the
 * committed fixtures, captured once by tests/fixtures/known-gaps/capture.mjs,
 * so CI runs without `~/.nexus-hub`. The adapter's pin check needs no checker
 * at all: it must refuse any file whose sha256 differs from the pin.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  buildInventory,
  carriedCandidate,
  checkCoverage,
  driftFrom,
  itemKey,
  listedKeys,
  readBaseline,
  registerRows,
  snapshotOf,
  splitMigrations,
} from "../../../scripts/known-gaps/inventory.mjs";
import { splitCells } from "../../../scripts/known-gaps/ledger-text.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");
const FIXTURES = join(REPO_ROOT, "tests/fixtures/known-gaps");
const REGISTER = "docs/v2/v2.12/known-gaps.md";

type Discovery = { ledgers: Array<{ path: string; minor: string; layout: string; items: unknown[]; problems: string[] }> };

/** The captured discovery with each ledger's text, read from `repo/` or, when converted, `expected/`. */
function ledgers(discovery: string, converted: boolean) {
  const found = JSON.parse(readFileSync(join(FIXTURES, discovery), "utf8")) as Discovery;
  return found.ledgers.map((ledger) => {
    const expected = join(FIXTURES, "expected", ledger.path);
    const source = converted && existsSync(expected) ? expected : join(FIXTURES, "repo", ledger.path);
    return { ...ledger, text: readFileSync(source, "utf8") };
  });
}

describe("buildInventory", () => {
  it("should count every in-scope ledger and read register rows before conversion", () => {
    const inventory = buildInventory(ledgers("discovery.json", false));

    expect(inventory.ledgers.map((l: { path: string }) => l.path)).toContain(REGISTER);
    expect(inventory.totals.problems).toBeGreaterThan(0);
    expect(inventory.carriers.map((c: { id: string; form: string }) => `${c.id}:${c.form}`)).toEqual([
      "DF-v212-4:row",
      "BG-2:row",
      "DF-v260-1:row",
      "WN-v211-5:row",
      "QG-v211-2:row",
    ]);
  });

  it("should map converted register entries to the originals they carry", () => {
    const inventory = buildInventory(ledgers("converted-discovery.json", true));
    const byId = Object.fromEntries(inventory.carriers.map((c: { id: string }) => [c.id, c]));

    expect(inventory.totals.problems).toBe(0);
    expect(byId["BG-2"].carries).toEqual({
      ledger: "docs/archive/v2/v2.4/known-gaps.md",
      id: "BG-2",
      key: "v2.4.10#BG-2",
      state: "open",
    });
    expect(byId["BG-2"].match).toBe("record");
    expect(byId["DF-v260-1"].carries.ledger).toBe("docs/archive/v2/v2.6/known-gaps.md");
    expect(byId["DF-v212-4"].state).toBe("resolved");
    expect(inventory.unmatched.map((c: { id: string }) => c.id).sort()).toEqual(["QG-v211-2", "WN-v211-5"]);
  });

  it("should count a carried original and its register entry once", () => {
    const inventory = buildInventory(ledgers("converted-discovery.json", true));
    const archivedOnly = inventory.archivedOnly.map((i: { ledger: string; id: string }) => `${i.ledger}#${i.id}`);

    expect(archivedOnly).not.toContain("docs/archive/v2/v2.4/known-gaps.md#BG-2");
    expect(archivedOnly).not.toContain("docs/archive/v2/v2.6/known-gaps.md#DF-v260-1");
    expect(archivedOnly).toContain("docs/archive/v2/v2.4/known-gaps.md#DF-v240-1");
    // 4 open register entries (DF-v212-4 is superseded) + the open items no register entry carries.
    const uncarried = inventory.items.filter(
      (i: { ledger: string; state: string; id: string }) =>
        i.ledger !== REGISTER && i.state === "open" && !["BG-2", "DF-v260-1"].includes(i.id),
    ).length;
    expect(inventory.totals.distinctOpen).toBe(4 + uncarried);
  });
});

describe("consolidated register", () => {
  it("preserves both register and patch identities after canonical consolidation", () => {
    const original = ledgers("converted-discovery.json", true);
    const before = buildInventory(original);
    const register = original.find((l) => l.path === REGISTER)!;
    const canonicalPath = ["docs", "releases", "v2", "v2.12", "known-gaps.md"].join("/");
    const canonical = original.find((l) => l.path === canonicalPath)!;
    const consolidated = {
      ...canonical,
      items: [
        ...canonical.items,
        ...register.items.map((item: any) => ({ ...item, section: "v2.12 Carry-forward register" })),
      ],
      text: canonical.text + "\n## v2.12 Carry-forward register\n" + register.text,
    };
    const after = buildInventory(original.filter((l) => l !== register && l !== canonical).concat(consolidated));
    expect(after.carriers.map((c: any) => c.id)).toEqual(before.carriers.map((c: any) => c.id));
    expect(after.items.map((i: any) => i.key).sort()).toEqual(before.items.map((i: any) => i.key).sort());
    expect(after.items.filter((i: any) => i.id === "DF-v212-4").map((i: any) => i.key).sort()).toEqual([
      "v2.12#DF-v212-4", "v2.12.0#DF-v212-4",
    ]);
    expect(after.totals.distinctOpen).toBe(before.totals.distinctOpen);
    expect(after.collisions).toEqual([]);
    expect(after.carriers.find((c: any) => c.id === "DF-v212-4")?.carries).toMatchObject({
      ledger: canonicalPath, key: "v2.12.0#DF-v212-4",
    });
    const duplicate = { ...consolidated, items: [...consolidated.items, ...register.items.slice(0, 1).map((item: any) => ({ ...item, section: "v2.12 Carry-forward register", state: "open" }))] };
    expect(buildInventory(original.filter((l) => l !== register && l !== canonical).concat(duplicate)).collisions).toHaveLength(0);
    const openDuplicate = { ...consolidated, items: [...consolidated.items, ...register.items.filter((item: any) => item.state === "open").slice(0, 1).map((item: any) => ({ ...item, section: "v2.12 Carry-forward register" }))] };
    expect(buildInventory(original.filter((l) => l !== register && l !== canonical).concat(openDuplicate)).collisions).toHaveLength(1);
  });

});

describe("registerRows", () => {
  it("should keep a pipe inside a code span in its cell", () => {
    const text = [
      "| ID | Why it is still open | Archived record |",
      "| --- | --- | --- |",
      "| WN-1 | Results go back as `<|tool_result>` blocks. | `docs/archive/v2/v2.11/known-gaps.md` |",
    ].join("\r\n");

    expect(registerRows(text)).toEqual([
      { id: "WN-1", title: "Results go back as `<|tool_result>` blocks.", record: "`docs/archive/v2/v2.11/known-gaps.md`", line: 3 },
    ]);
  });
});

describe("baseline drift", () => {
  it("should report only the counts that changed", () => {
    const inventory = buildInventory(ledgers("discovery.json", false));
    const baseline = snapshotOf(inventory, { date: "2026-10-19", pin: "p" });
    const later = structuredClone(baseline);
    later.totals.problems = 0;
    later.ledgers[REGISTER].problems = 0;

    expect(driftFrom(baseline, baseline)).toEqual([]);
    expect(driftFrom(baseline, later)).toEqual([
      { key: "totals.problems", before: baseline.totals.problems, after: 0 },
      { key: `${REGISTER} problems`, before: baseline.ledgers[REGISTER].problems, after: 0 },
    ]);
  });

  it("should read the baseline block and return null without one", () => {
    const block = '<!-- inventory-baseline:start -->\n```json\n{"date":"2026-10-19"}\n```\n<!-- inventory-baseline:end -->';

    expect(readBaseline(`# Record\n\n${block}\n`)).toEqual({ date: "2026-10-19" });
    expect(readBaseline("# Record\n")).toBeNull();
  });
});

describe("itemKey", () => {
  it.each([
    [{ minor: "v2.2", section: "v2.2.3", id: "DF-1" }, "v2.2.3#DF-1"],
    [{ minor: "v2.2", section: "v2.2.10 follow-up", id: "DF-1" }, "v2.2.10#DF-1"],
    [{ minor: "v2.12", section: "", id: "BG-2" }, "v2.12#BG-2"],
    [{ minor: "v2.5", section: "Closed in v2.5", id: "QG-1" }, "v2.5#QG-1"],
  ])("should address %j as %s", (item, key) => {
    expect(itemKey(item)).toBe(key);
  });
});

describe("checkCoverage", () => {
  // Phase 3 (T012): the triage record and the batch list together must list
  // every in-scope open item exactly once, in batches of at most 60.
  const inventory = {
    items: [
      { ledger: REGISTER, key: "v2.12#BG-2", state: "open" },
      { ledger: ["docs", "releases", "v2", "v2.12", "known-gaps.md"].join("/"), key: "v2.12.0#WN-v212-5", state: "open" },
      { ledger: REGISTER, key: "v2.12#DF-v212-4", state: "resolved" },
    ],
    archivedOnly: [{ key: "v2.4.9#QG-1" }, { key: "v2.2.3#DF-1" }],
  };
  const table = (heading: string, keys: string[]) =>
    [`## ${heading}`, "", "| Item | Ledger |", "|---|---|", ...keys.map((k) => `| ${k} | x |`), ""].join("\n");

  it("should pass when every item is listed once across the two files", () => {
    const triage = table("Triage", ["`v2.12#BG-2`", "v2.12.0#WN-v212-5"]);
    const batches = table("Batch 1 - v2.15.1", ["v2.4.9#QG-1", "v2.2.3#DF-1"]);

    expect(checkCoverage(inventory, { triage, batches })).toMatchObject({ ok: true });
  });

  it("should name a missing, a repeated and an unknown item", () => {
    const triage = table("Triage", ["v2.12#BG-2", "v2.4.9#QG-1"]);
    const batches = table("Batch 1 - v2.15.1", ["v2.4.9#QG-1", "v2.2.3#DF-1", "v2.9.0#DF-9"]);

    expect(checkCoverage(inventory, { triage, batches })).toEqual({
      ok: false,
      missing: ["v2.12.0#WN-v212-5"],
      repeated: ["v2.4.9#QG-1"],
      unknown: ["v2.9.0#DF-9"],
      oversized: [],
      unbatched: [],
    });
  });

  it("should fail a batch that holds more than 60 items", () => {
    const keys = Array.from({ length: 61 }, (_, i) => `v2.4.9#DF-${i + 1}`);
    const wide = { items: [], archivedOnly: keys.map((key) => ({ key })) };

    expect(checkCoverage(wide, { batches: table("Batch 1 - v2.15.1", keys) }).oversized).toEqual([
      "Batch 1 - v2.15.1: 61",
    ]);
  });

  it("should require only the scope of the file it was given", () => {
    const batches = table("Batch 1 - v2.15.1", ["v2.4.9#QG-1", "v2.2.3#DF-1"]);

    expect(checkCoverage(inventory, { batches }).ok).toBe(true);
    expect(listedKeys(batches).map((entry: { key: string }) => entry.key)).toEqual(["v2.4.9#QG-1", "v2.2.3#DF-1"]);
  });
});

describe("carriedCandidate", () => {
  // Phase 4 regression: v2.4 holds five open DF-1 items in different patch
  // sections, and the register carries v2.4.10's.
  const candidates = [
    { key: "v2.4.1#DF-1", body: "" },
    { key: "v2.4.10#DF-1", body: "" },
    { key: "v2.4.7#DF-1", body: "" },
  ];

  it("should pick the highest patch section when no candidate is superseded", () => {
    expect(carriedCandidate("DF-1", candidates)?.key).toBe("v2.4.10#DF-1");
  });

  it("should prefer the candidate whose Superseded by line names the register entry", () => {
    const closed = { key: "v2.4.1#DF-1", body: `\r\n- **Superseded by**: ${REGISTER} DF-1\r\n` };

    expect(carriedCandidate("DF-1", [closed, candidates[1]])?.key).toBe("v2.4.1#DF-1");
    expect(carriedCandidate("DF-10", [closed])?.key).toBe("v2.4.1#DF-1");
    expect(carriedCandidate("DF-1", [])).toBeNull();
  });
});

describe("buildInventory carried originals", () => {
  it("should keep a same-id item in another patch section archived-only", () => {
    const item = (id: string, section: string, title: string) => ({ id, title: ` - ${title}`, state: "open", section, body: "" });
    const archive = {
      path: "docs/archive/v2/v2.4/known-gaps.md",
      minor: "v2.4",
      layout: "archive",
      problems: [],
      text: "",
      items: [item("DF-1", "v2.4.10", "MiniCPM5-2B is not shipped"), item("DF-1", "v2.4.7", "Ollama reads as will be installed")],
    };
    const register = {
      path: REGISTER,
      minor: "v2.12",
      layout: "active",
      problems: [],
      text: "",
      items: [{ ...item("DF-1", "", "MiniCPM tool tags are stripped"), body: "\n- **Archived record**: `docs/archive/v2/v2.4/known-gaps.md`\n" }],
    };

    const inventory = buildInventory([archive, register]);

    expect(inventory.carriers[0].carries.key).toBe("v2.4.10#DF-1");
    expect(inventory.archivedOnly.map((i: { key: string }) => i.key)).toEqual(["v2.4.7#DF-1"]);
    expect(inventory.totals.distinctOpen).toBe(2);
  });
});

describe("deep-pass hardening", () => {
  // v2.15.0 Phase 5 Tier 3 adversarial findings: each case below was a
  // confirmed way to undercount or false-pass before the fix.
  const table = (heading: string, keys: string[]) =>
    [`## ${heading}`, "", "| Item | Ledger |", "|---|---|", ...keys.map((k) => `| ${k} | x |`), ""].join("\n");
  const wide = { items: [], archivedOnly: [{ key: "v2.4.1#DF-1" }] };

  it("should not count a key inside fenced code as listed", () => {
    const batches = ["## Batch 1", "", "```md", "| v2.4.1#DF-1 | example |", "```", ""].join("\n");

    expect(checkCoverage(wide, { batches })).toMatchObject({ ok: false, missing: ["v2.4.1#DF-1"] });
  });

  it("should match batch headings case-insensitively and fail a key outside any batch", () => {
    expect(checkCoverage(wide, { batches: table("batch 1 - v2.15.1", ["v2.4.1#DF-1"]) }).ok).toBe(true);
    expect(checkCoverage(wide, { batches: table("Follow-up", ["v2.4.1#DF-1"]) })).toMatchObject({
      ok: false,
      unbatched: ["v2.4.1#DF-1"],
    });
  });

  it("should not read a table inside a register entry as a carrier", () => {
    const text = [
      "# Register",
      "",
      "### BG-1 - Pins are placeholders",
      "",
      "| ID | Why it is still open | Archived record |",
      "| --- | --- | --- |",
      "| DF-2 | see also | `docs/archive/v2/v2.4/known-gaps.md` |",
    ].join("\n");

    expect(registerRows(text)).toEqual([]);
  });

  it("should report two unresolved items that share one key", () => {
    const item = (section: string) => ({ id: "DF-1", title: " - x", state: "open", section, body: "" });
    const ledger = {
      path: "docs/archive/v2/v2.4/known-gaps.md",
      minor: "v2.4",
      layout: "archive",
      problems: [],
      text: "",
      items: [item("Open items"), item("Deferred")],
    };

    expect(buildInventory([ledger]).collisions).toEqual(["docs/archive/v2/v2.4/known-gaps.md#v2.4#DF-1"]);
  });

  it("should fall back to GFM's pipe split when a stray backtick breaks the header's cell count", () => {
    const row = "| BG-9 | uses a ` char | `docs/archive/v2/v2.4/known-gaps.md` |";

    expect(splitCells(row, 3)).toEqual(["BG-9", "uses a ` char", "`docs/archive/v2/v2.4/known-gaps.md`"]);
    // A pipe inside a real code span still stays in its cell (v2.11's `<|tool_result>` row).
    expect(splitCells("| WN-1 | back as `<|tool_result>` blocks | rec |", 3)).toEqual([
      "WN-1",
      "back as `<|tool_result>` blocks",
      "rec",
    ]);
  });
});

describe("splitMigrations", () => {
  it("should fail only on an in-scope migration and list the rest as notes", () => {
    const minorOf = new Map([
      ["docs/v2/v2.12/known-gaps.md", "v2.12"],
      [["docs", "releases", "v2", "v2.13", "known-gaps.md"].join("/"), "v2.13"],
    ]);
    const done = { source: "docs/v2/v2.12/known-gaps.md", id: "BG-2", status: "migration-copy-complete" };
    const outside = { source: ["docs", "releases", "v2", "v2.13", "known-gaps.md"].join("/"), id: "WN-2", status: "migration-target-missing" };
    const inside = { ...done, id: "DF-1", status: "migration-body-not-preserved" };

    expect(splitMigrations([done, outside], minorOf)).toEqual({ ok: true, verified: 1, failed: [], notes: [outside] });
    expect(splitMigrations([done, inside], minorOf)).toMatchObject({ ok: false, verified: 1, failed: [inside] });
  });
});

describe("checker-adapter.py pin", () => {
  it("should refuse a checker whose sha256 differs and print both hashes", () => {
    const fake = join(mkdtempSync(join(tmpdir(), "adapter-pin-")), "completion_minor.py");
    writeFileSync(fake, "raise SystemExit('must not be imported')\n", "utf8");
    const python = process.env.PYTHON ?? (process.platform === "win32" ? "python" : "python3");

    const result = spawnSync(python, ["-I", join(REPO_ROOT, "scripts/known-gaps/checker-adapter.py"), "--checker", fake, "discover"], {
      windowsHide: true,
      encoding: "utf8",
    });

    expect(result.status).toBe(3);
    expect(result.stderr).toContain("pinned f1689e72b6f96835bb9eda7bd68280e63fbb0c4c644a2e45f8cff19a693cdfd4");
    expect(result.stderr).toMatch(/found [0-9a-f]{64}/);
    expect(result.stdout).toBe("");
  });
});
