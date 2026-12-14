// Reads an uploaded exam paper or answer key for the AI: text where the file
// has it, and a picture of each scanned or handwritten page.

import { api } from "./api";
import { baseName, extOf } from "./paths";
import { docxText } from "./office";
import { openPdf } from "./pdf";
import type { ExamPart } from "./types";

import { tr } from "../i18n";
/** Pictures one request can carry (matches the app's limit). */
export const MAX_PAGES_AS_PICTURES = 20;
/** Longest side of a page picture, in pixels. */
const PICTURE_SIZE = 1600;
/** A PDF page with less text than this is treated as scanned. */
const MIN_PAGE_TEXT = 25;

export const EXAM_FILE_TYPES = ["pdf", "png", "jpg", "jpeg", "webp", "gif", "md", "txt", "docx"];

function canvasPicture(canvas: HTMLCanvasElement) {
  const url = canvas.toDataURL("image/jpeg", 0.85);
  return { mediaType: "image/jpeg", data: url.slice(url.indexOf(",") + 1) };
}

async function imagePicture(bytes: Uint8Array, type: string) {
  const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type }));
  const scale = Math.min(1, PICTURE_SIZE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvasPicture(canvas);
}

async function readPdf(bytes: Uint8Array, name: string, part: ExamPart, label: string, pictures = false) {
  const task = openPdf(bytes);
  const doc = await task.promise;
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      const text = content.items
        .map((it) => ("str" in it ? it.str + (it.hasEOL ? "\n" : " ") : ""))
        .join("")
        .replace(/[ \t]+/g, " ")
        .trim();
      if (!pictures && text.replace(/\s/g, "").length >= MIN_PAGE_TEXT) {
        part.text += `\n--- ${name}, page ${n} ---\n${text}\n`;
      } else {
        const base = page.getViewport({ scale: 1 });
        const scale = PICTURE_SIZE / Math.max(base.width, base.height);
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        const ctx = canvas.getContext("2d")!;
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvas, viewport }).promise;
        part.images.push(canvasPicture(canvas));
        part.text += `\n--- ${name}, page ${n}: ${pictures ? "" : "scanned, "}see ${label} picture ${part.images.length} ---\n`;
        if (pictures && part.images.length >= MAX_PAGES_AS_PICTURES) break;
      }
      page.cleanup();
    }
  } finally {
    await task.destroy();
  }
}

/** Reads files from the vault into text and page pictures. `label` names
 *  the pictures in the text ("paper picture 2"), so the model can tell the
 *  paper's from the key's. */
export async function readExamPart(paths: string[], label: "paper" | "key" | "work", opts: { pictures?: boolean } = {}): Promise<ExamPart> {
  const part: ExamPart = { text: "", images: [] };
  for (const path of paths) {
    const name = baseName(path);
    const ext = extOf(path);
    const bytes = await api.readBytes(path);
    if (ext === "md" || ext === "txt") {
      part.text += `\n--- ${name} ---\n${new TextDecoder().decode(bytes)}\n`;
      continue;
    }
    if (ext === "docx") {
      const doc = await docxText(bytes);
      part.text += `\n--- ${name} ---\n${doc.text}\n`;
      for (const img of doc.images) {
        if (part.images.length >= MAX_PAGES_AS_PICTURES) break;
        if (!/^image\/(png|jpe?g|gif|webp|bmp)$/.test(img.contentType)) continue;
        part.images.push(await imagePicture(img.data, img.contentType));
        part.text += `\n--- ${name}: a picture in the document, see ${label} picture ${part.images.length} ---\n`;
      }
      continue;
    }
    if (ext === "pdf") {
      await readPdf(bytes, name, part, label, opts.pictures);
    } else if (["png", "jpg", "jpeg", "webp", "gif"].includes(ext)) {
      part.images.push(await imagePicture(bytes, ext === "jpg" ? "image/jpeg" : `image/${ext}`));
      part.text += `\n--- ${name}: a photo, see ${label} picture ${part.images.length} ---\n`;
    } else {
      throw new Error(tr("{name} can't be read. Save it as a PDF and upload that instead.", { name }));
    }
  }
  return part;
}

/** Most textbook pages read in one go. */
export const MAX_BOOK_PAGES = 40;

/** Reads pages `from` to `to` (counted from 1) of a PDF in the vault: the
 *  text of each, marked with its page number, and a picture of each
 *  scanned one. */
export async function readBookPages(path: string, from: number, to: number): Promise<ExamPart> {
  const part: ExamPart = { text: "", images: [] };
  const task = openPdf(await api.readBytes(path));
  const doc = await task.promise;
  try {
    const last = Math.min(doc.numPages, to, from + MAX_BOOK_PAGES - 1);
    for (let n = Math.max(1, from); n <= last; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      const text = content.items
        .map((it) => ("str" in it ? it.str + (it.hasEOL ? "\n" : " ") : ""))
        .join("")
        .replace(/[ \t]+/g, " ")
        .trim();
      if (text.replace(/\s/g, "").length >= MIN_PAGE_TEXT || part.images.length >= MAX_PAGES_AS_PICTURES) {
        part.text += `\n--- page ${n} ---\n${text}\n`;
      } else {
        const base = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: PICTURE_SIZE / Math.max(base.width, base.height) });
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        const ctx = canvas.getContext("2d")!;
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvas, viewport }).promise;
        part.images.push(canvasPicture(canvas));
        part.text += `\n--- page ${n}: scanned, see picture ${part.images.length} ---\n`;
      }
      page.cleanup();
    }
  } finally {
    await task.destroy();
  }
  return part;
}
