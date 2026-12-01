// Highlights and notes saved inside the PDF itself, as ordinary PDF highlight
// annotations, so they also show in Preview, Acrobat, Edge and so on. Writing
// uses pdf-lib; reading uses PDF.js (which the reader already has open).

import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString } from "pdf-lib";
import type { PDFPageProxy } from "pdfjs-dist";

export const COLORS = {
  yellow: [1, 0.86, 0.2],
  green: [0.55, 0.9, 0.45],
  blue: [0.5, 0.78, 1],
  pink: [1, 0.6, 0.78],
} as const satisfies Record<string, readonly [number, number, number]>;

export type ColorName = keyof typeof COLORS;
export const COLOR_NAMES = Object.keys(COLORS) as ColorName[];

export interface Highlight {
  /** PDF.js's id for the annotation ("12R"), or a temporary one while saving. */
  id: string;
  /** 1-based page number. */
  page: number;
  /** Groups of 8 numbers in PDF points: top left, top right, bottom left, bottom right. */
  quads: number[];
  /** RGB, 0 to 1. */
  rgb: [number, number, number];
  note: string;
  /** The highlighted words, as near as can be told. */
  text: string;
  /** False for highlights StudyAid can't change (rare: ones not stored on their own). */
  editable: boolean;
}

/** The colour name nearest to an RGB value. */
export function nearestColor(rgb: readonly number[]): ColorName {
  let best: ColorName = "yellow";
  let dist = Infinity;
  for (const name of COLOR_NAMES) {
    const c = COLORS[name];
    const d = (c[0] - rgb[0]) ** 2 + (c[1] - rgb[1]) ** 2 + (c[2] - rgb[2]) ** 2;
    if (d < dist) {
      dist = d;
      best = name;
    }
  }
  return best;
}

export function cssColor(rgb: readonly number[], alpha = 1) {
  const [r, g, b] = rgb.map((v) => Math.round(v * 255));
  return alpha === 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// ---- Reading -----------------------------------------------------------------

interface TextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
}

/** The words under a highlight's boxes, from the page's text. */
export function textUnder(items: TextItem[], quads: number[]): string {
  const lines: string[] = [];
  for (let i = 0; i + 8 <= quads.length; i += 8) {
    const xs = [quads[i], quads[i + 2], quads[i + 4], quads[i + 6]];
    const ys = [quads[i + 1], quads[i + 3], quads[i + 5], quads[i + 7]];
    const [x1, x2, y1, y2] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const parts: { x: number; s: string }[] = [];
    for (const it of items) {
      if (!it.str.trim()) continue;
      const x = it.transform[4];
      const y = it.transform[5];
      const h = it.height || Math.abs(it.transform[3]) || 10;
      const mid = y + h / 2;
      if (mid < y1 || mid > y2 || it.width <= 0) continue;
      if (x + it.width <= x1 || x >= x2) continue;
      const n = it.str.length;
      const from = Math.max(0, Math.round(((x1 - x) / it.width) * n));
      const to = Math.min(n, Math.round(((x2 - x) / it.width) * n));
      if (to > from) parts.push({ x, s: it.str.slice(from, to) });
    }
    parts.sort((a, b) => a.x - b.x);
    const line = parts
      .map((p) => p.s)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (line) lines.push(line);
  }
  return lines.join(" ").replace(/(\w)- (\w)/g, "$1$2");
}

/** The highlights on a page, with their words. */
export async function pageHighlights(page: PDFPageProxy): Promise<Highlight[]> {
  const annots = await page.getAnnotations();
  const found = annots.filter((a) => a.subtype === "Highlight" && a.quadPoints?.length);
  if (!found.length) return [];
  const content = await page.getTextContent();
  const items = content.items.filter((it): it is TextItem & typeof it => "str" in it);
  return found.map((a) => {
    const quads = Array.from(a.quadPoints as ArrayLike<number>);
    const c = a.color ? Array.from(a.color as ArrayLike<number>).map((v) => v / 255) : [1, 0.86, 0.2];
    return {
      id: a.id,
      page: page.pageNumber,
      quads,
      rgb: [c[0], c[1], c[2]] as [number, number, number],
      note: (a.contentsObj?.str ?? "").trim(),
      text: textUnder(items, quads),
      editable: /^\d+R\d*$/.test(a.id),
    };
  });
}

