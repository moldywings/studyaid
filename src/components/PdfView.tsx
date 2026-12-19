// The built-in PDF reader. Pages render as you scroll, text can be selected,
// and a selection can be highlighted (with a note), turned into a flashcard
// that links back to its page, explained, or turned into AI-written cards.
//
// Highlights are saved inside the PDF as ordinary highlight annotations. The
// reader draws them itself (PDF.js is told to leave them off the page), so a
// new or changed highlight shows at once without re-rendering the page.
//
// Links inside the PDF work as they do in other readers: a contents entry or
// a cross-reference jumps to its page, a web link opens in the browser. The
// PDF's own contents (its outline) show in a side panel.

import { useCallback, useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import type { PageViewport } from "pdfjs-dist";
import "../pdf-text-layer.css";
import { ai, api } from "../lib/api";
import { isTiny, money } from "./Ai";
import { openPdf, pdfjs } from "../lib/pdf";
import { MIN_PAGE_TEXT } from "../lib/searchable";
import { manageSelection } from "../lib/textSelection";
import {
  addHighlight,
  boxesToQuads,
  changeAnnotations,
  findQuote,
  notePlace,
  NOTE_COLOR,
  type NewAnnotation,
  type TextItem,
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
import { openExternal } from "../lib/external";
import { LinkPagesModal } from "./LinkPages";

import { tr, plural } from "../i18n";
/** An entry in the PDF's own contents. */
interface OutlineItem {
  title: string;
  dest: unknown;
  url?: string | null;
  items: OutlineItem[];
}

/** What a link on a page points to, as PDF.js reports it. */
interface PdfLink {
  url?: string;
  unsafeUrl?: string;
  dest?: unknown;
  action?: string;
}

/** Web and mail links only: a PDF can hold other kinds that aren't safe to follow. */
function safeUrl(url: string | undefined) {
  return url && /^(https?:|mailto:)/i.test(url.trim()) ? url.trim() : null;
}

const ZOOMS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

interface Selection {
  text: string;
  page: number;
  x: number;
  y: number;
  /** The selected lines on that page, in screen pixels from its top left. */
  boxes: Box[];
}

/** The highlight whose note and color are being looked at. */
interface Active {
  id: string;
  x: number;
  y: number;
}

/** Each open tab's zoom, kept while it isn't showing. */
const zoomByTab = new Map<string, number | "fit">();

export default function PdfView({
  path,
  actions,
  initialPage,
  fresh,
  tabKey,
}: {
  path: string;
  actions: WorkspaceActions;
  initialPage?: number;
  /** Keeps the zoom while you're in other tabs, so the reader comes back
   *  the same size (and scrolled to the same place). */
  tabKey?: string;
  /** Just imported: offer to annotate it. */
  fresh?: boolean;
}) {
  const d = useDialogs();
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [baseWidth, setBaseWidth] = useState(612);
  const [zoom, setZoomState] = useState<number | "fit">(() => (tabKey && zoomByTab.get(tabKey)) || "fit");
  const setZoom = (z: number | "fit") => {
    if (tabKey) zoomByTab.set(tabKey, z);
    setZoomState(z);
  };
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
  const [annotating, setAnnotating] = useState(false);
  const [freshHidden, setFreshHidden] = useState(!fresh);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [contentsOpen, setContentsOpen] = useState(false);
  /** The page numbers printed in the book, when the PDF has them. */
  const [labels, setLabels] = useState<string[] | null>(null);
  /** What's typed in the page box, while it's being typed. */
  const [pageDraft, setPageDraft] = useState<string | null>(null);
  const pageBox = useRef<HTMLInputElement>(null);
  const [linking, setLinking] = useState(false);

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
        loaded.getOutline().then(
          (o) => !cancelled && setOutline((o ?? []) as unknown as OutlineItem[]),
          () => {},
        );
        loaded.getPageLabels().then(
          (l) => !cancelled && setLabels(l && l.some((x, i) => x !== String(i + 1)) ? l : null),
          () => {},
        );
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

  /** Scrolls to a page (from 1), and to `top` on it (in PDF units) if given. */
  const goTo = useCallback(
    async (n: number, top?: number | null) => {
      const el = scroller.current;
      if (!el || !doc) return;
      const p = Math.max(1, Math.min(doc.numPages, Math.round(n)));
      const pageEl = el.querySelector<HTMLElement>(`[data-page="${p}"]`);
      if (!pageEl) return;
      let offset = 0;
      if (top != null) {
        const pg = await doc.getPage(p);
        offset = Math.max(0, pg.getViewport({ scale }).convertToViewportPoint(0, top)[1] - 16);
      }
      pageEl.scrollIntoView({ block: "start" });
      if (offset) el.scrollTop += offset;
      setPage(p);
    },
    [doc, scale],
  );

  /** Follows a destination inside the PDF (a named one or an explicit one). */
  const goToDest = useCallback(
    async (dest: unknown) => {
      if (!doc) return;
      try {
        const explicit = typeof dest === "string" ? await doc.getDestination(dest) : dest;
        if (!Array.isArray(explicit)) return;
        const ref = explicit[0];
        const index =
          typeof ref === "number" ? ref : ref && typeof ref === "object" ? await doc.getPageIndex(ref as Parameters<PDFDocumentProxy["getPageIndex"]>[0]) : null;
        if (index == null) return;
        const kind = (explicit[1] as { name?: string } | undefined)?.name;
        const top = kind === "XYZ" ? explicit[3] : kind === "FitH" || kind === "FitBH" ? explicit[2] : kind === "FitR" ? explicit[5] : null;
        await goTo(index + 1, typeof top === "number" ? top : null);
      } catch {
        // A broken link in the PDF goes nowhere, as in other readers.
      }
    },
    [doc, goTo],
  );

  const followLink = useCallback(
    (a: PdfLink) => {
      const url = safeUrl(a.url) ?? safeUrl(a.unsafeUrl);
      if (url) void openExternal(url);
      else if (a.dest) void goToDest(a.dest);
      else if (a.action === "NextPage") void goTo(page + 1);
      else if (a.action === "PrevPage") void goTo(page - 1);
      else if (a.action === "FirstPage") void goTo(1);
      else if (a.action === "LastPage" && doc) void goTo(doc.numPages);
    },
    [goToDest, goTo, page, doc],
  );

  const jumpToDraft = () => {
    const typed = pageDraft?.trim();
    setPageDraft(null);
    if (!typed || !doc) return;
    const n = Number(typed);
    if (Number.isFinite(n) && n >= 1) void goTo(n);
  };

  const onKeys = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "g") {
      e.preventDefault();
      pageBox.current?.focus();
      pageBox.current?.select();
      return;
    }
    if (target.closest("input, textarea, select, [contenteditable=true]") || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      if (window.getSelection()?.toString()) return;
      e.preventDefault();
      void goTo(page + (e.key === "ArrowRight" ? 1 : -1));
    }
  };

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
        d.toast(tr("Highlights are saved in the PDF itself. A copy of it as it was is in the trash."));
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
    setHighlights((hs) => [...hs, { id: temp, kind: "highlight", ai: false, page: sel.page, quads, rgb, note: "", text: sel.text, editable: false }]);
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
    setHighlights((hs) => hs.map((x) => (x.id === h.id ? { ...x, ai: false, note: change.note ?? x.note, rgb: rgb ?? x.rgb } : x)));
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

  const questionFromHighlight = (h: Highlight) => {
    const topic = topicOrWarn();
    if (!topic) return;
    setActive(null);
    actions.editQuestion({
      topic,
      fields: { kind: "short-answer", prompt: h.note, answer: h.text },
      source: `[[${baseName(path)}#page=${h.page}]]`,
    });
  };

  /** Adds what the AI marked (already placed on the pages), replacing the
   *  AI's earlier marks on those pages when asked. */
  const addAnnotations = async (made: NewAnnotation[], texts: string[], replacePages: number[]) => {
    const gone = highlights.filter((h) => h.ai && h.editable && replacePages.includes(h.page));
    let ids: string[] = [];
    await savePdf(async (bytes) => {
      const r = await changeAnnotations(
        bytes,
        made,
        gone.map((h) => ({ pageIndex: h.page - 1, id: h.id })),
      );
      ids = r.ids;
      return r.bytes;
    });
    const goneIds = new Set(gone.map((h) => h.id));
    setHighlights((hs) => [
      ...hs.filter((h) => !goneIds.has(h.id)),
      ...made.map((a, i) => ({
        id: ids[i],
        kind: a.kind,
        ai: true,
        page: a.pageIndex + 1,
        quads: a.quads,
        rgb: [a.rgb[0], a.rgb[1], a.rgb[2]] as [number, number, number],
        note: a.note,
        text: texts[i],
        editable: true,
      })),
    ]);
  };

  const removeAi = async () => {
    const gone = highlights.filter((h) => h.ai && h.editable);
    if (!gone.length) return;
    if (!(await d.confirm(tr("Remove the AI's annotations?"), tr("This takes out the {length} highlights and summaries the AI added and you haven't changed. Yours stay.", { length: gone.length }), { confirm: tr("Remove"), danger: true })))
      return;
    const ids = new Set(gone.map((h) => h.id));
    setHighlights((hs) => hs.filter((h) => !ids.has(h.id)));
    savePdf(async (bytes) => (await changeAnnotations(bytes, [], gone.map((h) => ({ pageIndex: h.page - 1, id: h.id })))).bytes).catch((e) => {
      setHighlights((hs) => [...hs, ...gone]);
      failed(e);
    });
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
    if (exists && !(await d.confirm(tr("Replace {name}?", { name }), tr("There's already a note called {name}. Replace it with the highlights as they are now?", { name }), { confirm: tr("Replace") })))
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
      d.toast(tr("Move this PDF into a subject or topic to make cards from it."), true);
      return;
    }
    actions.editCard({ topic, back: selection.text, source: `[[${baseName(path)}#page=${selection.page}]]` });
    window.getSelection()?.removeAllRanges();
    setSelection(null);
  };

  const topicOrWarn = () => {
    const topic = parentOf(path);
    if (!topic) d.toast(tr("Move this PDF into a subject or topic to make cards from it."), true);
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
      label: tr("{v0}, page {page}", { v0: baseName(path), page: selection.page }),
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
        d.toast(tr("This page has no selectable text. Use Read the text above the pages to read scanned pages first."), true);
        return;
      }
      (what === "cards" ? actions.generateCards : actions.generateQuestions)({
        topic,
        material: text,
        source: `[[${baseName(path)}#page=${page}]]`,
        label: tr("{v0}, page {page}", { v0: baseName(path), page }),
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
        <h2>{tr("Couldn't open this PDF")}</h2>
        <p className="muted">{error}</p>
      </div>
    );
  }

  return (
    <div className="pdf-view" onKeyDown={onKeys}>
      <div className="pdf-toolbar">
        {outline.length > 0 && (
          <button
            className={`small${contentsOpen ? " is-on" : ""}`}
            title={tr("The PDF's contents. Pick an entry to go to it.")}
            onClick={() => setContentsOpen((o) => !o)}
          >
            {tr("☰ Contents")}</button>
        )}
        <span className="pdf-title" title={path}>
          {baseName(path)}
        </span>
        {doc ? (
          <span className="pdf-nav">
            <button className="icon-button" title={tr("Previous page (←)")} aria-label={tr("Previous page")} disabled={page <= 1} onClick={() => void goTo(page - 1)}>
              ‹
            </button>
            <input
              ref={pageBox}
              className="pdf-page-input"
              aria-label={tr("Page")}
              title={tr("Type a page and press Enter (Ctrl+G)")}
              inputMode="numeric"
              value={pageDraft ?? String(page)}
              onFocus={(e) => e.target.select()}
              onChange={(e) => setPageDraft(e.target.value.replace(/[^0-9]/g, ""))}
              onBlur={jumpToDraft}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  jumpToDraft();
                  scroller.current?.focus();
                } else if (e.key === "Escape") {
                  setPageDraft(null);
                  scroller.current?.focus();
                }
              }}
            />
            <span className="muted small">{tr("of {numPages}", { numPages: doc.numPages })}</span>
            <button
              className="icon-button"
              title={tr("Next page (→)")}
              aria-label={tr("Next page")}
              disabled={page >= doc.numPages}
              onClick={() => void goTo(page + 1)}
            >
              ›
            </button>
            {labels?.[page - 1] && (
              <span className="muted small" title={tr("The page number printed in the book")}>
                {tr("(printed p. {v0})", { v0: labels[page - 1] })}</span>
            )}
          </span>
        ) : (
          <span className="muted small">{tr("Loading…")}</span>
        )}
        <span className="pdf-ai">
          <span className="muted small">{tr("This page:")}</span>
          <button
            className={`small ai-button${actions.ai.ready ? "" : " ai-off"}`}
            title={actions.ai.ready ? tr("Write flashcards from the page you're on") : actions.ai.problem ?? ""}
            disabled={!doc}
            onClick={() => fromPage("cards")}
          >
            {tr("✦ Cards")}</button>
          <button
            className={`small ai-button${actions.ai.ready ? "" : " ai-off"}`}
            title={actions.ai.ready ? tr("Write practice questions from the page you're on") : actions.ai.problem ?? ""}
            disabled={!doc}
            onClick={() => fromPage("questions")}
          >
            {tr("✦ Questions")}</button>
        </span>
        <button
          className={`small ai-button${actions.ai.ready ? "" : " ai-off"}`}
          title={actions.ai.ready ? tr("Have the AI highlight the key ideas and summarize each section") : actions.ai.problem ?? ""}
          disabled={!doc}
          onClick={() => setAnnotating(true)}
        >
          {tr("✦ Annotate")}</button>
        <button
          className="small"
          title={tr("Say which pages of this book a topic is on, so the tutor reads them first")}
          disabled={!doc}
          onClick={() => setLinking(true)}
        >
          {tr("📖 Link pages")}</button>
        <button
          className={`small${panelOpen ? " is-on" : ""}`}
          title={tr("Your highlights and notes in this PDF")}
          onClick={() => setPanelOpen((o) => !o)}
        >
          {tr("Highlights")}{highlights.length ? ` (${highlights.length})` : ""}
        </button>
        <div className="pdf-zoom">
          <button className="icon-button" title={tr("Zoom out")} onClick={() => step(-1)}>
            −
          </button>
          <button className="link small" title={tr("Fit to width")} onClick={() => setZoom("fit")}>
            {zoom === "fit" ? tr("Fit width") : `${Math.round(scale * 100)}%`}
          </button>
          <button className="icon-button" title={tr("Zoom in")} onClick={() => step(1)}>
            +
          </button>
        </div>
      </div>
      {!freshHidden && doc && scanned < doc.numPages && (
        <div className="pdf-scan-banner pdf-fresh-banner">
          <span>{tr("New PDF. Want the AI to highlight the key ideas and summarize each section, or will you mark it up yourself?")}</span>
          <button
            className={`small primary${actions.ai.ready ? "" : " ai-off"}`}
            title={actions.ai.problem ?? undefined}
            onClick={() => {
              setFreshHidden(true);
              setAnnotating(true);
            }}
          >
            {tr("✦ Annotate with AI")}</button>
          <button className="small" onClick={() => setFreshHidden(true)} title={tr("Select text to highlight it and add notes")}>
            {tr("I'll do it myself")}</button>
        </div>
      )}
      {annotating && doc && (
        <AnnotateModal
          doc={doc}
          title={baseName(path)}
          page={page}
          existingAi={highlights.filter((h) => h.ai)}
          actions={actions}
          onAdd={addAnnotations}
          onClose={() => setAnnotating(false)}
        />
      )}
      {scanned > 0 && !scanHidden && (
        <div className="pdf-scan-banner">
          <span>
            {scanned === doc?.numPages ? tr("This PDF is scanned") : tr("{scanned} page{v1} scanned", { scanned, v1: scanned === 1 ? " is" : "s are" })}{tr(", so the text can't be selected or searched.")}</span>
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
            {tr("Read the text")}</button>
          <button className="icon-button" title={tr("Hide")} aria-label={tr("Hide")} onClick={() => setScanHidden(true)}>
            ×
          </button>
        </div>
      )}
      {linking && (
        <LinkPagesModal pdf={path} from={page} to={page} actions={actions} onClose={() => setLinking(false)} />
      )}
      <div className="pdf-body">
      {contentsOpen && outline.length > 0 && (
        <aside className="pdf-outline" aria-label={tr("Contents")}>
          <div className="pdf-outline-head">
            <span>{tr("Contents")}</span>
            <button className="icon-button" aria-label={tr("Close the contents")} onClick={() => setContentsOpen(false)}>
              ×
            </button>
          </div>
          <OutlineList
            items={outline}
            onPick={(it) => {
              const url = safeUrl(it.url ?? undefined);
              if (url) void openExternal(url);
              else if (it.dest) void goToDest(it.dest);
            }}
          />
        </aside>
      )}
      <div className="pdf-scroller" ref={scroller} tabIndex={-1} onScroll={onScroll} onMouseUp={onMouseUp}>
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
              onLink={followLink}
            />
          ))}
        {selection && (
          <div className="selection-action" style={{ left: selection.x, top: selection.y }} onMouseDown={(e) => e.preventDefault()}>
            <span className="hl-swatches" role="group" aria-label={tr("Highlight")}>
              {COLOR_NAMES.map((c) => (
                <button
                  key={c}
                  className={`hl-swatch${c === lastColor ? " is-last" : ""}`}
                  style={{ background: cssColor(COLORS[c]) }}
                  title={tr("Highlight {c}", { c })}
                  aria-label={tr("Highlight {c}", { c })}
                  onClick={() => highlight(c)}
                />
              ))}
            </span>
            <button onClick={() => highlight(lastColor, true)} title={tr("Highlight it and write a note")}>
              {tr("Note")}</button>
            <span className="selection-sep" />
            <button className="primary" onClick={makeCard}>
              {tr("Make flashcard")}</button>
            <button className={actions.ai.ready ? "" : "ai-off"} onClick={explainSelection} title={actions.ai.problem ?? tr("Explain with AI")}>
              {tr("✦ Explain")}</button>
            <button className={actions.ai.ready ? "" : "ai-off"} onClick={() => fromSelection("cards")} title={actions.ai.problem ?? tr("Write cards with AI")}>
              {tr("✦ Cards")}</button>
            <button
              className={actions.ai.ready ? "" : "ai-off"}
              onClick={() => fromSelection("questions")}
              title={actions.ai.problem ?? tr("Write practice questions with AI")}
            >
              {tr("✦ Questions")}</button>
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
                onQuestion={() => questionFromHighlight(h)}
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
          onRemoveAi={removeAi}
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
    if (h.kind === "note") {
      if (h.note) lines.push("> [!summary]", ...h.note.split("\n").map((l) => `> ${l}`), "");
      continue;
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
  onQuestion,
  onClose,
}: {
  h: Highlight;
  x: number;
  y: number;
  onChange: (change: { note?: string; color?: ColorName }) => void;
  onDelete: () => void;
  onCard: () => void;
  onQuestion: () => void;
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
        <p className="muted small">{h.id.startsWith("new-") ? tr("Saving…") : tr("This highlight can't be changed here.")}</p>
      </div>
    );
  }
  return (
    <div className="hl-popover" style={{ left: x, top: y }} onMouseDown={(e) => e.stopPropagation()}>
      <div className="hl-popover-row">
        {h.kind === "note" ? (
          <span className="small muted">{h.ai ? tr("✦ Summary by the AI") : tr("Note")}</span>
        ) : (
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
          {h.ai && <span className="small muted">{tr("✦ AI")}</span>}
        </span>
        )}
        <button className="icon-button" title={tr("Close")} aria-label={tr("Close")} onClick={onClose}>
          ×
        </button>
      </div>
      <textarea
        autoFocus={!h.note}
        rows={h.kind === "note" ? 5 : 3}
        placeholder={h.kind === "note" ? tr("Write a note…") : tr("Add a note…")}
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
        {h.kind === "highlight" ? (
          <span className="hl-popover-actions">
            <button className="small" onClick={onCard}>
              {tr("Make flashcard")}</button>
            <button className="small" onClick={onQuestion}>
              {tr("Make question")}</button>
          </span>
        ) : (
          <span />
        )}
        <button
          className="small danger-text"
          onClick={() => {
            saved.current = latest.current;
            onDelete();
          }}
        >
          {tr("Remove")}</button>
      </div>
    </div>
  );
}

