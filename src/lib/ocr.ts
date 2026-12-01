// Reading text from pictures (OCR), on this computer, with Tesseract. The
// engine and the English model ship with the app (see vite.config.ts), so
// nothing is downloaded and nothing leaves the computer.

import type { Worker } from "tesseract.js";

export interface OcrWord {
  text: string;
  /** In the picture's pixels. */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Where the line's baseline is at this word, in pixels from the top. */
  baseline: number;
}

export interface OcrResult {
  text: string;
  words: OcrWord[];
  /** Tesseract's average confidence, 0 to 100. */
  confidence: number;
}

let worker: Promise<Worker> | null = null;

function asset(name: string) {
  return new URL(`/tesseract/${name}`, window.location.href).href;
}

async function getWorker(): Promise<Worker> {
  if (!worker) {
    worker = import("tesseract.js").then(async ({ createWorker, OEM }) => {
      const w = await createWorker("eng", OEM.LSTM_ONLY, {
        workerPath: asset("worker.min.js"),
        corePath: asset(""),
        langPath: asset(""),
        workerBlobURL: false,
        gzip: true,
        cacheMethod: "none",
      });
      // Treat each picture as a page that may have several columns.
      await w.setParameters({ preserve_interword_spaces: "1" });
      return w;
    });
    worker.catch(() => {
      worker = null;
    });
  }
  return worker;
}

/** Stops the engine (it holds a fair amount of memory) after a while unused. */
let idleTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleStop() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => {
    const w = worker;
    worker = null;
    (await w?.catch(() => null))?.terminate();
  }, 60_000);
}

/** Reads the words in a picture, with where each one is. */
export async function recognize(image: HTMLCanvasElement): Promise<OcrResult> {
  clearTimeout(idleTimer);
  try {
    const w = await getWorker();
    const { data } = await w.recognize(image, {}, { text: true, blocks: true });
    const words: OcrWord[] = [];
    for (const block of data.blocks ?? []) {
      for (const para of block.paragraphs) {
        for (const line of para.lines) {
          const b = line.baseline;
          for (const word of line.words) {
            const text = word.text.trim();
            if (!text || word.confidence < 20) continue;
            // The baseline runs from (x0, y0) to (x1, y1); find it under this word.
            const mid = (word.bbox.x0 + word.bbox.x1) / 2;
            const t = b.x1 !== b.x0 ? (mid - b.x0) / (b.x1 - b.x0) : 0;
            const baseline = b.x1 !== b.x0 ? b.y0 + t * (b.y1 - b.y0) : word.bbox.y1;
            words.push({ text, ...word.bbox, baseline: Math.min(word.bbox.y1, Math.max(word.bbox.y0, baseline)) });
          }
        }
      }
    }
    return { text: data.text ?? "", words, confidence: data.confidence ?? 0 };
  } finally {
    scheduleStop();
  }
}
