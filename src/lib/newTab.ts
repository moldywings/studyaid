// Opening things in a new tab the way a web browser does: middle-click,
// Ctrl+click, or right-click and "Open in new tab". It works on anything
// marked `data-nav` (its click opens something) and on links in notes.

/** Buttons and links that open something in the app. */
const NAV = "[data-nav], a.internal-link";
/** These handle the middle button themselves. */
const OWN_MIDDLE_CLICK = ".tree-row, .tab, .graph-canvas";

let asked = false;

/** Whether the click being handled right now asked for a new tab. Read it
 *  before waiting on anything. */
export function wantsNewTab(): boolean {
  return asked;
}

const ctrlClick = (el: Element) => el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));

/** Starts listening. `onMenu` shows a right-click menu for something that
 *  opens; its `open` acts like clicking it. Returns a clean-up function. */
export function watchNewTabClicks(onMenu: (at: { x: number; y: number }, open: (newTab: boolean) => void) => void): () => void {
  const find = (e: Event, selector: string) => (e.target instanceof Element ? e.target.closest(selector) : null);
  const onClick = (e: MouseEvent) => {
    asked = e.ctrlKey || e.metaKey;
    // Only for this click's own handlers, not something that opens later.
    if (asked) window.setTimeout(() => (asked = false));
  };
  const onMouseDown = (e: MouseEvent) => {
    // Otherwise Windows starts scrolling with the middle button instead.
    if (e.button === 1 && find(e, `${NAV}, a[href], ${OWN_MIDDLE_CLICK}`)) e.preventDefault();
  };
  const onAuxClick = (e: MouseEvent) => {
    if (e.button !== 1) return;
    const el = find(e, `${NAV}, a[href]`);
    if (!el) return;
    e.preventDefault();
    ctrlClick(el);
  };
  const onContextMenu = (e: MouseEvent) => {
    const el = find(e, NAV);
    if (!el || e.defaultPrevented) return;
    e.preventDefault();
    onMenu({ x: e.clientX, y: e.clientY }, (newTab) => (newTab ? ctrlClick(el) : (el as HTMLElement).click()));
  };
  window.addEventListener("click", onClick, true);
  window.addEventListener("mousedown", onMouseDown);
  window.addEventListener("auxclick", onAuxClick);
  window.addEventListener("contextmenu", onContextMenu);
  return () => {
    window.removeEventListener("click", onClick, true);
    window.removeEventListener("mousedown", onMouseDown);
    window.removeEventListener("auxclick", onAuxClick);
    window.removeEventListener("contextmenu", onContextMenu);
  };
}
