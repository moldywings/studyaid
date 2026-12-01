// The built-in PDF reader. Pages render as you scroll, text can be selected,
// and a selection can be highlighted (with a note), turned into a flashcard
// that links back to its page, explained, or turned into AI-written cards.
//
// Highlights are saved inside the PDF as ordinary highlight annotations. The
// reader draws them itself (PDF.js is told to leave them off the page), so a
// new or changed highlight shows at once without re-rendering the page.

import { useCallback, useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import type { PageViewport } from "pdfjs-dist";
import "../pdf-text-layer.css";
import { api } from "../lib/api";
import { openPdf, pdfjs } from "../lib/pdf";
import { MIN_PAGE_TEXT } from "../lib/searchable";
import { manageSelection } from "../lib/textSelection";
import {
  addHighlight,
  boxesToQuads,
  COLOR_NAMES,
  COLORS,
  cssColor,
  editHighlight,
  highlightIds,
  lineBoxes,
  nearestColor,
  pageHighlights,
  removeHighlight,
  type Box,
  type ColorName,
  type Highlight,
} from "../lib/annotations";
import { baseName, parentOf } from "../lib/paths";
import { useDialogs } from "./Dialogs";
import type { WorkspaceActions } from "./Workspace";

const ZOOMS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

interface Selection {
  text: string;
  page: number;
  x: number;
  y: number;
  /** The selected lines on that page, in screen pixels from its top left. */
  boxes: Box[];
}

/** The highlight whose note and colour are being looked at. */
interface Active {
  id: string;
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
  const [highlights, setHighlights] = useState<Highlight[]>([]);
  /** Pages whose highlights are in `highlights`. */
  const loadedPages = useRef(new Set<number>());
  const [active, setActive] = useState<Active | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [lastColor, setLastColor] = useState<ColorName>("yellow");
  const writes = useRef<Promise<unknown>>(Promise.resolve());
  const backedUp = useRef(false);
  const tempIds = useRef(0);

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
        loadedPages.current = new Set();
        setHighlights([]);
        setDoc(loaded);
        // Count the scanned pages, to offer reading them, and gather the
        // highlights (pages on screen report theirs sooner).
        let n = 0;
        for (let i = 1; i <= loaded.numPages && !cancelled; i++) {
          const pg = await loaded.getPage(i);
          const content = await pg.getTextContent();
          const chars = content.items.map((it) => ("str" in it ? it.str : "")).join("").replace(/\s/g, "").length;
          if (chars < MIN_PAGE_TEXT) n++;
          const found = await pageHighlights(pg).catch(() => []);
          if (!cancelled) gotHighlights(i, found);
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

  const gotHighlights = useCallback((page: number, found: Highlight[]) => {
    if (loadedPages.current.has(page)) return;
    loadedPages.current.add(page);
    if (found.length) setHighlights((hs) => [...hs.filter((h) => h.page !== page), ...found]);
  }, []);

  /** Changes the PDF on disk, one change at a time. The first change keeps a
   *  copy of the PDF as it was in the trash. */
  const savePdf = (change: (bytes: Uint8Array) => Promise<Uint8Array>) => {
    const run = writes.current.then(async () => {
      const next = await change(await api.readBytes(path));
      await api.writeFile(path, next, !backedUp.current);
      if (!backedUp.current) {
        backedUp.current = true;
        d.toast("Highlights are saved in the PDF itself. A copy of it as it was is in the trash.");
      }
    });
    writes.current = run.catch(() => {});
    return run;
  };

  const failed = (e: unknown) => d.toast(e instanceof Error ? e.message : String(e), true);

  const highlight = async (color: ColorName, withNote = false) => {
    if (!selection || !doc) return;
    const sel = selection;
    clearSelection();
    setLastColor(color);
    const pg = await doc.getPage(sel.page);
    const viewport = pg.getViewport({ scale });
    const quads = boxesToQuads(lineBoxes(sel.boxes), (x, y) => viewport.convertToPdfPoint(x, y));
    if (!quads.length) return;
    const rgb = [...COLORS[color]] as [number, number, number];
    const temp = `new-${++tempIds.current}`;
    setHighlights((hs) => [...hs, { id: temp, page: sel.page, quads, rgb, note: "", text: sel.text, editable: false }]);
    let id = "";
    try {
      await savePdf(async (bytes) => {
        const made = await addHighlight(bytes, sel.page - 1, quads, rgb, "");
        id = made.id;
        return made.bytes;
      });
      setHighlights((hs) => hs.map((h) => (h.id === temp ? { ...h, id, editable: true } : h)));
      const tall = sel.boxes.length ? Math.max(...sel.boxes.map((b) => b.bottom)) - Math.min(...sel.boxes.map((b) => b.top)) : 20;
      if (withNote) setActive({ id, x: sel.x, y: sel.y + 44 + tall + 8 });
    } catch (e) {
      setHighlights((hs) => hs.filter((h) => h.id !== temp));
      failed(e);
    }
  };

  const changeHighlight = (h: Highlight, change: { note?: string; color?: ColorName }) => {
    const rgb = change.color ? ([...COLORS[change.color]] as [number, number, number]) : undefined;
    if (change.color) setLastColor(change.color);
    setHighlights((hs) => hs.map((x) => (x.id === h.id ? { ...x, note: change.note ?? x.note, rgb: rgb ?? x.rgb } : x)));
    savePdf((bytes) => editHighlight(bytes, h.page - 1, h.id, { note: change.note, rgb })).catch((e) => {
      setHighlights((hs) => hs.map((x) => (x.id === h.id ? h : x)));
      failed(e);
    });
  };

  const deleteHighlight = (h: Highlight) => {
    setActive(null);
    setHighlights((hs) => hs.filter((x) => x.id !== h.id));
    savePdf((bytes) => removeHighlight(bytes, h.page - 1, h.id)).catch((e) => {
      setHighlights((hs) => [...hs, h]);
      failed(e);
    });
  };

  const cardFromHighlight = (h: Highlight) => {
    const topic = topicOrWarn();
    if (!topic) return;
    setActive(null);
    actions.editCard({ topic, front: h.note || undefined, back: h.text, source: `[[${baseName(path)}#page=${h.page}]]` });
  };

  const showHighlight = (h: Highlight) => {
    const el = scroller.current?.querySelector<HTMLElement>(`.pdf-hl[data-id="${CSS.escape(h.id)}"]`);
    const target = el ?? scroller.current?.querySelector<HTMLElement>(`[data-page="${h.page}"]`);
    target?.scrollIntoView({ block: "center" });
    if (el) {
      el.classList.remove("is-flashing");
      void el.offsetWidth;
      el.classList.add("is-flashing");
    }
  };

  const copyToNote = async () => {
    const topic = topicOrWarn();
    if (!topic || !highlights.length) return;
    const file = baseName(path);
    const name = `${file.replace(/\.pdf$/i, "")} highlights`;
    const target = `${topic}/${name}.md`;
    const exists = await api.readText(target).then(
      () => true,
      () => false,
    );
    if (exists && !(await d.confirm(`Replace ${name}?`, `There's already a note called ${name}. Replace it with the highlights as they are now?`, { confirm: "Replace" })))
      return;
    try {
      const path2 = exists ? target : await api.createNote(topic, name);
      await api.writeNote(path2, highlightsNote(file, highlights));
      actions.refresh();
      actions.open(path2, { newTab: true });
    } catch (e) {
      failed(e);
    }
  };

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
    setActive(null);
  }, []);

  const onMouseUp = (e: React.MouseEvent) => {
    if ((e.target as Element).closest(".selection-action, .hl-popover")) return;
    const sel = window.getSelection();
    const text = sel?.toString().replace(/\s+/g, " ").trim() ?? "";
    const box = scroller.current!.getBoundingClientRect();
    const place = (left: number, width: number, top: number, half = 300) => ({
      x: Math.max(half, Math.min(left - box.left + width / 2, box.width - half)),
      y: top - box.top + scroller.current!.scrollTop - 44,
    });
    if (!sel || !text || !sel.rangeCount) {
      setSelection(null);
      // A click on a highlight opens it.
      const hit = [...(scroller.current?.querySelectorAll<HTMLElement>(".pdf-hl") ?? [])].find((el) => {
        const r = el.getBoundingClientRect();
        return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      });
      if (hit?.dataset.id) {
        const r = hit.getBoundingClientRect();
        const at = place(r.left, r.width, r.bottom, 160);
        setActive({ id: hit.dataset.id, x: at.x, y: at.y + 44 + 8 });
      } else setActive(null);
      return;
    }
    setActive(null);
    const anchor = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
    const pageEl = anchor?.closest<HTMLElement>(".pdf-page");
    if (!pageEl) return setSelection(null);
    const range = sel.getRangeAt(0);
    const pr = pageEl.getBoundingClientRect();
    // The selected parts of the page's words. (Measuring the whole range can
    // take in the page picture too: Safari's engine starts a double-click
    // selection before it.)
    const rects: DOMRect[] = [];
    const layer = pageEl.querySelector(".textLayer");
    if (layer) {
      const walk = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        if (!range.intersectsNode(n) || !n.textContent?.trim()) continue;
        const part = document.createRange();
        part.selectNodeContents(n);
        if (n === range.startContainer) part.setStart(n, range.startOffset);
        if (n === range.endContainer) part.setEnd(n, range.endOffset);
        rects.push(...part.getClientRects());
      }
    }
    const boxes = rects
      .filter((c) => c.width > 0 && c.bottom > pr.top && c.top < pr.bottom && c.right > pr.left && c.left < pr.right)
      .map((c) => ({
        left: Math.max(0, c.left - pr.left),
        top: Math.max(0, c.top - pr.top),
        right: Math.min(pr.width, c.right - pr.left),
        bottom: Math.min(pr.height, c.bottom - pr.top),
      }));
    const r = boxes.length
      ? {
          left: Math.min(...boxes.map((b) => b.left)) + pr.left,
          right: Math.max(...boxes.map((b) => b.right)) + pr.left,
          top: Math.min(...boxes.map((b) => b.top)) + pr.top,
        }
      : (() => {
          const b = range.getBoundingClientRect();
          return { left: b.left, right: b.right, top: b.top };
        })();
    setSelection({ text, page: Number(pageEl.dataset.page), ...place(r.left, r.right - r.left, r.top), boxes });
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
        d.toast("This page has no selectable text. Use Read the text above the pages to read scanned pages first.", true);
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
        <button
          className={`small${panelOpen ? " is-on" : ""}`}
          title="Your highlights and notes in this PDF"
          onClick={() => setPanelOpen((o) => !o)}
        >
          Highlights{highlights.length ? ` (${highlights.length})` : ""}
        </button>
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
      <div className="pdf-body">
      <div className="pdf-scroller" ref={scroller} onScroll={onScroll} onMouseUp={onMouseUp}>
        {doc &&
          Array.from({ length: doc.numPages }, (_, i) => (
            <PdfPage
              key={`${i}-${scale}`}
              doc={doc}
              number={i + 1}
              scale={scale}
              root={scroller}
              highlights={highlights}
              activeId={active?.id ?? null}
              onHighlights={gotHighlights}
            />
          ))}
        {selection && (
          <div className="selection-action" style={{ left: selection.x, top: selection.y }} onMouseDown={(e) => e.preventDefault()}>
            <span className="hl-swatches" role="group" aria-label="Highlight">
              {COLOR_NAMES.map((c) => (
                <button
                  key={c}
                  className={`hl-swatch${c === lastColor ? " is-last" : ""}`}
                  style={{ background: cssColor(COLORS[c]) }}
                  title={`Highlight ${c}`}
                  aria-label={`Highlight ${c}`}
                  onClick={() => highlight(c)}
                />
              ))}
            </span>
            <button onClick={() => highlight(lastColor, true)} title="Highlight it and write a note">
              Note
            </button>
            <span className="selection-sep" />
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
        {active &&
          (() => {
            const h = highlights.find((x) => x.id === active.id);
            return h ? (
              <HighlightPopover
                key={h.id}
                h={h}
                x={active.x}
                y={active.y}
                onChange={(change) => changeHighlight(h, change)}
                onDelete={() => deleteHighlight(h)}
                onCard={() => cardFromHighlight(h)}
                onClose={() => setActive(null)}
              />
            ) : null;
          })()}
      </div>
      {panelOpen && (
        <HighlightsPanel
          highlights={highlights}
          loading={!!doc && loadedPages.current.size < doc.numPages}
          onShow={showHighlight}
          onCopy={copyToNote}
          onClose={() => setPanelOpen(false)}
        />
      )}
      </div>
    </div>
  );
}

/** Top-to-bottom order on a page (PDF y grows upwards). */
const byPlace = (a: Highlight, b: Highlight) => a.page - b.page || b.quads[1] - a.quads[1] || a.quads[0] - b.quads[0];

/** The highlights as a note, grouped by page, linking back to each page. */
export function highlightsNote(file: string, highlights: Highlight[]) {
  const lines = [`# ${file.replace(/\.pdf$/i, "")} highlights`, "", `From [[${file}]].`, ""];
  let page = 0;
  for (const h of [...highlights].sort(byPlace)) {
    if (h.page !== page) {
      page = h.page;
      lines.push(`## [[${file}#page=${page}|Page ${page}]]`, "");
    }
    if (h.text) lines.push(...h.text.split("\n").map((l) => `> ${l}`), "");
    if (h.note) lines.push(h.note, "");
  }
  return lines.join("\n");
}

function HighlightPopover({
  h,
  x,
  y,
  onChange,
  onDelete,
  onCard,
  onClose,
}: {
  h: Highlight;
  x: number;
  y: number;
  onChange: (change: { note?: string; color?: ColorName }) => void;
  onDelete: () => void;
  onCard: () => void;
  onClose: () => void;
}) {
  const [note, setNote] = useState(h.note);
  const saved = useRef(h.note);
  const current = nearestColor(h.rgb);
  // Keep the note when the popover closes, however it closes.
  const latest = useRef(note);
  latest.current = note;
  useEffect(
    () => () => {
      if (latest.current.trim() !== saved.current.trim()) onChange({ note: latest.current });
    },
    [],
  );
  const commit = () => {
    if (note.trim() !== saved.current.trim()) {
      saved.current = note;
      onChange({ note });
    }
  };
  if (!h.editable) {
    return (
      <div className="hl-popover" style={{ left: x, top: y }}>
        <p className="muted small">{h.id.startsWith("new-") ? "Saving…" : "This highlight can't be changed here."}</p>
      </div>
    );
  }
  return (
    <div className="hl-popover" style={{ left: x, top: y }} onMouseDown={(e) => e.stopPropagation()}>
      <div className="hl-popover-row">
        <span className="hl-swatches">
          {COLOR_NAMES.map((c) => (
            <button
              key={c}
              className={`hl-swatch${c === current ? " is-current" : ""}`}
              style={{ background: cssColor(COLORS[c]) }}
              title={c[0].toUpperCase() + c.slice(1)}
              aria-label={c}
              onClick={() => c !== current && onChange({ color: c })}
            />
          ))}
        </span>
        <button className="icon-button" title="Close" aria-label="Close" onClick={onClose}>
          ×
        </button>
      </div>
      <textarea
        autoFocus={!h.note}
        rows={3}
        placeholder="Add a note…"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            commit();
            onClose();
          } else if (e.key === "Escape") onClose();
        }}
      />
      <div className="hl-popover-row">
        <button className="small" onClick={onCard}>
          Make flashcard
        </button>
        <button
          className="small danger-text"
          onClick={() => {
            saved.current = latest.current;
            onDelete();
          }}
        >
          Remove
        </button>
      </div>
    </div>
  );
}

