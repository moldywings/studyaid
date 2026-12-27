// How tabs behave: like a web browser's, each tab has its own history. A
// click moves along in the tab you're in, unless it leaves the main topic
// you're on, which opens a tab of its own.

import type { TabKind } from "../components/Workspace";
import type { PrereqMode } from "../components/PrereqView";
import { isInside } from "./paths";

/** Something a tab can show. */
export interface Page {
  /** Unique per visit, so going back to a page finds its scroll position. */
  visit: number;
  kind: TabKind;
  path: string;
  /** For PDFs opened from a `#page=N` link. */
  page?: number;
  /** Topics an exam starts with. */
  topics?: string[];
  /** For an exam: review the prerequisites of this topic. */
  review?: string;
  /** An uploaded exam to take. */
  set?: string;
  /** Questions to take again. */
  questions?: string[];
  /** For a prerequisite view: what it starts on. */
  prereqMode?: PrereqMode;
  /** A PDF that was just imported (the reader offers to annotate it). */
  fresh?: boolean;
}

/** An open tab: the page it shows, and the ones behind and ahead of it. */
export interface Tab extends Page {
  id: number;
  back: Page[];
  forward: Page[];
  /** The tab it was opened from in the background, so several opened in a
   *  row line up in order beside it. */
  opener?: number;
}

const MAX_HISTORY = 50;

/** Just the page a tab shows. */
export function pageOf({ id: _id, back: _back, forward: _forward, opener: _opener, ...page }: Tab): Page {
  return page;
}

/** The subject a page belongs to, or null for pages about the whole library
 *  (settings, stats, weak areas, the full graph...). */
export function mainTopic(p: Page): string | null {
  const path = p.kind === "exam" ? (p.review ?? p.set ?? p.topics?.[0] ?? p.questions?.[0] ?? "") : p.kind === "exams" ? "" : p.path;
  return path.split("/")[0] || null;
}

/** Whether going to `to` stays in the same tab. Pages about the whole
 *  library lead on to anything; a topic's pages only to the same main topic. */
export function staysInTab(from: Page, to: Page): boolean {
  const topic = mainTopic(from);
  return topic === null || topic === mainTopic(to);
}

export function samePage(a: Page, b: Page): boolean {
  return a.kind === b.kind && a.path === b.path && (b.page === undefined || a.page === b.page) && (b.prereqMode === undefined || a.prereqMode === b.prereqMode);
}

/** The tab after following a link in it. */
export function goTo(tab: Tab, page: Page): Tab {
  return { id: tab.id, opener: tab.opener, ...page, back: [...tab.back, pageOf(tab)].slice(-MAX_HISTORY), forward: [] };
}

/** The tab after going back (or forward) a page, or itself when it can't. */
export function step(tab: Tab, dir: "back" | "forward"): Tab {
  const here = pageOf(tab);
  if (dir === "back") {
    const to = tab.back[tab.back.length - 1];
    return to ? { id: tab.id, opener: tab.opener, ...to, back: tab.back.slice(0, -1), forward: [here, ...tab.forward] } : tab;
  }
  const to = tab.forward[0];
  return to ? { id: tab.id, opener: tab.opener, ...to, back: [...tab.back, here], forward: tab.forward.slice(1) } : tab;
}

/** Every page a tab holds: the one it shows, and its history. */
export function pagesIn(tab: Tab): Page[] {
  return [...tab.back, tab, ...tab.forward];
}

/** The tab after going back or forward to a page in its history. */
export function goToVisit(tab: Tab, visit: number): Tab {
  const dir = tab.back.some((p) => p.visit === visit) ? "back" : tab.forward.some((p) => p.visit === visit) ? "forward" : null;
  let t = tab;
  if (dir) while (t.visit !== visit) t = step(t, dir);
  return t;
}

/** Follows moved or renamed files, in what the tab shows and its history. */
export function followMoves(tab: Tab, moved: (path: string) => string): Tab {
  const page = <T extends Page>(p: T): T => ({
    ...p,
    path: moved(p.path),
    topics: p.topics?.map(moved),
    questions: p.questions?.map(moved),
    review: p.review === undefined ? undefined : moved(p.review),
    set: p.set === undefined ? undefined : moved(p.set),
  });
  return { ...page(tab), back: tab.back.map(page), forward: tab.forward.map(page) };
}

/** Takes pages out of a tab. When the one it shows goes, it falls back to the
 *  page before, or closes (null) if there is none. */
export function dropPages(tab: Tab, gone: (p: Page) => boolean): Tab | null {
  const back = tab.back.filter((p) => !gone(p));
  const forward = tab.forward.filter((p) => !gone(p));
  if (!gone(tab)) return { ...tab, back, forward };
  const to = back.pop();
  return to ? { id: tab.id, opener: tab.opener, ...to, back, forward } : null;
}

/** Whether a page shows one of these files, or something inside them. */
export function shows(p: Page, paths: string[]): boolean {
  return p.kind !== "settings" && paths.some((x) => isInside(p.path, x));
}

/** Adds a tab beside the one in use, after others opened from it. */
export function addTab(tabs: Tab[], tab: Tab, active: number | null): Tab[] {
  const from = tabs.findIndex((t) => t.id === active);
  if (from < 0) return [...tabs, tab];
  let at = from + 1;
  while (at < tabs.length && tabs[at].opener === active) at++;
  return [...tabs.slice(0, at), { ...tab, opener: active ?? undefined }, ...tabs.slice(at)];
}
