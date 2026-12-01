import assert from "node:assert/strict";
import test from "node:test";
import { parseShiftText } from "../src/shiftText.ts";

test("extracts dates, staff names and time ranges without including the date or times in the name", () => {
  assert.deepEqual(parseShiftText("2026-12-01 山田 花子 18:00-22:30"), [{
    date: "2026-12-01",
    start: "18:00",
    end: "22:30",
    staffName: "山田 花子",
    sourceText: "2026-12-01 山田 花子 18:00-22:30",
  }]);
});

test("accepts Japanese month/day notation and normalizes single-digit hours", () => {
  const [shift] = parseShiftText("12月2日 佐藤 花子 9:00〜15:00");
  assert.equal(shift?.date, `${new Date().getFullYear()}-12-02`);
  assert.equal(shift?.start, "09:00");
  assert.equal(shift?.end, "15:00");
  assert.equal(shift?.staffName, "佐藤 花子");
});

test("ignores invalid dates and lines without a complete time range", () => {
  assert.deepEqual(parseShiftText([
    "2026-02-30 山田 09:00-15:00",
    "2026-12-01 山田 09:00",
  ].join("\n")), []);
});
