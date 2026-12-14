// Makes a worksheet PDF: each block (the heading, then each question with
// room to answer) is drawn by the app's own Markdown renderer, so math,
// graphs and code look as they do on screen, then pictured and laid out on
// US Letter pages.

import { toCanvas } from "html-to-image";
import { PDFDocument } from "pdf-lib";
import { createRoot } from "react-dom/client";
import Markdown from "../components/Markdown";
import { languageLabel } from "../components/CodeBox";
import type { Instance, Question } from "./types";

import { tr } from "../i18n";

/** US Letter, in points. */
const PAGE_W = 612;
const PAGE_H = 792;
const MARGIN = 42;
const FOOTER = 22;
const GAP = 14;
/** Points to CSS pixels. */
const PX = 96 / 72;
const CONTENT_W = PAGE_W - 2 * MARGIN;
/** Picture sharpness: CSS pixels to image pixels. */
const DENSITY = 2;

export interface WorksheetEntry {
  question: Question;
  instance: Instance;
}

function lines(n: number, height = 26) {
  return (
    <div className="ws-lines" style={{ height: n * height }}>
      {Array.from({ length: n }, (_, i) => (
        <div key={i} className="ws-line" style={{ height }} />
      ))}
    </div>
  );
}

/** The question and the room to answer it, by kind. */
function Block({ n, entry }: { n: number; entry: WorksheetEntry }) {
  const { question: q, instance: inst } = entry;
  let space: React.ReactNode;
  switch (q.kind) {
    case "multiple-choice":
      space = (
        <>
          <p className="ws-hint">{inst.multiple ? tr("Circle every right answer.") : tr("Circle one answer.")}</p>
          <ol className="ws-choices">
            {inst.choices.map((c, i) => (
              <li key={i}>
                <span className="ws-letter">{String.fromCharCode(65 + i)}</span>
                <Markdown text={c} sourcePath={q.path} />
              </li>
            ))}
          </ol>
        </>
      );
      break;
    case "true-false":
      space = (
        <div className="ws-tf">
          <span className="ws-letter wide">{tr("True")}</span>
          <span className="ws-letter wide">{tr("False")}</span>
          <span className="ws-hint">{tr("Circle one.")}</span>
        </div>
      );
      break;
    case "fill-blank":
      space = (
        <div className="ws-blanks">
          {Array.from({ length: inst.blanks }, (_, i) => (
            <div key={i} className="ws-blank">
              <span>({i + 1})</span>
              <span className="ws-blank-line" />
            </div>
          ))}
        </div>
      );
      break;
    case "template":
      space = (
        <>
          <div className="ws-work" style={{ height: 170 }}>
            <span className="ws-work-label">{tr("Work")}</span>
          </div>
          <div className="ws-final">
            <span>{tr("Answer")}:</span>
            <span className="ws-blank-line" />
            {inst.unit && <span>{inst.unit}</span>}
          </div>
        </>
      );
      break;
    case "code":
      space = (
        <div className="ws-code">
          <span className="ws-work-label">{q.language ? tr("Your code ({language})", { language: languageLabel(q.language) }) : tr("Your code")}</span>
          {lines(12, 22)}
        </div>
      );
      break;
    default:
      space = lines(6);
  }
  return (
    <section className="ws-block">
      <div className="ws-q">
        <span className="ws-number">{n}.</span>
        <div className="ws-prompt">
          <Markdown text={inst.prompt} sourcePath={q.path} />
        </div>
      </div>
      <div className="ws-space">{space}</div>
    </section>
  );
}

function Header({ title, topic, count }: { title: string; topic: string; count: number }) {
  return (
    <header className="ws-header">
      <h1>{title}</h1>
      <p className="ws-sub">{tr("{topic} · {count} questions", { topic, count })}</p>
      <div className="ws-name">
        <span>{tr("Name")}</span>
        <span className="ws-blank-line" />
        <span>{tr("Date")}</span>
        <span className="ws-blank-line short" />
      </div>
      <p className="ws-hint">
        {tr("Show your work under each question. When you're done, scan or photograph every page (or save the PDF you wrote on) and upload it in StudyAid to have it graded.")}
      </p>
    </header>
  );
}

