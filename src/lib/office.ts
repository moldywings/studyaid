// PowerPoint and Word files: their text, pictures and speaker notes become
// a note you can read, search, link to and make cards from, page by page
// (slide by slide). When LibreOffice is installed, an exact PDF copy is made
// too (in the desktop shell, `src-tauri/src/office.rs`).

import type JSZipType from "jszip";
import { api } from "./api";
import { baseName, extOf, joinPath, parentOf } from "./paths";

import { tr } from "../i18n";
export const OFFICE_TYPES = ["pptx", "docx"];

/** Picture formats a note can show. */
const SHOWABLE = ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"];

/** Saves a picture, resolving to the name to embed it by. */
type SaveImage = (data: Uint8Array, ext: string) => Promise<string>;

// ---- PowerPoint ------------------------------------------------------------

const xml = (text: string) => new DOMParser().parseFromString(text, "application/xml");
const kids = (el: Element, local: string) => [...el.children].filter((c) => c.localName === local);
const kid = (el: Element, local: string) => kids(el, local)[0] as Element | undefined;
const all = (el: Element | Document, local: string) => [...el.getElementsByTagNameNS("*", local)];
/** An attribute in the relationships namespace, such as r:embed. */
const rAttr = (el: Element, name: string) =>
  el.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", name) ?? el.getAttribute(`r:${name}`);

