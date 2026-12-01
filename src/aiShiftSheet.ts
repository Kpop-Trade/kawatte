import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";

const MAX_IMAGE_DIMENSION = 3072;
const MAX_IMAGE_BYTES = 3_000_000;
const MAX_INPUT_FILE_BYTES = 50_000_000;
const MAX_PAGES = 20;

export interface ShiftSheetImage {
  name: string;
  blob: Blob;
}

GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url,
).toString();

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

export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const chunks: string[] = [];
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)));
  }
  return btoa(chunks.join(""));
}
