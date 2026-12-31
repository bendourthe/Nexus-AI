import test from "node:test";
import assert from "node:assert/strict";
import { applyDiscount } from "../src/price.js";

test("applies a percentage discount", () => {
  assert.equal(applyDiscount(200, 25), 150);
  assert.equal(applyDiscount(19.99, 10), 17.99);
});
