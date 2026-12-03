import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import { createWorker, PSM } from "tesseract.js";
import { cleanReadName, cleanStaffId } from "./personMatch";
import { readScheduleMgr, type NameCrop } from "./scheduleMgr";
import { parseShiftWords, type ShiftWord } from "./shiftGrid";
import { parseShiftText, type ParsedShift } from "./shiftText";

export interface ShiftRead {
  shifts: ParsedShift[];
  text: string;
}
export type { ParsedShift } from "./shiftText";

GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

async function extractPdf(file: File): Promise<{ text: string; words: ShiftWord[] }> {
  const pdfDocument = await getDocument({ data: await file.arrayBuffer() }).promise;
  const pages: string[] = [];
  const words: ShiftWord[] = [];
  for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber += 1) {
    const page = await pdfDocument.getPage(pageNumber);
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const rows = new Map<number, Array<{ x: number; text: string }>>();
    for (const item of content.items) {
      if (!("str" in item) || !item.str.trim()) continue;
      const x0 = item.transform[4];
      const height = item.height || 10;
      const y1 = viewport.height - item.transform[5];
      words.push({
        text: item.str,
        x0,
        y0: y1 - height,
        x1: x0 + (item.width || item.str.length * 6),
        y1,
      });
      const y = Math.round(item.transform[5]);
      const row = rows.get(y) ?? [];
      row.push({ x: x0, text: item.str });
      rows.set(y, row);
    }
    pages.push([...rows.entries()]
      .sort(([first], [second]) => second - first)
      .map(([, row]) => row.sort((first, second) => first.x - second.x).map((item) => item.text).join(" "))
      .join("\n"));
  }
  return { text: pages.join("\n"), words };
}

function mergeShifts(groups: ParsedShift[][]): ParsedShift[] {
  const merged: ParsedShift[] = [];
  for (const shift of groups.flat()) {
    const key = `${shift.date}|${shift.start}|${shift.end}|${shift.staffName}`;
    if (merged.some((item) => `${item.date}|${item.start}|${item.end}|${item.staffName}` === key)) continue;
    merged.push(shift);
  }
  return merged;
}

async function prepareImage(file: File): Promise<HTMLCanvasElement | File> {
  const bitmap = await createImageBitmap(file);
  const longest = Math.max(bitmap.width, bitmap.height);
  const scale = longest > IMAGE_EDGE ? IMAGE_EDGE / longest : 1;
  const canvas = globalThis.document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) {
    bitmap.close();
    return file;
  }
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas;
}

const IMAGE_EDGE = 1600;
const SCHEDULE_EDGE = 2200;

function grayOf(canvas: HTMLCanvasElement): Uint8Array {
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return new Uint8Array();
  const { width, height } = canvas;
  const pixels = context.getImageData(0, 0, width, height).data;
  const gray = new Uint8Array(width * height);
  for (let index = 0, pixel = 0; index < pixels.length; index += 4, pixel += 1) {
    gray[pixel] = Math.floor((pixels[index]! * 299 + pixels[index + 1]! * 587 + pixels[index + 2]! * 114 + 500) / 1000);
  }
  return gray;
}

function nameImageUrl(source: HTMLCanvasElement, crop: { x: number; y: number; width: number; height: number }): string {
  const scale = 3;
  const canvas = globalThis.document.createElement("canvas");
  canvas.width = Math.max(1, crop.width * scale);
  canvas.height = Math.max(1, crop.height * scale);
  const context = canvas.getContext("2d");
  if (!context) return "";
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingEnabled = false;
  context.drawImage(source, crop.x, crop.y, crop.width, crop.height, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/png");
}

async function canvasFromImage(file: File, maxEdge: number): Promise<HTMLCanvasElement> {
  const bitmap = await createImageBitmap(file);
  const longest = Math.max(bitmap.width, bitmap.height);
  const scale = longest > maxEdge ? maxEdge / longest : 1;
  const canvas = globalThis.document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) {
    bitmap.close();
    throw new Error("画像を読み取れませんでした。");
  }
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas;
}

