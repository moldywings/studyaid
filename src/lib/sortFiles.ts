// Reading uploaded files before they're sorted into the library: the start
// of each one's text, or a small picture of it (photos, scans), for the AI
// to decide where it goes. See `crates/studyaid-core/src/ai/sort_notes.rs`.

import { ai, api } from "./api";
import { extOf } from "./paths";
import { docxText } from "./office";
import { openPdf } from "./pdf";
import type { SortFile, TreeNode } from "./types";

/** Kinds of files that can be sorted. */
export const SORTABLE_TYPES = ["pdf", "md", "txt", "docx", "pptx", "png", "jpg", "jpeg", "gif", "webp"];
const PICTURES = ["png", "jpg", "jpeg", "gif", "webp"];
/** Characters of a file's text kept (the AI reads 2,500 of them). */
const TEXT_CHARS = 4_000;
/** Pages of a PDF (or slides) read. */
const PAGES = 4;
/** Longest side of a picture, in pixels. */
const PICTURE_SIZE = 900;
/** Files sent in one request. */
export const FILES_PER_REQUEST = 20;
/** Pictures sent in one request. */
const PICTURES_PER_REQUEST = 8;

/** A file picked for sorting: a path on the computer (desktop app) or a
 *  browser File (preview). */
export type Picked = { name: string; path?: string; file?: File };

export type Read = { text: string; image: SortFile["image"] };

function canvasPicture(canvas: HTMLCanvasElement) {
  const url = canvas.toDataURL("image/jpeg", 0.8);
  return { mediaType: "image/jpeg", data: url.slice(url.indexOf(",") + 1) };
}

function blankCanvas(w: number, h: number) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w));
  canvas.height = Math.max(1, Math.round(h));
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  return { canvas, ctx };
}

async function picture(bytes: Uint8Array, ext: string) {
  const type = ext === "jpg" ? "image/jpeg" : `image/${ext}`;
  const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type }));
  const scale = Math.min(1, PICTURE_SIZE / Math.max(bitmap.width, bitmap.height));
  const { canvas, ctx } = blankCanvas(bitmap.width * scale, bitmap.height * scale);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvasPicture(canvas);
}

async function readPdf(bytes: Uint8Array): Promise<Read> {
  const task = openPdf(bytes);
  const doc = await task.promise;
  try {
    let text = "";
    for (let n = 1; n <= Math.min(PAGES, doc.numPages) && text.length < TEXT_CHARS; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      text += content.items.map((it) => ("str" in it ? it.str + (it.hasEOL ? "\n" : " ") : "")).join("") + "\n";
      page.cleanup();
    }
    text = text.replace(/[ \t]+/g, " ").trim();
    const pages = doc.numPages > 1 ? `[${doc.numPages} pages]\n` : "";
    if (text.replace(/\s/g, "").length >= 80) return { text: `${pages}${text}`, image: null };
    // A scan: a picture of the first page.
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: PICTURE_SIZE / Math.max(base.width, base.height) });
    const { canvas } = blankCanvas(viewport.width, viewport.height);
    await page.render({ canvas, viewport }).promise;
    page.cleanup();
    return { text: pages.trim(), image: canvasPicture(canvas) };
  } finally {
    await task.destroy();
  }
}

async function readPptx(bytes: Uint8Array): Promise<string> {
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(bytes);
  const slides = Object.keys(zip.files)
    .map((f) => /^ppt\/slides\/slide(\d+)\.xml$/.exec(f))
    .filter((m): m is RegExpExecArray => !!m)
    .sort((a, b) => Number(a[1]) - Number(b[1]));
  let text = slides.length > 1 ? `[${slides.length} slides]\n` : "";
  for (const m of slides) {
    if (text.length >= TEXT_CHARS) break;
    const xml = new DOMParser().parseFromString(await zip.file(m[0])!.async("string"), "application/xml");
    const paras = [...xml.getElementsByTagNameNS("*", "p")]
      .map((p) => [...p.getElementsByTagNameNS("*", "t")].map((t) => t.textContent ?? "").join(""))
      .filter((t) => t.trim());
    text += paras.join("\n") + "\n";
  }
  return text;
}

async function bytesOf(p: Picked): Promise<Uint8Array> {
  if (p.file) return new Uint8Array(await p.file.arrayBuffer());
  return api.readPickedFile(p.path!);
}

/** The start of a file's text, or a picture of it. Never fails: a file
 *  that can't be read is sorted by its name. */
export async function readForSorting(p: Picked): Promise<Read> {
  const ext = extOf(p.name);
  try {
    const bytes = await bytesOf(p);
    let read: Read;
    if (ext === "md" || ext === "txt") read = { text: new TextDecoder().decode(bytes.subarray(0, TEXT_CHARS * 4)), image: null };
    else if (ext === "docx") read = { text: (await docxText(bytes)).text, image: null };
    else if (ext === "pptx") read = { text: await readPptx(bytes), image: null };
    else if (ext === "pdf") read = await readPdf(bytes);
    else if (PICTURES.includes(ext)) read = { text: "", image: await picture(bytes, ext) };
    else read = { text: "", image: null };
    return { ...read, text: read.text.slice(0, TEXT_CHARS) };
  } catch {
    return { text: "", image: null };
  }
}

/** Files in requests of at most [`FILES_PER_REQUEST`] files and
 *  [`PICTURES_PER_REQUEST`] pictures. */
export function batches(files: SortFile[]): SortFile[][] {
  const out: SortFile[][] = [];
  let cur: SortFile[] = [];
  let pics = 0;
  for (const f of files) {
    const pic = f.image ? 1 : 0;
    if (cur.length >= FILES_PER_REQUEST || pics + pic > PICTURES_PER_REQUEST) {
      out.push(cur);
      cur = [];
      pics = 0;
    }
    cur.push(f);
    pics += pic;
  }
  if (cur.length) out.push(cur);
  return out;
}

/** The topics the files can go in: the picked ones and everything inside
 *  them (every topic when none are picked). */
export function scopeTopics(tree: TreeNode[], scopes: string[]): TreeNode[] {
  const out: TreeNode[] = [];
  const walk = (nodes: TreeNode[], inside: boolean) =>
    nodes.forEach((n) => {
      if (n.kind !== "topic") return;
      const yes = inside || scopes.length === 0 || scopes.includes(n.path);
      if (yes) out.push(n);
      walk(n.children, yes);
    });
  walk(tree, false);
  return out;
}

/** The topics as an indented outline, for the AI, with new topics made for
 *  earlier files marked. */
export function scopeOutline(topics: TreeNode[], made: string[]): string {
  const lines = topics.map((t) => `${"  ".repeat(t.path.split("/").length - 1)}${t.path}/`);
  for (const m of made) lines.push(`${"  ".repeat(m.split("/").length - 1)}${m}/ (new, made for files above)`);
  return lines.length ? lines.join("\n") : "(The library has no topics yet.)";
}

/** The most it costs to sort these files. */
export async function estimateSort(files: SortFile[], library: string, scopes: string[], allowNew: boolean) {
  let cost = 0;
  let remaining: number | null = null;
  for (const b of batches(files)) {
    const e = await ai.estimateSortNotes(b, library, scopes, allowNew);
    cost += e.maxCostUsd;
    remaining = e.remainingUsd;
  }
  return { cost, remaining };
}
