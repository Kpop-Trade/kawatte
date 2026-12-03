import { DIGIT_PROTOTYPES } from "./scheduleDigits.ts";

export interface NameCrop {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScheduleMgrShift {
  date: string;
  start: string;
  end: string;
  nameCrop: NameCrop;
  idCrop: NameCrop;
}

const GLYPH_H = 24;
const GLYPH_W = 16;

function pythonRound(value: number): number {
  const floor = Math.floor(value);
  const fraction = value - floor;
  if (fraction < 0.5) return floor;
  if (fraction > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

function unpackGlyph(hex: string): Uint8Array {
  const glyph = new Uint8Array(GLYPH_H * GLYPH_W);
  for (let row = 0; row < GLYPH_H; row += 1) {
    const bits = Number.parseInt(hex.slice(row * 4, row * 4 + 4), 16);
    for (let col = 0; col < GLYPH_W; col += 1) {
      glyph[row * GLYPH_W + col] = (bits >> (GLYPH_W - 1 - col)) & 1;
    }
  }
  return glyph;
}

const PROTOTYPES = DIGIT_PROTOTYPES.map(([digit, hex]) => ({ digit, bits: unpackGlyph(hex) }));

function horizontalLines(gray: Uint8Array, width: number, height: number): number[] {
  const ys: number[] = [];
  const minRun = 0.7 * width;
  for (let y = 0; y < height; y += 1) {
    let run = 0;
    let longest = 0;
    const offset = y * width;
    for (let x = 0; x < width; x += 1) {
      if (gray[offset + x]! < 175) {
        run += 1;
        if (run > longest) longest = run;
      } else {
        run = 0;
      }
    }
    if (longest > minRun) ys.push(y);
  }
  return clusterCenters(ys, Math.max(2, pythonRound(height * 0.003)));
}

function verticalLines(gray: Uint8Array, width: number, y0: number, y1: number): number[] {
  const top = y0 + 1;
  const bottom = Math.max(y0 + 2, y1 - 1);
  const band = bottom - top;
  if (band < 4) return [];
  const xs: number[] = [];
  for (let x = 0; x < width; x += 1) {
    let dark = 0;
    for (let y = top; y < bottom; y += 1) {
      if (gray[y * width + x]! < 155) dark += 1;
    }
    if (dark / band >= 0.78) xs.push(x);
  }
  return clusterCenters(xs, Math.max(2, Math.floor(width * 0.002)));
}

function clusterCenters(values: number[], join: number): number[] {
  const clusters: number[][] = [];
  for (const value of values) {
    const last = clusters[clusters.length - 1];
    if (!last || value - last[last.length - 1]! > join) clusters.push([value]);
    else last.push(value);
  }
  return clusters.map((cluster) => pythonRound(cluster.reduce((sum, value) => sum + value, 0) / cluster.length));
}

interface MgrTable {
  lines: number[];
  inBox: [number, number];
  outBox: [number, number];
  nameBox: [number, number];
  idBox: [number, number];
}

function findTable(gray: Uint8Array, width: number, height: number): MgrTable | null {
  const lines = horizontalLines(gray, width, height);
  if (lines.length < 8) return null;
  const gaps = lines.slice(1).map((line, index) => line - lines[index]!);
  const small = gaps.filter((gap) => gap >= Math.max(6, height * 0.008) && gap <= height * 0.09);
  if (small.length < 5) return null;
  const sorted = [...small].sort((a, b) => a - b);
  const rowHeight = sorted.length % 2
    ? sorted[(sorted.length - 1) / 2]!
    : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
  const groups: number[][] = [[lines[0]!]];
  gaps.forEach((gap, index) => {
    if (Math.abs(gap - rowHeight) <= Math.max(2, rowHeight * 0.35)) groups[groups.length - 1]!.push(lines[index + 1]!);
    else groups.push([lines[index + 1]!]);
  });
  let best: MgrTable | null = null;
  for (const group of groups) {
    if (group.length < 8) continue;
    const xs = verticalLines(gray, width, group[0]!, group[1]!);
    if (xs.length < 12) continue;
    const columnGaps = xs.slice(1).map((line, index) => line - xs[index]!);
    let found: [number, number, number] | null = null;
    for (let start = 0; start < columnGaps.length; start += 1) {
      for (let end = start + 14; end < Math.min(columnGaps.length + 1, start + 20); end += 1) {
        const segment = columnGaps.slice(start, end);
        const ordered = [...segment].sort((a, b) => a - b);
        const median = ordered.length % 2
          ? ordered[(ordered.length - 1) / 2]!
          : (ordered[ordered.length / 2 - 1]! + ordered[ordered.length / 2]!) / 2;
        if (median < 6) continue;
        const limit = Math.max(2, median * 0.12);
        if (segment.every((gap) => Math.abs(gap - median) <= limit) && (!found || end - start > found[0])) {
          found = [end - start, start, end];
        }
      }
    }
    if (!found || found[1] < 1 || found[2] + 1 >= xs.length) continue;
    const hourStart = found[1];
    const hourEnd = found[2];
    let name: [number, number, number, number] | null = null;
    for (let index = 1; index < hourStart; index += 1) {
      const span = xs[index]! - xs[index - 1]!;
      if (!name || span > name[0]) name = [span, xs[index - 1]!, xs[index]!, index];
    }
    if (!name) continue;
    const idLeft = name[3] >= 2 ? xs[name[3] - 2]! : xs[0]!;
    if (!best || group.length > best.lines.length) {
      best = {
        lines: group,
        inBox: [xs[hourStart - 1]!, xs[hourStart]! + 1],
        outBox: [xs[hourEnd]!, xs[hourEnd + 1]! + 1],
        nameBox: [name[1], name[2] + 1],
        idBox: [idLeft, name[1] + 1],
      };
    }
  }
  return best;
}

function cellInk(gray: Uint8Array, width: number, x0: number, x1: number, y0: number, y1: number): boolean[][] | null {
  const xa = x0 + 2;
  const xb = x1 - 2;
  const ya = y0 + 2;
  const yb = y1 - 1;
  if (xb - xa < 5 || yb - ya < 4) return null;
  const rows: boolean[][] = [];
  for (let y = ya; y < yb; y += 1) {
    const row: boolean[] = [];
    for (let x = xa; x < xb; x += 1) row.push(gray[y * width + x]! < 148);
    rows.push(row);
  }
  const keptRows = rows.filter((row) => row.filter(Boolean).length / row.length < 0.82);
  if (keptRows.length < 3) return null;
  const keptCols: number[] = [];
  const rowWidth = keptRows[0]?.length ?? 0;
  for (let x = 0; x < rowWidth; x += 1) {
    let dark = 0;
    for (const row of keptRows) if (row[x]) dark += 1;
    if (dark / keptRows.length < 0.82) keptCols.push(x);
  }
  if (keptCols.length < 4) return null;
  let ink = keptRows.map((row) => keptCols.map((x) => row[x]!));
  let top = 0;
  let bottom = ink.length - 1;
  while (top <= bottom && !ink[top]!.some(Boolean)) top += 1;
  while (bottom >= top && !ink[bottom]!.some(Boolean)) bottom -= 1;
  if (top > bottom) return null;
  ink = ink.slice(top, bottom + 1);
  let left = 0;
  let right = (ink[0]?.length ?? 1) - 1;
  const columnHasInk = (x: number) => ink.some((row) => row[x]);
  while (left <= right && !columnHasInk(left)) left += 1;
  while (right >= left && !columnHasInk(right)) right -= 1;
  if (left > right) return null;
  return ink.map((row) => row.slice(left, right + 1));
}

interface GlyphGroup {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  pixels: Array<[number, number]>;
}

function glyphGroups(ink: boolean[][]): GlyphGroup[] {
  const height = ink.length;
  const width = ink[0]?.length ?? 0;
  const seen: boolean[][] = ink.map((row) => row.map(() => false));
  const components: GlyphGroup[] = [];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!ink[y]![x] || seen[y]![x]) continue;
      const pixels: Array<[number, number]> = [];
      const queue: Array<[number, number]> = [[y, x]];
      seen[y]![x] = true;
      let x0 = x;
      let x1 = x;
      let y0 = y;
      let y1 = y;
      while (queue.length) {
        const [cy, cx] = queue.pop()!;
        pixels.push([cy, cx]);
        if (cx < x0) x0 = cx;
        if (cx > x1) x1 = cx;
        if (cy < y0) y0 = cy;
        if (cy > y1) y1 = cy;
        for (const [dy, dx] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
          const ny = cy + dy;
          const nx = cx + dx;
          if (ny >= 0 && nx >= 0 && ny < height && nx < width && ink[ny]![nx] && !seen[ny]![nx]) {
            seen[ny]![nx] = true;
            queue.push([ny, nx]);
          }
        }
      }
      components.push({ x0, x1, y0, y1, pixels });
    }
  }
  components.sort((a, b) => a.x0 - b.x0);
  const groups: GlyphGroup[] = [];
  for (const component of components) {
    const last = groups[groups.length - 1];
    if (!last || component.x0 > last.x1 + 1) groups.push({ ...component, pixels: [...component.pixels] });
    else {
      last.x1 = Math.max(last.x1, component.x1);
      last.y0 = Math.min(last.y0, component.y0);
      last.y1 = Math.max(last.y1, component.y1);
      last.pixels.push(...component.pixels);
    }
  }
  if (!groups.length) return [];
  const maxHeight = Math.max(...groups.map((group) => group.y1 - group.y0 + 1));
  return groups.filter((group) => group.y1 - group.y0 + 1 >= maxHeight * 0.72 && group.pixels.length >= 5);
}

