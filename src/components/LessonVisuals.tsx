// What the tutor shows besides words: figures it drew (SVG, shown as an
// image so nothing in them can run), demos (run in a sandbox on their own
// origin, with no network), and images from the library or textbook pages
// with marks on them.

import { useEffect, useRef, useState } from "react";
import { api, demoUrl, inTauri, onEvent, tutor } from "../lib/api";
import { openPdf } from "../lib/pdf";
import { parentOf } from "../lib/paths";
import type { LessonEntry, Mark, Region } from "../lib/types";
import type { WorkspaceActions } from "./Workspace";

import { tr } from "../i18n";
type Figure = Extract<LessonEntry, { type: "figure" }>;
type Demo = Extract<LessonEntry, { type: "demo" }>;
type ImageEntry = Extract<LessonEntry, { type: "image" }>;

function svgUrl(svg: string) {
  return `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}`;
}

export function FigureView({ f }: { f: Figure }) {
  return (
    <figure className="lesson-figure">
      <img src={svgUrl(f.svg)} alt={f.alt || f.caption} />
      {f.caption && <figcaption>{f.caption}</figcaption>}
    </figure>
  );
}

const DEMO_POLICY =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";

/** The same page the desktop app serves, for the browser preview. */
function demoPage(id: string, html: string) {
  const sid = JSON.stringify(id);
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${DEMO_POLICY}"><style>html,body{margin:0;font-family:system-ui,sans-serif;background:#fff;color:#222}</style><script>
(function(){var id=${sid};var sent=false;function tell(m){try{parent.postMessage(Object.assign({studyaidDemo:id},m),"*")}catch(e){}}
window.addEventListener("error",function(e){if(!sent){sent=true;tell({error:String(e.message||e)+(e.lineno?" (line "+e.lineno+")":"")})}});
window.addEventListener("unhandledrejection",function(e){if(!sent){sent=true;tell({error:"Unhandled: "+String(e.reason)})}});
window.addEventListener("load",function(){setTimeout(function(){tell({ok:true,height:document.documentElement.scrollHeight})},800)});})();
</script></head><body>${html}</body></html>`;
}

export function DemoView({ d, note, lessonId, actions }: { d: Demo; note: string; lessonId: string; actions: WorkspaceActions }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [state, setState] = useState<"checking" | "ok" | "problem">(d.problem ? "problem" : "checking");
  const [height, setHeight] = useState(420);
  const [src, setSrc] = useState<string | null>(null);
  const [run, setRun] = useState(0);
  const told = useRef(!!d.problem);

  useEffect(() => {
    let live = true;
    void demoUrl(lessonId, d.id).then((u) => live && setSrc(u ? `${u}?v=${encodeURIComponent(d.html.length + ":" + run)}` : null));
    return () => {
      live = false;
    };
  }, [lessonId, d.id, d.html, run]);

  useEffect(() => {
    setState(d.problem ? "problem" : "checking");
    told.current = !!d.problem;
  }, [d.html, d.problem]);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      const m = e.data as { studyaidDemo?: string; ok?: boolean; error?: string; height?: number };
      if (m?.studyaidDemo !== d.id) return;
      if (m.error) {
        setState("problem");
        if (!told.current) {
          told.current = true;
          void tutor.demoProblem(note, d.id, m.error).catch(() => {});
        }
      } else if (m.ok) {
        setState((s) => (s === "problem" ? s : "ok"));
        if (m.height) setHeight(Math.max(200, Math.min(720, m.height + 4)));
      }
    };
    window.addEventListener("message", onMessage);
    // Some demos never finish loading; show them anyway.
    const t = setTimeout(() => setState((s) => (s === "checking" ? "ok" : s)), 4000);
    return () => {
      window.removeEventListener("message", onMessage);
      clearTimeout(t);
    };
  }, [d.id, note, d.html, run]);

  return (
    <figure className={`lesson-demo is-${state}`}>
      <div className="lesson-demo-head">
        <span className="lesson-demo-title">▶ {d.title}</span>
        <button className="link small" onClick={() => setRun((r) => r + 1)} title={tr("Start it again")}>
          {tr("Reset")}</button>
      </div>
      <div className="lesson-demo-frame" style={{ height }}>
        <iframe
          key={run}
          ref={frame}
          title={d.title}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          {...(inTauri ? { src: src ?? "about:blank" } : { srcDoc: demoPage(d.id, d.html) })}
        />
        {state === "checking" && <div className="lesson-demo-cover muted small">{tr("Checking the demo…")}</div>}
      </div>
      {state === "problem" ? (
        <figcaption className="lesson-demo-problem">
          {tr("This demo hit an error")}{d.problem ? `: ${d.problem}` : ""}{tr(". The tutor has been told and can fix it.")}{" "}
          <button className="link small" onClick={() => actions.ai.ready && void tutor.reply(note, tr("The demo “{title}” doesn't work. Please fix it.", { title: d.title }))}>
            {tr("Ask for a fix now")}</button>
        </figcaption>
      ) : (
        d.caption && <figcaption>{d.caption}</figcaption>
      )}
    </figure>
  );
}

/** The marks, drawn the same way the tutor saw them. */
export function MarksLayer({ marks, w, h }: { marks: Mark[]; w: number; h: number }) {
  const sx = w / 1000;
  const sy = h / 1000;
  const stroke = Math.max(2, Math.max(w, h) / 220);
  const font = Math.max(12, Math.max(w, h) / 38);
  return (
    <svg className="lesson-marks" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden>
      <defs>
        <marker id="lesson-head" markerWidth="4" markerHeight="4" refX="2.6" refY="2" orient="auto" markerUnits="strokeWidth">
          <path d="M0,0 L4,2 L0,4 z" fill="#e5484d" />
        </marker>
      </defs>
      {marks.map((m, i) => {
        const x = m.x * sx;
        const y = m.y * sy;
        const x2 = (m.x2 ?? m.x) * sx;
        const y2 = (m.y2 ?? m.y) * sy;
        return (
          <g key={i}>
            {m.kind === "arrow" && <line x1={x} y1={y} x2={x2} y2={y2} stroke="#e5484d" strokeWidth={stroke} markerEnd="url(#lesson-head)" />}
            {m.kind === "box" && (
              <rect x={Math.min(x, x2)} y={Math.min(y, y2)} width={Math.abs(x2 - x)} height={Math.abs(y2 - y)} fill="none" stroke="#e5484d" strokeWidth={stroke} rx={stroke} />
            )}
            {m.kind === "circle" && (
              <circle cx={x} cy={y} r={Math.max(stroke * 3, m.x2 != null ? Math.abs(m.x2 - m.x) * sx : Math.min(w, h) / 14)} fill="none" stroke="#e5484d" strokeWidth={stroke} />
            )}
            {m.text && (
              <text
                x={x + stroke}
                y={y - stroke}
                fontFamily="Arial, Helvetica, sans-serif"
                fontSize={font}
                fontWeight="bold"
                fill="#e5484d"
                stroke="#fff"
                strokeWidth={font / 5}
                paintOrder="stroke"
              >
                {m.text}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

const mediaUrls = new Map<string, Promise<string>>();

export function mediaUrl(path: string) {
  let u = mediaUrls.get(path);
  if (!u) {
    u = api.readBytes(path).then((b) => URL.createObjectURL(new Blob([b as BlobPart], { type: path.endsWith(".png") ? "image/png" : path.endsWith(".svg") ? "image/svg+xml" : "image/*" })));
    mediaUrls.set(path, u);
    u.catch(() => mediaUrls.delete(path));
  }
  return u;
}

export function ImageView({ img, note, actions }: { img: ImageEntry; note: string; actions: WorkspaceActions }) {
  const [url, setUrl] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const path = `${parentOf(note)}/Media/${img.media}`;
  useEffect(() => {
    let live = true;
    mediaUrl(path).then(
      (u) => live && setUrl(u),
      () => live && setMissing(true),
    );
    return () => {
      live = false;
    };
  }, [path]);
  const r: Region = img.region ?? { x: 0, y: 0, w: 1, h: 1 };
  const w = img.width * r.w;
  const h = img.height * r.h;
  const name = img.source.split("/").pop();
  return (
    <figure className="lesson-image">
      <div className="lesson-image-frame" style={{ aspectRatio: `${w} / ${h}`, maxWidth: Math.max(240, Math.min(760, w)) }}>
        {url && (
          <img
            src={url}
            alt={img.caption}
            style={{
              width: `${100 / r.w}%`,
              height: `${100 / r.h}%`,
              left: `${(-r.x / r.w) * 100}%`,
              top: `${(-r.y / r.h) * 100}%`,
            }}
          />
        )}
        {missing && <span className="muted small">{tr("This image is missing from the lesson's Media folder.")}</span>}
        {img.marks.length > 0 && <MarksLayer marks={img.marks} w={w} h={h} />}
      </div>
      <figcaption>
        {img.caption}{" "}
        <button className="link small" data-nav onClick={() => actions.open(img.source, img.page ? { page: img.page } : undefined)}>
          {name}
          {img.page ? tr(", page {page}", { page: img.page }) : ""}
        </button>
      </figcaption>
    </figure>
  );
}

/** Renders PDF pages the tutor asks to show (any window can, so lessons
 *  working in the background get theirs too). */
export function useRenderPages() {
  useEffect(
    () =>
      onEvent<{ request: string; path: string; page: number; region: Region | null }>("lesson-render-page", (r) => {
        void renderPage(r.path, r.page, r.region).then(
          (png) => tutor.rendered(r.request, png),
          (e) => tutor.rendered(r.request, null, e instanceof Error ? e.message : String(e)),
        );
      }),
    [],
  );
}

/** A PDF page (or part of it) as base64 PNG, about 1400 pixels across. */
export async function renderPage(path: string, number: number, region: Region | null): Promise<string> {
  const task = openPdf(await api.readBytes(path));
  try {
    const doc = await task.promise;
    if (number < 1 || number > doc.numPages) throw new Error(tr("The PDF has {numPages} pages; there's no page {number}.", { numPages: doc.numPages, number }));
    const page = await doc.getPage(number);
    const r = region ?? { x: 0, y: 0, w: 1, h: 1 };
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(4, Math.max(1, 1400 / (base.width * r.w)));
    const vp = page.getViewport({ scale });
    const full = document.createElement("canvas");
    full.width = Math.ceil(vp.width);
    full.height = Math.ceil(vp.height);
    const ctx = full.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, full.width, full.height);
    await page.render({ canvas: full, viewport: vp }).promise;
    const out = document.createElement("canvas");
    out.width = Math.max(1, Math.round(full.width * r.w));
    out.height = Math.max(1, Math.round(full.height * r.h));
    out.getContext("2d")!.drawImage(full, -Math.round(full.width * r.x), -Math.round(full.height * r.y));
    const data = out.toDataURL("image/png");
    return data.slice(data.indexOf(",") + 1);
  } finally {
    void task.destroy();
  }
}