function Footer({ title, page, pages }: { title: string; page: number; pages: number }) {
  return (
    <div className="ws-footer">
      <span>{title}</span>
      <span>{tr("Page {page} of {pages}", { page, pages })}</span>
    </div>
  );
}

async function settle(host: HTMLElement) {
  // Plots and embeds draw in effects; images load on their own.
  await new Promise((r) => setTimeout(r, 300));
  await document.fonts.ready;
  const imgs = [...host.querySelectorAll("img")].filter((i) => !i.complete);
  await Promise.all(
    imgs.map(
      (i) =>
        new Promise((r) => {
          i.addEventListener("load", r, { once: true });
          i.addEventListener("error", r, { once: true });
        }),
    ),
  );
  await new Promise((r) => requestAnimationFrame(() => r(null)));
}

async function picture(el: HTMLElement) {
  const canvas = await toCanvas(el, {
    pixelRatio: DENSITY,
    backgroundColor: "#ffffff",
    // Fonts are the app's own; skip any that can't be read rather than fail.
    onImageErrorHandler: () => undefined,
  });
  const blob = await new Promise<Blob>((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("no picture"))), "image/png"));
  return { png: new Uint8Array(await blob.arrayBuffer()), w: el.offsetWidth, h: el.offsetHeight };
}

/** Renders `node` off screen at the worksheet's width and pictures its blocks. */
async function renderOffscreen<T>(node: React.ReactNode, work: (host: HTMLElement) => Promise<T>): Promise<T> {
  const host = document.createElement("div");
  host.className = "worksheet-print";
  host.setAttribute("data-theme", "light");
  host.style.width = `${Math.round(CONTENT_W * PX)}px`;
  document.body.append(host);
  const root = createRoot(host);
  try {
    root.render(node);
    await settle(host);
    return await work(host);
  } finally {
    root.unmount();
    host.remove();
  }
}

/** Makes the worksheet as PDF bytes. */
export async function worksheetPdf(title: string, topic: string, entries: WorksheetEntry[]): Promise<Uint8Array> {
  const shots = await renderOffscreen(
    <>
      <Header title={title} topic={topic} count={entries.length} />
      {entries.map((e, i) => (
        <Block key={i} n={i + 1} entry={e} />
      ))}
    </>,
    async (host) => {
      const out = [];
      for (const el of host.children) out.push(await picture(el as HTMLElement));
      return out;
    },
  );

  // Lay the pictures out, top to bottom, a new page when one doesn't fit.
  const usable = PAGE_H - 2 * MARGIN - FOOTER;
  const pages: { shot: (typeof shots)[number]; y: number; w: number; h: number }[][] = [[]];
  let y = 0;
  for (const shot of shots) {
    let w = shot.w / PX;
    let h = shot.h / PX;
    if (h > usable) {
      // Taller than a page: shrink it to fit.
      w *= usable / h;
      h = usable;
    }
    if (y > 0 && y + h > usable) {
      pages.push([]);
      y = 0;
    }
    pages[pages.length - 1].push({ shot, y, w, h });
    y += h + GAP;
  }

  const footers = await renderOffscreen(
    <>
      {pages.map((_, i) => (
        <Footer key={i} title={title} page={i + 1} pages={pages.length} />
      ))}
    </>,
    async (host) => {
      const out = [];
      for (const el of host.children) out.push(await picture(el as HTMLElement));
      return out;
    },
  );

  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  pdf.setCreator("StudyAid");
  for (const [i, items] of pages.entries()) {
    const page = pdf.addPage([PAGE_W, PAGE_H]);
    for (const it of items) {
      const img = await pdf.embedPng(it.shot.png);
      page.drawImage(img, { x: MARGIN, y: PAGE_H - MARGIN - it.y - it.h, width: it.w, height: it.h });
    }
    const f = footers[i];
    if (f) {
      const img = await pdf.embedPng(f.png);
      page.drawImage(img, { x: MARGIN, y: MARGIN - 6, width: f.w / PX, height: f.h / PX });
    }
  }
  return pdf.save();
}
