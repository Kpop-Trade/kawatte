import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import { createWorker } from "tesseract.js";
import { parseShiftText, type ParsedShift } from "./shiftText";

export { parseShiftText } from "./shiftText";
export type { ParsedShift } from "./shiftText";

GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

async function extractPdfText(file: File): Promise<string> {
  const pdfDocument = await getDocument({ data: await file.arrayBuffer() }).promise;
  const pages: string[] = [];
  for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber += 1) {
    const page = await pdfDocument.getPage(pageNumber);
    const content = await page.getTextContent();
    const rows = new Map<number, Array<{ x: number; text: string }>>();
    for (const item of content.items) {
      if (!("str" in item) || !item.str.trim()) continue;
      const y = Math.round(item.transform[5]);
      const row = rows.get(y) ?? [];
      row.push({ x: item.transform[4], text: item.str });
      rows.set(y, row);
    }
    pages.push([...rows.entries()]
      .sort(([first], [second]) => second - first)
      .map(([, row]) => row.sort((first, second) => first.x - second.x).map((item) => item.text).join(" "))
      .join("\n"));
  }
  return pages.join("\n");
}

async function recognizeImage(file: File): Promise<string> {
  const worker = await createWorker("jpn+eng");
  try {
    const result = await worker.recognize(file);
    return result.data.text;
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
  const text = isPdf ? await extractPdfText(file) : await recognizeImage(file);
  const extracted = parseShiftText(text);
  if (extracted.length || !isPdf) return extracted;

  const pdfDocument = await getDocument({ data: await file.arrayBuffer() }).promise;
  const worker = await createWorker("jpn+eng");
  try {
    const pages: string[] = [];
    for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber += 1) {
      const page = await pdfDocument.getPage(pageNumber);
      const viewport = page.getViewport({ scale: 1.8 });
      const canvas = globalThis.document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      const context = canvas.getContext("2d");
      if (!context) throw new Error("PDF ページの描画に失敗しました。");
      await page.render({ canvasContext: context, viewport }).promise;
      pages.push((await worker.recognize(canvas)).data.text);
    }
    return parseShiftText(pages.join("\n"));
  } finally {
    await worker.terminate();
  }
}