function HighlightsPanel({
  highlights,
  loading,
  onShow,
  onCopy,
  onRemoveAi,
  onClose,
}: {
  highlights: Highlight[];
  loading: boolean;
  onShow: (h: Highlight) => void;
  onCopy: () => void;
  onRemoveAi: () => void;
  onClose: () => void;
}) {
  const sorted = [...highlights].sort(byPlace);
  const fromAi = highlights.filter((h) => h.ai).length;
  return (
    <aside className="pdf-highlights-panel" aria-label={tr("Highlights")}>
      <div className="pdf-highlights-head">
        <h3>{tr("Highlights")}</h3>
        <button className="icon-button" title={tr("Close")} aria-label={tr("Close")} onClick={onClose}>
          ×
        </button>
      </div>
      {sorted.length ? (
        <>
          <span className="pdf-highlights-buttons">
            <button className="small" onClick={onCopy} title={tr("Make a note with every highlight, linking back to its page")}>
              {tr("Copy to a note")}</button>
            {fromAi > 0 && (
              <button className="small" onClick={onRemoveAi} title={tr("Take out the highlights and summaries the AI added")}>
                {tr("Remove AI ones ({fromAi})", { fromAi })}</button>
            )}
          </span>
          <ul>
            {sorted.map((h) => (
              <li key={h.id}>
                <button className={`hl-item${h.kind === "note" ? " is-note" : ""}`} style={{ borderLeftColor: cssColor(h.rgb) }} onClick={() => onShow(h)}>
                  <span className="muted small">
                    {tr("Page {page}", { page: h.page })}
                    {h.kind === "note" ? tr(" · Summary") : ""}
                    {h.ai ? tr(" · ✦ AI") : ""}
                  </span>
                  {h.text && <span className="hl-item-text">{h.text}</span>}
                  {h.note && <span className={h.kind === "note" ? "hl-item-text" : "hl-item-note"}>{h.note}</span>}
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="muted small">{loading ? tr("Looking for highlights…") : tr("Select some text and pick a color to highlight it. Highlights you make in other PDF apps show here too.")}</p>
      )}
      {loading && sorted.length > 0 && <p className="muted small">{tr("Still looking through the pages…")}</p>}
    </aside>
  );
}

function OutlineList({ items, onPick, depth = 0 }: { items: OutlineItem[]; onPick: (it: OutlineItem) => void; depth?: number }) {
  return (
    <ul className="pdf-outline-list">
      {items.map((it, i) => (
        <OutlineEntry key={i} item={it} onPick={onPick} depth={depth} />
      ))}
    </ul>
  );
}

function OutlineEntry({ item, onPick, depth }: { item: OutlineItem; onPick: (it: OutlineItem) => void; depth: number }) {
  const [open, setOpen] = useState(depth === 0 && item.items.length <= 30);
  const kids = item.items?.length > 0;
  return (
    <li>
      <div className="pdf-outline-row">
        {kids ? (
          <button className="pdf-outline-toggle" aria-label={open ? tr("Collapse") : tr("Expand")} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            {open ? "▾" : "▸"}
          </button>
        ) : (
          <span className="pdf-outline-toggle" />
        )}
        <button className="pdf-outline-item" title={item.title} onClick={() => onPick(item)}>
          {item.title}
        </button>
      </div>
      {kids && open && <OutlineList items={item.items} onPick={onPick} depth={depth + 1} />}
    </li>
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
  onLink,
}: {
  doc: PDFDocumentProxy;
  number: number;
  scale: number;
  root: React.RefObject<HTMLDivElement | null>;
  highlights: Highlight[];
  activeId: string | null;
  onHighlights: (page: number, found: Highlight[]) => void;
  onLink: (a: PdfLink) => void;
}) {
  const linkRef = useRef(onLink);
  linkRef.current = onLink;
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
      // Links: contents entries, cross-references and web links.
      const annots = await page.getAnnotations({ intent: "display" }).catch(() => []);
      if (cancelled) return;
      const links = annots.filter((a) => a.subtype === "Link" && (a.url || a.unsafeUrl || a.dest || a.action));
      if (links.length) {
        const layer = document.createElement("div");
        layer.className = "pdf-link-layer";
        for (const a of links) {
          const [x1, y1] = viewport.convertToViewportPoint(a.rect[0], a.rect[1]);
          const [x2, y2] = viewport.convertToViewportPoint(a.rect[2], a.rect[3]);
          const el = document.createElement("a");
          el.className = "pdf-link";
          el.href = "#";
          const url = safeUrl(a.url) ?? safeUrl(a.unsafeUrl);
          el.title = url ?? tr("Go to the linked page");
          Object.assign(el.style, {
            left: `${Math.min(x1, x2)}px`,
            top: `${Math.min(y1, y2)}px`,
            width: `${Math.abs(x2 - x1)}px`,
            height: `${Math.abs(y2 - y1)}px`,
          });
          el.addEventListener("click", (e) => {
            e.preventDefault();
            linkRef.current({ url: a.url, unsafeUrl: a.unsafeUrl, dest: a.dest, action: a.action });
          });
          layer.append(el);
        }
        container.append(layer);
      }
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
  if (h.kind === "note") {
    const b = boxes[0];
    return b ? (
      <div
        className={`pdf-hl pdf-hl-icon${active ? " is-active" : ""}`}
        data-id={h.id}
        title={h.note}
        style={{ left: b.left, top: b.top, width: Math.max(18, b.width), height: Math.max(18, b.height), background: color }}
      >
        ≡
      </div>
    ) : null;
  }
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

/** Characters of page text per AI request (as in the core's annotate module). */
const BATCH_CHARS = 20_000;
const KIND_COLOR = { key: COLORS.yellow, definition: COLORS.green, example: COLORS.blue } as const;

interface PageInfo {
  text: string;
  items: TextItem[];
  box: number[];
}

/** Has the AI highlight key ideas and summarize sections, for all pages or some. */
function AnnotateModal({
  doc,
  title,
  page,
  existingAi,
  actions,
  onAdd,
  onClose,
}: {
  doc: PDFDocumentProxy;
  title: string;
  page: number;
  existingAi: Highlight[];
  actions: WorkspaceActions;
  onAdd: (made: NewAnnotation[], texts: string[], replacePages: number[]) => Promise<void>;
  onClose: () => void;
}) {
  const d = useDialogs();
  const n = doc.numPages;
  const [doHighlights, setDoHighlights] = useState(true);
  const [doSummaries, setDoSummaries] = useState(true);
  const [range, setRange] = useState<"all" | "page" | "some">(n > 1 ? "all" : "page");
  const [from, setFrom] = useState(1);
  const [to, setTo] = useState(n);
  const [replace, setReplace] = useState(true);
  const info = useRef(new Map<number, PageInfo>());
  const [plan, setPlan] = useState<{ batches: { page: number; text: string }[][]; skipped: number; cost: number; remaining: number | null } | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const stop = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    // Check the AI setup is current (it may have changed in Settings).
    actions.aiSpent();
    return () => {
      alive.current = false;
    };
  }, []);

  const lo = range === "all" ? 1 : range === "page" ? page : Math.max(1, Math.min(from, to));
  const hi = range === "all" ? n : range === "page" ? page : Math.min(n, Math.max(from, to));
  const nothing = !doHighlights && !doSummaries;
  const existing = existingAi.filter((h) => h.page >= lo && h.page <= hi).length;

  // Read the pages' text and work out the cost whenever the choice changes.
  useEffect(() => {
    let cancelled = false;
    setPlan(null);
    setPlanError(null);
    if (nothing || !actions.ai.ready) return;
    const t = setTimeout(async () => {
      try {
        const pages: { page: number; text: string }[] = [];
        let skipped = 0;
        for (let i = lo; i <= hi && !cancelled; i++) {
          let got = info.current.get(i);
          if (!got) {
            const pg = await doc.getPage(i);
            const content = await pg.getTextContent();
            const items = content.items.filter((it): it is TextItem & typeof it => "str" in it);
            const text = items
              .map((it) => it.str + ("hasEOL" in it && it.hasEOL ? "\n" : ""))
              .join("")
              .replace(/[ \t]+/g, " ")
              .trim();
            got = { text, items, box: [...pg.view] };
            info.current.set(i, got);
          }
          if (got.text.replace(/\s/g, "").length < MIN_PAGE_TEXT) skipped++;
          else pages.push({ page: i, text: got.text });
        }
        const batches: { page: number; text: string }[][] = [];
        let size = 0;
        for (const p of pages) {
          if (!batches.length || size + p.text.length > BATCH_CHARS) {
            batches.push([]);
            size = 0;
          }
          batches[batches.length - 1].push(p);
          size += p.text.length;
        }
        let cost = 0;
        let remaining: number | null = null;
        for (const b of batches) {
          if (cancelled) return;
          const est = await ai.estimateAnnotate(title, b, doHighlights, doSummaries);
          cost += est.maxCostUsd;
          remaining = est.remainingUsd;
        }
        if (!cancelled) setPlan({ batches, skipped, cost, remaining });
      } catch (e) {
        if (!cancelled) setPlanError(e instanceof Error ? e.message : String(e));
      }
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [lo, hi, doHighlights, doSummaries, nothing, doc, title, actions.ai.ready]);

  const overLimit = !!plan && plan.remaining !== null && plan.cost > plan.remaining;
  const pageCount = plan?.batches.reduce((k, b) => k + b.length, 0) ?? 0;

  const run = async () => {
    if (!plan) return;
    stop.current = false;
    setError(null);
    setProgress({ done: 0, total: plan.batches.length });
    let highlights = 0;
    let summaries = 0;
    let missed = 0;
    try {
      for (let i = 0; i < plan.batches.length; i++) {
        if (stop.current) break;
        const batch = plan.batches[i];
        const res = await ai.annotate(title, batch, doHighlights, doSummaries);
        actions.aiSpent();
        const made: NewAnnotation[] = [];
        const texts: string[] = [];
        for (const h of res.highlights) {
          const pageInfo = info.current.get(h.page);
          const quads = pageInfo ? findQuote(pageInfo.items, h.quote) : null;
          if (!quads) {
            missed++;
            continue;
          }
          made.push({ pageIndex: h.page - 1, kind: "highlight", quads, rgb: KIND_COLOR[h.kind] ?? COLORS.yellow, note: h.note, ai: true });
          texts.push(h.quote);
          highlights++;
        }
        for (const sm of res.summaries) {
          const pageInfo = info.current.get(sm.page);
          if (!pageInfo) continue;
          const [x1, y1, x2, y2] = notePlace(pageInfo.items, sm.heading, pageInfo.box);
          made.push({ pageIndex: sm.page - 1, kind: "note", quads: [x1, y2, x2, y2, x1, y1, x2, y1], rgb: NOTE_COLOR, note: sm.summary, ai: true });
          texts.push("");
          summaries++;
        }
        await onAdd(made, texts, replace ? batch.map((p) => p.page) : []);
        if (alive.current) setProgress({ done: i + 1, total: plan.batches.length });
      }
      const parts = [
        doHighlights ? plural(highlights, "{n} highlight", "{n} highlights") : "",
        doSummaries ? plural(summaries, "{n} summary", "{n} summaries") : "",
      ].filter(Boolean);
      d.toast(
        tr("Added {what}", { what: parts.join(tr(" and ")) }) + (stop.current ? tr(" before stopping") : "") + tr(".") +
          (missed ? (missed === 1 ? tr(" 1 passage wasn't found on the page and was left out.") : tr(" {n} passages weren't found on the page and were left out.", { n: missed })) : ""),
      );
      onClose();
    } catch (e) {
      if (!alive.current) return;
      setError(
        (e instanceof Error ? e.message : String(e)) +
          (highlights || summaries ? tr(" What was added before this is kept.") : ""),
      );
      setProgress(null);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !progress && onClose()}>
      <div className="modal annotate-modal" role="dialog" aria-label={tr("Annotate with AI")}>
        <div className="modal-header">
          <h2>{tr("✦ Annotate {title}", { title })}</h2>
        </div>
        {progress ? (
          <div className="scan-progress">
            <div className="scan-bar">
              <div style={{ width: `${(progress.done / Math.max(1, progress.total)) * 100}%` }} />
            </div>
            <p className="muted small">
              {progress.done < progress.total
                ? tr("Reading {v0}…", { v0: progress.total > 1 ? `part ${progress.done + 1} of ${progress.total}` : "the pages" })
                : tr("Saving…")}{" "}
              {tr("Highlights and summaries go into the PDF as each part is done.")}</p>
            <div className="dialog-buttons">
              <button onClick={() => (stop.current = true)} disabled={stop.current}>
                {tr("Stop after this part")}</button>
            </div>
          </div>
        ) : (
          <>
            <p className="muted small">
              {tr("The AI marks up the PDF the way a strong student would. Everything it adds is an ordinary highlight or note you can change or remove.")}</p>
            <label className="checkbox">
              <input type="checkbox" checked={doHighlights} onChange={(e) => setDoHighlights(e.target.checked)} />
              <span>
                {tr("Highlight the key passages")}{" "}
                <span className="annotate-legend">
                  <i style={{ background: cssColor(COLORS.yellow) }} /> {" "}{tr("main ideas")}{" "}<i style={{ background: cssColor(COLORS.green) }} /> {" "}{tr("definitions")}{" "}
                  <i style={{ background: cssColor(COLORS.blue) }} /> {" "}{tr("examples and formulas")}</span>
              </span>
            </label>
            <label className="checkbox">
              <input type="checkbox" checked={doSummaries} onChange={(e) => setDoSummaries(e.target.checked)} />
              <span>
                {tr("Summarize each section")}{" "}<span className="annotate-legend">{tr("in a note beside its heading")}</span>
              </span>
            </label>
            {n > 1 && (
              <div className="annotate-range" role="radiogroup" aria-label={tr("Pages")}>
                <label>
                  <input type="radio" checked={range === "all"} onChange={() => setRange("all")} /> {" "}{tr("All {n} pages", { n })}</label>
                <label>
                  <input type="radio" checked={range === "page"} onChange={() => setRange("page")} /> {" "}{tr("This page ({page})", { page })}</label>
                <label>
                  <input type="radio" checked={range === "some"} onChange={() => setRange("some")} /> {" "}{tr("Pages")}<input
                    type="number"
                    min={1}
                    max={n}
                    value={from}
                    onFocus={() => setRange("some")}
                    onChange={(e) => setFrom(Math.max(1, Math.min(n, Number(e.target.value) || 1)))}
                  />
                  {tr("to")}<input
                    type="number"
                    min={1}
                    max={n}
                    value={to}
                    onFocus={() => setRange("some")}
                    onChange={(e) => setTo(Math.max(1, Math.min(n, Number(e.target.value) || 1)))}
                  />
                </label>
              </div>
            )}
            {existing > 0 && (
              <label className="checkbox">
                <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
                {tr("Replace the {existing} AI annotation", { existing })}{existing === 1 ? "" : "s"} {" "}{tr("already on")}{" "}{lo === hi ? "this page" : "these pages"} {" "}{tr("(ones you changed stay)")}</label>
            )}
            <p className="muted small annotate-cost">
              {!actions.ai.ready
                ? actions.ai.problem
                : nothing
                  ? tr("Pick at least one.")
                  : planError
                    ? planError
                    : !plan
                      ? tr("Working out the cost…")
                      : !pageCount
                        ? tr("None of these pages has text the AI can read. Use Read the text above the pages for scanned pages first.")
                        : tr("{pageCount} page{v1}{v2}. {v3}{v4}.", { pageCount, v1: pageCount === 1 ? "" : "s", v2: plan.batches.length > 1 ? ` in ${plan.batches.length} parts` : "", v3: isTiny(plan.cost) ? `It costs ${money(plan.cost)}` : `It could cost up to ${money(plan.cost)} (usually much less)`, v4: plan.skipped ? `. ${plan.skipped} page${plan.skipped === 1 ? " has" : "s have"} no text and ${plan.skipped === 1 ? "is" : "are"} skipped` : "" })}
              {overLimit && tr(" That's more than the {v0} left in your spending limit, so pick fewer pages or raise the limit in Settings.", { v0: money(Math.max(0, plan!.remaining ?? 0)) })}
            </p>
            {error && <p className="ai-error">{error}</p>}
            <div className="dialog-buttons">
              <button onClick={onClose}>{tr("Cancel")}</button>
              <button className="primary" disabled={!plan || !pageCount || overLimit || nothing} onClick={run}>
                {tr("Annotate")}{" "}{pageCount || ""} {" "}{tr("page")}{pageCount === 1 ? "" : "s"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
