// Searchable PDFs: photos become a PDF with the words they show laid over
// them as invisible text, and scanned pages in a PDF get the same. The text
// is selectable and copyable in any PDF reader, and StudyAid's search finds
// it. Everything happens on this computer.

import { degrees, PDFDocument, StandardFonts, type PDFFont, type PDFPage } from "pdf-lib";
import { api } from "./api";
import { recognize, type OcrWord } from "./ocr";
import { openPdf } from "./pdf";
import { extOf } from "./paths";

import { tr } from "../i18n";
/** Longest side of a page picture read by OCR, in pixels (about 300 dpi for a letter page). */
const OCR_SIZE = 2400;
/** Longest side of a page made from a photo, in points (11 inches). */
const PAGE_SIZE = 792;
/** A PDF page with less text than this is treated as scanned. */
export const MIN_PAGE_TEXT = 25;

export const PHOTO_TYPES = ["png", "jpg", "jpeg", "webp", "gif", "bmp"];
const MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
};

export type Progress = (done: number, total: number) => void;

function whiteCanvas(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  return { canvas, ctx };
}

async function canvasJpeg(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, "image/jpeg", 0.85));
  if (!blob) throw new Error(tr("The picture couldn't be prepared."));
  return new Uint8Array(await blob.arrayBuffer());
}

/** Lays invisible words over a page, so they can be selected and found.
 *  `toPdf` turns picture pixels into the page's coordinates. */
function addTextLayer(page: PDFPage, font: PDFFont, words: OcrWord[], toPdf: (x: number, y: number) => [number, number]) {
  const chars = new Set(font.getCharacterSet());
  for (const w of words) {
    const text = [...w.text].map((c) => (chars.has(c.codePointAt(0)!) ? c : "?")).join("");
    const width1 = font.widthOfTextAtSize(text, 1);
    if (!width1) continue;
    const [ax, ay] = toPdf(w.x0, w.baseline);
    const [bx, by] = toPdf(w.x1, w.baseline);
    const [tx, ty] = toPdf(w.x0, w.y0);
    const length = Math.hypot(bx - ax, by - ay);
    const height = Math.hypot(tx - ax, ty - ay);
    if (length < 0.5) continue;
    // Size the word to span its box, but not taller than its line allows.
    let size = length / width1;
    if (height > 0) size = Math.min(size, height * 2);
    page.drawText(text, {
      x: ax,
      y: ay,
      size,
      font,
      rotate: degrees((Math.atan2(by - ay, bx - ax) * 180) / Math.PI),
      opacity: 0,
    });
  }
}

/** Makes one searchable PDF from photos, a page each, in order. */
export async function photosToPdf(paths: string[], onProgress?: Progress): Promise<{ bytes: Uint8Array; words: number; pages: string[] }> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  let words = 0;
  const pages: string[] = [];
  for (let i = 0; i < paths.length; i++) {
    onProgress?.(i, paths.length);
    const ext = extOf(paths[i]);
    const bytes = await api.readBytes(paths[i]);
    const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: MIME[ext] ?? "image/png" }));
    const scale = Math.min(1, OCR_SIZE / Math.max(bitmap.width, bitmap.height));
    const { canvas, ctx } = whiteCanvas(bitmap.width * scale, bitmap.height * scale);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const ocr = await recognize(canvas);
    const image = await doc.embedJpg(await canvasJpeg(canvas));
    const pt = PAGE_SIZE / Math.max(canvas.width, canvas.height);
    const page = doc.addPage([canvas.width * pt, canvas.height * pt]);
    page.drawImage(image, { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() });
    addTextLayer(page, font, ocr.words, (x, y) => [x * pt, page.getHeight() - y * pt]);
    words += ocr.words.length;
    pages.push(ocr.text.trim());
  }
  onProgress?.(paths.length, paths.length);
  doc.setProducer("StudyAid");
  return { bytes: await doc.save(), words, pages };
}

