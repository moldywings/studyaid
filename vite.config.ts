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
