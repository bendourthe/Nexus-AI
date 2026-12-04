/**
 * v2.17.0 T052 -- the registry AST audit resolves its default handlers folder
 * beside the builder (modules/coding/tools/handlers). A wrong default makes
 * the audit skip silently, so this asserts it actually scans the handlers.
 */
import { describe, expect, it } from "vitest";
import { auditToolRegistryAst } from "../../../modules/coding/tools/ToolRegistryBuilder.js";

describe("auditToolRegistryAst default handlers folder", () => {
  it("scans the real handler modules when no folder is given", () => {
    const { scans } = auditToolRegistryAst({ wiredClassNames: [] });
    const files = scans.map((s) => s.filePath.replace(/\\/g, "/"));
    expect(files.some((f) => f.endsWith("modules/coding/tools/handlers/terminal.ts"))).toBe(true);
    expect(files.some((f) => f.endsWith("modules/coding/tools/handlers/filesystem.ts"))).toBe(true);
  });
});
