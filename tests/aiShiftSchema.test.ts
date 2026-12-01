import assert from "node:assert/strict";
import test from "node:test";
import { normalizeGeminiRows } from "../functions/src/shiftSchema.ts";

test("keeps valid shifts and normalizes staff names", () => {
  assert.deepEqual(normalizeGeminiRows([{
    date: "2026-12-01",
    staffName: "  山田   花子 ",
    start: "09:00",
    end: "17:30",
  }]), [{
    date: "2026-12-01",
    staffName: "山田 花子",
    start: "09:00",
    end: "17:30",
  }]);
});

test("drops invalid dates, times and empty names", () => {
  assert.deepEqual(normalizeGeminiRows([
    { date: "2026-02-30", staffName: "山田", start: "09:00", end: "17:00" },
    { date: "2026-12-01", staffName: "佐藤", start: "24:00", end: "17:00" },
    { date: "2026-12-01", staffName: "  ", start: "09:00", end: "17:00" },
  ]), []);
});

test("rejects malformed or oversized model responses", () => {
  assert.throws(() => normalizeGeminiRows({ shifts: [] }), /not a shift list/);
  assert.throws(() => normalizeGeminiRows(Array(201).fill({})), /too many/);
});
