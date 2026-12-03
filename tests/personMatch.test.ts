import assert from "node:assert/strict";
import test from "node:test";
import { detectsPerson, idsMatch, namesMatch } from "../src/personMatch.ts";

test("matches a staff ID that is exact or one character off", () => {
  assert.equal(idsMatch("qa6331", "QA6331"), true);
  assert.equal(idsMatch("QA633I", "QA6331"), true);
  assert.equal(idsMatch("XR9210", "ED2317"), false);
  assert.equal(idsMatch("ID", "ED2317"), false);
});

test("matches a name when most characters agree in order", () => {
  assert.equal(namesMatch("北日智島", "北日智也"), true);
  assert.equal(namesMatch("小針美直", "小針美波"), true);
  assert.equal(namesMatch("太困各暴", "太田弘美"), false);
  assert.equal(namesMatch("田中", "田中洋子"), true);
  assert.equal(namesMatch("あ", "田中洋子"), false);
});

test("detects the registered person from either ID or name", () => {
  const registered = { staffId: "ED2317", names: ["北日智也", "Taro"] };
  assert.equal(detectsPerson({ staffId: "ED2317", staffName: "別人" }, registered), true);
  assert.equal(detectsPerson({ staffId: "XXXX00", staffName: "北日智島" }, registered), true);
  assert.equal(detectsPerson({ staffId: "XXXX00", staffName: "山本界素" }, registered), false);
});