/** Ids of every highlight on a page, so the reader can draw them itself. */
export async function highlightIds(page: PDFPageProxy): Promise<string[]> {
  return (await page.getAnnotations()).filter((a) => a.subtype === "Highlight").map((a) => a.id);
}

// ---- Writing -----------------------------------------------------------------

async function load(bytes: Uint8Array) {
  try {
    return await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (e) {
    if (/encrypt/i.test(e instanceof Error ? e.message : String(e))) {
      throw new Error("This PDF is locked, so highlights can't be saved in it.");
    }
    throw e;
  }
}

/** PDF.js's id for an object: "12R", or "12R1" when the generation isn't 0. */
function refId(ref: PDFRef) {
  return `${ref.objectNumber}R${ref.generationNumber ? ref.generationNumber : ""}`;
}

function bounds(quads: number[]) {
  const xs = quads.filter((_, i) => i % 2 === 0);
  const ys = quads.filter((_, i) => i % 2 === 1);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

const num = (n: number) => (Math.round(n * 1000) / 1000).toString();

/** How the highlight looks, for viewers that don't draw it themselves. */
function appearance(doc: PDFDocument, quads: number[], rgb: readonly number[]) {
  const [x1, y1, x2, y2] = bounds(quads);
  const ops = [`/GS0 gs ${rgb.map(num).join(" ")} rg`];
  for (let i = 0; i + 8 <= quads.length; i += 8) {
    const q = bounds(quads.slice(i, i + 8));
    ops.push(`${num(q[0])} ${num(q[1])} ${num(q[2] - q[0])} ${num(q[3] - q[1])} re f`);
  }
  const ctx = doc.context;
  const stream = ctx.flateStream(ops.join("\n"), {
    Type: "XObject",
    Subtype: "Form",
    FormType: 1,
    BBox: [x1, y1, x2, y2],
    Resources: { ExtGState: { GS0: { Type: "ExtGState", BM: "Multiply", CA: 1, ca: 1 } } },
  });
  return ctx.register(stream);
}

function annotsOf(doc: PDFDocument, pageIndex: number) {
  const page = doc.getPage(pageIndex);
  const annots = page.node.lookupMaybe(PDFName.of("Annots"), PDFArray);
  return { page, annots };
}

function findHighlight(doc: PDFDocument, pageIndex: number, id: string) {
  const { annots } = annotsOf(doc, pageIndex);
  if (annots) {
    for (let i = 0; i < annots.size(); i++) {
      const ref = annots.get(i);
      if (ref instanceof PDFRef && refId(ref) === id) {
        const dict = doc.context.lookup(ref, PDFDict);
        return { annots, index: i, ref, dict };
      }
    }
  }
  throw new Error("That highlight isn't in the PDF any more. Close and reopen it to see its current highlights.");
}

/** Adds a highlight; resolves to the new PDF and the highlight's id. */
export async function addHighlight(
  bytes: Uint8Array,
  pageIndex: number,
  quads: number[],
  rgb: readonly number[],
  note: string,
): Promise<{ bytes: Uint8Array; id: string }> {
  const doc = await load(bytes);
  const page = doc.getPage(pageIndex);
  const ctx = doc.context;
  const dict = ctx.obj({
    Type: "Annot",
    Subtype: "Highlight",
    Rect: bounds(quads),
    QuadPoints: quads.map((n) => Math.round(n * 1000) / 1000),
    C: [...rgb],
    F: 4,
    P: page.ref,
    T: PDFHexString.fromText("StudyAid"),
    M: PDFString.fromDate(new Date()),
    NM: PDFString.of(`studyaid-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`),
  });
  if (note.trim()) dict.set(PDFName.of("Contents"), PDFHexString.fromText(note.trim()));
  dict.set(PDFName.of("AP"), ctx.obj({ N: appearance(doc, quads, rgb) }));
  const ref = ctx.register(dict);
  page.node.addAnnot(ref);
  return { bytes: await doc.save(), id: refId(ref) };
}

/** Changes a highlight's note or colour. */
export async function editHighlight(
  bytes: Uint8Array,
  pageIndex: number,
  id: string,
  change: { note?: string; rgb?: readonly number[] },
): Promise<Uint8Array> {
  const doc = await load(bytes);
  const { dict } = findHighlight(doc, pageIndex, id);
  if (change.note !== undefined) {
    if (change.note.trim()) dict.set(PDFName.of("Contents"), PDFHexString.fromText(change.note.trim()));
    else dict.delete(PDFName.of("Contents"));
  }
  if (change.rgb) {
    dict.set(PDFName.of("C"), doc.context.obj([...change.rgb]));
    const qp = dict.lookupMaybe(PDFName.of("QuadPoints"), PDFArray);
    const quads = qp ? qp.asArray().map((n) => (n instanceof PDFNumber ? n.asNumber() : 0)) : [];
    if (quads.length >= 8) dict.set(PDFName.of("AP"), doc.context.obj({ N: appearance(doc, quads, change.rgb) }));
  }
  dict.set(PDFName.of("M"), PDFString.fromDate(new Date()));
  return doc.save();
}

/** Takes a highlight (and its pop-up note, if it has one) out of the PDF. */
export async function removeHighlight(bytes: Uint8Array, pageIndex: number, id: string): Promise<Uint8Array> {
  const doc = await load(bytes);
  const { annots, index, ref, dict } = findHighlight(doc, pageIndex, id);
  annots.remove(index);
  const popup = dict.get(PDFName.of("Popup"));
  if (popup instanceof PDFRef) {
    for (let i = annots.size() - 1; i >= 0; i--) {
      const r = annots.get(i);
      if (r instanceof PDFRef && r.objectNumber === popup.objectNumber) annots.remove(i);
    }
    doc.context.delete(popup);
  }
  doc.context.delete(ref);
  return doc.save();
}

// ---- Turning a selection into boxes ------------------------------------------

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Merges a selection's rectangles (relative to the page, in screen pixels) into one box per line. */
export function lineBoxes(rects: Box[]): Box[] {
  const usable = rects.filter((r) => r.right - r.left > 0.5 && r.bottom - r.top > 0.5);
  if (!usable.length) return [];
  const heights = usable.map((r) => r.bottom - r.top).sort((a, b) => a - b);
  const typical = heights[Math.floor(heights.length / 2)];
  const lines: Box[] = [];
  for (const r of usable.filter((r) => r.bottom - r.top < typical * 2.5).sort((a, b) => a.top - b.top || a.left - b.left)) {
    const mid = (r.top + r.bottom) / 2;
    const line = lines.find((l) => mid > l.top && mid < l.bottom);
    if (line) {
      line.left = Math.min(line.left, r.left);
      line.right = Math.max(line.right, r.right);
      line.top = Math.min(line.top, r.top);
      line.bottom = Math.max(line.bottom, r.bottom);
    } else {
      lines.push({ ...r });
    }
  }
  return lines;
}

/** Line boxes in screen pixels to PDF quad points, using the page's viewport. */
export function boxesToQuads(boxes: Box[], toPdf: (x: number, y: number) => number[]): number[] {
  const quads: number[] = [];
  for (const b of boxes) {
    const [ax, ay] = toPdf(b.left, b.top);
    const [bx, by] = toPdf(b.right, b.bottom);
    const [x1, x2, y1, y2] = [Math.min(ax, bx), Math.max(ax, bx), Math.min(ay, by), Math.max(ay, by)];
    quads.push(x1, y2, x2, y2, x1, y1, x2, y1);
  }
  return quads;
}
