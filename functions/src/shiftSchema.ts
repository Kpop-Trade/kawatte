export interface ExtractedShift {
  date: string;
  staffName: string;
  start: string;
  end: string;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function isValidDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year!, month! - 1, day!));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month! - 1
    && date.getUTCDate() === day;
}

export function normalizeGeminiRows(value: unknown): ExtractedShift[] {
  if (!Array.isArray(value)) {
    throw new Error("Gemini returned a response that is not a shift list.");
  }
  if (value.length > 200) {
    throw new Error("Gemini returned too many shift rows.");
  }

  const rows: ExtractedShift[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    if (
      typeof row.date !== "string"
      || !isValidDate(row.date)
      || typeof row.staffName !== "string"
      || typeof row.start !== "string"
      || !TIME_PATTERN.test(row.start)
      || typeof row.end !== "string"
      || !TIME_PATTERN.test(row.end)
    ) {
      continue;
    }

    const staffName = row.staffName.trim().replace(/\s+/g, " ");
    if (!staffName || staffName.length > 80) continue;
    rows.push({ date: row.date, staffName, start: row.start, end: row.end });
  }

  return rows;
}
