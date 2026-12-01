import { cpSync, existsSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// PDF.js needs a few files at run time: decoders for the image formats
// scanners use (JBIG2, JPEG 2000), character maps for Asian fonts, the
// standard fonts and colour profiles. Copy them where the app can load them.
for (const dir of ["wasm", "cmaps", "standard_fonts", "iccs"]) {
  const from = `node_modules/pdfjs-dist/${dir}`;
  if (existsSync(from)) cpSync(from, `public/pdfjs/${dir}`, { recursive: true });
}

// Reading text from photos and scans (OCR) happens on the computer, with
// Tesseract: its worker, its engine (three builds; the fastest the computer
// supports is used) and the English model. Copy them where the app can load
// them, so it works offline.
const tesseract: [string, string][] = [
  ["node_modules/tesseract.js/dist/worker.min.js", "worker.min.js"],
  ...["", "-simd", "-relaxedsimd"].map((v): [string, string] => [
    `node_modules/tesseract.js-core/tesseract-core${v}-lstm.wasm.js`,
    `tesseract-core${v}-lstm.wasm.js`,
  ]),
  ["node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz", "eng.traineddata.gz"],
];
for (const [from, to] of tesseract) {
  if (existsSync(from)) cpSync(from, `public/tesseract/${to}`);
}

const host = process.env.TAURI_DEV_HOST;

// https://v2.tauri.app/start/frontend/vite/
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    watch: { ignored: ["**/src-tauri/**", "**/target/**"] },
  },
  envPrefix: ["VITE_", "TAURI_ENV_*"],
  build: {
    target: "es2022",
    // A desktop app loads from disk, so big chunks (PDF.js) are fine.
    chunkSizeWarningLimit: 2000,
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
  },
});
