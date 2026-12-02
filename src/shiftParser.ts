import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import { createWorker, PSM, type Page } from "tesseract.js";
import { parseShiftWords, type ShiftWord } from "./shiftGrid";
import { parseShiftText, type ParsedShift } from "./shiftText";

export { parseShiftText } from "./shiftText";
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
  const scale = longest > 2400 ? 2400 / longest : longest < 1400 ? Math.min(2, 1400 / longest) : 1;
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
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  const pixels = image.data;
  for (let index = 0; index < pixels.length; index += 4) {
    const gray = pixels[index]! * 0.299 + pixels[index + 1]! * 0.587 + pixels[index + 2]! * 0.114;
    const stretched = Math.max(0, Math.min(255, (gray - 128) * 1.4 + 128));
    pixels[index] = stretched;
    pixels[index + 1] = stretched;
    pixels[index + 2] = stretched;
  }
  context.putImageData(image, 0, 0);
  return canvas;
}

function wordsOnPage(page: Page): ShiftWord[] {
  return (page.blocks ?? []).flatMap((block) => block.paragraphs.flatMap((paragraph) =>
    paragraph.lines.flatMap((line) => line.words.flatMap((word) => (
      word.text.trim() && word.confidence >= 30
        ? [{ text: word.text, x0: word.bbox.x0, y0: word.bbox.y0, x1: word.bbox.x1, y1: word.bbox.y1 }]
        : []
    ))),
  ));
}

async function recognizeSource(source: HTMLCanvasElement | File): Promise<ParsedShift[]> {
  const worker = await createWorker("jpn+eng");
  try {
    const read = async (mode: PSM) => {
      await worker.setParameters({ tessedit_pageseg_mode: mode });
      const result = await worker.recognize(source, {}, { text: true, blocks: true });
      const words = wordsOnPage(result.data);
      return mergeShifts([parseShiftText(result.data.text), parseShiftWords(words)]);
    };
    const block = await read(PSM.SINGLE_BLOCK);
    return block.length ? block : read(PSM.SPARSE_TEXT);
  } finally {
    await worker.terminate();
  }
}

export async function readShiftFile(file: File): Promise<ParsedShift[]> {
  const isPdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
  if (!isPdf && !file.type.startsWith("image/")) {
    throw new Error("PDF または画像ファイルを選択してください。");
  }
  if (!file.size) throw new Error("ファイルが空です。");
  const extracted = isPdf
    ? await extractPdf(file).then((pdf) => mergeShifts([parseShiftText(pdf.text), parseShiftWords(pdf.words)]))
    : [];
  if (extracted.length) return extracted;
  if (!isPdf) return recognizeSource(await prepareImage(file));

  const pdfDocument = await getDocument({ data: await file.arrayBuffer() }).promise;
  const worker = await createWorker("jpn+eng");
  try {
    const pages: ParsedShift[] = [];
    for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber += 1) {
      const page = await pdfDocument.getPage(pageNumber);
      const viewport = page.getViewport({ scale: 1.8 });
      const canvas = globalThis.document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      const context = canvas.getContext("2d");
      if (!context) throw new Error("PDF ページの描画に失敗しました。");
      await page.render({ canvasContext: context, viewport }).promise;
      await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
      const result = await worker.recognize(canvas, {}, { text: true, blocks: true });
      const words = wordsOnPage(result.data);
      pages.push(...mergeShifts([parseShiftText(result.data.text), parseShiftWords(words)]));
    }
    return pages;
  } finally {
    await worker.terminate();
  }
}
