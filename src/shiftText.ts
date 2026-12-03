export interface ParsedShift {
  date: string;
  start: string;
  end: string;
  staffName: string;
  sourceText: string;
  staffId?: string;
  nameImage?: string;
  readName?: string;
  nameEdited?: boolean;
}

const FULLWIDTH_DIGITS = /[０-９]/g;

export function normalizeShiftText(value: string): string {
  return value
    .replace(FULLWIDTH_DIGITS, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0))
    .replace(/[．。]/g, ".")
    .replace(/：/g, ":")
    .replace(/／/g, "/")
    .replace(/[；;]/g, ":")
    .replace(/[〜～－−–—]/g, "-")
    .replace(/　/g, " ")
    .replace(/(?<=\d)\s*ー\s*(?=\d)/g, "-")
    .replace(/(?<=[\d:.])[OoＯ]|[OoＯ](?=[\d:.])/g, "0");
}

export function formatShiftDate(year: number, month: number, day: number): string | null {
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function monthHintFrom(text: string): { year: number; month: number } {
  const normalized = normalizeShiftText(text);
  const match = normalized.match(/(\d{4})\s*年\s*(\d{1,2})\s*月/) ?? normalized.match(/(?:^|[^\d])(\d{1,2})\s*月/);
  const now = new Date();
  if (!match) return { year: now.getFullYear(), month: now.getMonth() + 1 };
  return {
    year: match[1] && match[2] ? Number(match[1]) : now.getFullYear(),
    month: Number(match[2] ?? match[1]),
  };
}

export function datesInText(text: string, hint = monthHintFrom(text)): string[] {
  const normalized = normalizeShiftText(text);
  const dates: string[] = [];
  const pattern = /(\d{4})[./年-]\s*(\d{1,2})[./月-]\s*(\d{1,2})日?|(\d{1,2})月\s*(\d{1,2})日?|(\d{1,2})[./](\d{1,2})/g;
  for (const match of normalized.matchAll(pattern)) {
    const year = match[1] ? Number(match[1]) : hint.year;
    const month = Number(match[2] ?? match[4] ?? match[6]);
    const day = Number(match[3] ?? match[5] ?? match[7]);
    const date = formatShiftDate(year, month, day);
    if (date) dates.push(date);
  }
  if (dates.length >= 2) return dates;

  const days = [...normalized.matchAll(/(?<!\d)(\d{1,2})(?!\d)/g)]
    .map((match) => Number(match[1]))
    .filter((day) => day >= 1 && day <= 31);
  if (days.length < 3) return dates;
  const unique = [...new Set(days)].sort((first, second) => first - second);
  const gaps = unique.slice(1).filter((day, index) => day - unique[index]! === 1).length;
  if (gaps < Math.max(1, unique.length - 2)) return dates;
  return unique.flatMap((day) => {
    const date = formatShiftDate(hint.year, hint.month, day);
    return date ? [date] : [];
  });
}

function clock(hourText: string, minuteText = "00"): string | null {
  const hour = Number(hourText);
  const minute = Number(minuteText);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function clockFromCompact(value: string): string | null {
  if (value.length === 3) return clock(value.slice(0, 1), value.slice(1));
  if (value.length === 4) return clock(value.slice(0, 2), value.slice(2));
  return null;
}

function plausibleRange(start: string, end: string): boolean {
  const [startHour, startMinute] = start.split(":").map(Number);
  const [endHour, endMinute] = end.split(":").map(Number);
  let minutes = (endHour! * 60 + endMinute!) - (startHour! * 60 + startMinute!);
  const overnight = minutes <= 0;
  if (overnight) minutes += 24 * 60;
  if (minutes < 30 || minutes > 16 * 60) return false;
  return !overnight || (startHour! >= 16 && endHour! <= 12);
}

export function timeRangesIn(text: string): Array<{ start: string; end: string }> {
  const normalized = normalizeShiftText(text)
    .replace(/\d{4}[./年-]\s*\d{1,2}[./月-]\s*\d{1,2}日?/g, " ")
    .replace(/\d{1,2}月\s*\d{1,2}日?/g, " ")
    .replace(/\d{1,2}[./]\d{1,2}/g, " ")
    .replace(/(\d{1,2})時\s*(\d{2})分/g, "$1:$2")
    .replace(/(\d{1,2})時/g, "$1:00");
  const ranges: Array<{ start: string; end: string }> = [];
  const pattern = /(?<!\d)(\d{1,2})(?:[:.](\d{2}))?\s*-\s*(\d{1,2})(?:[:.](\d{2}))?(?!\d)/g;
  for (const match of normalized.matchAll(pattern)) {
    const start = clock(match[1]!, match[2] ?? "00");
    const end = clock(match[3]!, match[4] ?? "00");
    if (start && end && plausibleRange(start, end)) ranges.push({ start, end });
  }
  if (!ranges.length) {
    for (const match of normalized.matchAll(/(?<!\d)(\d{3,4})\s*-\s*(\d{3,4})(?!\d)/g)) {
      const start = clockFromCompact(match[1] ?? "");
      const end = clockFromCompact(match[2] ?? "");
      if (start && end && plausibleRange(start, end)) ranges.push({ start, end });
    }
  }
  if (ranges.length) return ranges;
  const times = [...normalized.matchAll(/(?<!\d)(\d{1,2})[:.](\d{2})(?!\d)/g)]
    .flatMap((match) => {
      const time = clock(match[1]!, match[2]);
      return time ? [time] : [];
    });
  if (times.length >= 2 && times[0] && times[1] && plausibleRange(times[0], times[1])) {
    return [{ start: times[0], end: times[1] }];
  }
  return [];
}

export function singleTimeIn(text: string): string | null {
  if (timeRangesIn(text).length) return null;
  const normalized = normalizeShiftText(text).replace(/(\d{1,2})時/g, "$1:00");
  const match = normalized.match(/(?<!\d)(\d{1,2})[:.](\d{2})(?!\d)/);
  return match ? clock(match[1]!, match[2]) : null;
}

export function cleanStaffName(text: string): string {
  return normalizeShiftText(text)
    .replace(/\d{4}[./年-]\s*\d{1,2}[./月-]\s*\d{1,2}日?/g, " ")
    .replace(/\d{1,2}月\s*\d{1,2}日?/g, " ")
    .replace(/\d{1,2}[./]\d{1,2}/g, " ")
    .replace(/(?<!\d)\d{1,2}(?:[:.]\d{2})?\s*-\s*\d{1,2}(?:[:.]\d{2})?(?!\d)/g, " ")
    .replace(/(?<!\d)\d{3,4}\s*-\s*\d{3,4}(?!\d)/g, " ")
    .replace(/(?<!\d)\d{1,2}[:.]\d{2}(?!\d)/g, " ")
    .replace(/希望休|公休|有休|休み|出勤|シフト|勤務|休憩/g, " ")
    .replace(/[|,，、:：()[\]（）]/g, " ")
    .replace(/(さん|様)(?=\s|$)/g, " ")
    .replace(/([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])\s+(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/gu, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function pushShift(results: ParsedShift[], shift: ParsedShift) {
  const key = `${shift.date}|${shift.start}|${shift.end}|${shift.staffName}`;
  if (results.some((item) => `${item.date}|${item.start}|${item.end}|${item.staffName}` === key)) return;
  results.push(shift);
}

function parseListedLine(rawLine: string): ParsedShift | null {
  const line = normalizeShiftText(rawLine).trim();
  const date = datesInText(line)[0];
  const range = timeRangesIn(line)[0];
  const staffName = cleanStaffName(line);
  if (!date || !range || !staffName) return null;
  return { date, start: range.start, end: range.end, staffName, sourceText: rawLine.trim() };
}

const DAY_OFF = /^(?:休|休み|希望休|公休|有休|代休|×|x|X|／|なし|希望|-|ー)$/;

function parseAlignedLine(line: string, dates: string[], source: string): ParsedShift[] {
  const tokens = line.split(/\s+/).filter(Boolean);
  let index = 0;
  const nameParts: string[] = [];
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (timeRangesIn(token).length || singleTimeIn(token) || DAY_OFF.test(token)) break;
    nameParts.push(token);
    index += 1;
  }
  const staffName = cleanStaffName(nameParts.join(" "));
  if (!staffName) return [];
  const results: ParsedShift[] = [];
  let dateIndex = 0;
  while (index < tokens.length && dateIndex < dates.length) {
    const token = tokens[index]!;
    const date = dates[dateIndex];
    if (!date) break;
    if (DAY_OFF.test(token)) {
      dateIndex += 1;
      index += 1;
      continue;
    }
    const range = timeRangesIn(token)[0];
    if (range) {
      results.push({ date, start: range.start, end: range.end, staffName, sourceText: source });
      dateIndex += 1;
      index += 1;
      continue;
    }
    const next = tokens[index + 1];
    const time = singleTimeIn(token);
    const nextTime = next ? singleTimeIn(next) : null;
    if (time && nextTime) {
      const paired = timeRangesIn(`${time}-${nextTime}`)[0];
      if (paired) results.push({ date, start: paired.start, end: paired.end, staffName, sourceText: source });
      dateIndex += 1;
      index += 2;
      continue;
    }
    index += 1;
  }
  return results;
}

function parseTableText(text: string): ParsedShift[] {
  const hint = monthHintFrom(text);
  const results: ParsedShift[] = [];
  let dates: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = normalizeShiftText(rawLine).trim();
    if (!line) continue;
    const found = datesInText(line, hint);
    const ranges = timeRangesIn(line);
    if (found.length >= 2 && ranges.length === 0 && !singleTimeIn(line)) {
      dates = found;
      continue;
    }
    if (!dates.length) continue;
    for (const shift of parseAlignedLine(line, dates, rawLine.trim())) pushShift(results, shift);
  }
  return results;
}

export function parseShiftText(text: string): ParsedShift[] {
  const results: ParsedShift[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const shift = parseListedLine(rawLine);
    if (shift) pushShift(results, shift);
  }
  for (const shift of parseTableText(text)) pushShift(results, shift);
  return results;
}
