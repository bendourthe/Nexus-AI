/**
 * v1.16.0 Phase 4 (adoption item A6) -- headless security guards.
 *
 * Two properties matter most and are asserted first:
 *
 *   1. The secret-path denylist is enforced UNCONDITIONALLY. It costs nothing
 *      legitimate, so there is no reason to make it opt-in.
 *   2. Missing approval capability refuses CONFIRM and DANGEROUS actions.
 */

import { describe, it, expect, vi } from "vitest";

import {
  PermissionTier,
  resolveTier,
  screenHeadlessCall,
} from "../../../modules/coding/runtime/headlessGuards.js";

describe("secret-path enforcement (always on)", () => {
  it("refuses a denylisted path with no allow_secrets, even with no confirm callback", async () => {
    const decision = await screenHeadlessCall("read_file", { path: ".env" });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/secret-path denylist/);
  });

  it("refuses a denylisted path with allow_secrets but no way to prompt", async () => {
    const decision = await screenHeadlessCall("read_file", {
      path: ".env",
      allow_secrets: true,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/cannot prompt/);
  });

  it("allows a denylisted path when allow_secrets is set and the host approves", async () => {
    const confirm = vi.fn(async () => true);
    const decision = await screenHeadlessCall(
      "read_file",
      { path: ".env", allow_secrets: true },
      { confirm },
    );
    expect(decision.allowed).toBe(true);
    expect(confirm).toHaveBeenCalled();
  });

  it("refuses when the host declines the secret-path prompt", async () => {
    const decision = await screenHeadlessCall(
      "read_file",
      { path: ".env", allow_secrets: true },
      { confirm: async () => false },
    );
    expect(decision.allowed).toBe(false);
  });

  it("screens parse_document's path parameter too", async () => {
    const decision = await screenHeadlessCall("parse_document", { path: ".env" });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/secret-path denylist/);
  });

  it("ignores a tool with no path parameter", async () => {
    const decision = await screenHeadlessCall("grep_codebase", { pattern: "x" });
    expect(decision.allowed).toBe(true);
  });

  it("honours extra denylist globs", async () => {
    const decision = await screenHeadlessCall(
      "read_file",
      { path: "config/custom.pem" },
      { secretPathDenyExtra: ["**/*.pem"] },
    );
    expect(decision.allowed).toBe(false);
  });
});

describe("tier enforcement (fail closed)", () => {

  it.each(["write_file", "run_terminal", "browser_navigate", "mcp:unknown/tool"])("refuses %s without an approval host", async (name) => {
    expect((await screenHeadlessCall(name, { path: "a.ts", command: "echo fixture" })).allowed).toBe(false);
  });

  it("keeps the explicit unattended exception for reversible edits, with dangerous actions gated", async () => {
    expect((await screenHeadlessCall("write_file", { path: "a.ts" }, { securityPosture: "unattended" })).allowed).toBe(true);
    expect((await screenHeadlessCall("run_terminal", { command: "echo fixture" }, { securityPosture: "unattended" })).allowed).toBe(false);
  });

  it("refuses changed arguments after approval", async () => {
    const args = { path: "approved.txt", content: "initial" };
    const result = await screenHeadlessCall("write_file", args, {
      confirm: async () => { args.path = "different.txt"; return true; },
    });
    expect(result.allowed).toBe(false);
  });

  it("refuses a malformed truthy host decision", async () => {
    const result = await screenHeadlessCall("write_file", { path: "a.ts" }, {
      confirm: async () => "yes" as unknown as boolean,
    });
    expect(result.allowed).toBe(false);
  });

  it("refuses blocked commands even if the host would approve", async () => {
    const confirm = vi.fn(async () => true);
    const result = await screenHeadlessCall("run_terminal", { command: "rm -rf /" }, { confirm });
    expect(result.allowed).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("refuses when the approval host fails", async () => {
    await expect(screenHeadlessCall("write_file", { path: "a.ts" }, {
      confirm: async () => { throw new Error("host disconnected"); },
    })).resolves.toMatchObject({ allowed: false });
  });


  it("refuses cancellation delivered while host approval resolves", async () => {
    const controller = new AbortController();
    const decision = await screenHeadlessCall("write_file", { path: "cancelled.txt" }, {
      signal: controller.signal,
      confirm: async () => { controller.abort(); return true; },
    });
    expect(decision.allowed).toBe(false);
  });
  it("prompts for a CONFIRM tool once a callback exists", async () => {
    const confirm = vi.fn(async () => true);
    const decision = await screenHeadlessCall("write_file", { path: "a.ts" }, { confirm });
    expect(decision.allowed).toBe(true);
    expect(confirm).toHaveBeenCalledWith(
      "write_file",
      expect.stringContaining("write_file"),
      expect.stringContaining("CONFIRM"),
      { path: "a.ts" },
    );
  });

  it("refuses when the host declines", async () => {
    const decision = await screenHeadlessCall(
      "run_terminal",
      { command: "ls" },
      { confirm: async () => false },
    );
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/rejected/);
  });

  it("does not prompt for an AUTO_APPROVE tool", async () => {
    const confirm = vi.fn(async () => true);
    const decision = await screenHeadlessCall("read_file", { path: "a.ts" }, { confirm });
    expect(decision.allowed).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("prompts for parse_document, which is CONFIRM", async () => {
    const confirm = vi.fn(async () => true);
    await screenHeadlessCall("parse_document", { path: "a.pdf" }, { confirm });
    expect(confirm).toHaveBeenCalled();
  });
});

describe("resolveTier", () => {
  it("reads the shared map", () => {
    expect(resolveTier("read_file")).toBe(PermissionTier.AUTO_APPROVE);
    expect(resolveTier("write_file")).toBe(PermissionTier.CONFIRM);
    expect(resolveTier("run_terminal")).toBe(PermissionTier.DANGEROUS);
    expect(resolveTier("parse_document")).toBe(PermissionTier.CONFIRM);
  });

  it("treats an unknown tool as DANGEROUS", () => {
    expect(resolveTier("mcp:server/whatever")).toBe(PermissionTier.DANGEROUS);
  });

  it("lets an override RAISE a tier", () => {
    expect(resolveTier("read_file", { read_file: PermissionTier.DANGEROUS })).toBe(
      PermissionTier.DANGEROUS,
    );
  });

  it("REFUSES to let an override drop a CONFIRM baseline to AUTO_APPROVE", () => {
    // The pen-test F-003 clamp, mirrored from getPermissionTier.
    expect(resolveTier("write_file", { write_file: PermissionTier.AUTO_APPROVE })).toBe(
      PermissionTier.CONFIRM,
    );
    expect(resolveTier("run_terminal", { run_terminal: 0 })).toBe(PermissionTier.DANGEROUS);
  });

  it("ignores a malformed override", () => {
    expect(resolveTier("write_file", { write_file: 99 })).toBe(PermissionTier.CONFIRM);
    expect(resolveTier("write_file", { write_file: -1 })).toBe(PermissionTier.CONFIRM);
  });
});
