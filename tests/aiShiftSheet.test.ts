import assert from "node:assert/strict";
import test from "node:test";
import { parseShiftSheetOcr, type ShiftSheetOcrWord } from "../src/aiShiftSheet.ts";

function word(text: string, x: number, y: number, width = 24): ShiftSheetOcrWord {
  return { text, bbox: { x0: x, y0: y, x1: x + width, y1: y + 10 } };
}

function pixels(width = 1_000, height = 60) {
  return { width, height, data: new Uint8ClampedArray(width * height * 4) };
}

function paintBar(
  image: ReturnType<typeof pixels>,
  start: number,
  end: number,
  top = 27,
  bottom = 33,
) {
  for (let y = top; y < bottom; y += 1) {
    for (let x = start; x < end; x += 1) {
      const offset = (y * image.width + x) * 4;
      image.data[offset] = 45;
      image.data[offset + 1] = 120;
      image.data[offset + 2] = 220;
      image.data[offset + 3] = 255;
    }
  }
}

const tableHeaders = [
  word("ID", 10, 5),
  word("氏名", 68, 5),
  word("OK", 140, 5),
  word("IN", 208, 5),
  word("OUT", 856, 5),
  word("BRK", 928, 5),
  word("WRK", 976, 5),
  word("6", 288, 5, 12),
  word("23", 788, 5, 20),
];

test("pairs row names and clock values by OCR Y position", () => {
  const image = pixels();
  const result = parseShiftSheetOcr("日付: 2026/12/01", [
    ...tableHeaders,
    word("山田花子", 58, 25, 50),
    word("09:15", 198, 25),
    word("17:30", 856, 25),
  ], image);

  assert.equal(result.date, "2026-12-01");
  assert.deepEqual(result.shifts.map(({ date, staffName, start, end }) => ({
    date, staffName, start, end,
  })), [{
    date: "2026-12-01",
    staffName: "山田花子",
    start: "09:15",
    end: "17:30",
  }]);
});

test("estimates unreadable start and end times from a colored timeline bar", () => {
  const image = pixels();
  paintBar(image, 353, 502);
  const result = parseShiftSheetOcr("日付: 2026/12/01", [
    ...tableHeaders,
    word("佐藤花子", 58, 25, 50),
  ], image);

  assert.equal(result.shifts[0]?.start, "08:00");
  assert.equal(result.shifts[0]?.end, "13:00");
});

test("preserves partial rows and a detected date when times or staff names are missing", () => {
  const result = parseShiftSheetOcr("日付: 2026/12/01", [
    ...tableHeaders,
    word("09:00", 198, 25),
    word("15:00", 856, 25),
  ], pixels());

  assert.equal(result.date, "2026-12-01");
  assert.deepEqual(result.shifts.map(({ date, staffName, start, end }) => ({
    date, staffName, start, end,
  })), [{
    date: "2026-12-01",
    staffName: "",
    start: "09:00",
    end: "15:00",
  }]);

  const dateOnly = parseShiftSheetOcr("日付: 2026/12/01", [], pixels());
  assert.equal(dateOnly.date, "2026-12-01");
  assert.deepEqual(dateOnly.shifts, []);
});
