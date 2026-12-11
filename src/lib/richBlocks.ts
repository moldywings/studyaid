// Code blocks drawn as pictures: Mermaid diagrams, molecules from SMILES,
// music in ABC notation and TikZ drawings. Each library is loaded the first
// time it's needed. The block's text stays in the note, so it reads fine in
// Obsidian too; if drawing fails, the text shows with the reason.

import { inTauri, renderTikz } from "./api";

import { tr } from "../i18n";
export const RICH_LANGS = ["mermaid", "smiles", "abc", "tikz"];

function dark() {
  return document.documentElement.dataset.theme === "dark" || (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
}

function failed(block: HTMLElement, why: string) {
  block.classList.add("is-failed");
  const note = document.createElement("div");
  note.className = "rich-error muted small";
  note.textContent = why;
  block.append(note);
}

let mermaidId = 0;

async function mermaid(_block: HTMLElement, src: string) {
  const m = (await import("mermaid")).default;
  m.initialize({ startOnLoad: false, securityLevel: "strict", theme: dark() ? "dark" : "default", fontFamily: "inherit" });
  const { svg } = await m.render(`mermaid-${++mermaidId}`, src);
  const out = document.createElement("div");
  out.className = "rich-out";
  // Mermaid cleans its own output in strict mode.
  out.innerHTML = svg;
  return out;
}

async function smiles(block: HTMLElement, src: string) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const SD: any = (await import("smiles-drawer")).default;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "rich-molecule");
  const out = document.createElement("div");
  out.className = "rich-out";
  out.append(svg);
  block.append(out);
  await new Promise<void>((resolve, reject) => {
    const drawer = new SD.SmiDrawer({ width: 420, height: 300, bondThickness: 1.2, compactDrawing: false }, {});
    drawer.draw(src.trim().split(/\s+/)[0], svg, dark() ? "dark" : "light", () => resolve(), (e: unknown) => reject(new Error(tr("That SMILES couldn't be read{v0}.", { v0: e instanceof Error ? `: ${e.message}` : "" }))));
  });
  return out;
}

async function abc(block: HTMLElement, src: string) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const abcjs: any = await import("abcjs");
  const out = document.createElement("div");
  out.className = "rich-out rich-music";
  const paper = document.createElement("div");
  out.append(paper);
  block.append(out);
  const visual = abcjs.renderAbc(paper, src, { responsive: "resize", add_classes: true, foregroundColor: dark() ? "#ddd" : "#222" });
  if (!visual?.[0]?.lines?.length) throw new Error(tr("That music couldn't be read as ABC notation."));
  if (abcjs.synth?.supportsAudio?.()) {
    const play = document.createElement("button");
    play.className = "small rich-play";
    play.textContent = "▶ Play";
    let synth: { stop: () => void } | null = null;
    play.onclick = async () => {
      if (synth) {
        synth.stop();
        synth = null;
        play.textContent = "▶ Play";
        return;
      }
      const s = new abcjs.synth.CreateSynth();
      await s.init({ visualObj: visual[0] });
      await s.prime();
      s.start();
      synth = s;
      play.textContent = "■ Stop";
    };
    out.append(play);
  }
  return out;
}

async function tikz(_block: HTMLElement, src: string) {
  if (!inTauri) throw new Error(tr("TikZ drawings are made with LaTeX on your computer, in the desktop app."));
  const svg = await renderTikz(src);
  const out = document.createElement("div");
  out.className = "rich-out rich-tikz";
  const img = document.createElement("img");
  // As an image, so nothing in the SVG can run.
  img.src = `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}`;
  img.alt = "TikZ drawing";
  out.append(img);
  return out;
}

/** Draws a rich block; returns a function that undoes it. */
export function mountRich(block: HTMLElement, lang: string, src: string): () => void {
  let live = true;
  const draw = { mermaid, smiles, abc, tikz }[lang as "mermaid"];
  if (!draw) return () => {};
  block.classList.add("is-loading");
  draw(block, src).then(
    (out) => {
      if (!live) return out.remove();
      block.classList.remove("is-loading");
      block.classList.add("is-drawn");
      if (!out.isConnected) block.append(out);
    },
    (e) => {
      if (!live) return;
      block.classList.remove("is-loading");
      block.querySelector(".rich-out")?.remove();
      failed(block, e instanceof Error ? e.message : String(e));
    },
  );
  return () => {
    live = false;
  };
}
