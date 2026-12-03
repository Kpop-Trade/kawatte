export function cleanStaffId(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16);
}

export function cleanReadName(value: string): string {
  return value.replace(/[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu, "").slice(0, 20);
}

function characters(value: string): string[] {
  return Array.from(value.normalize("NFKC")).filter((character) => character.trim());
}

function longestCommon(first: string[], second: string[]): number {
  const rows = first.length + 1;
  const columns = second.length + 1;
  const scores = Array.from({ length: rows }, () => new Uint16Array(columns));
  for (let row = 1; row < rows; row += 1) {
    for (let column = 1; column < columns; column += 1) {
      scores[row]![column] = first[row - 1] === second[column - 1]
        ? scores[row - 1]![column - 1]! + 1
        : Math.max(scores[row - 1]![column]!, scores[row]![column - 1]!);
    }
  }
  return scores[first.length]![second.length]!;
}

function editDistance(first: string, second: string): number {
  const rows = Array.from({ length: first.length + 1 }, (_, index) => index);
  for (let column = 1; column <= second.length; column += 1) {
    let diagonal = rows[0]!;
    rows[0] = column;
    for (let row = 1; row <= first.length; row += 1) {
      const next = first[row - 1] === second[column - 1]
        ? diagonal
        : Math.min(diagonal, rows[row]!, rows[row - 1]!) + 1;
      diagonal = rows[row]!;
      rows[row] = next;
    }
  }
  return rows[first.length]!;
}

export function idsMatch(readId: string, registeredId: string): boolean {
  const read = cleanStaffId(readId);
  const registered = cleanStaffId(registeredId);
  if (read.length < 4 || registered.length < 4) return false;
  if (read === registered || read.includes(registered) || registered.includes(read)) return true;
  return Math.min(read.length, registered.length) >= 5 && editDistance(read, registered) <= 1;
}

export function namesMatch(readName: string, registeredName: string): boolean {
  const read = characters(cleanReadName(readName));
  const registered = characters(cleanReadName(registeredName));
  if (read.length < 2 || registered.length < 2) return false;
  const readText = read.join("");
  const registeredText = registered.join("");
  const shorter = Math.min(read.length, registered.length);
  const longer = Math.max(read.length, registered.length);
  if ((readText.includes(registeredText) || registeredText.includes(readText)) && shorter / longer >= 0.5) return true;
  const shared = longestCommon(read, registered);
  return shared >= 2 && shared / registered.length >= 0.5;
}

export function detectsPerson(
  read: { staffId?: string; staffName?: string },
  registered: { staffId?: string; names: string[] },
): boolean {
  if (idsMatch(read.staffId ?? "", registered.staffId ?? "")) return true;
  return registered.names.some((name) => namesMatch(read.staffName ?? "", name));
}
