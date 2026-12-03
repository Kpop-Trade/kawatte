import assert from "node:assert/strict";
import test from "node:test";
import { detectsPerson } from "../src/personMatch.ts";

test("detects a person only when the staff ID matches exactly", () => {
  assert.equal(detectsPerson({ staffId: "qa6331" }, { staffId: "QA6331" }), true);
  assert.equal(detectsPerson({ staffId: "QA633I" }, { staffId: "QA6331" }), false);
  assert.equal(detectsPerson({ staffId: "XR9210", staffName: "北日智也" }, { staffId: "ED2317" }), false);
  assert.equal(detectsPerson({ staffId: "ID" }, { staffId: "ID" }), false);
});