function HighlightsPanel({
  highlights,
  loading,
  onShow,
  onCopy,
  onClose,
}: {
  highlights: Highlight[];
  loading: boolean;
  onShow: (h: Highlight) => void;
  onCopy: () => void;
  onClose: () => void;
}) {
  const sorted = [...highlights].sort(byPlace);
  return (
    <aside className="pdf-highlights-panel" aria-label="Highlights">
      <div className="pdf-highlights-head">
        <h3>Highlights</h3>
        <button className="icon-button" title="Close" aria-label="Close" onClick={onClose}>
          ×
        </button>
      </div>
      {sorted.length ? (
        <>
          <button className="small" onClick={onCopy} title="Make a note with every highlight, linking back to its page">
            Copy to a note
          </button>
          <ul>
            {sorted.map((h) => (
              <li key={h.id}>
                <button className="hl-item" style={{ borderLeftColor: cssColor(h.rgb) }} onClick={() => onShow(h)}>
                  <span className="muted small">Page {h.page}</span>
                  {h.text && <span className="hl-item-text">{h.text}</span>}
                  {h.note && <span className="hl-item-note">{h.note}</span>}
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="muted small">{loading ? "Looking for highlights…" : "Select some text and pick a colour to highlight it. Highlights you make in other PDF apps show here too."}</p>
      )}
      {loading && sorted.length > 0 && <p className="muted small">Still looking through the pages…</p>}
    </aside>
  );
}

function PdfPage({
  doc,
  number,
  scale,
  root,
  highlights,
  activeId,
  onHighlights,
}: {
  doc: PDFDocumentProxy;
  number: number;
  scale: number;
  root: React.RefObject<HTMLDivElement | null>;
  highlights: Highlight[];
  activeId: string | null;
  onHighlights: (page: number, found: Highlight[]) => void;
}) {
  const outer = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [viewport, setViewport] = useState<PageViewport | null>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    let cancelled = false;
    doc.getPage(number).then((p) => {
      if (cancelled) return;
      const vp = p.getViewport({ scale });
      setViewport(vp);
      setSize({ w: vp.width, h: vp.height });
    });
    return () => {
      cancelled = true;
    };
  }, [doc, number, scale]);

  useEffect(() => {
    const el = outer.current;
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
    let unmanage: (() => void) | null = null;
    (async () => {
      page = await doc.getPage(number);
      if (cancelled) return;
      // The reader draws highlights itself, so leave them off the page.
      for (const id of await highlightIds(page).catch(() => [])) doc.annotationStorage.setValue(id, { noView: true });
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
        annotationMode: pdfjs.AnnotationMode.ENABLE_STORAGE,
      });
      try {
        await renderTask.promise;
      } catch {
        return;
      }
      if (cancelled) return;
      textLayer = new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: textDiv, viewport });
      await textLayer.render().catch(() => {});
      if (cancelled) return;
      unmanage = manageSelection(textDiv);
      onHighlights(number, await pageHighlights(page).catch(() => []));
    })();
    return () => {
      cancelled = true;
      unmanage?.();
      renderTask?.cancel();
      textLayer?.cancel();
      page?.cleanup();
    };
  }, [visible, size, doc, number, scale, onHighlights]);

  const mine = viewport ? highlights.filter((h) => h.page === number) : [];
  return (
    <div
      ref={outer}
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
    >
      <div ref={ref} className="pdf-layers" />
      {mine.length > 0 && (
        <div className="pdf-hl-layer">
          {mine.map((h) => (
            <HighlightBoxes key={h.id} h={h} viewport={viewport!} active={h.id === activeId} />
          ))}
        </div>
      )}
    </div>
  );
}

