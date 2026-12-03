import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { readScheduleMgr } from "../src/scheduleMgr.ts";

test("ignores an image that is not a スケジュールMGR sheet", () => {
  const gray = new Uint8Array(400 * 300);
  gray.fill(255);
  assert.deepEqual(readScheduleMgr(gray, 400, 300), []);
});

const SHEET = "/workspace/attachments/IMG_8075.jpg";

test("reads スケジュールMGR in and out times without dumping other text", async (t) => {
  if (!existsSync(SHEET)) {
    t.skip();
    return;
  }
  const jpeg = await import("jpeg-js");
  const decoded = jpeg.decode(readFileSync(SHEET), { useTArray: true, formatAsRGBA: true });
  const gray = new Uint8Array(decoded.width * decoded.height);
  for (let index = 0, pixel = 0; index < decoded.data.length; index += 4, pixel += 1) {
    gray[pixel] = Math.floor((decoded.data[index]! * 299 + decoded.data[index + 1]! * 587 + decoded.data[index + 2]! * 114 + 500) / 1000);
  }
  const shifts = readScheduleMgr(gray, decoded.width, decoded.height);
  assert.ok(shifts.every((shift) => shift.idCrop.x < shift.nameCrop.x && shift.idCrop.width < shift.nameCrop.width));
  assert.deepEqual(shifts.map((shift) => `${shift.start}-${shift.end}`).sort(), [
    "06:00-08:00",
    "06:00-11:00",
    "06:30-09:00",
    "08:00-14:00",
    "09:00-14:00",
    "09:00-18:00",
    "10:00-14:00",
    "11:00-14:00",
    "11:00-14:00",
    "11:00-23:00",
    "12:00-15:00",
    "14:00-23:00",
    "14:00-23:00",
    "14:00-23:00",
    "17:00-20:00",
    "17:00-20:00",
    "18:00-20:00",
    "18:00-21:00",
    "18:00-21:00",
    "19:00-22:00",
  ]);
});
