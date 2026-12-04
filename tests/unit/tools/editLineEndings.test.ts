// v2.17.0 T118: on Windows checkouts the model sends LF old_text against CRLF files; both edit channels missed every edit.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createHeadlessTools } from "../../../modules/coding/runtime/headlessTools.js";
import { adaptToFileLineEndings, classifyEditApply } from "../../../modules/coding/tools/handlers/editNoop.js";

const CRLF_FILE = "// Returns the price.\r\nexport function applyDiscount(price, percent) {\r\n  return price - percent;\r\n}\r\n";
const LF_OLD = "export function applyDiscount(price, percent) {\n  return price - percent;\n}";
const LF_NEW = "export function applyDiscount(price, percent) {\n  return price * (1 - percent / 100);\n}";

describe("adaptToFileLineEndings", () => {
  it("matches LF old text against a CRLF file and keeps the file's endings in the replacement", () => {
    const adapted = adaptToFileLineEndings(CRLF_FILE, LF_OLD, LF_NEW);
    expect(classifyEditApply(CRLF_FILE, adapted.oldString, adapted.newString)).toBe("apply");
    expect(adapted.newString).toBe(LF_NEW.replace(/\n/g, "\r\n"));
  });

  it("leaves exact matches, LF files and absent text unchanged", () => {
    const lfFile = CRLF_FILE.replace(/\r\n/g, "\n");
    expect(adaptToFileLineEndings(lfFile, LF_OLD, LF_NEW)).toEqual({ oldString: LF_OLD, newString: LF_NEW });
    const exact = LF_OLD.replace(/\n/g, "\r\n");
    expect(adaptToFileLineEndings(CRLF_FILE, exact, LF_NEW)).toEqual({ oldString: exact, newString: LF_NEW });
    expect(adaptToFileLineEndings(CRLF_FILE, "missing\ntext", LF_NEW)).toEqual({ oldString: "missing\ntext", newString: LF_NEW });
  });

  it("recognizes an already-applied LF edit in a CRLF file as a no-op", () => {
    const applied = CRLF_FILE.replace("return price - percent;", "return price * (1 - percent / 100);");
    const adapted = adaptToFileLineEndings(applied, LF_OLD, LF_NEW);
    expect(classifyEditApply(applied, adapted.oldString, adapted.newString)).toBe("noop");
  });
});

describe("headless edit_file on a CRLF file", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), "nexus-crlf-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("applies an LF edit and writes CRLF only", async () => {
    await writeFile(path.join(dir, "price.js"), CRLF_FILE, "utf8");
    const edit = createHeadlessTools({ guards: { confirm: async () => true } }).find((tool) => tool.name === "edit_file");
    const result = await edit!.execute({ path: "price.js", old_text: LF_OLD, new_text: LF_NEW }, { workdir: dir } as never);
    expect(result).toMatchObject({ success: true });
    const written = await readFile(path.join(dir, "price.js"), "utf8");
    expect(written).toContain("return price * (1 - percent / 100);\r\n");
    expect(written.replace(/\r\n/g, "")).not.toContain("\n");
  });
});
