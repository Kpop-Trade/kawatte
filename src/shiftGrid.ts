import {
  cleanStaffName,
  datesInText,
  formatShiftDate,
  monthHintFrom,
  normalizeShiftText,
  singleTimeIn,
  timeRangesIn,
  type ParsedShift,
} from "./shiftText.ts";

export interface ShiftWord {
  text: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function groupRows(words: ShiftWord[]): ShiftWord[][] {
  const sorted = [...words]
    .filter((word) => word.text.trim())
    .sort((first, second) => first.y0 - second.y0 || first.x0 - second.x0);
  const heights = sorted.map((word) => Math.max(8, word.y1 - word.y0)).sort((first, second) => first - second);
  const median = heights[Math.floor(heights.length / 2)] ?? 16;
  const rows: ShiftWord[][] = [];
  for (const word of sorted) {
    const center = (word.y0 + word.y1) / 2;
    const row = rows.at(-1);
    const rowCenter = row
      ? row.reduce((sum, item) => sum + (item.y0 + item.y1) / 2, 0) / row.length
      : 0;
    if (!row || Math.abs(center - rowCenter) > median * 0.75) rows.push([word]);
    else row.push(word);
  }
  return rows.map((row) => row.sort((first, second) => first.x0 - second.x0));
}

function headerColumns(row: ShiftWord[], hint: { year: number; month: number }) {
  const explicit = row.flatMap((word) => {
    const compact = normalizeShiftText(word.text).replace(/\s+/g, "");
    if (/^\d{1,2}日?(?:[（(][月火水木金土日][)）])?$/.test(compact)) return [];
    const date = datesInText(compact, hint)[0];
    return date ? [{ date, x: (word.x0 + word.x1) / 2 }] : [];
  });
  if (explicit.length >= 2) return explicit;
  const bare = row.flatMap((word) => {
    const match = normalizeShiftText(word.text).replace(/\s+/g, "").match(/^(\d{1,2})日?(?:[（(][月火水木金土日][)）])?$/);
    const day = match ? Number(match[1]) : 0;
    const date = day >= 1 && day <= 31 ? formatShiftDate(hint.year, hint.month, day) : null;
    return date ? [{ date, x: (word.x0 + word.x1) / 2, day }] : [];
  });
  const days = bare.map((item) => item.day);
  const gaps = days.slice(1).filter((day, index) => day - days[index]! === 1).length;
  if (bare.length < 3 || gaps < bare.length - 2) return [];
  return bare.map(({ date, x }) => ({ date, x }));
}

function columnOf(word: ShiftWord, centers: number[]): number {
  const x = (word.x0 + word.x1) / 2;
  return centers.findIndex((center, index) => {
    const left = index === 0 ? -Infinity : (centers[index - 1]! + center) / 2;
    const right = index === centers.length - 1 ? Infinity : (center + centers[index + 1]!) / 2;
    return x >= left && x < right;
  });
}

function mergeDateWords(words: ShiftWord[]): ShiftWord[] {
  const sorted = [...words].sort((first, second) => first.y0 - second.y0 || first.x0 - second.x0);
  const merged: ShiftWord[] = [];
  for (const word of sorted) {
    const previous = merged.at(-1);
    const previousText = previous ? normalizeShiftText(previous.text).replace(/\s+/g, "") : "";
    const text = normalizeShiftText(word.text).replace(/\s+/g, "");
    const sameRow = previous
      ? Math.abs((previous.y0 + previous.y1) / 2 - (word.y0 + word.y1) / 2) <= Math.max(10, word.y1 - word.y0)
      : false;
    if (previous && sameRow && word.x0 - previous.x1 < 36 && /^\d{1,2}月$/.test(previousText) && /^\d{1,2}日?$/.test(text)) {
      previous.text = `${previousText}${text.endsWith("日") ? text : `${text}日`}`;
      previous.x1 = word.x1;
      continue;
    }
    merged.push({ ...word });
  }
  return merged;
}

export function parseShiftWords(words: ShiftWord[]): ParsedShift[] {
  const rows = groupRows(mergeDateWords(words));
  if (!rows.length) return [];
  const hint = monthHintFrom(words.map((word) => word.text).join(" "));
  let headerIndex = -1;
  let columns: Array<{ date: string; x: number }> = [];
  rows.forEach((row, index) => {
    const dated = headerColumns(row, hint);
    if (dated.length >= 2 && dated.length > columns.length) {
      headerIndex = index;
      columns = dated;
    }
  });
  if (headerIndex < 0 || columns.length < 2) return [];

  const results: ParsedShift[] = [];
  let lastName = "";
  const open = new Map<number, string>();
  for (const row of rows.slice(headerIndex + 1)) {
    const centers = columns.map((column) => column.x);
    const name = cleanStaffName(
      row.filter((word) => (word.x0 + word.x1) / 2 < centers[0]! - 4).map((word) => word.text).join(" "),
    );
    if (name) {
      lastName = name;
      open.clear();
    }
    if (!lastName) continue;
    const cells = new Map<number, string[]>();
    for (const word of row) {
      const index = columnOf(word, centers);
      if (index < 0 || (word.x0 + word.x1) / 2 < centers[0]! - 4) continue;
      cells.set(index, [...(cells.get(index) ?? []), word.text]);
    }
    for (const [index, parts] of cells) {
      const date = columns[index]?.date;
      if (!date) continue;
      const text = parts.join(" ");
      const range = timeRangesIn(text)[0];
      if (range) {
        open.delete(index);
        results.push({ date, start: range.start, end: range.end, staffName: lastName, sourceText: text });
        continue;
      }
      const time = singleTimeIn(text);
      if (!time) continue;
      const pending = open.get(index);
      if (!pending) {
        open.set(index, time);
        continue;
      }
      const paired = timeRangesIn(`${pending}-${time}`)[0] ?? timeRangesIn(`${time}-${pending}`)[0];
      open.delete(index);
      if (paired) results.push({ date, start: paired.start, end: paired.end, staffName: lastName, sourceText: text });
    }
  }
  return results.sort((first, second) => first.date.localeCompare(second.date)
    || first.staffName.localeCompare(second.staffName, "ja")
    || first.start.localeCompare(second.start));
}
