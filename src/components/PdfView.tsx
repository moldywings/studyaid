// The built-in PDF reader. Pages render as you scroll, text can be selected,
// and a selection can be turned into a flashcard that links back to its page,
// explained, or turned into AI-written cards.

import { useCallback, useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import "../pdf-text-layer.css";
import { api } from "../lib/api";
import { openPdf, pdfjs } from "../lib/pdf";
import { MIN_PAGE_TEXT } from "../lib/searchable";
import { baseName, parentOf } from "../lib/paths";
import { useDialogs } from "./Dialogs";
import type { WorkspaceActions } from "./Workspace";

const ZOOMS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

interface Selection {
  text: string;
  page: number;
  x: number;
  y: number;
}

export default function PdfView({ path, actions, initialPage }: { path: string; actions: WorkspaceActions; initialPage?: number }) {
  const d = useDialogs();
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [baseWidth, setBaseWidth] = useState(612);
  const [zoom, setZoom] = useState<number | "fit">("fit");
  const [fitScale, setFitScale] = useState(1);
  const [page, setPage] = useState(initialPage ?? 1);
  const [selection, setSelection] = useState<Selection | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  /** Scanned pages (no text to select or search), once counted. */
  const [scanned, setScanned] = useState(0);
  const [scanHidden, setScanHidden] = useState(false);
  const [reload, setReload] = useState(0);
  const scale = zoom === "fit" ? fitScale : zoom;

  useEffect(() => {
    let cancelled = false;
    let task: ReturnType<typeof openPdf> | null = null;
    (async () => {
      try {
        const data = await api.readBytes(path);
        if (cancelled) return;
        task = openPdf(data);
        const loaded = await task.promise;
        if (cancelled) return;
        const first = await loaded.getPage(1);
        setBaseWidth(first.getViewport({ scale: 1 }).width);
        setDoc(loaded);
        // Count the scanned pages, to offer reading them.
        let n = 0;
        for (let i = 1; i <= loaded.numPages && !cancelled; i++) {
          const pg = await loaded.getPage(i);
          const content = await pg.getTextContent();
          const chars = content.items.map((it) => ("str" in it ? it.str : "")).join("").replace(/\s/g, "").length;
          if (chars < MIN_PAGE_TEXT) n++;
        }
        if (!cancelled) setScanned(n);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
      void task?.destroy();
    };
  }, [path, reload]);

  // Fit to width, and keep fitting when the window is resized.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const update = () => setFitScale(Math.max(0.3, Math.min(3, (el.clientWidth - 48) / baseWidth)));
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [baseWidth, doc]);

  // Jump to the requested page once the document is ready.
  useEffect(() => {
    if (!doc || !initialPage) return;
    requestAnimationFrame(() => {
      scroller.current?.querySelector(`[data-page="${initialPage}"]`)?.scrollIntoView();
    });
  }, [doc, initialPage]);

  const onScroll = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const mid = el.scrollTop + el.clientHeight / 3;
    let current = 1;
    el.querySelectorAll<HTMLElement>(".pdf-page").forEach((p) => {
      if (p.offsetTop <= mid) current = Number(p.dataset.page);
    });
    setPage(current);
    setSelection(null);
  }, []);

  const onMouseUp = () => {
    const sel = window.getSelection();
    const text = sel?.toString().replace(/\s+/g, " ").trim() ?? "";
    if (!sel || !text || !sel.rangeCount) return setSelection(null);
    const anchor = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
    const pageEl = anchor?.closest<HTMLElement>(".pdf-page");
    if (!pageEl) return setSelection(null);
    const r = sel.getRangeAt(0).getBoundingClientRect();
    const box = scroller.current!.getBoundingClientRect();
    setSelection({
      text,
      page: Number(pageEl.dataset.page),
      x: Math.max(150, Math.min(r.left - box.left + r.width / 2, box.width - 150)),
      y: r.top - box.top + scroller.current!.scrollTop - 44,
    });
  };

  const makeCard = () => {
    if (!selection) return;
    const topic = parentOf(path);
    if (!topic) {
      d.toast("Move this PDF into a subject or topic to make cards from it.", true);
      return;
    }
    actions.editCard({ topic, back: selection.text, source: `[[${baseName(path)}#page=${selection.page}]]` });
    window.getSelection()?.removeAllRanges();
    setSelection(null);
  };

  const topicOrWarn = () => {
    const topic = parentOf(path);
    if (!topic) d.toast("Move this PDF into a subject or topic to make cards from it.", true);
    return topic;
  };

  const clearSelection = () => {
    window.getSelection()?.removeAllRanges();
    setSelection(null);
  };

  const explainSelection = () => {
    if (!selection) return;
    actions.explain({
      passage: selection.text,
      topic: parentOf(path) || undefined,
      source: `[[${baseName(path)}#page=${selection.page}]]`,
    });
    clearSelection();
  };

  const fromSelection = (what: "cards" | "questions") => {
    const topic = topicOrWarn();
    if (!selection || !topic) return;
    (what === "cards" ? actions.generateCards : actions.generateQuestions)({
      topic,
      material: selection.text,
      source: `[[${baseName(path)}#page=${selection.page}]]`,
      label: `${baseName(path)}, page ${selection.page}`,
    });
    clearSelection();
  };

  const fromPage = async (what: "cards" | "questions") => {
    const topic = topicOrWarn();
    if (!doc || !topic) return;
    try {
      const p = await doc.getPage(page);
      const content = await p.getTextContent();
      const text = content.items
        .map((it) => ("str" in it ? it.str + (it.hasEOL ? "\n" : " ") : ""))
        .join("")
        .replace(/[ \t]+/g, " ")
        .trim();
      if (!text) {
        d.toast("This page has no selectable text. Scanned pages need text recognition, which comes later.", true);
        return;
      }
      (what === "cards" ? actions.generateCards : actions.generateQuestions)({
        topic,
        material: text,
        source: `[[${baseName(path)}#page=${page}]]`,
        label: `${baseName(path)}, page ${page}`,
      });
    } catch (e) {
      d.toast(e instanceof Error ? e.message : String(e), true);
    }
  };

  const step = (dir: 1 | -1) => {
    const i = ZOOMS.findIndex((z) => z >= scale - 0.001);
    const next = dir > 0 ? ZOOMS[Math.min(ZOOMS.length - 1, (ZOOMS[i] > scale + 0.001 ? i : i + 1))] : ZOOMS[Math.max(0, i - 1)];
    setZoom(next ?? scale);
  };

  if (error) {
    return (
      <div className="empty-state">
        <h2>Couldn't open this PDF</h2>
        <p className="muted">{error}</p>
      </div>
    );
  }

  return (
    <div className="pdf-view">
      <div className="pdf-toolbar">
        <span className="pdf-title" title={path}>
          {baseName(path)}
        </span>
        <span className="muted small">{doc ? `Page ${page} of ${doc.numPages}` : "Loading…"}</span>
        <span className="pdf-ai">
          <span className="muted small">This page:</span>
          <button
            className={`small ai-button${actions.ai.ready ? "" : " ai-off"}`}
            title={actions.ai.ready ? "Write flashcards from the page you're on" : actions.ai.problem ?? ""}
            disabled={!doc}
            onClick={() => fromPage("cards")}
          >
            ✦ Cards
          </button>
          <button
            className={`small ai-button${actions.ai.ready ? "" : " ai-off"}`}
            title={actions.ai.ready ? "Write practice questions from the page you're on" : actions.ai.problem ?? ""}
            disabled={!doc}
            onClick={() => fromPage("questions")}
          >
            ✦ Questions
          </button>
        </span>
        <div className="pdf-zoom">
          <button className="icon-button" title="Zoom out" onClick={() => step(-1)}>
            −
          </button>
          <button className="link small" title="Fit to width" onClick={() => setZoom("fit")}>
            {zoom === "fit" ? "Fit width" : `${Math.round(scale * 100)}%`}
          </button>
          <button className="icon-button" title="Zoom in" onClick={() => step(1)}>
            +
          </button>
        </div>
      </div>
      {scanned > 0 && !scanHidden && (
        <div className="pdf-scan-banner">
          <span>
            {scanned === doc?.numPages ? "This PDF is scanned" : `${scanned} page${scanned === 1 ? " is" : "s are"} scanned`}, so the text can't be
            selected or searched.
          </span>
          <button
            className="small primary"
            onClick={() =>
              actions.makeSearchable(path, () => {
                setScanned(0);
                setDoc(null);
                setReload((r) => r + 1);
              })
            }
          >
            Read the text
          </button>
          <button className="icon-button" title="Hide" aria-label="Hide" onClick={() => setScanHidden(true)}>
            ×
          </button>
        </div>
      )}
      <div className="pdf-scroller" ref={scroller} onScroll={onScroll} onMouseUp={onMouseUp}>
        {doc &&
          Array.from({ length: doc.numPages }, (_, i) => (
            <PdfPage key={`${i}-${scale}`} doc={doc} number={i + 1} scale={scale} root={scroller} />
          ))}
        {selection && (
          <div className="selection-action" style={{ left: selection.x, top: selection.y }} onMouseDown={(e) => e.preventDefault()}>
            <button className="primary" onClick={makeCard}>
              Make flashcard
            </button>
            <button className={actions.ai.ready ? "" : "ai-off"} onClick={explainSelection} title={actions.ai.problem ?? "Explain with AI"}>
              ✦ Explain
            </button>
            <button className={actions.ai.ready ? "" : "ai-off"} onClick={() => fromSelection("cards")} title={actions.ai.problem ?? "Write cards with AI"}>
              ✦ Cards
            </button>
            <button
              className={actions.ai.ready ? "" : "ai-off"}
              onClick={() => fromSelection("questions")}
              title={actions.ai.problem ?? "Write practice questions with AI"}
            >
              ✦ Questions
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function PdfPage({
  doc,
  number,
  scale,
  root,
}: {
  doc: PDFDocumentProxy;
  number: number;
  scale: number;
  root: React.RefObject<HTMLDivElement | null>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    let cancelled = false;
    doc.getPage(number).then((p) => {
      if (cancelled) return;
      const vp = p.getViewport({ scale });
      setSize({ w: vp.width, h: vp.height });
    });
    return () => {
      cancelled = true;
    };
  }, [doc, number, scale]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => entries.some((e) => e.isIntersecting) && setVisible(true),
      { root: root.current, rootMargin: "800px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [root]);

  useEffect(() => {
    if (!visible || !size) return;
    const container = ref.current!;
    let cancelled = false;
    let page: PDFPageProxy | null = null;
    let renderTask: ReturnType<PDFPageProxy["render"]> | null = null;
    let textLayer: pdfjs.TextLayer | null = null;
    (async () => {
      page = await doc.getPage(number);
      if (cancelled) return;
      const viewport = page.getViewport({ scale });
      const ratio = window.devicePixelRatio || 1;
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width * ratio);
      canvas.height = Math.floor(viewport.height * ratio);
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;
      const textDiv = document.createElement("div");
      textDiv.className = "textLayer";
      container.replaceChildren(canvas, textDiv);
      renderTask = page.render({
        canvas,
        viewport,
        transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
      });
      try {
        await renderTask.promise;
      } catch {
        return;
      }
      if (cancelled) return;
      textLayer = new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: textDiv, viewport });
      await textLayer.render().catch(() => {});
    })();
    return () => {
      cancelled = true;
      renderTask?.cancel();
      textLayer?.cancel();
      page?.cleanup();
    };
  }, [visible, size, doc, number, scale]);

  return (
    <div
      ref={ref}
      className="pdf-page"
      data-page={number}
      style={
        {
          width: size?.w ?? 612 * scale,
          height: size?.h ?? 792 * scale,
          "--scale-factor": scale,
          "--total-scale-factor": scale,
          "--scale-round-x": "1px",
          "--scale-round-y": "1px",
        } as React.CSSProperties
      }
    />
  );
}