function upscaledCrop(source: HTMLCanvasElement, crop: NameCrop, scale: number): HTMLCanvasElement {
  const canvas = globalThis.document.createElement("canvas");
  const pad = 16;
  canvas.width = Math.max(1, crop.width * scale + pad * 2);
  canvas.height = Math.max(1, crop.height * scale + pad * 2);
  const context = canvas.getContext("2d");
  if (!context) return canvas;
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingEnabled = true;
  context.drawImage(source, crop.x, crop.y, crop.width, crop.height, pad, pad, crop.width * scale, crop.height * scale);
  return canvas;
}

async function recognizeCrop(
  worker: Awaited<ReturnType<typeof createWorker>>,
  source: HTMLCanvasElement,
  crop: NameCrop,
  scale: number,
): Promise<string> {
  const recognized = await Promise.race([
    worker.recognize(upscaledCrop(source, crop, scale)),
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error("timeout")), 8000);
    }),
  ]);
  return recognized.data.text ?? "";
}

async function labelScheduleRows(
  canvas: HTMLCanvasElement,
  schedule: ReturnType<typeof readScheduleMgr>,
  onProgress?: (message: string) => void,
): Promise<ParsedShift[]> {
  const rows: ParsedShift[] = schedule.map((shift) => ({
    date: shift.date,
    start: shift.start,
    end: shift.end,
    staffName: "",
    staffId: "",
    sourceText: "スケジュールMGR",
    nameImage: nameImageUrl(canvas, shift.nameCrop),
  }));
  let worker: Awaited<ReturnType<typeof createWorker>> | undefined;
  try {
    worker = await createWorker("eng");
    await worker.setParameters({
      tessedit_pageseg_mode: PSM.SINGLE_LINE,
      tessedit_char_whitelist: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
      user_defined_dpi: "300",
    });
    for (let index = 0; index < schedule.length; index += 1) {
      onProgress?.(`IDを読み取っています (${index + 1}/${schedule.length})`);
      try {
        rows[index]!.staffId = cleanStaffId(await recognizeCrop(worker, canvas, schedule[index]!.idCrop, 6));
      } catch {
        rows[index]!.staffId = "";
      }
    }
    await worker.terminate();
    worker = await createWorker("jpn");
    await worker.setParameters({
      tessedit_pageseg_mode: PSM.SINGLE_LINE,
      user_defined_dpi: "300",
    });
    for (let index = 0; index < schedule.length; index += 1) {
      onProgress?.(`名前を読み取っています (${index + 1}/${schedule.length})`);
      try {
        rows[index]!.staffName = cleanReadName(await recognizeCrop(worker, canvas, schedule[index]!.nameCrop, 8));
      } catch {
        rows[index]!.staffName = "";
      }
    }
  } catch {
    return rows;
  } finally {
    await worker?.terminate();
  }
  return rows;
}

function wordsFromTsv(tsv: string): ShiftWord[] {
  return tsv.split("\n").slice(1).flatMap((line) => {
    const parts = line.split("\t");
    if (parts.length < 12 || parts[0] !== "5") return [];
    const confidence = Number(parts[10]);
    const text = parts.slice(11).join("\t").trim();
    const x0 = Number(parts[6]);
    const y0 = Number(parts[7]);
    const width = Number(parts[8]);
    const height = Number(parts[9]);
    if (!text || confidence < 15 || [x0, y0, width, height].some((value) => Number.isNaN(value))) return [];
    return [{ text, x0, y0, x1: x0 + width, y1: y0 + height }];
  });
}

function linesFromTsv(tsv: string): string {
  return tsv.split("\n").slice(1).flatMap((line) => {
    const parts = line.split("\t");
    if (parts[0] !== "4") return [];
    const text = parts.slice(11).join("\t").trim();
    return text ? [text] : [];
  }).join("\n");
}

function shiftsFromRecognition(text: string, tsv: string): ParsedShift[] {
  return mergeShifts([
    parseShiftText(text),
    parseShiftText(linesFromTsv(tsv)),
    parseShiftWords(wordsFromTsv(tsv)),
  ]);
}