/** Resolves a relationship target against the folder of the part it's in. */
function resolveTarget(fromPart: string, target: string) {
  if (target.startsWith("/")) return target.slice(1);
  const parts = parentOf(fromPart).split("/").filter(Boolean);
  for (const seg of target.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

async function rels(zip: JSZipType, part: string): Promise<Map<string, { type: string; target: string }>> {
  const relPath = joinPath(parentOf(part), `_rels/${baseName(part)}.rels`);
  const text = await zip.file(relPath)?.async("string");
  const out = new Map<string, { type: string; target: string }>();
  if (!text) return out;
  for (const r of all(xml(text), "Relationship")) {
    if (r.getAttribute("TargetMode") === "External") continue;
    out.set(r.getAttribute("Id") ?? "", {
      type: r.getAttribute("Type") ?? "",
      target: resolveTarget(part, r.getAttribute("Target") ?? ""),
    });
  }
  return out;
}

function paragraphText(p: Element): string {
  let out = "";
  for (const c of p.children) {
    if (c.localName === "r" || c.localName === "fld") out += all(c, "t").map((t) => t.textContent ?? "").join("");
    else if (c.localName === "br") out += " ";
  }
  return out.replace(/\s+/g, " ").trim();
}

function placeholderType(sp: Element): string | null {
  const ph = all(sp, "ph")[0];
  if (!ph) return null;
  return ph.getAttribute("type") ?? "body";
}

const cell = (s: string) => s.replace(/\|/g, "\\|");

function tableMarkdown(tbl: Element): string {
  const rows = all(tbl, "tr").map((tr) =>
    kids(tr, "tc").map((tc) =>
      cell(
        all(tc, "p")
          .map(paragraphText)
          .filter(Boolean)
          .join(" "),
      ),
    ),
  );
  if (!rows.length) return "";
  const width = Math.max(...rows.map((r) => r.length));
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
  return [line(rows[0]), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(line)].join("\n");
}

/** One slide as Markdown: its title, text, tables, pictures and notes. */
async function slideMarkdown(
  zip: JSZipType,
  part: string,
  n: number,
  pictureFor: (target: string) => Promise<string | null>,
): Promise<string> {
  const doc = xml((await zip.file(part)?.async("string")) ?? "");
  const relMap = await rels(zip, part);
  let title = "";
  const blocks: string[] = [];

  const walk = async (container: Element) => {
    for (const el of container.children) {
      if (el.localName === "sp") {
        const body = kid(el, "txBody");
        if (!body) continue;
        const type = placeholderType(el);
        const paras = kids(body, "p");
        if ((type === "title" || type === "ctrTitle") && !title) {
          title = paras.map(paragraphText).filter(Boolean).join(" ");
          continue;
        }
        if (type === "sldNum" || type === "dt" || type === "ftr") continue;
        const lines: string[] = [];
        for (const p of paras) {
          const text = paragraphText(p);
          if (!text) continue;
          const pPr = kid(p, "pPr");
          const lvl = Number(pPr?.getAttribute("lvl") ?? 0);
          const noBullet = pPr && kid(pPr, "buNone");
          const bullet = !noBullet && (type === "body" || type === "obj" || (pPr && (kid(pPr, "buChar") || kid(pPr, "buAutoNum"))) || lvl > 0);
          lines.push(bullet ? `${"  ".repeat(lvl)}- ${text}` : text);
        }
        if (lines.length) blocks.push(lines.join(lines.some((l) => l.trimStart().startsWith("- ")) ? "\n" : "\n\n"));
      } else if (el.localName === "pic") {
        const blip = all(el, "blip")[0];
        const id = blip && rAttr(blip, "embed");
        const target = id ? relMap.get(id)?.target : undefined;
        const name = target ? await pictureFor(target) : null;
        if (name) blocks.push(`![[${name}]]`);
      } else if (el.localName === "graphicFrame") {
        const tbl = all(el, "tbl")[0];
        if (tbl) {
          const md = tableMarkdown(tbl);
          if (md) blocks.push(md);
        }
      } else if (el.localName === "grpSp") {
        await walk(el);
      }
    }
  };
  const tree = all(doc, "spTree")[0];
  if (tree) await walk(tree);

  // Speaker notes.
  const notesRel = [...relMap.values()].find((r) => r.type.endsWith("/notesSlide"));
  if (notesRel) {
    const notes = xml((await zip.file(notesRel.target)?.async("string")) ?? "");
    const text = all(notes, "sp")
      .filter((sp) => placeholderType(sp) === "body")
      .flatMap((sp) => all(sp, "p").map(paragraphText))
      .filter(Boolean);
    if (text.length) blocks.push(["> [!note] Speaker notes", ...text.map((t) => `> ${t}`)].join("\n>\n"));
  }

  return [`## Slide ${n}${title ? `: ${title}` : ""}`, ...blocks].join("\n\n");
}

async function pptxToMarkdown(bytes: Uint8Array, save: SaveImage): Promise<{ markdown: string; pages: number; skipped: number }> {
  const JSZip = (await import("jszip")).default;
  const zip = await JSZip.loadAsync(bytes);
  const presentation = "ppt/presentation.xml";
  const pres = xml((await zip.file(presentation)?.async("string")) ?? "");
  const relMap = await rels(zip, presentation);
  const slides = all(pres, "sldId")
    .map((s) => relMap.get(rAttr(s, "id") ?? "")?.target)
    .filter((t): t is string => !!t && !!zip.file(t));
  if (!slides.length) throw new Error(tr("This doesn't look like a PowerPoint file, or it has no slides."));

  const saved = new Map<string, string | null>();
  let skipped = 0;
  const pictureFor = async (target: string) => {
    if (saved.has(target)) return saved.get(target)!;
    const ext = extOf(target);
    let name: string | null = null;
    const file = zip.file(target);
    if (file && SHOWABLE.includes(ext)) name = await save(await file.async("uint8array"), ext);
    else skipped++;
    saved.set(target, name);
    return name;
  };
  const parts: string[] = [];
  for (let i = 0; i < slides.length; i++) parts.push(await slideMarkdown(zip, slides[i], i + 1, pictureFor));
  return { markdown: parts.join("\n\n---\n\n"), pages: slides.length, skipped };
}

// ---- Word ------------------------------------------------------------------

async function docxToMarkdown(bytes: Uint8Array, save: SaveImage): Promise<{ markdown: string; pages: number; skipped: number }> {
  const { default: mammoth } = await import("mammoth");
  let skipped = 0;
  const result = await mammoth.convertToHtml(
    { arrayBuffer: bytes.slice().buffer },
    {
      convertImage: mammoth.images.imgElement(async (image) => {
        const ext = (image.contentType.split("/")[1] ?? "").replace("jpeg", "jpg").replace("svg+xml", "svg");
        if (!SHOWABLE.includes(ext)) {
          skipped++;
          return { src: "" };
        }
        const name = await save(new Uint8Array(await image.readAsArrayBuffer()), ext);
        return { src: `studyaid-embed:${encodeURIComponent(name)}` };
      }),
    },
  );
  const markdown = await htmlToMarkdown(result.value);
  return { markdown, pages: 1, skipped };
}

/** HTML to Markdown the way Obsidian writes it. Images whose src is
 *  `studyaid-embed:<name>` become `![[name]]` embeds; other images are left out. */
export async function htmlToMarkdown(html: string): Promise<string> {
  const { default: TurndownService } = await import("turndown");
  const td = new TurndownService({ headingStyle: "atx", bulletListMarker: "-", codeBlockStyle: "fenced", emDelimiter: "*" });
  // "- item" rather than turndown's "-   item", as Obsidian writes lists.
  td.addRule("listItem", {
    filter: "li",
    replacement: (content, node, options) => {
      const text = content.replace(/^\n+/, "").replace(/\n+$/, "\n").replace(/\n/gm, "\n  ");
      const parent = node.parentNode as HTMLElement | null;
      let prefix = `${options.bulletListMarker} `;
      if (parent?.nodeName === "OL") {
        const start = Number(parent.getAttribute("start") ?? 1);
        prefix = `${start + Array.prototype.indexOf.call(parent.children, node)}. `;
      }
      return prefix + text + (node.nextSibling && !/\n$/.test(text) ? "\n" : "");
    },
  });
  td.addRule("embeds", {
    filter: "img",
    replacement: (_content, node) => {
      const src = (node as HTMLImageElement).getAttribute("src") ?? "";
      return src.startsWith("studyaid-embed:") ? `![[${decodeURIComponent(src.slice(15))}]]` : "";
    },
  });
  td.addRule("tables", {
    filter: "table",
    replacement: (_content, node) => {
      const rows = [...(node as HTMLTableElement).rows].map((r) =>
        [...r.cells].map((c) => cell((c.textContent ?? "").replace(/\s+/g, " ").trim())),
      );
      if (!rows.length) return "";
      const width = Math.max(...rows.map((r) => r.length));
      const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
      return `\n\n${[line(rows[0]), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(line)].join("\n")}\n\n`;
    },
  });
  return td.turndown(html).trim();
}

/** A Word file's text, for reading an uploaded exam. */
export async function docxText(bytes: Uint8Array): Promise<{ text: string; images: { contentType: string; data: Uint8Array }[] }> {
  const { default: mammoth } = await import("mammoth");
  const images: { contentType: string; data: Uint8Array }[] = [];
  await mammoth.convertToHtml(
    { arrayBuffer: bytes.slice().buffer },
    {
      convertImage: mammoth.images.imgElement(async (image) => {
        images.push({ contentType: image.contentType, data: new Uint8Array(await image.readAsArrayBuffer()) });
        return { src: "" };
      }),
    },
  );
  const { value } = await mammoth.extractRawText({ arrayBuffer: bytes.slice().buffer });
  return { text: value.replace(/\n{3,}/g, "\n\n").trim(), images };
}

// ---- Importing ---------------------------------------------------------------

export interface OfficeResult {
  /** The note made from the file. */
  note: string;
  /** The exact PDF copy, when LibreOffice is installed. */
  pdf: string | null;
  /** Why there's no PDF copy, when LibreOffice failed. */
  pdfProblem: string | null;
  /** Slides (1 for a Word file). */
  pages: number;
  /** Pictures in formats a note can't show (old Windows drawings, for example). */
  skipped: number;
}

async function newNote(topic: string, name: string): Promise<string> {
  for (let n = 1; ; n++) {
    try {
      return await api.createNote(topic, n === 1 ? name : `${name} (${n})`);
    } catch (e) {
      if (n > 50 || !/already exists/.test(e instanceof Error ? e.message : String(e))) throw e;
    }
  }
}

/** Makes a note (and, with LibreOffice, a PDF copy) from a PowerPoint or
 *  Word file in the library. The original stays where it is. */
export async function importOffice(path: string): Promise<OfficeResult> {
  const ext = extOf(path);
  if (!OFFICE_TYPES.includes(ext)) throw new Error(tr("{v0} isn't a PowerPoint (.pptx) or Word (.docx) file.", { v0: baseName(path) }));
  const topic = parentOf(path);
  const name = baseName(path).slice(0, -(ext.length + 1));
  const bytes = await api.readBytes(path);
  let count = 0;
  const save: SaveImage = async (data, imgExt) =>
    baseName(await api.addFile(joinPath(topic, "Attachments"), `${name} ${++count}.${imgExt}`, data));
  const { markdown, pages, skipped } = ext === "pptx" ? await pptxToMarkdown(bytes, save) : await docxToMarkdown(bytes, save);

  let pdf: string | null = null;
  let pdfProblem: string | null = null;
  try {
    pdf = await api.officeToPdf(path);
  } catch (e) {
    pdfProblem = e instanceof Error ? e.message : String(e);
  }

  const note = await newNote(topic, name);
  const from = [`Imported from [[${baseName(path)}]]`];
  if (pdf) from.push(`exact copy: [[${baseName(pdf)}]]`);
  await api.writeNote(note, `# ${name}\n\n*${from.join(" · ")}*\n\n${markdown}\n`);
  return { note, pdf, pdfProblem, pages, skipped };
}
