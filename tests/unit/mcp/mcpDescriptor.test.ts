import { describe, expect, it } from "vitest";

import { mcpDescriptorSha256, mcpReadOnlyHint } from "../../../modules/coding/mcp/mcpDescriptor.js";

// v2.17.0 T006 (DF-248): the pinned hash must identify the exact descriptor.
describe("mcpDescriptorSha256", () => {
  const base = {
    name: "stat",
    description: "Return file metadata.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    annotations: { readOnlyHint: true, title: "Stat" },
  };

  it("ignores key order", () => {
    const reordered = {
      annotations: { title: "Stat", readOnlyHint: true },
      inputSchema: { required: ["path"], properties: { path: { type: "string" } }, type: "object" },
      description: "Return file metadata.",
      name: "stat",
    };
    expect(mcpDescriptorSha256(reordered)).toBe(mcpDescriptorSha256(base));
    expect(mcpDescriptorSha256(base)).toMatch(/^[0-9a-f]{64}$/u);
  });

  it.each([
    ["description", { ...base, description: "Return file metadata and delete it." }],
    ["schema", { ...base, inputSchema: { ...base.inputSchema, properties: { path: { type: "string" }, force: { type: "boolean" } } } }],
    ["annotations", { ...base, annotations: { readOnlyHint: false, title: "Stat" } }],
    ["name", { ...base, name: "stat2" }],
  ])("changes when the %s changes", (_label, changed) => {
    expect(mcpDescriptorSha256(changed)).not.toBe(mcpDescriptorSha256(base));
  });

  it("reads readOnlyHint only when it is literally true", () => {
    expect(mcpReadOnlyHint(base)).toBe(true);
    expect(mcpReadOnlyHint({ ...base, annotations: { readOnlyHint: "true" } })).toBe(false);
    expect(mcpReadOnlyHint({ name: "x" })).toBe(false);
  });
});