function normalizeGlyph(group: GlyphGroup): Uint8Array {
  const height = group.y1 - group.y0 + 1;
  const width = group.x1 - group.x0 + 1;
  const glyph = Array.from({ length: height }, () => Array.from({ length: width }, () => false));
  for (const [y, x] of group.pixels) glyph[y - group.y0]![x - group.x0] = true;
  const scale = Math.min((GLYPH_H - 2) / height, (GLYPH_W - 2) / width);
  const nh = Math.max(1, pythonRound(height * scale));
  const nw = Math.max(1, pythonRound(width * scale));
  const canvas = new Uint8Array(GLYPH_H * GLYPH_W);
  const yOffset = Math.floor((GLYPH_H - nh) / 2);
  const xOffset = Math.floor((GLYPH_W - nw) / 2);
  for (let y = 0; y < nh; y += 1) {
    const sourceY = Math.min(Math.floor((y * height) / nh), height - 1);
    for (let x = 0; x < nw; x += 1) {
      const sourceX = Math.min(Math.floor((x * width) / nw), width - 1);
      if (glyph[sourceY]![sourceX]) canvas[(yOffset + y) * GLYPH_W + xOffset + x] = 1;
    }
  }
  return canvas;
}

function nearestDigit(glyph: Uint8Array): { digit: string; distance: number } {
  let digit = "";
  let distance = 1;
  for (const prototype of PROTOTYPES) {
    let mismatches = 0;
    for (let index = 0; index < glyph.length; index += 1) {
      if (glyph[index] !== prototype.bits[index]) mismatches += 1;
    }
    const score = mismatches / glyph.length;
    if (score < distance) {
      distance = score;
      digit = prototype.digit;
    }
  }
  return { digit, distance };
}