function progressLabel(status: string, progress: number): string {
  if (status === "recognizing text") return `文字を読み取っています ${Math.round(progress * 100)}%`;
  if (status.includes("language") || status.includes("api")) return "日本語の辞書を読み込んでいます...";
  return "読み取り準備をしています...";
}

async function recognizeSource(
  source: HTMLCanvasElement | File,
  onProgress?: (message: string) => void,
): Promise<ShiftRead> {
  let worker: Awaited<ReturnType<typeof createWorker>> | undefined;
  let finished = false;
  const result = await new Promise<ShiftRead>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("読み取りに時間がかかりすぎたため中断しました。表が大きく写る写真でもう一度お試しください。"));
    }, 60_000);
    const started = Date.now();
    const fail = (reason: unknown) => {
      clearTimeout(timer);
      reject(reason instanceof Error ? reason : new Error("ファイルを読み取れませんでした。"));
    };
    const read = (created: Awaited<ReturnType<typeof createWorker>>, mode: PSM) => (
      created.setParameters({
        tessedit_pageseg_mode: mode,
        user_defined_dpi: "300",
        preserve_interword_spaces: "1",
      }).then(() => created.recognize(source, {}, { text: true, tsv: true }))
        .then((recognized) => ({
          shifts: shiftsFromRecognition(recognized.data.text, recognized.data.tsv ?? ""),
          text: recognized.data.text ?? "",
        }))
    );
    createWorker("jpn", 1, {
      logger: (message) => {
        if (!finished) onProgress?.(progressLabel(message.status, message.progress ?? 0));
      },
    }).then(async (created) => {
      worker = created;
      const first = await read(created, PSM.AUTO);
      if (first.shifts.length || Date.now() - started > 25_000) return first;
      onProgress?.("もう一度、表として読み取っています...");
      const second = await read(created, PSM.SINGLE_BLOCK);
      return {
        shifts: second.shifts.length ? second.shifts : first.shifts,
        text: [first.text, second.text].filter(Boolean).join("\n"),
      };
    }).then((readResult) => {
      if (!readResult) return;
      clearTimeout(timer);
      resolve(readResult);
    }).catch(fail);
  }).finally(() => {
    finished = true;
    return worker?.terminate();
  });
  return result;
}

export async function readShiftFile(
  file: File,
  onProgress?: (message: string) => void,
): Promise<ShiftRead> {
  const isPdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
  if (!isPdf && !file.type.startsWith("image/")) {
    throw new Error("PDF または画像ファイルを選択してください。");
  }
  if (!file.size) throw new Error("ファイルが空です。");
  if (isPdf) {
    const pdf = await extractPdf(file);
    const shifts = mergeShifts([parseShiftText(pdf.text), parseShiftWords(pdf.words)]);
    if (shifts.length) return { shifts, text: pdf.text };
  } else {
    onProgress?.("スケジュール表を確認しています...");
    const canvas = await canvasFromImage(file, SCHEDULE_EDGE);
    const schedule = readScheduleMgr(grayOf(canvas), canvas.width, canvas.height);
    if (schedule.length) {
      return { shifts: await labelScheduleRows(canvas, schedule, onProgress), text: "" };
    }
    onProgress?.("画像を整えています...");
    return recognizeSource(canvas.width * canvas.height > IMAGE_EDGE * IMAGE_EDGE ? await prepareImage(file) : canvas, onProgress);
  }

  const pdfDocument = await getDocument({ data: await file.arrayBuffer() }).promise;
  const shifts: ParsedShift[] = [];
  const texts: string[] = [];
  for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber += 1) {
    onProgress?.(`PDFを読み取っています (${pageNumber}/${pdfDocument.numPages})`);
    const page = await pdfDocument.getPage(pageNumber);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({
      scale: Math.min(1.5, IMAGE_EDGE / Math.max(base.width, base.height)),
    });
    const canvas = globalThis.document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("PDF ページの描画に失敗しました。");
    await page.render({ canvasContext: context, viewport }).promise;
    const read = await recognizeSource(canvas, onProgress);
    shifts.push(...read.shifts);
    if (read.text.trim()) texts.push(read.text.trim());
  }
  return { shifts, text: texts.join("\n") };
}
