export function cleanStaffId(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16);
}

export function cleanReadName(value: string): string {
  return value.replace(/[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu, "").slice(0, 20);
}

export function detectsPerson(
  read: { staffId?: string },
  registered: { staffId?: string },
): boolean {
  const found = cleanStaffId(read.staffId ?? "");
  const saved = cleanStaffId(registered.staffId ?? "");
  return found.length >= 4 && found === saved;
}
