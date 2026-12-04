import { describe, expect, it } from "vitest";
import { parsePermissionsDeny } from "../../../core/storage/PermissionsDeny.js";
import { evaluatePermissionsDenyCall } from "../../../modules/coding/guardrails/permissionsDenyGate.js";

// v2.17.0 T127 (adversarial D2): a deny rule must judge the file a path names,
// not how the path is spelled. `./docs/a.txt` and `sub/../docs/a.txt` slipped past `docs/**`.
describe("permissions.deny gate path spelling", () => {
  const lists = [{ root: null, list: parsePermissionsDeny("read_file: docs/**\nwrite_file: docs/archive/**\n") }];

  it.each(["docs/a.txt", "./docs/a.txt", "docs/./a.txt", "sub/../docs/a.txt", "docs\\a.txt", ".\\docs\\a.txt"])(
    "denies read_file of %s under a docs/** rule",
    (path) => {
      expect(evaluatePermissionsDenyCall("read_file", { path }, lists)).not.toBeNull();
    },
  );

  it.each(["./docs/archive/w2.txt", "docs/./archive/w3.txt", "docs/x/../archive/w4.txt"])(
    "denies write_file of %s under a docs/archive/** rule",
    (path) => {
      expect(evaluatePermissionsDenyCall("write_file", { path, content: "x" }, lists)).not.toBeNull();
    },
  );

  it("still allows paths outside the rule that only look close", () => {
    expect(evaluatePermissionsDenyCall("read_file", { path: "src/docs.ts" }, lists)).toBeNull();
    expect(evaluatePermissionsDenyCall("read_file", { path: "./src/docs/a.ts" }, lists)).toBeNull();
  });

  it.runIf(process.platform === "win32")("matches path rules case-insensitively on Windows", () => {
    expect(evaluatePermissionsDenyCall("read_file", { path: "DOCS/a.txt" }, lists)).not.toBeNull();
  });
});
