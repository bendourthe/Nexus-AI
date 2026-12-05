/**
 * v2.17.0 T049 (DF-197, DF-220) -- the shared slash resolution contract and
 * the VS Code extension router that uses it.
 */

import { describe, expect, it } from "vitest";
import {
  autocompleteSlashCommands,
  parseSlashInvocation,
  resolveSlashNamespace,
} from "../../../core/coding/SlashAutocomplete.js";
import { CommandRouter } from "../../../modules/coding/commands/CommandRouter.js";

describe("parseSlashInvocation", () => {
  it.each([
    ["/review now please", { namespace: null, name: "review", args: "now please" }],
    ["/user/review x", { namespace: "user", name: "review", args: "x" }],
    ["/nexus-hub/review", { namespace: "nexus-hub", name: "review", args: "" }],
  ])("parses %s", (input, expected) => {
    expect(parseSlashInvocation(input)).toEqual(expected);
  });

  it("rejects non-commands", () => {
    expect(parseSlashInvocation("review")).toBeNull();
    expect(parseSlashInvocation("/")).toBeNull();
  });
});

describe("resolveSlashNamespace", () => {
  const both = { user: true, hub: true };
  it("false prefers the user's skill, true the Nexus-Hub one", () => {
    expect(resolveSlashNamespace(parseSlashInvocation("/x")!, both, false)).toBe("user");
    expect(resolveSlashNamespace(parseSlashInvocation("/x")!, both, true)).toBe("nexus-hub");
  });
  it("an explicit namespace wins, and is refused when that variant is missing", () => {
    expect(resolveSlashNamespace(parseSlashInvocation("/nexus-hub/x")!, both, false)).toBe("nexus-hub");
    expect(resolveSlashNamespace(parseSlashInvocation("/user/x")!, { user: false, hub: true }, false)).toBeNull();
  });
  it("a unique name resolves to whichever exists", () => {
    expect(resolveSlashNamespace(parseSlashInvocation("/x")!, { user: false, hub: true }, false)).toBe("nexus-hub");
  });
});

describe("autocompleteSlashCommands", () => {
  it("gives a same-name pair explicit templates in preference order", () => {
    const skills = [
      { id: "nexus-hub/review", displayName: "review", namespace: "nexus-hub" as const },
      { id: "user/review", displayName: "review", namespace: "user" as const },
    ];
    const out = autocompleteSlashCommands({ input: "/rev", preferUpstream: true }, { builtins: [], skills });
    expect(out.map((s) => s.template)).toEqual(["/nexus-hub/review ", "/user/review "]);
  });
});

describe("CommandRouter (extension)", () => {
  const router = (prefer: { value: boolean }) =>
    new CommandRouter(
      () => [{ name: "review", description: "My review" }],
      () => [{ name: "review", description: "Hub review" }, { name: "deploy", description: "Hub" }],
      () => prefer.value,
    );

  it("follows the setting for a bare same-name command, re-read per call", () => {
    const pref = { value: false };
    const r = router(pref);
    expect(r.route("/review now")).toEqual({ type: "skill", name: "review", args: "now" });
    pref.value = true;
    expect(r.route("/review now")).toEqual({ type: "hub-command", name: "review", args: "now" });
  });

  it("honors explicit namespaces and keeps built-ins first", () => {
    const r = router({ value: false });
    expect(r.route("/nexus-hub/review")).toEqual({ type: "hub-command", name: "review", args: "" });
    expect(r.route("/user/review")).toEqual({ type: "skill", name: "review", args: "" });
    expect(r.route("/help")).toMatchObject({ type: "builtin", name: "help" });
    expect(r.route("/deploy")).toEqual({ type: "hub-command", name: "deploy", args: "" });
    expect(r.route("/missing")).toBeNull();
  });
});