/** Each page's text, from the PDF's own text. */
async function pageTexts(task: ReturnType<typeof openPdf>, onProgress?: Progress, signal?: AbortSignal): Promise<string[]> {
  const pdf = await task.promise;
  const out: string[] = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    signal?.throwIfAborted();
    onProgress?.(n - 1, pdf.numPages);
    const page = await pdf.getPage(n);
    const content = await page.getTextContent();
    out.push(
      content.items
        .map((it) => ("str" in it ? it.str + (it.hasEOL ? "\n" : " ") : ""))
        .join("")
        .replace(/[ \t]+/g, " ")
        .trim(),
    );
    page.cleanup();
  }
  return out;
}

/** Reads a PDF's text for search. `signal` stops it between pages. */
export async function readPdfText(bytes: Uint8Array, onProgress?: Progress, signal?: AbortSignal): Promise<string[]> {
  const task = openPdf(bytes.slice());
  try {
    return await pageTexts(task, onProgress, signal);
  } finally {
    await task.destroy();
  }
}

/** The pages (from 1) of a PDF that look scanned: pictures with no text. */
export async function scannedPages(bytes: Uint8Array): Promise<{ scanned: number[]; total: number }> {
  const texts = await readPdfText(bytes);
  const scanned = texts.flatMap((t, i) => (t.replace(/\s/g, "").length < MIN_PAGE_TEXT ? [i + 1] : []));
  return { scanned, total: texts.length };
}

/** Adds invisible text to a PDF's scanned pages. Resolves to the new PDF,
 *  or null if no page needed it. */
export async function makePdfSearchable(
  bytes: Uint8Array,
  onProgress?: Progress,
): Promise<{ bytes: Uint8Array; pagesRead: number; pages: string[] } | null> {
  const task = openPdf(bytes.slice());
  try {
    const pdf = await task.promise;
    const texts = await pageTexts(task);
    const todo = texts.flatMap((t, i) => (t.replace(/\s/g, "").length < MIN_PAGE_TEXT ? [i + 1] : []));
    if (!todo.length) return null;
    let doc: PDFDocument;
    try {
      doc = await PDFDocument.load(bytes);
    } catch (e) {
      const why = e instanceof Error && /encrypt/i.test(e.message) ? " It's protected with a password or encryption." : "";
      throw new Error(tr("This PDF can't be changed.{why}", { why }));
    }
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < todo.length; i++) {
      onProgress?.(i, todo.length);
      const n = todo[i];
      const page = await pdf.getPage(n);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: OCR_SIZE / Math.max(base.width, base.height) });
      const { canvas } = whiteCanvas(viewport.width, viewport.height);
      await page.render({ canvas, viewport }).promise;
      const ocr = await recognize(canvas);
      addTextLayer(doc.getPage(n - 1), font, ocr.words, (x, y) => viewport.convertToPdfPoint(x, y) as [number, number]);
      texts[n - 1] = ocr.text.trim();
      page.cleanup();
    }
    onProgress?.(todo.length, todo.length);
    return { bytes: await doc.save(), pagesRead: todo.length, pages: texts };
  } finally {
    await task.destroy();
  }
}

// ---- Keeping search up to date ---------------------------------------------

let indexing: Promise<void> | null = null;

/** Reads the text of PDFs search doesn't have yet, one at a time, in the
 *  background. Safe to call often. */
export function indexPdfs(): Promise<void> {
  if (!indexing) {
    indexing = (async () => {
      const paths = await api.unreadPdfs().catch(() => [] as string[]);
      for (const path of paths) {
        try {
          const pages = await readPdfText(await api.readBytes(path));
          await api.savePdfText(path, pages);
        } catch {
          // A broken or protected PDF: remember it has no text, so it isn't retried.
          await api.savePdfText(path, []).catch(() => {});
        }
        // Leave the app responsive.
        await new Promise((r) => setTimeout(r, 50));
      }
    })().finally(() => {
      indexing = null;
    });
  }
  return indexing;
}
