// Keeps text selection in the PDF reader to the words you drag over. Without
// this, Safari's engine (used by the Mac and Linux apps) and older Chromium
// jump to selecting the whole page when the mouse passes over a gap between
// lines. Adapted from PDF.js's own viewer (TextLayerBuilder, Apache-2.0).

const layers = new Map<HTMLElement, HTMLElement>();
let listeners: AbortController | null = null;

function reset(end: HTMLElement, layer: HTMLElement) {
  layer.append(end);
  end.style.width = "";
  end.style.height = "";
  end.style.userSelect = "";
  layer.classList.remove("selecting");
}

function listen() {
  if (listeners) return;
  listeners = new AbortController();
  const { signal } = listeners;
  let pointerDown = false;
  let prevRange: Range | null = null;
  let modern: boolean | undefined;
  document.addEventListener("pointerdown", () => (pointerDown = true), { signal });
  document.addEventListener(
    "pointerup",
    () => {
      pointerDown = false;
      layers.forEach(reset);
    },
    { signal },
  );
  window.addEventListener(
    "blur",
    () => {
      pointerDown = false;
      layers.forEach(reset);
    },
    { signal },
  );
  document.addEventListener("keyup", () => !pointerDown && layers.forEach(reset), { signal });
  document.addEventListener(
    "selectionchange",
    () => {
      const selection = document.getSelection();
      if (!selection || selection.rangeCount === 0) {
        layers.forEach(reset);
        return;
      }
      const active = new Set<HTMLElement>();
      for (let i = 0; i < selection.rangeCount; i++) {
        const range = selection.getRangeAt(i);
        if (range.collapsed && !pointerDown) continue;
        for (const layer of layers.keys()) if (!active.has(layer) && range.intersectsNode(layer)) active.add(layer);
      }
      for (const [layer, end] of layers) {
        if (active.has(layer)) layer.classList.add("selecting");
        else reset(end, layer);
      }
      if (modern === undefined) {
        const first = layers.keys().next().value;
        modern = !!first && getComputedStyle(first).getPropertyValue("-moz-user-select") === "none";
        if (!modern) {
          const v = /\bChrome\/(\d+)\b/.exec(navigator.userAgent)?.[1];
          modern = !!v && parseInt(v, 10) >= 148;
        }
      }
      if (modern) return;
      // Move the end-of-content block next to where the selection is
      // growing, so the gaps between lines select up to there, not the page.
      const range = selection.getRangeAt(0);
      const modifyStart =
        !!prevRange &&
        (range.compareBoundaryPoints(Range.END_TO_END, prevRange) === 0 || range.compareBoundaryPoints(Range.START_TO_END, prevRange) === 0);
      let anchor: Node | null = modifyStart ? range.startContainer : range.endContainer;
      if (anchor?.nodeType === Node.TEXT_NODE) anchor = anchor.parentNode;
      if (!modifyStart && range.endOffset === 0 && anchor) {
        do {
          while (anchor && !anchor.previousSibling) anchor = anchor.parentNode;
          anchor = anchor?.previousSibling ?? null;
        } while (anchor && !anchor.childNodes.length);
      }
      const parent = anchor?.parentElement?.closest<HTMLElement>(".textLayer");
      const end = parent ? layers.get(parent) : undefined;
      if (anchor && parent && end && anchor.parentElement) {
        end.style.width = parent.style.width;
        end.style.height = parent.style.height;
        end.style.userSelect = "text";
        anchor.parentElement.insertBefore(end, modifyStart ? anchor : anchor.nextSibling);
      }
      prevRange = range.cloneRange();
    },
    { signal },
  );
}

/** Call once a page's text layer has rendered. Returns a function to call when the page goes. */
export function manageSelection(layer: HTMLElement): () => void {
  const end = document.createElement("div");
  end.className = "endOfContent";
  layer.append(end);
  layer.addEventListener("mousedown", () => layer.classList.add("selecting"));
  layers.set(layer, end);
  listen();
  return () => {
    layers.delete(layer);
    if (layers.size === 0) {
      listeners?.abort();
      listeners = null;
    }
  };
}
