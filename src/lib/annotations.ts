// Highlights and notes saved inside the PDF itself, as ordinary PDF highlight
// annotations, so they also show in Preview, Acrobat, Edge and so on. Writing
// uses pdf-lib; reading uses PDF.js (which the reader already has open).

import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString } from "pdf-lib";
import type { PDFPageProxy } from "pdfjs-dist";

import { tr } from "../i18n";
export const COLORS = {
  yellow: [1, 0.86, 0.2],
  green: [0.55, 0.9, 0.45],
  blue: [0.5, 0.78, 1],
  pink: [1, 0.6, 0.78],
} as const satisfies Record<string, readonly [number, number, number]>;

export type ColorName = keyof typeof COLORS;
/** Section summaries and other notes pinned to a page. */
export const NOTE_COLOR: [number, number, number] = [1, 0.78, 0.36];
/** Who wrote annotations, as stored in the PDF. */
export const AUTHOR = "StudyAid";
export const AI_AUTHOR = "StudyAid AI";
export const COLOR_NAMES = Object.keys(COLORS) as ColorName[];

export interface Highlight {
  /** PDF.js's id for the annotation ("12R"), or a temporary one while saving. */
  id: string;
  /** A highlight over words, or a note pinned to the page (such as a section summary). */
  kind: "highlight" | "note";
  /** Written by the AI (and not changed since). */
  ai: boolean;
  /** 1-based page number. */
  page: number;
  /** Groups of 8 numbers in PDF points: top left, top right, bottom left, bottom right.
   *  For a note, one group: where its icon is. */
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

export interface TextItem {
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

const ANNOT_TYPES = ["Highlight", "Text"];

function rectQuad(r: number[]) {
  const [x1, y1, x2, y2] = r;
  return [x1, y2, x2, y2, x1, y1, x2, y1];
}

/** The highlights and notes on a page, with their words. */
export async function pageHighlights(page: PDFPageProxy): Promise<Highlight[]> {
  const annots = await page.getAnnotations();
  const found = annots.filter((a) => (a.subtype === "Highlight" && a.quadPoints?.length) || (a.subtype === "Text" && a.rect));
  if (!found.length) return [];
  const content = await page.getTextContent();
  const items = content.items.filter((it): it is TextItem & typeof it => "str" in it);
  return found.map((a) => {
    const note = a.subtype === "Text";
    const quads = note ? rectQuad(Array.from(a.rect as ArrayLike<number>)) : Array.from(a.quadPoints as ArrayLike<number>);
    const c = a.color ? Array.from(a.color as ArrayLike<number>).map((v) => v / 255) : note ? NOTE_COLOR : [1, 0.86, 0.2];
    return {
      id: a.id,
      kind: note ? "note" : "highlight",
      ai: a.titleObj?.str === AI_AUTHOR,
      page: page.pageNumber,
      quads,
      rgb: [c[0], c[1], c[2]] as [number, number, number],
      note: (a.contentsObj?.str ?? "").trim(),
      text: note ? "" : textUnder(items, quads),
      editable: /^\d+R\d*$/.test(a.id),
    };
  });
}

/** Ids of every highlight and note on a page, so the reader can draw them itself. */
export async function highlightIds(page: PDFPageProxy): Promise<string[]> {
  return (await page.getAnnotations()).filter((a) => ANNOT_TYPES.includes(a.subtype)).map((a) => a.id);
}

// ---- Finding words on a page ---------------------------------------------------

const SAME: Record<string, string> = { "\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"', "\u2013": "-", "\u2014": "-", "\u2212": "-" };

/** Text squeezed for matching: no spaces, lower case, plain quotes. Each
 *  character remembers where it came from. */
function squeeze(items: TextItem[], dropHyphens: boolean) {
  let text = "";
  const from: { item: number; at: number }[] = [];
  items.forEach((it, i) => {
    for (let k = 0; k < it.str.length; k++) {
      for (let ch of it.str[k].normalize("NFKC").toLowerCase()) {
        ch = SAME[ch] ?? ch;
        if (/\s/.test(ch) || ch === "\u00ad" || (dropHyphens && ch === "-")) continue;
        text += ch;
        from.push({ item: i, at: k });
      }
    }
  });
  return { text, from };
}

function squeezeQuote(q: string, dropHyphens: boolean) {
  let out = "";
  for (let ch of q.normalize("NFKC").toLowerCase()) {
    ch = SAME[ch] ?? ch;
    if (/\s/.test(ch) || ch === "\u00ad" || (dropHyphens && ch === "-")) continue;
    out += ch;
  }
  return out;
}

/** Where some words are on a page, as quad points (one per line), or null
 *  when they aren't there. */
export function findQuote(items: TextItem[], quote: string): number[] | null {
  for (const dropHyphens of [false, true]) {
    const { text, from } = squeeze(items, dropHyphens);
    const q = squeezeQuote(quote, dropHyphens);
    if (q.length < 2) return null;
    const start = text.indexOf(q);
    if (start < 0) continue;
    // The part of each text item the quote covers.
    const spans = new Map<number, { a: number; b: number }>();
    for (const { item, at } of from.slice(start, start + q.length)) {
      const s = spans.get(item);
      spans.set(item, s ? { a: Math.min(s.a, at), b: Math.max(s.b, at + 1) } : { a: at, b: at + 1 });
    }
    const lines: { x1: number; x2: number; y1: number; y2: number; base: number; h: number }[] = [];
    for (const [i, { a, b }] of [...spans].sort((x, y) => x[0] - y[0])) {
      const it = items[i];
      const t = it.transform;
      if (Math.abs(t[1]) > 0.01 || Math.abs(t[2]) > 0.01 || !it.str.length) continue; // only straight text
      const h = it.height || Math.abs(t[3]) || 10;
      const x1 = t[4] + (it.width * a) / it.str.length;
      const x2 = t[4] + (it.width * b) / it.str.length;
      const box = { x1, x2, y1: t[5] - h * 0.22, y2: t[5] + h * 0.9, base: t[5], h };
      const line = lines.find((l) => Math.abs(l.base - box.base) < Math.min(l.h, h) * 0.5);
      if (line) {
        line.x1 = Math.min(line.x1, box.x1);
        line.x2 = Math.max(line.x2, box.x2);
        line.y1 = Math.min(line.y1, box.y1);
        line.y2 = Math.max(line.y2, box.y2);
      } else lines.push(box);
    }
    if (!lines.length) return null;
    return lines.flatMap((l) => [l.x1, l.y2, l.x2, l.y2, l.x1, l.y1, l.x2, l.y1]);
  }
  return null;
}

/** Where a note about a section goes: just left of its heading, or of the
 *  page's first words. Resolves to a small square, in PDF points. */
export function notePlace(items: TextItem[], heading: string, pageBox: number[]): number[] {
  const size = 18;
  const q = heading.trim() ? findQuote(items, heading) : null;
  let x: number;
  let top: number;
  if (q) {
    x = q[0];
    top = q[1];
  } else {
    const first = items.find((it) => it.str.trim() && Math.abs(it.transform[1]) < 0.01);
    x = first ? first.transform[4] : pageBox[0] + 36;
    top = first ? first.transform[5] + (first.height || Math.abs(first.transform[3]) || 10) * 0.9 : pageBox[3] - 36;
  }
  const left = Math.max(pageBox[0] + 2, x - size - 6);
  const t = Math.min(pageBox[3] - 2, top);
  return [left, t - size, left + size, t];
}

// ---- Writing -----------------------------------------------------------------

async function load(bytes: Uint8Array) {
  try {
    return await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (e) {
    if (/encrypt/i.test(e instanceof Error ? e.message : String(e))) {
      throw new Error(tr("This PDF is locked, so highlights can't be saved in it."));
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
  throw new Error(tr("That highlight isn't in the PDF any more. Close and reopen it to see its current highlights."));
}

export interface NewAnnotation {
  /** 0-based. */
  pageIndex: number;
  kind: "highlight" | "note";
  /** For a note: one group, its square. */
  quads: number[];
  rgb: readonly number[];
  note: string;
  ai?: boolean;
}

/** Adds highlights and notes, and takes out others (`remove`: page index and
 *  id), in one go. Resolves to the new PDF and the new ids, in order. */
export async function changeAnnotations(
  bytes: Uint8Array,
  add: NewAnnotation[],
  remove: { pageIndex: number; id: string }[] = [],
): Promise<{ bytes: Uint8Array; ids: string[] }> {
  const doc = await load(bytes);
  for (const r of remove) {
    try {
      dropAnnotation(doc, r.pageIndex, r.id);
    } catch {
      // Already gone.
    }
  }
  const ctx = doc.context;
  const ids: string[] = [];
  for (const a of add) {
    const page = doc.getPage(a.pageIndex);
    const common = {
      Type: "Annot",
      Rect: bounds(a.quads),
      C: [...a.rgb],
      P: page.ref,
      T: PDFHexString.fromText(a.ai ? AI_AUTHOR : AUTHOR),
      M: PDFString.fromDate(new Date()),
      NM: PDFString.of(`studyaid-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`),
    };
    const dict =
      a.kind === "note"
        ? ctx.obj({ ...common, Subtype: "Text", Name: "Comment", F: 4 | 8 | 16, Open: false })
        : ctx.obj({ ...common, Subtype: "Highlight", F: 4, QuadPoints: a.quads.map((n) => Math.round(n * 1000) / 1000) });
    if (a.note.trim()) dict.set(PDFName.of("Contents"), PDFHexString.fromText(a.note.trim()));
    if (a.kind === "highlight") dict.set(PDFName.of("AP"), ctx.obj({ N: appearance(doc, a.quads, a.rgb) }));
    const ref = ctx.register(dict);
    page.node.addAnnot(ref);
    ids.push(refId(ref));
  }
  return { bytes: await doc.save(), ids };
}

/** Adds a highlight; resolves to the new PDF and the highlight's id. */
export async function addHighlight(
  bytes: Uint8Array,
  pageIndex: number,
  quads: number[],
  rgb: readonly number[],
  note: string,
): Promise<{ bytes: Uint8Array; id: string }> {
  const made = await changeAnnotations(bytes, [{ pageIndex, kind: "highlight", quads, rgb, note }]);
  return { bytes: made.bytes, id: made.ids[0] };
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
  // Changed by the student, so no longer the AI's.
  const author = dict.lookup(PDFName.of("T"));
  if ((author instanceof PDFHexString || author instanceof PDFString) && author.decodeText() === AI_AUTHOR) {
    dict.set(PDFName.of("T"), PDFHexString.fromText(AUTHOR));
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

/** Takes a highlight or note out of the PDF. */
export async function removeHighlight(bytes: Uint8Array, pageIndex: number, id: string): Promise<Uint8Array> {
  const doc = await load(bytes);
  dropAnnotation(doc, pageIndex, id);
  return doc.save();
}

/** Takes an annotation (and its pop-up, if it has one) off a page. */
function dropAnnotation(doc: PDFDocument, pageIndex: number, id: string) {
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
