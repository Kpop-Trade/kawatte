export interface ParsedShift {
  date: string;
  start: string;
  end: string;
  staffName: string;
  sourceText: string;
}

function parseDate(text: string): string | null {
  const match = text.match(
    /(\d{4})[./年-]\s*(\d{1,2})[./月-]\s*(\d{1,2})日?|(\d{1,2})[./月-]\s*(\d{1,2})日?/,
  );
  if (!match) return null;

  const year = match[1] ?? String(new Date().getFullYear());
  const month = Number(match[2] ?? match[4]);
  const day = Number(match[3] ?? match[5]);
  const date = new Date(Number(year), month - 1, day);
  if (
    date.getFullYear() !== Number(year)
    || date.getMonth() !== month - 1
    || date.getDate() !== day
  ) {
    return null;
  }
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function parseShiftText(text: string): ParsedShift[] {
  const results: ParsedShift[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/[〜～−–—]/g, "-").trim();
    const date = parseDate(line);
    const times = [...line.matchAll(/(?:^|\D)([01]?\d|2[0-3]):([0-5]\d)/g)];
    if (!date || times.length < 2) continue;

    const first = times[0];
    const second = times[1];
    if (!first || !second) continue;
    const start = `${first[1]!.padStart(2, "0")}:${first[2]}`;
    const end = `${second[1]!.padStart(2, "0")}:${second[2]}`;
    const timeStart = first.index ?? 0;
    const timeEnd = (second.index ?? line.length) + second[0].length;
    const dateMatch = line.match(
      /\d{4}[./年-]\s*\d{1,2}[./月-]\s*\d{1,2}日?|\d{1,2}[./月-]\s*\d{1,2}日?/,
    );
    const removals = [
      { start: timeStart, end: timeEnd },
      ...(dateMatch?.index === undefined
        ? []
        : [{ start: dateMatch.index, end: dateMatch.index + dateMatch[0].length }]),
    ].sort((firstRange, secondRange) => secondRange.start - firstRange.start);
    let nameText = line;
    for (const range of removals) {
      nameText = `${nameText.slice(0, range.start)} ${nameText.slice(range.end)}`;
    }
    const staffName = nameText
      .replace(/\b(?:シフト|勤務|出勤|休み|休憩)\b/g, " ")
      .replace(/[|,，、:：()[\]]/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (staffName) results.push({ date, start, end, staffName, sourceText: rawLine.trim() });
  }
  return results;
}