function readClock(gray: Uint8Array, width: number, box: [number, number], y0: number, y1: number): string | null {
  const ink = cellInk(gray, width, box[0], box[1], y0, y1);
  if (!ink) return null;
  const groups = glyphGroups(ink);
  if (groups.length !== 4) return null;
  let clock = "";
  for (const group of groups) {
    const { digit, distance } = nearestDigit(normalizeGlyph(group));
    if (!digit || distance > 0.42) return null;
    clock += digit;
  }
  const hour = Number(clock.slice(0, 2));
  const minute = Number(clock.slice(2));
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function plausibleShift(start: string, end: string): boolean {
  const [startHour, startMinute] = start.split(":").map(Number);
  const [endHour, endMinute] = end.split(":").map(Number);
  const minutes = (endHour! * 60 + endMinute!) - (startHour! * 60 + startMinute!);
  return minutes >= 30 && minutes <= 16 * 60;
}

export function readScheduleMgr(gray: Uint8Array, width: number, height: number): ScheduleMgrShift[] {
  const table = findTable(gray, width, height);
  if (!table) return [];
  const shifts: ScheduleMgrShift[] = [];
  for (let index = 0; index < table.lines.length - 1; index += 1) {
    const y0 = table.lines[index]!;
    const y1 = table.lines[index + 1]!;
    const start = readClock(gray, width, table.inBox, y0, y1);
    const end = readClock(gray, width, table.outBox, y0, y1);
    if (!start || !end || !plausibleShift(start, end)) continue;
    const nameX = table.nameBox[0] + 1;
    const idX = table.idBox[0] + 1;
    const y = y0 + 1;
    const cropHeight = Math.max(1, y1 - y0 - 2);
    shifts.push({
      date: "",
      start,
      end,
      nameCrop: { x: nameX, y, width: Math.max(1, table.nameBox[1] - table.nameBox[0] - 2), height: cropHeight },
      idCrop: { x: idX, y, width: Math.max(1, table.idBox[1] - table.idBox[0] - 2), height: cropHeight },
    });
  }
  return shifts.length >= 3 ? shifts : [];
}
