// Exams and quizzes being taken. They live here rather than in their views,
// because only the active tab's view is on the page: switching tabs, or
// following a link and coming back, must not lose the answers. Kept by the
// page's visit, so the same quiz in two tabs stays apart.

import { useCallback, useState, useSyncExternalStore } from "react";

export type Patch<S> = Partial<S> | ((s: S) => Partial<S>);

interface Rules<S> {
  /** Whether closing the page would lose something. */
  unfinished(s: S): boolean;
  /** Follows files that were moved or renamed meanwhile. */
  move(s: S, moved: (path: string) => string): Partial<S>;
}

interface Kind {
  isUnfinished(visit: number): boolean;
  forgetClosed(open: Set<number>): void;
  movePaths(moved: (path: string) => string): void;
}

const kinds: Kind[] = [];

/** A place to keep one kind of session. */
export function createSessions<S>(rules: Rules<S>) {
  const sessions = new Map<number, S>();
  const listeners = new Set<() => void>();
  const subscribe = (l: () => void) => {
    listeners.add(l);
    return () => void listeners.delete(l);
  };

  /** Changes a session. Does nothing once its page has been closed. */
  const patch = (visit: number, p: Patch<S>) => {
    const s = sessions.get(visit);
    if (!s) return;
    sessions.set(visit, { ...s, ...(typeof p === "function" ? p(s) : p) });
    listeners.forEach((l) => l());
  };

  /** The session on this page, started with `initial` the first time it shows. */
  const use = (visit: number, initial: () => S): [S, (p: Patch<S>) => void] => {
    const [first] = useState<S>(() => {
      const s = sessions.get(visit) ?? initial();
      sessions.set(visit, s);
      return s;
    });
    const session = useSyncExternalStore(subscribe, () => sessions.get(visit) ?? first);
    return [session, useCallback((p: Patch<S>) => patch(visit, p), [visit])];
  };

  kinds.push({
    isUnfinished(visit) {
      const s = sessions.get(visit);
      return !!s && rules.unfinished(s);
    },
    forgetClosed(open) {
      for (const visit of sessions.keys()) if (!open.has(visit)) sessions.delete(visit);
    },
    movePaths(moved) {
      for (const visit of sessions.keys()) patch(visit, (s) => rules.move(s, moved));
    },
  });
  return { get: (visit: number) => sessions.get(visit), patch, use };
}

/** Whether closing this page would lose an exam or quiz that's underway. */
export const isUnfinished = (visit: number) => kinds.some((k) => k.isUnfinished(visit));

/** Forgets sessions whose pages aren't in any tab any more. */
export const forgetClosedSessions = (open: Set<number>) => kinds.forEach((k) => k.forgetClosed(open));

/** Follows files moved or renamed while a session is underway. */
export const moveSessionPaths = (moved: (path: string) => string) => kinds.forEach((k) => k.movePaths(moved));

/** How the question about leaving was answered. "marking": saved, but some
 *  answers are left for the student to mark. */
export type LeaveAnswer = "saved" | "marking" | "scrapped" | "stay";

/** Set by the workspace: asks about everything unfinished, and resolves to
 *  false when the student would rather keep going. */
let asker: (() => Promise<boolean>) | null = null;

export function onLeavingApp(ask: () => Promise<boolean>) {
  asker = ask;
  return () => {
    if (asker === ask) asker = null;
  };
}

/** Call before anything that ends the app (or library), such as an update's
 *  restart. False means don't. */
export async function okToLeave(): Promise<boolean> {
  return asker ? asker() : true;
}
