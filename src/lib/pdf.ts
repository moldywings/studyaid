// PDF.js set up once for the whole app: the reader and exam uploads share it.

import * as pdfjs from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

/** Files PDF.js loads on demand (copied to public/pdfjs by vite.config.ts). */
export const PDF_ASSETS = {
  wasmUrl: "/pdfjs/wasm/",
  cMapUrl: "/pdfjs/cmaps/",
  cMapPacked: true,
  standardFontDataUrl: "/pdfjs/standard_fonts/",
  iccUrl: "/pdfjs/iccs/",
};

export function openPdf(data: Uint8Array) {
  return pdfjs.getDocument({ data, enableXfa: false, ...PDF_ASSETS });
}

export { pdfjs };
