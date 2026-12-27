// On-screen quizzes being taken (see pageSession.ts). Each answer is logged as
// it's checked, under the quiz's id, so scrapping a quiz can take them back.

import { emptyResponse, hasAnswer, nearMiss, toGrade } from "../components/Questions";
import { ai, api, newSeed } from "./api";
import { createSessions } from "./pageSession";
import type { Grade, Instance, Question, Response } from "./types";

export interface QuizResult {
  question: Question;
  correct: boolean;
}

export interface QuizSession {
  /** What the quiz page shows. */
  mode: "choose" | "quiz" | "project" | { grade: string };
  /** Which quiz the logged answers belong to. */
  id: string;
  queue: Question[] | null;
  index: number;
  instance: Instance | null;
  response: Response;
  grade: Grade | null;
  /** Written answer with no AI available: the student marks it. */
  selfMark: boolean;
  busy: boolean;
  results: QuizResult[];
  error: string | null;
}

const blank = { instance: null, grade: null, selfMark: false, busy: false, error: null };

export const newQuiz = (mode: QuizSession["mode"]): QuizSession => ({ mode, id: "", queue: null, index: 0, response: emptyResponse(), results: [], ...blank });

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

const started = (r: Response) => r.choices.length > 0 || r.blanks.some((b) => b?.trim()) || !!r.text.trim();

const quizzes = createSessions<QuizSession>({
  unfinished: (s) => s.mode === "quiz" && !!s.queue && s.results.length < s.queue.length && (s.results.length > 0 || started(s.response)),
  move(s, moved) {
    const q = (x: Question): Question => ({ ...x, path: moved(x.path), topic: moved(x.topic) });
    return { queue: s.queue?.map(q) ?? null, results: s.results.map((r) => ({ ...r, question: q(r.question) })) };
  },
});
export const useQuiz = quizzes.use;
export const getQuiz = quizzes.get;
const { get, patch } = quizzes;

/** Begins a quiz on these questions, in this order. */
export function beginQuiz(visit: number, queue: Question[]) {
  patch(visit, { id: `quiz-${new Date().toISOString()}-${newSeed()}`, queue, results: [] });
  showQuestion(visit, 0);
}

/** Goes to a question (or past the last one, to the results). */
export function showQuestion(visit: number, index: number) {
  patch(visit, { index, response: emptyResponse(), ...blank });
  const s = get(visit);
  const q = s?.queue?.[index];
  if (!s || !q) return;
  const here = () => get(visit)?.id === s.id && get(visit)?.index === index;
  api
    .questionInstance(q.path, newSeed())
    .then((instance) => here() && patch(visit, { instance }))
    .catch((e) => here() && patch(visit, { error: message(e) }));
}

async function record(visit: number, question: Question, correct: boolean, score?: number) {
  const id = get(visit)?.id;
  patch(visit, (s) => ({ results: [...s.results, { question, correct }] }));
  await api.logAttempt({ path: question.path, correct, score, mode: "quiz", quiz: id }).catch(() => undefined);
}

interface Uses {
  ai: { ready: boolean; secondLook: boolean };
  aiSpent(): void;
}

/** Checks being made, so leaving meanwhile waits for one instead of repeating it. */
const checking = new Map<number, Promise<void>>();

/** Checks the answer to the current question. */
export function checkQuiz(visit: number, use: Uses): Promise<void> {
  const going = checking.get(visit);
  if (going) return going;
  const s = get(visit);
  const q = s?.queue?.[s.index];
  if (!s || !q || !s.instance || s.grade || !hasAnswer(q.kind, s.response, s.instance)) return Promise.resolve();
  const work = check(visit, q, s.instance, s.response, use).finally(() => checking.delete(visit));
  checking.set(visit, work);
  return work;
}

async function check(visit: number, q: Question, instance: Instance, response: Response, use: Uses) {
  patch(visit, { busy: true, error: null });
  try {
    const g = await api.gradeAnswer(q.path, instance.seed, response);
    let final = g;
    if (g.correct === null) {
      if (!use.ai.ready) {
        // No AI: show the model answer and let the student mark it.
        patch(visit, { grade: g, selfMark: true });
        return;
      }
      const r = await ai.gradeWritten([toGrade(q, instance, response, g)]);
      use.aiSpent();
      final = { ...r.grades[0], expected: g.expected };
    } else if (use.ai.secondLook && nearMiss(q.kind, response, g)) {
      // If this fails, the exact check stands.
      const r = await ai.gradeWritten([toGrade(q, instance, response, g)]).catch(() => null);
      use.aiSpent();
      if (r) final = { ...r.grades[0], expected: g.expected };
    }
    patch(visit, { grade: final });
    await record(visit, q, !!final.correct, final.score);
  } catch (e) {
    patch(visit, { error: message(e) });
    use.aiSpent();
  } finally {
    patch(visit, { busy: false });
  }
}

/** The student's own mark for the current question. */
export async function markQuiz(visit: number, correct: boolean) {
  const s = get(visit);
  const q = s?.queue?.[s.index];
  if (!s?.grade || !s.selfMark || !q) return;
  patch(visit, { grade: { ...s.grade, correct, score: correct ? 1 : 0 }, selfMark: false });
  await record(visit, q, correct);
}

/** Ends a quiz here, checking an answer that was put down but not checked.
 *  False when that one still needs the student: to mark it, or to try again. */
export async function endQuiz(visit: number, use: Uses): Promise<boolean> {
  await checkQuiz(visit, use);
  const s = get(visit);
  if (!s?.queue) return true;
  if (s.error && started(s.response) && !s.grade) return false;
  // What wasn't reached is dropped, so the quiz counts as finished.
  patch(visit, { queue: s.queue.slice(0, s.selfMark ? s.index + 1 : s.results.length) });
  return !s.selfMark;
}

/** Takes back everything a quiz logged. */
export async function scrapQuiz(visit: number) {
  await checking.get(visit);
  const s = get(visit);
  if (s?.id && s.results.length) await api.forgetQuiz(s.id);
}
