import test from "node:test";
import assert from "node:assert/strict";
import { slugify } from "../src/slug.js";

test("joins every word with one hyphen", () => {
  assert.equal(slugify("Local AI Studio"), "local-ai-studio");
  assert.equal(slugify("  Two   Spaces  "), "two-spaces");
});
