// Exams being taken. An exam lives here rather than in its view, because only
// the active tab's view is on the page: switching tabs, or following a link
// and coming back, must not lose the answers. Kept by the page's visit, so
// two exams (or the same one in two tabs) stay apart.

import { useCallback, useState, useSyncExternalStore } from "react";
import { ai, api } from "./api";
import { nearMiss, toGrade } from "../components/Questions";
import type { Grade, Instance, Question, Response } from "./types";
import { tr } from "../i18n";

export interface Photo {
  mediaType: string;
  data: string;
  url: string;
}

export interface Item {
  question: Question;
  instance: Instance;
  response: Response;
  photos: Photo[];
  grade?: Grade & { transcription?: string };
  /** Short answer with no AI available: the student marks it. */
  selfMark?: boolean;
  error?: string;
}

/** An exam from one textbook: which pages to copy problems from, and how many. */
export interface TextbookChoice {
  book: string;
  from: number;
  to: number;
  /** How many more problems to copy from those pages with AI (0 for none). */
  copy: number;
}

export interface ExamSession {
  phase: "setup" | "loading" | "taking" | "grading" | "results";
  items: Item[];
  examId: string;
  topics: string[];
  progress: string;
  loadError: string | null;
  /** The textbook the last exam came from, so a retake stays with it. */
  lastBook: TextbookChoice | null;
  /** An uploaded exam or a retake has begun loading. */
  started: boolean;
}

type Patch = Partial<ExamSession> | ((s: ExamSession) => Partial<ExamSession>);

const sessions = new Map<number, ExamSession>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((l) => l());

/** Changes an exam. Does nothing once its page has been closed. */
export function patchExam(visit: number, patch: Patch) {
  const s = sessions.get(visit);
  if (!s) return;
  sessions.set(visit, { ...s, ...(typeof patch === "function" ? patch(s) : patch) });
  changed();
}

export function getExam(visit: number): ExamSession | undefined {
  return sessions.get(visit);
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** The exam on this page, started with `initial` the first time it shows. */
export function useExam(visit: number, initial: Pick<ExamSession, "phase" | "topics">): [ExamSession, (patch: Patch) => void] {
  const [first] = useState<ExamSession>(() => {
    const s = sessions.get(visit) ?? { items: [], examId: "", progress: "", loadError: null, lastBook: null, started: false, ...initial };
    sessions.set(visit, s);
    return s;
  });
  const session = useSyncExternalStore(subscribe, () => sessions.get(visit) ?? first);
  const patch = useCallback((p: Patch) => patchExam(visit, p), [visit]);
  return [session, patch];
}

/** Whether anything has been put down for a question, even part of an answer. */
export function isStarted(it: Item): boolean {
  const r = it.response;
  return it.photos.length > 0 || r.choices.length > 0 || r.blanks.some((b) => b?.trim()) || !!r.text.trim();
}

/** Whether closing this page would lose answers that haven't been graded. */
export function isUnfinished(visit: number): boolean {
  const s = sessions.get(visit);
  return s?.phase === "taking" && s.items.some(isStarted);
}

/** Forgets exams whose pages aren't in any tab any more. */
export function forgetClosedExams(open: Set<number>) {
  for (const visit of sessions.keys()) if (!open.has(visit)) sessions.delete(visit);
}

/** Follows questions and topics that were moved or renamed during an exam. */
export function moveExamPaths(moved: (path: string) => string) {
  for (const visit of sessions.keys())
    patchExam(visit, (s) => ({
      topics: s.topics.map(moved),
      items: s.items.map((it) => ({ ...it, question: { ...it.question, path: moved(it.question.path), topic: moved(it.question.topic) } })),
    }));
}

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

/** Grades answers and records them. Ones that can't be graded come back with
 *  `selfMark` or an error, and aren't recorded. */
export async function gradeItems(
  items: Item[],
  examId: string,
  { ai: use, onProgress, onSpent }: { ai: { ready: boolean; secondLook: boolean }; onProgress: (text: string) => void; onSpent: () => void },
): Promise<Item[]> {
  const out: Item[] = items.map((x) => ({ ...x }));
  // 1. Everything the app can mark itself, and the right answers.
  onProgress(tr("Checking answers…"));
  for (const it of out) {
    try {
      it.grade = await api.gradeAnswer(it.question.path, it.instance.seed, it.response);
    } catch (e) {
      it.error = message(e);
    }
  }
  // 2. Photos of handwritten working, one request each.
  const withPhotos = out.filter((it) => it.photos.length && it.grade);
  for (const [n, it] of withPhotos.entries()) {
    onProgress(tr("Grading photo {v0} of {length}…", { v0: n + 1, length: withPhotos.length }));
    try {
      const r = await ai.gradePhoto(it.instance.prompt, it.grade!.expected, it.photos);
      it.grade = { correct: r.correct, score: r.score, expected: it.grade!.expected, feedback: r.feedback, transcription: r.transcription };
    } catch (e) {
      it.error = message(e);
      if (it.grade?.correct === null) it.selfMark = true;
    }
    onSpent();
  }
  // 3. Written answers, in batches, with a second look at blanks and
  // numbers that only just miss an exact match.
  const written = out.filter(
    (it) =>
      it.grade &&
      !it.photos.length &&
      ((it.grade.correct === null && it.response.text.trim()) || (use.secondLook && nearMiss(it.question.kind, it.response, it.grade))),
  );
  if (written.length) {
    if (use.ready) {
      onProgress(tr("Grading {length} written answer{v1}…", { length: written.length, v1: written.length === 1 ? "" : "s" }));
      try {
        const r = await ai.gradeWritten(written.map((it) => toGrade(it.question, it.instance, it.response, it.grade!)));
        written.forEach((it, i) => {
          it.grade = { ...r.grades[i], expected: it.grade!.expected };
        });
      } catch (e) {
        // An exact check stands; the rest you mark yourself.
        written.filter((it) => it.grade?.correct === null).forEach((it) => {
          it.error = message(e);
          it.selfMark = true;
        });
      }
      onSpent();
    } else {
      written.forEach((it) => (it.selfMark = true));
    }
  }
  // Blank short answers are simply wrong.
  const logged: Promise<unknown>[] = [];
  for (const it of out) {
    if (it.grade?.correct === null && !it.selfMark) it.grade = { ...it.grade, correct: false, score: 0 };
    if (it.grade && it.grade.correct !== null) {
      logged.push(api.logAttempt({ path: it.question.path, correct: it.grade.correct, score: it.grade.score, mode: "exam", exam: examId }).catch(() => undefined));
    }
  }
  await Promise.all(logged);
  return out;
}

// ---- Leaving --------------------------------------------------------------------

/** Set by the workspace: asks about every unfinished exam, and resolves to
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
