// Reads the files handed in for a project so the AI can grade them: source
// code and other text as text, screenshots and PDFs as pictures, exported
// STL and STEP files measured by the app, zips opened. Native CAD files
// (Fusion, NX, SolidWorks) can't be opened outside their programs, so
// they're only listed.

import { api } from "./api";
import { readExamPart, MAX_PAGES_AS_PICTURES } from "./examFiles";
import { baseName, extOf } from "./paths";
import type { ExamPart, Project, SpecCheck } from "./types";

/** Files the app reads as pictures or documents. */
const DOCUMENTS = ["pdf", "png", "jpg", "jpeg", "webp", "gif", "docx", "md", "txt"];
/** Exported CAD files the app can measure. */
export const MEASURABLE = ["stl", "step", "stp"];
/** Native CAD files: kept with the project, but closed formats. */
export const NATIVE_CAD = ["f3d", "f3z", "prt", "asm", "sldprt", "sldasm", "slddrw", "ipt", "iam", "idw", "catpart", "catproduct", "x_t", "x_b", "par", "psm", "dwg"];
/** Files never read as text (binaries and media). */
const BINARY = ["exe", "dll", "o", "obj", "a", "lib", "so", "dylib", "class", "jar", "pyc", "mat", "mlx", "fig", "mp4", "mov", "zip", "7z", "rar", "bmp", "tif", "tiff", "ico", "psd", "ttf", "woff"];
const MAX_FILE_CHARS = 40_000;
const MAX_TEXT_CHARS = 90_000;

export interface ProjectWork {
  work: ExamPart;
  /** The app's own checks of exported CAD files. */
  measured: SpecCheck[];
  /** What was measured, in words, for the grader. */
  measuredText: string;
  /** Files handed in that couldn't be opened. */
  unread: string[];
}

function looksLikeText(bytes: Uint8Array) {
  const head = bytes.subarray(0, 8192);
  if (head.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(head.length < bytes.length ? head.subarray(0, Math.max(0, head.length - 4)) : head);
    return true;
  } catch {
    return false;
  }
}

function addText(part: ExamPart, name: string, text: string) {
  const room = MAX_TEXT_CHARS - part.text.length;
  if (room <= 200) return false;
  const body = text.length > Math.min(room, MAX_FILE_CHARS) ? `${text.slice(0, Math.min(room, MAX_FILE_CHARS))}\n… (cut off here)` : text;
  part.text += `\n--- ${name} ---\n${body}\n`;
  return true;
}

function fmt(x: number) {
  return String(Math.round(x * 100) / 100);
}

/** Reads a zip's text files and pictures (and a Simulink model's block diagram). */
async function readZip(bytes: Uint8Array, name: string, part: ExamPart, unread: string[]) {
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(bytes);
  const simulink = extOf(name) === "slx";
  const entries = Object.values(zip.files).filter((f) => !f.dir && !/(^|\/)(\.|__MACOSX\/)/.test(f.name));
  for (const f of entries) {
    const inner = `${name}/${f.name}`;
    const ext = extOf(f.name);
    if (simulink) {
      // The model itself is XML: blocks, their settings, and the lines between them.
      if (/^simulink\/(blockdiagram|systems\/system_\w+)\.xml$/.test(f.name)) addText(part, `${inner} (Simulink model)`, await f.async("string"));
      continue;
    }
    if (["png", "jpg", "jpeg", "webp", "gif"].includes(ext) && part.images.length < MAX_PAGES_AS_PICTURES) {
      const data = await f.async("base64");
      part.images.push({ mediaType: ext === "jpg" ? "image/jpeg" : `image/${ext}`, data });
      part.text += `\n--- ${inner}: a picture, see work picture ${part.images.length} ---\n`;
      continue;
    }
    if (NATIVE_CAD.includes(ext) || BINARY.includes(ext) || MEASURABLE.includes(ext)) {
      unread.push(inner);
      continue;
    }
    const data = await f.async("uint8array");
    if (looksLikeText(data)) addText(part, inner, new TextDecoder().decode(data));
    else unread.push(inner);
  }
}

/** Reads the handed-in files, in order. */
export async function readProjectWork(project: Project, paths: string[]): Promise<ProjectWork> {
  const work: ExamPart = { text: "", images: [] };
  const measured: SpecCheck[] = [];
  const lines: string[] = [];
  const unread: string[] = [];
  for (const path of paths) {
    const name = baseName(path);
    const ext = extOf(path);
    if (MEASURABLE.includes(ext)) {
      try {
        const { measure: m, checks } = await api.measureCad(project.path, path);
        const u = m.units || project.brief.units;
        const facts = [`bounding box ${m.size.map(fmt).join(" × ")} ${m.units || "(units not stated in the file)"}`];
        if (m.volume !== null) facts.push(`volume ${fmt(m.volume)} ${u}³`);
        if (m.area !== null) facts.push(`surface area ${fmt(m.area)} ${u}²`);
        if (m.solids !== null) facts.push(`${m.solids} solid bod${m.solids === 1 ? "y" : "ies"}`);
        if (m.faces !== null) facts.push(`${m.faces} faces`);
        if (m.diameters.length) facts.push(`cylindrical faces with diameters ${m.diameters.map((d) => `Ø${fmt(d.diameter)} (${d.faces})`).join(", ")}`);
        lines.push(`${name} (${m.format.toUpperCase()}): ${facts.join("; ")}.`);
        measured.push(...checks);
      } catch (e) {
        lines.push(`${name}: couldn't be measured (${e instanceof Error ? e.message : String(e)}).`);
      }
      continue;
    }
    if (NATIVE_CAD.includes(ext)) {
      unread.push(name);
      continue;
    }
    if (DOCUMENTS.includes(ext)) {
      const part = await readExamPart([path], "work");
      for (const img of part.images) {
        if (work.images.length >= MAX_PAGES_AS_PICTURES) break;
        work.images.push(img);
      }
      // Renumber the pictures this file's text refers to.
      const offset = work.images.length - part.images.length;
      work.text += part.text.replace(/work picture (\d+)/g, (_, n) => `work picture ${Number(n) + offset}`);
      continue;
    }
    const bytes = await api.readBytes(path);
    if (ext === "zip" || ext === "slx") {
      try {
        await readZip(bytes, name, work, unread);
      } catch {
        unread.push(name);
      }
      continue;
    }
    if (!BINARY.includes(ext) && looksLikeText(bytes)) addText(work, name, new TextDecoder().decode(bytes));
    else unread.push(name);
  }
  return { work, measured, measuredText: lines.join("\n"), unread };
}
