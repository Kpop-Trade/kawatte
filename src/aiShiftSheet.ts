import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import { createWorker } from "tesseract.js";
import type { ParsedShift } from "./shiftText";

const MAX_IMAGE_DIMENSION = 3072;
const MAX_IMAGE_BYTES = 3_000_000;
const MAX_INPUT_FILE_BYTES = 50_000_000;
const MAX_PAGES = 20;

export interface ShiftSheetImage {
  name: string;
  blob: Blob;
}

export interface ShiftSheetOcrWord {
  text: string;
  bbox: { x0: number; y0: number; x1: number; y1: number };
}

export interface LocalShiftSheetResult {
  name: string;
  date: string;
  shifts: ParsedShift[];
}

interface ImagePixels {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

const HEADER_WORDS = new Set([
  "ID", "氏名", "名前", "NAME", "OK", "IN", "IN開始時刻", "出勤", "開始時刻",
  "OUT", "OUT終了時刻", "退勤", "終了時刻", "BRK", "WRK",
]);

function extractSheetDate(text: string): string {
  const match = text.match(/(\d{4})\s*[./年-]\s*(\d{1,2})\s*[./月-]\s*(\d{1,2})日?/);
  if (!match) return "";
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (
    date.getFullYear() !== year
    || date.getMonth() !== month - 1
    || date.getDate() !== day
  ) return "";
  return `${match[1]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function normalizedWord(word: ShiftSheetOcrWord): string {
  return word.text.trim().toLocaleUpperCase().replace(/[()（）:：]/g, "");
}

function groupWordsByRow(words: ShiftSheetOcrWord[]): ShiftSheetOcrWord[][] {
  const ordered = words
    .filter((word) => word.text.trim() && word.bbox.y1 > word.bbox.y0)
    .sort((first, second) =>
      (first.bbox.y0 + first.bbox.y1) - (second.bbox.y0 + second.bbox.y1),
    );
  const heights = ordered.map((word) => word.bbox.y1 - word.bbox.y0).sort((a, b) => a - b);
  const tolerance = Math.max(4, (heights[Math.floor(heights.length / 2)] ?? 12) * 0.65);
  const rows: ShiftSheetOcrWord[][] = [];
  for (const word of ordered) {
    const centerY = (word.bbox.y0 + word.bbox.y1) / 2;
    const row = rows.at(-1);
    const rowCenterY = row?.reduce(
      (total, item) => total + (item.bbox.y0 + item.bbox.y1) / 2,
      0,
    ) ?? 0;
    if (!row || Math.abs(centerY - rowCenterY / row.length) > tolerance) {
      rows.push([word]);
    } else {
      row.push(word);
    }
  }
  return rows;
}

function findHeader(
  words: ShiftSheetOcrWord[],
  pattern: RegExp,
): ShiftSheetOcrWord | undefined {
  return words.find((word) => pattern.test(normalizedWord(word)));
}

function timeFromWord(text: string): string | null {
  const normalized = text.replace(/[：.]/g, ":").replace(/\s/g, "");
  const clock = normalized.match(/(?:^|\D)([01]?\d|2[0-3]):([0-5]\d)(?:\D|$)/);
  if (clock) return `${clock[1]!.padStart(2, "0")}:${clock[2]}`;
  const digits = normalized.match(/^\D*([0-2]?\d{3,4})\D*$/)?.[1];
  if (!digits) return null;
  const value = digits.padStart(4, "0");
  const hour = Number(value.slice(0, 2));
  const minute = Number(value.slice(2));
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function findTimelineBounds(
  words: ShiftSheetOcrWord[],
  rows: ShiftSheetOcrWord[][],
): { start: number; end: number } | null {
  const inHeader = findHeader(words, /^(?:IN(?:開始時刻)?|出勤|開始(?:時刻)?)$/);
  const outHeader = findHeader(words, /^(?:OUT(?:終了時刻)?|退勤|終了(?:時刻)?)$/);
  if (!inHeader || !outHeader) return null;
  const inCenter = (inHeader.bbox.x0 + inHeader.bbox.x1) / 2;
  const outCenter = (outHeader.bbox.x0 + outHeader.bbox.x1) / 2;
  if (outCenter <= inCenter) return null;

  const okHeader = findHeader(words, /^OK$/);
  const breakHeader = findHeader(words, /^BRK$/);
  const leftColumnWidth = okHeader
    ? Math.max(inHeader.bbox.x1 - inHeader.bbox.x0, inCenter - (okHeader.bbox.x0 + okHeader.bbox.x1) / 2)
    : inHeader.bbox.x1 - inHeader.bbox.x0;
  const rightColumnWidth = breakHeader
    ? Math.max(outHeader.bbox.x1 - outHeader.bbox.x0, ((breakHeader.bbox.x0 + breakHeader.bbox.x1) / 2) - outCenter)
    : outHeader.bbox.x1 - outHeader.bbox.x0;
  let start = inCenter + leftColumnWidth / 2;
  let end = outCenter - rightColumnWidth / 2;

  const headerRow = rows.find((row) => row.includes(inHeader));
  const headerY = headerRow
    ? Math.max(...headerRow.map((word) => word.bbox.y1))
    : inHeader.bbox.y1;
  const axisLabels = words.flatMap((word) => {
    const text = word.text.trim();
    const match = text.match(/^(?:0?([6-9])|1([0-9])|2([0-3]))(?::00)?$/);
    if (!match || word.bbox.y0 > headerY + 10) return [];
    const hour = Number(match[1] ?? (match[2] ? `1${match[2]}` : `2${match[3]}`));
    if (hour < 6 || hour > 23) return [];
    const x = (word.bbox.x0 + word.bbox.x1) / 2;
    return x > inCenter && x < outCenter ? [{ hour, x }] : [];
  });
  const six = axisLabels.find((label) => label.hour === 6);
  const twentyThree = axisLabels.find((label) => label.hour === 23);
  if (six && twentyThree && twentyThree.x > six.x) {
    start = six.x;
    end = twentyThree.x;
  }
  return end > start ? { start, end } : null;
}

function coloredBarBounds(
  pixels: ImagePixels,
  rowCenter: number,
  rowHalfHeight: number,
  timeline: { start: number; end: number } | null,
): { start: number; end: number } | null {
  if (!timeline) return null;
  const startX = Math.max(0, Math.floor(timeline.start));
  const endX = Math.min(pixels.width, Math.ceil(timeline.end));
  const top = Math.max(0, Math.floor(rowCenter - rowHalfHeight));
  const bottom = Math.min(pixels.height, Math.ceil(rowCenter + rowHalfHeight));
  const bandHeight = Math.max(1, bottom - top);
  const requiredPixels = Math.max(2, Math.ceil(bandHeight * 0.12));
  const active: number[] = [];

  for (let x = startX; x < endX; x += 1) {
    let coloredPixels = 0;
    for (let y = top; y < bottom; y += 1) {
      const offset = (y * pixels.width + x) * 4;
      const red = pixels.data[offset]!;
      const green = pixels.data[offset + 1]!;
      const blue = pixels.data[offset + 2]!;
      const brightest = Math.max(red, green, blue);
      const chroma = brightest - Math.min(red, green, blue);
      if (chroma > 35 && brightest > 90 && chroma / brightest > 0.2) coloredPixels += 1;
    }
    if (coloredPixels >= requiredPixels) active.push(x);
  }
  if (!active.length) return null;
  const start = active[0]!;
  const end = active.at(-1)! + 1;
  return end - start >= Math.max(3, (endX - startX) * 0.003) ? { start, end } : null;
}

function timeAtX(x: number, timeline: { start: number; end: number }): string {
  const minutes = 6 * 60 + ((x - timeline.start) / (timeline.end - timeline.start)) * 17 * 60;
  const roundedMinutes = Math.max(6 * 60, Math.min(23 * 60, Math.round(minutes / 15) * 15));
  return `${String(Math.floor(roundedMinutes / 60)).padStart(2, "0")}:${String(roundedMinutes % 60).padStart(2, "0")}`;
}

export function parseShiftSheetOcr(
  text: string,
  words: ShiftSheetOcrWord[],
  pixels: ImagePixels,
): { date: string; shifts: ParsedShift[] } {
  const date = extractSheetDate(text);
  const rows = groupWordsByRow(words);
  const headers = words.filter((word) => HEADER_WORDS.has(normalizedWord(word)));
  const inHeader = findHeader(headers, /^(?:IN(?:開始時刻)?|出勤|開始(?:時刻)?)$/);
  const nameHeader = findHeader(headers, /^(?:氏名|名前|NAME)$/);
  const idHeader = findHeader(headers, /^ID$/);
  const okHeader = findHeader(headers, /^OK$/);
  const timeline = findTimelineBounds(words, rows);
  const headerRow = rows.find((row) => row.some((word) => headers.includes(word)));
  const headerY = headerRow
    ? Math.max(...headerRow.map((word) => word.bbox.y1))
    : -1;
  const dataRows = rows.filter((row) => {
    const centerY = row.reduce((sum, word) => sum + (word.bbox.y0 + word.bbox.y1) / 2, 0) / row.length;
    return centerY > headerY + 2;
  });

  const shifts: ParsedShift[] = [];
  for (const [index, row] of dataRows.entries()) {
    const ordered = [...row].sort((first, second) => first.bbox.x0 - second.bbox.x0);
    let nameWords = ordered.filter((word) => {
      const token = normalizedWord(word);
      if (HEADER_WORDS.has(token) || /^\d+$/.test(token) || timeFromWord(token)) return false;
      if (inHeader && word.bbox.x0 >= inHeader.bbox.x0) return false;
      if (nameHeader && idHeader && okHeader) {
        const left = (idHeader.bbox.x0 + idHeader.bbox.x1 + nameHeader.bbox.x0 + nameHeader.bbox.x1) / 4;
        const right = (okHeader.bbox.x0 + okHeader.bbox.x1 + nameHeader.bbox.x0 + nameHeader.bbox.x1) / 4;
        return word.bbox.x0 >= left && word.bbox.x1 <= right;
      }
      return true;
    });
    const staffName = nameWords.map((word) => word.text.trim()).join(" ").replace(/\s+/g, " ").trim();
    const clockWords = ordered.flatMap((word) => {
      const time = timeFromWord(word.text);
      return time ? [{ word, time }] : [];
    });
    let start = "";
    let end = "";
    if (clockWords.length && inHeader) {
      const outHeader = findHeader(headers, /^(?:OUT(?:終了時刻)?|退勤|終了(?:時刻)?)$/);
      const inX = (inHeader.bbox.x0 + inHeader.bbox.x1) / 2;
      const outX = outHeader ? (outHeader.bbox.x0 + outHeader.bbox.x1) / 2 : Number.POSITIVE_INFINITY;
      start = [...clockWords].sort((first, second) =>
        Math.abs((first.word.bbox.x0 + first.word.bbox.x1) / 2 - inX)
        - Math.abs((second.word.bbox.x0 + second.word.bbox.x1) / 2 - inX),
      )[0]!.time;
      if (outHeader && clockWords.length > 1) {
        end = [...clockWords].sort((first, second) =>
          Math.abs((first.word.bbox.x0 + first.word.bbox.x1) / 2 - outX)
          - Math.abs((second.word.bbox.x0 + second.word.bbox.x1) / 2 - outX),
        )[0]!.time;
      }
    } else if (clockWords.length) {
      start = clockWords[0]!.time;
      end = clockWords[1]?.time ?? "";
    }

    const centerY = row.reduce((sum, word) => sum + (word.bbox.y0 + word.bbox.y1) / 2, 0) / row.length;
    const rowHeight = Math.max(...row.map((word) => word.bbox.y1 - word.bbox.y0));
    const before = index > 0
      ? centerY - dataRows[index - 1]!.reduce((sum, word) => sum + (word.bbox.y0 + word.bbox.y1) / 2, 0) / dataRows[index - 1]!.length
      : Number.POSITIVE_INFINITY;
    const after = index + 1 < dataRows.length
      ? dataRows[index + 1]!.reduce((sum, word) => sum + (word.bbox.y0 + word.bbox.y1) / 2, 0) / dataRows[index + 1]!.length - centerY
      : Number.POSITIVE_INFINITY;
    const rowHalfHeight = Math.max(rowHeight / 2, Math.min(before, after, rowHeight * 2) * 0.45);
    const bar = coloredBarBounds(pixels, centerY, rowHalfHeight, timeline);
    if (bar && timeline) {
      if (!start) start = timeAtX(bar.start, timeline);
      if (!end) end = timeAtX(bar.end, timeline);
    }
    if (staffName || start || end) {
      shifts.push({ date, start, end, staffName, sourceText: row.map((word) => word.text).join(" ") });
    }
  }
  return { date, shifts };
}

function canvasToJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("画像の変換に失敗しました。"));
    }, "image/jpeg", quality);
  });
}

async function compressCanvas(source: HTMLCanvasElement): Promise<Blob> {
  for (const scale of [1, 0.75, 0.55]) {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(source.width * scale));
    canvas.height = Math.max(1, Math.round(source.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("画像を読み込めませんでした。");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(source, 0, 0, canvas.width, canvas.height);

    for (const quality of [0.88, 0.76, 0.64]) {
      const blob = await canvasToJpeg(canvas, quality);
      if (blob.size <= MAX_IMAGE_BYTES) return blob;
    }
  }
  throw new Error("画像が大きすぎます。解像度を下げた画像を選んでください。");
}

async function imageToJpeg(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("画像を読み込めませんでした。");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await compressCanvas(canvas);
  } finally {
    bitmap.close();
  }
}

async function pdfToPages(file: File): Promise<ShiftSheetImage[]> {
  const pdf = await getDocument({ data: await file.arrayBuffer() }).promise;
  if (pdf.numPages > MAX_PAGES) {
    throw new Error(`PDF は一度に${MAX_PAGES}ページまで解析できます。`);
  }

  const pages: ShiftSheetImage[] = [];
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber);
    const baseViewport = page.getViewport({ scale: 1 });
    const scale = Math.min(3, MAX_IMAGE_DIMENSION / Math.max(baseViewport.width, baseViewport.height));
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("PDFページを画像に変換できませんでした。");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: context, viewport }).promise;
    pages.push({
      name: `${file.name} (${pageNumber}/${pdf.numPages}ページ)`,
      blob: await compressCanvas(canvas),
    });
  }
  return pages;
}

export async function prepareShiftSheetImages(files: File[]): Promise<ShiftSheetImage[]> {
  const pages: ShiftSheetImage[] = [];
  for (const file of files) {
    if (!file.size || file.size > MAX_INPUT_FILE_BYTES) {
      throw new Error(`${file.name}: 空のファイル、または50MBを超えるファイルは解析できません。`);
    }

    const isPdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
    if (isPdf) {
      pages.push(...await pdfToPages(file));
    } else if (file.type.startsWith("image/")) {
      pages.push({ name: file.name, blob: await imageToJpeg(file) });
    } else {
      throw new Error(`${file.name}: PDF または画像を選択してください。`);
    }

    if (pages.length > MAX_PAGES) {
      throw new Error(`一度に解析できる画像・PDFページは${MAX_PAGES}件までです。`);
    }
  }
  return pages;
}

export async function readShiftSheetFiles(
  files: File[],
  onProgress?: (index: number, total: number, name: string) => void,
): Promise<LocalShiftSheetResult[]> {
  const pages = await prepareShiftSheetImages(files);
  const worker = await createWorker("jpn+eng");
  try {
    const results: LocalShiftSheetResult[] = [];
    for (const [index, page] of pages.entries()) {
      onProgress?.(index + 1, pages.length, page.name);
      const recognition = await worker.recognize(page.blob);
      const bitmap = await createImageBitmap(page.blob);
      try {
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) throw new Error("画像のピクセルを読み込めませんでした。");
        context.drawImage(bitmap, 0, 0);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
        const words: ShiftSheetOcrWord[] = (recognition.data.blocks ?? [])
          .flatMap((block) => block.paragraphs)
          .flatMap((paragraph) => paragraph.lines)
          .flatMap((line) => line.words)
          .map((word) => ({
          text: word.text,
          bbox: word.bbox,
          }));
        const parsed = parseShiftSheetOcr(recognition.data.text, words, pixels);
        results.push({ name: page.name, ...parsed });
      } finally {
        bitmap.close();
      }
    }
    return results;
  } finally {
    await worker.terminate();
  }
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const chunks: string[] = [];
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)));
  }
  return btoa(chunks.join(""));
}
