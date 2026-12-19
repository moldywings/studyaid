import { useLayoutEffect, useRef } from "react";

/**
 * Remembers where each tab was scrolled to, so coming back to a tab puts
 * you where you left it.
 *
 * Only the active tab's view is on the page, so switching tabs throws its
 * elements away. While a tab is showing, every scroll inside the view is
 * noted (by the element's place under the view); when the tab comes back,
 * the same places are scrolled again. Views load their content a moment
 * after they appear (a note's text, a PDF's pages), so restoring keeps
 * trying for a few seconds until each element is tall enough, and stops at
 * once if you scroll or click yourself.
 */

interface Spot {
  /** Child indexes from the view down to the scrolled element. */
  at: number[];
  /** The element's class, so a different element in the same place is skipped. */
  cls: string;
  top: number;
  left: number;
}

const saved = new Map<string, Spot[]>();

/** Whether the tab shown with this key has a scroll position to go back to. */
export function hasSavedScroll(key: string): boolean {
  return !!saved.get(key)?.length;
}

/** Forgets tabs that aren't open any more (keys start with the tab's id). */
export function forgetClosedTabs(openIds: number[]) {
  const open = new Set(openIds.map(String));
  for (const key of saved.keys()) if (!open.has(key.split(":")[0])) saved.delete(key);
}

function pathFrom(root: Element, el: Element): number[] | null {
  const at: number[] = [];
  let node: Element | null = el;
  while (node && node !== root) {
    const parent: Element | null = node.parentElement;
    if (!parent) return null;
    at.unshift(Array.prototype.indexOf.call(parent.children, node));
    node = parent;
  }
  return node === root ? at : null;
}

function elementAt(root: Element, at: number[]): Element | null {
  let node: Element | null = root;
  for (const i of at) {
    node = node.children[i] ?? null;
    if (!node) return null;
  }
  return node;
}

const RESTORE_FOR_MS = 4000;

export function useTabScroll(view: React.RefObject<HTMLElement | null>, key: string) {
  const keyRef = useRef(key);

  // Note scrolls as they happen (scroll events don't bubble, so listen in
  // the capture phase to hear every scrolling element in the view).
  useLayoutEffect(() => {
    const root = view.current;
    if (!root) return;
    const onScroll = (e: Event) => {
      const k = keyRef.current;
      if (!k) return;
      const el = e.target instanceof Element ? e.target : root;
      const at = pathFrom(root, el);
      if (!at) return;
      const spots = (saved.get(k) ?? []).filter((s) => s.at.join() !== at.join());
      if (el.scrollTop || el.scrollLeft) spots.push({ at, cls: el.className, top: el.scrollTop, left: el.scrollLeft });
      if (spots.length) saved.set(k, spots);
      else saved.delete(k);
    };
    root.addEventListener("scroll", onScroll, true);
    return () => root.removeEventListener("scroll", onScroll, true);
  }, [view]);

  // When a tab shows, put its scrolling back.
  useLayoutEffect(() => {
    keyRef.current = key;
    const root = view.current;
    if (!root) return;
    const spots = saved.get(key)?.slice() ?? [];
    // The view itself stays between tabs, so a tab that scrolls the view
    // would otherwise start where the last tab was.
    if (!spots.some((s) => !s.at.length)) {
      root.scrollTop = 0;
      root.scrollLeft = 0;
    }
    if (!spots.length) return;
    let left = spots;
    let frame = 0;
    const started = performance.now();
    const stop = () => {
      cancelAnimationFrame(frame);
      left = [];
      events.forEach((ev) => root.removeEventListener(ev, stop, true));
    };
    // Scrolling or clicking yourself wins over putting things back.
    const events = ["wheel", "pointerdown", "keydown", "touchstart"] as const;
    events.forEach((ev) => root.addEventListener(ev, stop, { capture: true, passive: true }));
    const apply = () => {
      left = left.filter((s) => {
        const el = elementAt(root, s.at);
        if (!el || el.className !== s.cls) return true;
        if (Math.abs(el.scrollTop - s.top) > 1) el.scrollTop = s.top;
        if (Math.abs(el.scrollLeft - s.left) > 1) el.scrollLeft = s.left;
        // Not there yet: the content is still loading and too short.
        return Math.abs(el.scrollTop - s.top) > 1 || Math.abs(el.scrollLeft - s.left) > 1;
      });
      if (left.length && performance.now() - started < RESTORE_FOR_MS) frame = requestAnimationFrame(apply);
      else stop();
    };
    apply();
    return stop;
  }, [view, key]);
}
