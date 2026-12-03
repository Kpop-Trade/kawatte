export interface RegisteredMember {
  staffId: string;
  name: string;
}

export interface PersonMatch {
  ok: boolean;
  member: RegisteredMember | null;
  officialName: string;
  shared: number;
}

export function cleanStaffId(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16);
}

export function cleanReadName(value: string): string {
  return value.replace(/[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu, "").slice(0, 20);
}

function editDistance(left: string, right: string): number {
  const prev = Array.from({ length: right.length + 1 }, (_, index) => index);
  const next = new Array<number>(right.length + 1);
  for (let i = 1; i <= left.length; i += 1) {
    next[0] = i;
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      next[j] = Math.min(next[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j < next.length; j += 1) prev[j] = next[j]!;
  }
  return prev[right.length] ?? 0;
}

export function idsAlmostMatch(readId: string, savedId: string): boolean {
  const found = cleanStaffId(readId);
  const saved = cleanStaffId(savedId);
  if (found.length < 4 || saved.length < 4) return false;
  if (Math.abs(found.length - saved.length) > 1) return false;
  return editDistance(found, saved) <= 1;
}

export function sharedNameCount(readName: string, registeredName: string): number {
  const read = [...cleanReadName(readName)];
  const pool = new Map<string, number>();
  for (const char of cleanReadName(registeredName)) {
    pool.set(char, (pool.get(char) ?? 0) + 1);
  }
  let count = 0;
  for (const char of read) {
    const left = pool.get(char) ?? 0;
    if (left <= 0) continue;
    pool.set(char, left - 1);
    count += 1;
  }
  return count;
}

const emptyMatch: PersonMatch = { ok: false, member: null, officialName: "", shared: 0 };

export function matchRegisteredPerson(
  read: { staffId?: string; staffName?: string },
  members: RegisteredMember[],
): PersonMatch {
  const found = cleanStaffId(read.staffId ?? "");
  const ranked = members.flatMap((member) => {
    const saved = cleanStaffId(member.staffId);
    if (!idsAlmostMatch(found, saved)) return [];
    return [{
      member,
      distance: editDistance(found, saved),
      shared: sharedNameCount(read.staffName ?? "", member.name),
    }];
  }).sort((left, right) => left.distance - right.distance || right.shared - left.shared);
  const best = ranked[0];
  if (!best) return emptyMatch;
  const ambiguous = ranked.some((item) =>
    item !== best
    && item.distance === best.distance
    && item.shared === best.shared
    && cleanStaffId(item.member.staffId) !== cleanStaffId(best.member.staffId),
  );
  if (ambiguous) return emptyMatch;
  return {
    ok: best.shared >= 2,
    member: best.member,
    officialName: best.member.name,
    shared: best.shared,
  };
}

export function detectsPerson(
  read: { staffId?: string; staffName?: string },
  registered: { staffId?: string; name?: string },
): boolean {
  return matchRegisteredPerson(read, [{
    staffId: registered.staffId ?? "",
    name: registered.name ?? "",
  }]).ok;
}
