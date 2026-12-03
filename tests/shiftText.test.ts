import assert from "node:assert/strict";
import test from "node:test";
import { parseShiftWords } from "../src/shiftGrid.ts";
import { parseShiftText } from "../src/shiftText.ts";

test("extracts dates, staff names and time ranges without including the date or times in the name", () => {
  assert.deepEqual(parseShiftText("2026-12-01 山田 花子 18:00-22:30"), [{
    date: "2026-12-01",
    start: "18:00",
    end: "22:30",
    staffName: "山田花子",
    sourceText: "2026-12-01 山田 花子 18:00-22:30",
  }]);
});

test("accepts Japanese month/day notation and normalizes single-digit hours", () => {
  const [shift] = parseShiftText("12月2日 佐藤 花子 9:00〜15:00");
  assert.equal(shift?.date, `${new Date().getFullYear()}-12-02`);
  assert.equal(shift?.start, "09:00");
  assert.equal(shift?.end, "15:00");
  assert.equal(shift?.staffName, "佐藤花子");
});

test("ignores invalid dates and lines without a complete time range", () => {
  assert.deepEqual(parseShiftText([
    "2026-02-30 山田 09:00-15:00",
    "2026-12-01 山田 09:00",
  ].join("\n")), []);
});

function place(rows: string[][]) {
  return rows.flatMap((row, y) => row.flatMap((text, x) => (
    text ? [{ text, x0: x * 140, y0: y * 48, x1: x * 140 + 90, y1: y * 48 + 18 }] : []
  )));
}

test("reads a photographed grid from word positions", () => {
  const year = new Date().getFullYear();
  assert.deepEqual(parseShiftWords(place([
    ["12月", "", "", ""],
    ["", "1", "2", "3"],
    ["山田 花子", "18:00", "休", "9-15"],
    ["", "22:30", "", ""],
    ["佐藤", "10:00-18:00", "休み", "18-22"],
  ])), [
    { date: `${year}-12-01`, start: "10:00", end: "18:00", staffName: "佐藤", sourceText: "10:00-18:00" },
    { date: `${year}-12-01`, start: "18:00", end: "22:30", staffName: "山田花子", sourceText: "22:30" },
    { date: `${year}-12-03`, start: "18:00", end: "22:00", staffName: "佐藤", sourceText: "18-22" },
    { date: `${year}-12-03`, start: "09:00", end: "15:00", staffName: "山田花子", sourceText: "9-15" },
  ]);
});

test("reads a text table whose dates and times are on different lines", () => {
  const year = new Date().getFullYear();
  assert.deepEqual(parseShiftText([
    "12/1    12/2",
    "山田    18:00-22:30    9:00-15:00",
  ].join("\n")), [
    { date: `${year}-12-01`, start: "18:00", end: "22:30", staffName: "山田", sourceText: "山田    18:00-22:30    9:00-15:00" },
    { date: `${year}-12-02`, start: "09:00", end: "15:00", staffName: "山田", sourceText: "山田    18:00-22:30    9:00-15:00" },
  ]);
});

test("reads compact times and repairs OCR zeros", () => {
  const year = new Date().getFullYear();
  const [compact] = parseShiftText("12月1日 山田 1000-1800");
  assert.equal(compact?.date, `${year}-12-01`);
  assert.equal(compact?.start, "10:00");
  assert.equal(compact?.end, "18:00");
  assert.equal(compact?.staffName, "山田");
  const [repaired] = parseShiftText("2026-12-01 山田 18:O0-22:30");
  assert.equal(repaired?.start, "18:00");
  assert.equal(repaired?.end, "22:30");
});

test("keeps shifts on a row when another day is off", () => {
  const year = new Date().getFullYear();
  assert.deepEqual(parseShiftText([
    "12月",
    "1 2 3",
    "山田 10:00-18:00 休 9:00-15:00",
  ].join("\n")), [
    { date: `${year}-12-01`, start: "10:00", end: "18:00", staffName: "山田", sourceText: "山田 10:00-18:00 休 9:00-15:00" },
    { date: `${year}-12-03`, start: "09:00", end: "15:00", staffName: "山田", sourceText: "山田 10:00-18:00 休 9:00-15:00" },
  ]);
});
