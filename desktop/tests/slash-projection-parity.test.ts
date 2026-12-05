/**
 * v2.17.0 T067 (DF-165) -- the desktop slash list is the shared projection.
 *
 * `core/coding/SlashAutocomplete.autocompleteSlashCommands` is the projection
 * the command router uses; the desktop composer filters with
 * `filterSlashCommandsWithSkills`. For the same catalog, skills, inputs and
 * preference, both must produce the same entries in the same order.
 */
import { describe, expect, it } from "vitest";

import { autocompleteSlashCommands } from "../../core/coding/SlashAutocomplete";
import {
  SLASH_COMMANDS,
  filterSlashCommandsWithSkills,
  type SkillForAutocomplete,
} from "../src/modules/coding/slashCommands";

const SKILLS: SkillForAutocomplete[] = [
  { id: "nexus-hub/code-quality", displayName: "code-quality", namespace: "nexus-hub", description: "Hub review" },
  { id: "user/code-quality", displayName: "code-quality", namespace: "user", description: "My review" },
  { id: "user/plan-notes", displayName: "plan-notes", namespace: "user" },
  { id: "nexus-hub/release-notes", displayName: "release-notes", namespace: "nexus-hub" },
];

const INPUTS = ["", "/", "/p", "/pl", "/plan", "/c", "/code", "/r", "/re", "/x", "plain text", "/CODE", "/release-notes"];

const project = (input: string, preferUpstream: boolean) =>
  autocompleteSlashCommands(
    { input, preferUpstream },
    {
      builtins: SLASH_COMMANDS.map((c) => ({ name: c.name, description: c.description, template: c.template })),
      skills: SKILLS.filter((s) => s.namespace !== "builtin").map((s) => ({
        id: s.id,
        displayName: s.displayName,
        namespace: s.namespace as "user" | "nexus-hub",
        ...(s.description ? { description: s.description } : {}),
      })),
    },
  );

const shape = (rows: readonly { name: string; template: string; namespace?: string; skillId?: string }[]) =>
  rows.map((r) => `${r.namespace ?? "builtin"}:${r.name}:${r.template}:${r.skillId ?? ""}`);

describe("slash projection parity (T067)", () => {
  for (const preferUpstream of [false, true]) {
    it(`matches the shared projection for every input (preferUpstream ${preferUpstream})`, () => {
      for (const input of INPUTS) {
        const desktop = filterSlashCommandsWithSkills(input, SKILLS, { preferUpstream });
        expect(shape(desktop), input).toEqual(shape(project(input, preferUpstream)));
      }
    });
  }

  it("orders a shared skill name by the preference on both sides", () => {
    const user = filterSlashCommandsWithSkills("/code", SKILLS, { preferUpstream: false }).map((r) => r.namespace);
    const hub = filterSlashCommandsWithSkills("/code", SKILLS, { preferUpstream: true }).map((r) => r.namespace);
    expect(user).toEqual(["user", "nexus-hub"]);
    expect(hub).toEqual(["nexus-hub", "user"]);
  });
});