function HighlightBoxes({ h, viewport, active }: { h: Highlight; viewport: PageViewport; active: boolean }) {
  const boxes: { left: number; top: number; width: number; height: number }[] = [];
  for (let i = 0; i + 8 <= h.quads.length; i += 8) {
    const q = h.quads.slice(i, i + 8);
    const xs = q.filter((_, j) => j % 2 === 0);
    const ys = q.filter((_, j) => j % 2 === 1);
    const [x1, y1] = viewport.convertToViewportPoint(Math.min(...xs), Math.min(...ys));
    const [x2, y2] = viewport.convertToViewportPoint(Math.max(...xs), Math.max(...ys));
    boxes.push({ left: Math.min(x1, x2), top: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) });
  }
  const color = cssColor(h.rgb);
  return (
    <>
      {boxes.map((b, i) => (
        <div
          key={i}
          className={`pdf-hl${active ? " is-active" : ""}`}
          data-id={h.id}
          title={h.note || undefined}
          style={{ left: b.left, top: b.top, width: b.width, height: b.height, background: color }}
        />
      ))}
      {h.note && boxes[0] && (
        <div className="pdf-hl-note" style={{ left: boxes[0].left + boxes[0].width, top: boxes[0].top, background: color }} />
      )}
    </>
  );
}
