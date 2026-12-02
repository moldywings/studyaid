// A lesson with the tutor: the conversation on the left, the plan as a map
// on the right, and a box to answer, steer or ask on the side. The lesson
// runs in the app's back end; this view shows it and sends the learner's
// turns.

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, onEvent, tutor } from "../lib/api";
import type { AiStatus, Hit, Lesson, Material, LessonAnswer, LessonEntry, LessonProblem, LessonQuestion, PlanStep } from "../lib/types";
import { useDialogs } from "./Dialogs";
import Markdown from "./Markdown";
import { NotReady, money } from "./Ai";
import Dictate from "./Dictate";
import ResizeHandle from "./ResizeHandle";
import { pageLabel } from "../lib/markdown";
import { DemoView, FigureView, ImageView } from "./LessonVisuals";
import { ProblemCard, type ProblemProps } from "./Practice";
import type { WorkspaceActions } from "./Workspace";

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

const PURPOSE: Record<string, string> = {
  probe: "Where you are",
  clarify: "Your goal",
  predict: "Predict",
  check: "Check",
};

/** A word for how sure, from 0 to 100. */
function sureWord(v: number) {
  return v < 20 ? "Guessing" : v < 45 ? "Unsure" : v < 70 ? "Fairly sure" : v < 90 ? "Sure" : "Certain";
}

/** Red when guessing, through amber, to green when certain. */
function sureColor(v: number) {
  return `hsl(${Math.round((v / 100) * 125)}, 70%, 50%)`;
}

/** Whether the provider can transcribe, and what to call after it spends. */
const SpeechContext = createContext<{ speech: boolean; deepgram: boolean; onSpent: () => void }>({ speech: false, deepgram: false, onSpent: () => {} });

const SIDE_WIDTH = 340;
/** The plan panel's width, shared by every lesson until the app restarts (like the other panels). */
let sideWidthNow = SIDE_WIDTH;

const STATE_LABEL: Record<PlanStep["state"], string> = {
  todo: "To do",
  current: "Now",
  done: "Done",
  shaky: "Shaky",
  known: "Already known",
};

const letter = (i: number) => String.fromCharCode(65 + i);

/** Marked textbook pages first, then PDFs, then notes. */
function sourceRank(s: string) {
  return s.includes("#page") ? 0 : s.endsWith(".pdf") ? 1 : 2;
}

export default function LessonView({
  note,
  actions,
  status,
  onSetup,
  onSpent,
}: {
  note: string;
  actions: WorkspaceActions;
  status: AiStatus | null;
  onSetup: () => void;
  onSpent: () => void;
}) {
  const d = useDialogs();
  const [lesson, setLesson] = useState<Lesson | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [showWhy, setShowWhy] = useState(false);
  const [showThinking, setShowThinking] = useState(true);
  const [panel, setPanel] = useState<"map" | "side">("map");
  const [mapOpen, setMapOpen] = useState(false);
  const closeMap = useCallback(() => setMapOpen(false), []);
  const [sideWidth, setSideWidthState] = useState(sideWidthNow);
  const setSideWidth = (w: number) => {
    sideWidthNow = w;
    setSideWidthState(w);
  };
  const [find, setFind] = useState<string | null>(null);
  const [findIndex, setFindIndex] = useState(0);
  const [selection, setSelection] = useState<{ text: string; x: number; y: number } | null>(null);
  const [asking, setAsking] = useState<{ quote: string; x: number; y: number } | null>(null);
  const [composer, setComposer] = useState("");
  const [attached, setAttached] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const stick = useRef(true);
  const idRef = useRef<string | null>(null);

  const take = useCallback((l: Lesson) => {
    idRef.current = l.id;
    setLesson(l);
    setDraft(l.draft);
  }, []);

  useEffect(() => {
    tutor
      .get(note)
      .then(take)
      .catch((e) => setLoadError(message(e)));
  }, [note, take]);

  useEffect(() => {
    const offUpdate = onEvent<Lesson>("lesson-updated", (l) => {
      if (l.id !== idRef.current) return;
      take(l);
      if (!l.running) onSpent();
    });
    const offDelta = onEvent<{ id: string; text: string }>("lesson-delta", (x) => {
      if (x.id === idRef.current) setDraft((t) => t + x.text);
    });
    return () => {
      offUpdate();
      offDelta();
    };
  }, [take, onSpent]);

  // Follow the conversation down, unless the learner scrolled up to read.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [lesson, draft]);

  const act = async (fn: () => Promise<Lesson | void>) => {
    setBusy(true);
    try {
      const l = await fn();
      if (l) take(l);
    } catch (e) {
      d.toast(message(e), true);
    } finally {
      setBusy(false);
    }
  };

  const entries = lesson?.transcript ?? [];
  const matches = useMemo(() => {
    const q = find?.trim().toLowerCase();
    if (!q) return [];
    return entries
      .map((e, i) => [i, entryText(e).toLowerCase()] as const)
      .filter(([, t]) => t.includes(q))
      .map(([i]) => i);
  }, [entries, find]);
  const current = matches.length ? matches[((findIndex % matches.length) + matches.length) % matches.length] : -1;

  useEffect(() => {
    if (current < 0) return;
    scroller.current?.querySelector(`[data-entry="${current}"]`)?.scrollIntoView({ block: "center" });
  }, [current]);

  // Shortcuts: Ctrl+Y shows every "why", Ctrl+T the learner's thinking,
  // Ctrl+F finds in the lesson.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (mod && !e.shiftKey && k === "y") {
        e.preventDefault();
        setShowWhy((v) => !v);
      } else if (mod && !e.shiftKey && k === "t") {
        e.preventDefault();
        setShowThinking((v) => !v);
      } else if (mod && !e.shiftKey && k === "f") {
        e.preventDefault();
        setFind((f) => f ?? "");
        window.setTimeout(() => document.querySelector<HTMLInputElement>(".lesson-find input")?.select(), 0);
      } else if (e.key === "Escape") {
        setSelection(null);
        setAsking(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Selecting text in the lesson offers a side question or a quote.
  const onMouseUp = () => {
    window.setTimeout(() => {
      const sel = document.getSelection();
      const text = sel?.toString().trim() ?? "";
      if (!sel || !text || !scroller.current || !sel.anchorNode || !scroller.current.contains(sel.anchorNode)) {
        setSelection(null);
        return;
      }
      const r = sel.getRangeAt(0).getBoundingClientRect();
      const box = scroller.current.getBoundingClientRect();
      setSelection({ text, x: Math.min(Math.max(r.left + r.width / 2 - box.left, 90), box.width - 90), y: r.top - box.top + scroller.current.scrollTop });
    }, 0);
  };

  const deepgram = status?.settings.tutor?.dictation === "deepgram";
  const speechValue = useMemo(() => ({ speech: !!status?.speech, deepgram, onSpent }), [status?.speech, deepgram, onSpent]);
  if (loadError) return <div className="empty-state muted">{loadError}</div>;
  if (!lesson) return <p className="muted lesson-loading">Opening the lesson…</p>;

  const st = lesson.status.kind;
  const pending = st === "question" ? lastOpenQuestion(entries) : null;
  const canResume = !lesson.running && (st === "stopped" || st === "failed" || st === "interrupted");
  const stepLabel = (id: string | null) => (id ? lesson.plan.find((p) => p.id === id)?.label ?? null : null);
  const problems = entries.filter((e): e is Extract<LessonEntry, { type: "problem" }> => e.type === "problem");
  const openProblem = problems.find((p) => !p.verdict) ?? null;
  const lastProblem = problems[problems.length - 1] ?? null;
  const problemProps = (p: LessonProblem): ProblemProps => ({
    open: openProblem?.id === p.id && !lesson.running && st !== "question",
    offerNext: !!p.verdict && lastProblem?.id === p.id && !openProblem && !lesson.running && st !== "done" && st !== "question",
    busy,
    speech: !!status?.speech,
    deepgram,
    onSpent,
    onSubmit: (work, drawing) => {
      stick.current = true;
      void act(() => tutor.submitWork(lesson.note, work, drawing));
    },
    onHint: () => {
      stick.current = true;
      void act(() => tutor.hint(lesson.note));
    },
    onReply: (text) => {
      stick.current = true;
      void act(() => tutor.reply(lesson.note, text));
    },
  });

  const send = () => {
    const text = composer.trim();
    if (!text && !attached.length) return;
    const files = attached.length
      ? `\n\n(From my library, read with look: ${attached.map((a) => `"${a}"`).join(", ")})`
      : "";
    setComposer("");
    setAttached([]);
    stick.current = true;
    void act(() => tutor.reply(lesson.note, `${text}${files}`.trim()));
  };

  const quote = (text: string) => {
    const q = text
      .split("\n")
      .map((l) => `> ${l}`)
      .join("\n");
    setComposer((c) => `${c ? `${c}\n\n` : ""}${q}\n\n`);
    setSelection(null);
    window.setTimeout(() => composerRef.current?.focus(), 0);
  };

  return (
    <SpeechContext.Provider value={speechValue}>
    <div className="lesson-view">
      <header className="lesson-header">
        <div className="lesson-title">
          <span className="muted small">
            {lesson.practice ? "Practice" : "Lesson"} ·{" "}
            <button className="link small" onClick={() => actions.open(lesson.topic, { kind: "topic" })}>
              {lesson.topic.split("/").pop()}
            </button>
          </span>
          <h1>{lesson.goal}</h1>
          {lesson.sources.length > 0 && (
            <div className="lesson-from muted small" title={lesson.sources.join("\n")}>
              From your{" "}
              {[...lesson.sources]
                .sort((a, b) => sourceRank(a) - sourceRank(b))
                .slice(0, 3)
                .map((x, i) => {
                  const [file] = x.split("#");
                  const page = /#pages?=(\d+)/.exec(x)?.[1];
                  return (
                    <span key={x}>
                      {i > 0 && ", "}
                      <button
                        className="link small"
                        onClick={() => actions.open(file, page ? { page: Number(page) } : undefined)}
                      >
                        {pageLabel(x) ?? file.split("/").pop()?.replace(/\.md$/, "")}
                      </button>
                    </span>
                  );
                })}
              {lesson.sources.length > 3 && ` and ${lesson.sources.length - 3} more`}
            </div>
          )}
        </div>
        <span className={`lesson-phase phase-${lesson.phase}`}>
          {lesson.phase === "probe"
            ? "Finding out what you know"
            : lesson.phase === "teach"
              ? "Teaching"
              : lesson.phase === "practice"
                ? `Practising${problems.length ? ` · ${problems.filter((p) => p.verdict === "solved").length} of ${problems.length} solved` : ""}`
                : "Finished"}
        </span>
        <StatsButton lesson={lesson} />
        {lesson.running && (
          <button onClick={() => void act(() => tutor.stop(lesson.note))} title="Stop the tutor's turn. Send a message or press Continue to go on.">
            ■ Stop
          </button>
        )}
      </header>

      <div className="lesson-body">
        <div className="lesson-main">
          {find !== null && (
            <div className="lesson-find">
              <input
                value={find}
                autoFocus
                placeholder="Find in this lesson"
                aria-label="Find in this lesson"
                onChange={(e) => {
                  setFind(e.target.value);
                  setFindIndex(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") setFindIndex((i) => i + (e.shiftKey ? -1 : 1));
                  if (e.key === "Escape") setFind(null);
                }}
              />
              <span className="muted small">{find.trim() ? (matches.length ? `${matches.indexOf(current) + 1} of ${matches.length}` : "No matches") : ""}</span>
              <button className="icon-button" aria-label="Close find" onClick={() => setFind(null)}>
                ×
              </button>
            </div>
          )}
          <div
            className="lesson-transcript"
            ref={scroller}
            onMouseUp={onMouseUp}
            onScroll={(e) => {
              const el = e.currentTarget;
              stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
            }}
          >
            {entries.map((e, i) => (
              <div key={i} data-entry={i} data-problem={e.type === "problem" ? e.id : undefined} className={`lesson-entry-wrap${matches.includes(i) ? " is-match" : ""}${i === current ? " is-current-match" : ""}`}>
                <EntryView
                  entry={e}
                  lessonId={lesson.id}
                  note={lesson.note}
                  actions={actions}
                  pending={pending !== null && e.type === "question" && e.id === pending.id}
                  showWhy={showWhy}
                  showThinking={showThinking}
                  step={e.type === "question" ? stepLabel(e.step) : null}
                  problem={e.type === "problem" ? problemProps(e) : null}
                  busy={busy}
                  onAnswer={(a) => {
                    stick.current = true;
                    void act(() => tutor.answer(lesson.note, a));
                  }}
                />
              </div>
            ))}
            {lesson.running && (
              <div className="lesson-tutor is-streaming">
                {draft.trim() ? <Markdown text={draft} sourcePath={lesson.note} actions={actions} /> : <span className="lesson-thinking">Thinking</span>}
              </div>
            )}
            {canResume && (
              <div className="lesson-resume">
                <span>
                  {st === "failed"
                    ? "The tutor couldn't go on."
                    : st === "interrupted"
                      ? "The tutor was working when StudyAid closed."
                      : "You stopped the tutor."}
                </span>
                <button className="primary" disabled={busy || !status?.ready} onClick={() => void act(() => tutor.resume(lesson.note))}>
                  {st === "failed" ? "Try again" : "Continue"}
                </button>
              </div>
            )}
            {st === "done" && (
              <div className="lesson-done">
                <p>
                  {lesson.practice ? (
                    <>
                      <strong>Practice finished.</strong> Write below to keep going, or start another session from the topic page.
                    </>
                  ) : (
                    <>
                      <strong>Lesson finished.</strong> Ask a follow-up below to keep going, or start another lesson from the topic page.
                    </>
                  )}
                </p>
              </div>
            )}
            {selection && (
              <div className="lesson-selection-menu" style={{ left: selection.x, top: selection.y }} onMouseDown={(e) => e.preventDefault()}>
                <button
                  onClick={() => {
                    setAsking({ quote: selection.text, x: selection.x, y: selection.y });
                    setSelection(null);
                  }}
                >
                  Ask about this
                </button>
                <button onClick={() => quote(selection.text)}>Quote</button>
              </div>
            )}
            {asking && (
              <SideAsk
                quote={asking.quote}
                x={asking.x}
                y={asking.y}
                disabled={!status?.ready}
                onClose={() => setAsking(null)}
                onAsk={async (q) => {
                  try {
                    take(await tutor.sideQuestion(lesson.note, asking.quote, q));
                    setAsking(null);
                    setPanel("side");
                    onSpent();
                  } catch (e) {
                    d.toast(message(e), true);
                  }
                }}
              />
            )}
          </div>

          {!status?.ready && st !== "done" ? (
            <div className="lesson-composer">
              <NotReady status={status} onSetup={onSetup} />
            </div>
          ) : (
            <Composer
              value={composer}
              onChange={setComposer}
              inputRef={composerRef}
              attached={attached}
              onAttach={(p) => setAttached((a) => (a.includes(p) ? a : [...a, p]))}
              onDetach={(p) => setAttached((a) => a.filter((x) => x !== p))}
              placeholder={
                lesson.running
                  ? "Steer the tutor: it reads this with its next step"
                  : openProblem
                    ? "Ask the tutor about this problem, or say where you're stuck"
                    : pending
                    ? "Or write to the tutor instead of answering"
                    : st === "done"
                      ? "Ask a follow-up"
                      : "Write to the tutor"
              }
              onSend={send}
              disabled={busy}
            />
          )}
          {lesson.steers.length > 0 && <p className="muted small lesson-steer-note">Your message goes to the tutor with its next step.</p>}
        </div>

        <ResizeHandle side="right" width={sideWidth} min={240} max={1100} normal={SIDE_WIDTH} onChange={setSideWidth} label="Drag to resize the plan panel" />
        <aside className="lesson-side" style={{ width: sideWidth }}>
          <div className="segmented" role="tablist">
            <button role="tab" aria-selected={panel === "map"} className={panel === "map" ? "is-active" : ""} onClick={() => setPanel("map")}>
              {lesson.practice ? "Problems" : "Plan"}
            </button>
            <button role="tab" aria-selected={panel === "side"} className={panel === "side" ? "is-active" : ""} onClick={() => setPanel("side")}>
              Side questions{lesson.sideQuestions.length ? ` (${lesson.sideQuestions.length})` : ""}
            </button>
          </div>
          {panel === "map" && lesson.practice ? (
            <ProblemList problems={problems} onPick={(id) => scroller.current?.querySelector(`[data-problem="${id}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" })} />
          ) : panel === "map" ? (
            <PlanMap
              key={lesson.note}
              plan={lesson.plan}
              phase={lesson.phase}
              canSkip={!busy && st !== "done"}
              onKnow={(id) => void act(() => tutor.alreadyKnow(lesson.note, id))}
              onExpand={() => setMapOpen(true)}
            />
          ) : lesson.sideQuestions.length === 0 ? (
            <p className="muted small">Select part of the lesson and choose Ask about this, for a quick answer that doesn't interrupt the lesson.</p>
          ) : (
            <ul className="side-questions">
              {lesson.sideQuestions.map((s, i) => (
                <li key={i}>
                  <blockquote>{s.quote.length > 200 ? `${s.quote.slice(0, 200)}…` : s.quote}</blockquote>
                  <p className="side-q">{s.question}</p>
                  <Markdown text={s.answer} sourcePath={lesson.note} actions={actions} />
                </li>
              ))}
            </ul>
          )}
          <p className="muted small lesson-keys">
            <kbd>Ctrl</kbd>+<kbd>Y</kbd> {showWhy ? "hide" : "show"} every why · <kbd>Ctrl</kbd>+<kbd>T</kbd> {showThinking ? "hide" : "show"} your thinking ·{" "}
            <kbd>Ctrl</kbd>+<kbd>F</kbd> find
          </p>
        </aside>
        {mapOpen && (
          <PlanMapWindow
            plan={lesson.plan}
            phase={lesson.phase}
            canSkip={!busy && st !== "done"}
            onKnow={(id) => void act(() => tutor.alreadyKnow(lesson.note, id))}
            onClose={closeMap}
          />
        )}
      </div>
    </div>
    </SpeechContext.Provider>
  );
}

const MODE_SHORT: Record<string, string> = { recall: "Recall", discrimination: "Tell apart", composition: "Put together" };

function ProblemList({ problems, onPick }: { problems: LessonProblem[]; onPick: (id: string) => void }) {
  if (!problems.length) return <p className="muted small">Problems appear here as you work through them.</p>;
  return (
    <ol className="problem-list">
      {problems.map((p) => (
        <li key={p.id}>
          <button className="link" onClick={() => onPick(p.id)}>
            <span className={`problem-dot ${p.verdict ? `verdict-${p.verdict}` : "is-open"}`} />
            {MODE_SHORT[p.mode] ?? p.mode}
            {p.ideas.length ? `: ${p.ideas.slice(0, 2).join(", ")}` : ""}
          </button>
          <span className="muted small">
            {p.verdict ? { solved: "solved", partly: "partly", missed: "missed", gave_up: "shown" }[p.verdict] : "open"}
            {p.hints ? ` · ${p.hints} hint${p.hints === 1 ? "" : "s"}` : ""}
          </span>
        </li>
      ))}
    </ol>
  );
}

function entryText(e: LessonEntry): string {
  if (e.type === "problem") return [e.prompt, e.solution, e.feedback, ...e.work.map((w) => w.text)].join(" ");
  if (e.type === "question") return [e.prompt, ...e.options, e.answer?.text ?? "", e.answer?.thinking ?? "", e.why].join(" ");
  if (e.type === "figure") return `${e.caption} ${e.alt}`;
  if (e.type === "demo") return `${e.title} ${e.caption}`;
  if (e.type === "image") return `${e.caption} ${e.marks.map((m) => m.text).join(" ")}`;
  return e.text;
}

function lastOpenQuestion(entries: LessonEntry[]): LessonQuestion | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.type === "question" && !e.answer) return e;
  }
  return null;
}

function EntryView({
  entry,
  lessonId,
  note,
  actions,
  pending,
  showWhy,
  showThinking,
  step,
  problem,
  busy,
  onAnswer,
}: {
  entry: LessonEntry;
  lessonId: string;
  note: string;
  actions: WorkspaceActions;
  pending: boolean;
  showWhy: boolean;
  showThinking: boolean;
  step: string | null;
  problem: ProblemProps | null;
  busy: boolean;
  onAnswer: (a: LessonAnswer) => void;
}) {
  switch (entry.type) {
    case "problem":
      return <ProblemCard p={entry} note={note} actions={actions} {...problem!} />;
    case "tutor":
      return (
        <div className="lesson-tutor">
          <Markdown text={entry.text} sourcePath={note} actions={actions} />
        </div>
      );
    case "learner":
      return <div className="lesson-learner">{entry.text}</div>;
    case "activity":
      return <div className="lesson-activity muted small">{entry.text}</div>;
    case "divider":
      return (
        <div className="lesson-divider">
          <span>{entry.text}</span>
        </div>
      );
    case "error":
      return <div className="lesson-error">{entry.text}</div>;
    case "figure":
      return <FigureView f={entry} />;
    case "demo":
      return <DemoView d={entry} note={note} lessonId={lessonId} actions={actions} />;
    case "image":
      return <ImageView img={entry} note={note} actions={actions} />;
    case "question":
      return (
        <QuestionCard
          q={entry}
          note={note}
          actions={actions}
          pending={pending}
          showWhy={showWhy}
          showThinking={showThinking}
          step={step}
          busy={busy}
          onAnswer={onAnswer}
        />
      );
  }
}

function QuestionCard({
  q,
  note,
  actions,
  pending,
  showWhy,
  showThinking,
  step,
  busy,
  onAnswer,
}: {
  q: LessonQuestion;
  note: string;
  actions: WorkspaceActions;
  pending: boolean;
  showWhy: boolean;
  showThinking: boolean;
  step: string | null;
  busy: boolean;
  onAnswer: (a: LessonAnswer) => void;
}) {
  const [choice, setChoice] = useState<number | null>(null);
  const [other, setOther] = useState("");
  const [text, setText] = useState("");
  const [confidence, setConfidence] = useState<number | null>(null);
  const [thinking, setThinking] = useState("");
  const [thinkOpen, setThinkOpen] = useState(false);
  const [whyOpen, setWhyOpen] = useState(false);
  const sp = useContext(SpeechContext);
  const a = q.answer;
  const answered = !!a;
  const skipped = answered && !a.dontKnow && a.choice == null && !a.text;
  const why = (showWhy || whyOpen) && answered && !!q.why;
  const choose = q.kind === "choose";
  const ready =
    q.kind === "free_recall" ? text.trim() !== "" : choose ? choice !== null || other.trim() !== "" : choice !== null;

  const submit = (dontKnow = false) => {
    onAnswer({
      choice: dontKnow ? null : choose && other.trim() ? null : choice,
      text: dontKnow ? null : q.kind === "free_recall" ? text : choose && other.trim() ? other : null,
      dontKnow,
      confidence: dontKnow || choose ? null : confidence,
      thinking: thinking.trim() || null,
    });
  };

  return (
    <div className={`lesson-question${pending ? " is-pending" : ""}${q.right === true ? " is-right" : q.right === false ? " is-wrong" : ""}`}>
      <div className="lesson-question-head">
        <span className={`purpose purpose-${q.purpose}`}>{PURPOSE[q.purpose] ?? "Question"}</span>
        {step && <span className="muted small">Step: {step}</span>}
      </div>
      <Markdown text={q.prompt} sourcePath={note} actions={actions} className="lesson-prompt" />
      {q.options.length > 0 && (
        <div className="lesson-options" role={pending ? "radiogroup" : undefined}>
          {q.options.map((o, i) => {
            const picked = pending ? choice === i : a?.choice === i;
            const right = answered && q.correct === i;
            return (
              <button
                key={i}
                className={`lesson-option${picked ? " is-picked" : ""}${right ? " is-correct" : ""}${answered && picked && q.correct !== null && !right ? " is-incorrect" : ""}`}
                disabled={!pending || busy}
                role={pending ? "radio" : undefined}
                aria-checked={pending ? picked : undefined}
                onClick={() => {
                  setChoice(i);
                  setOther("");
                }}
              >
                <span className="option-letter">{letter(i)}</span>
                <Markdown text={o} sourcePath={note} className="option-text" />
              </button>
            );
          })}
          {choose && pending && (
            <input
              className="lesson-other"
              placeholder="Other: write your own"
              value={other}
              disabled={busy}
              onChange={(e) => {
                setOther(e.target.value);
                if (e.target.value) setChoice(null);
              }}
            />
          )}
        </div>
      )}
      {pending ? (
        <>
          {q.kind === "free_recall" && (
            <div className="with-dictate">
              <textarea
                className="lesson-recall"
                placeholder="Your answer, in your own words"
                value={text}
                rows={3}
                disabled={busy}
                onChange={(e) => setText(e.target.value)}
              />
              <Dictate speech={sp.speech} deepgram={sp.deepgram} onSpent={sp.onSpent} disabled={busy} onText={(t) => setText((x) => join(x, t))} />
            </div>
          )}
          {thinkOpen && (
            <div className="with-dictate">
              <textarea
                className="lesson-thinking-input"
                placeholder="How you're thinking about it, typed or spoken. The tutor reads this to see how you reason."
                value={thinking}
                rows={3}
                autoFocus
                disabled={busy}
                onChange={(e) => setThinking(e.target.value)}
              />
              <Dictate speech={sp.speech} deepgram={sp.deepgram} onSpent={sp.onSpent} disabled={busy} onText={(t) => setThinking((x) => join(x, t))} />
            </div>
          )}
          {!choose && <SureSlider value={confidence} onChange={setConfidence} disabled={busy} />}
          <div className="lesson-question-buttons">
            <button className="primary" disabled={!ready || busy} onClick={() => submit()}>
              Answer
            </button>
            {!thinkOpen && (
              <button disabled={busy} onClick={() => setThinkOpen(true)}>
                Think out loud
              </button>
            )}
            {!choose && (
              <button className="link" disabled={busy} onClick={() => submit(true)}>
                I don't know
              </button>
            )}
          </div>
        </>
      ) : answered ? (
        <div className="lesson-answered">
          {skipped ? (
            <span className="muted small">Not answered: you wrote to the tutor instead.</span>
          ) : a.dontKnow ? (
            <span className="muted small">You said you don't know.</span>
          ) : a.text ? (
            <div className="lesson-their-answer">
              <span className="muted small">{choose ? "Other:" : "You wrote:"}</span> {a.text}
            </div>
          ) : null}
          {a.confidence != null && !skipped && (
            <span className="small lesson-sure">
              <i style={{ background: sureColor(a.confidence) }} />
              {sureWord(a.confidence)} ({a.confidence}%)
            </span>
          )}
          {showThinking && a.thinking && <blockquote className="lesson-their-thinking">{a.thinking}</blockquote>}
          {q.kind === "free_recall" && q.modelAnswer && (showWhy || whyOpen) && (
            <div className="lesson-model-answer">
              <span className="muted small">Model answer:</span> <Markdown text={q.modelAnswer} sourcePath={note} />
            </div>
          )}
          {q.why && (
            <button className="link small" onClick={() => setWhyOpen((v) => !v)}>
              {why ? "Hide why" : "Why?"}
            </button>
          )}
          {why && <Markdown text={q.why} sourcePath={note} actions={actions} className="lesson-why" />}
        </div>
      ) : null}
    </div>
  );
}

/** Joins dictated text onto what's already typed. */
function join(a: string, b: string) {
  if (!a.trim()) return b;
  return /\s$/.test(a) ? `${a}${b}` : `${a} ${b}`;
}

/** How sure the learner is, from guessing (red) to certain (green). Unset
 *  until it's moved. */
function SureSlider({ value, onChange, disabled }: { value: number | null; onChange: (v: number | null) => void; disabled: boolean }) {
  const v = value ?? 50;
  return (
    <div className={`sure-slider${value === null ? " is-unset" : ""}`}>
      <span className="muted small">How sure are you?</span>
      <input
        type="range"
        min={0}
        max={100}
        step={5}
        value={v}
        disabled={disabled}
        aria-label="How sure are you?"
        aria-valuetext={value === null ? "Not set" : `${sureWord(v)}, ${v}%`}
        style={{ ["--sure" as string]: value === null ? "var(--text-faint)" : sureColor(v), ["--at" as string]: `${v}%` }}
        onChange={(e) => onChange(Number(e.target.value))}
        onPointerDown={() => value === null && onChange(v)}
      />
      <span className="sure-label small" style={{ color: value === null ? undefined : sureColor(v) }}>
        {value === null ? "Slide to say" : `${sureWord(v)} · ${v}%`}
      </span>
      {value !== null && (
        <button className="link small" disabled={disabled} onClick={() => onChange(null)}>
          Clear
        </button>
      )}
    </div>
  );
}

function Composer({
  value,
  onChange,
  inputRef,
  attached,
  onAttach,
  onDetach,
  placeholder,
  onSend,
  disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  attached: string[];
  onAttach: (path: string) => void;
  onDetach: (path: string) => void;
  placeholder: string;
  onSend: () => void;
  disabled: boolean;
}) {
  const [picking, setPicking] = useState(false);
  const sp = useContext(SpeechContext);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);

  useEffect(() => {
    if (!picking || !query.trim()) {
      setHits([]);
      return;
    }
    let live = true;
    const t = window.setTimeout(() => {
      api
        .search(query)
        .then((h) => live && setHits(h.filter((x, i, all) => all.findIndex((y) => y.path === x.path) === i).slice(0, 8)))
        .catch(() => live && setHits([]));
    }, 150);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [picking, query]);

  return (
    <div className="lesson-composer">
      {attached.length > 0 && (
        <div className="lesson-attached">
          {attached.map((p) => (
            <span key={p} className="chip">
              📎 {p.split("/").pop()}
              <button className="icon-button" aria-label={`Remove ${p}`} onClick={() => onDetach(p)}>
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      {picking && (
        <div className="lesson-picker">
          <input autoFocus placeholder="Find a note, PDF or file in your library" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setPicking(false)} />
          {hits.length > 0 && (
            <ul>
              {hits.map((h) => (
                <li key={h.path}>
                  <button
                    onClick={() => {
                      onAttach(h.path);
                      setPicking(false);
                      setQuery("");
                    }}
                  >
                    {h.path}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div className="lesson-composer-row">
        <button className="icon-button" title="Point the tutor at something in your library" aria-label="Attach from library" onClick={() => setPicking((v) => !v)}>
          📎
        </button>
        <Dictate speech={sp.speech} deepgram={sp.deepgram} onSpent={sp.onSpent} disabled={disabled} onText={(t) => onChange(join(value, t))} />
        <textarea
          ref={inputRef}
          rows={2}
          value={value}
          placeholder={placeholder}
          aria-label="Message to the tutor"
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              onSend();
            }
          }}
        />
        <button className="primary" disabled={disabled || (!value.trim() && !attached.length)} onClick={onSend}>
          Send
        </button>
      </div>
    </div>
  );
}

function SideAsk({
  quote,
  x,
  y,
  disabled,
  onAsk,
  onClose,
}: {
  quote: string;
  x: number;
  y: number;
  disabled: boolean;
  onAsk: (q: string) => Promise<void>;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const ask = async () => {
    if (!q.trim()) return;
    setBusy(true);
    await onAsk(q.trim());
    setBusy(false);
  };
  return (
    <div className="lesson-side-ask" style={{ left: x, top: y }} role="dialog" aria-label="Ask about this">
      <blockquote>{quote.length > 160 ? `${quote.slice(0, 160)}…` : quote}</blockquote>
      <input
        autoFocus
        value={q}
        placeholder="Your question about this"
        disabled={busy || disabled}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") void ask();
          if (e.key === "Escape") onClose();
        }}
      />
      <div className="dialog-buttons">
        <button onClick={onClose}>Cancel</button>
        <button className="primary" disabled={busy || disabled || !q.trim()} onClick={() => void ask()}>
          {busy ? "Asking…" : "Ask"}
        </button>
      </div>
    </div>
  );
}

function StatsButton({ lesson }: { lesson: Lesson }) {
  const [open, setOpen] = useState(false);
  const s = lesson.stats;
  const u = s.usage;
  const input = u.input + u.cacheRead + u.cacheWrite;
  const cached = input ? Math.round((u.cacheRead / input) * 100) : 0;
  const full = s.contextLimit ? Math.min(1, s.context / s.contextLimit) : 0;
  const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n));
  return (
    <span className="lesson-stats-wrap">
      <button className="lesson-stats-button" onClick={() => setOpen((v) => !v)} aria-expanded={open} title="What this lesson has used">
        {money(s.costMicros / 1e6)}
      </button>
      {open && (
        <div className="lesson-stats" role="dialog" aria-label="Lesson usage">
          <dl>
            <dt>Cost so far</dt>
            <dd>{money(s.costMicros / 1e6)}</dd>
            <dt>Requests</dt>
            <dd>{s.calls}</dd>
            <dt>Input</dt>
            <dd>
              {k(input)} tokens, {cached}% from the cache
            </dd>
            <dt>Output</dt>
            <dd>{k(u.output)} tokens</dd>
            <dt>Condensed</dt>
            <dd>{s.condensed ? `${s.condensed} time${s.condensed === 1 ? "" : "s"}` : "Not yet"}</dd>
          </dl>
          <div className="small">How full the tutor's memory is</div>
          <div className="meter" aria-label={`${Math.round(full * 100)}% of the context used`}>
            <div className="meter-fill" style={{ width: `${Math.max(full * 100, 1)}%` }} />
          </div>
          <div className="muted small">
            {k(s.context)} of {k(s.contextLimit)} tokens. Long lessons are condensed automatically, keeping what matters.
          </div>
        </div>
      )}
    </span>
  );
}

const NODE_W = 150;
const NODE_H = 60;
const GAP_X = 18;
const GAP_Y = 40;
const MIN_ZOOM = 0.3;
const MAX_ZOOM = 2.5;
const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(z * 100) / 100));

/** The plan as a map: foundations at the bottom, the goal at the top. */
function PlanMap({
  plan,
  phase,
  canSkip,
  onKnow,
  big = false,
  onExpand,
}: {
  plan: PlanStep[];
  phase: Lesson["phase"];
  canSkip: boolean;
  onKnow: (id: string) => void;
  /** Shown in the large window: fits the whole map, not just its width. */
  big?: boolean;
  onExpand?: () => void;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const layout = useMemo(() => layoutPlan(plan), [plan]);
  // Zoom: "fit" follows the space the map has (so widening the panel makes
  // the map bigger); a number is a zoom the learner chose.
  const [zoom, setZoom] = useState<number | "fit">("fit");
  const [room, setRoom] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const scroll = useRef<HTMLDivElement>(null);
  const pan = useRef<{ x: number; y: number; left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el) return;
    const measure = () => setRoom({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [plan.length > 0]);

  const fit = useMemo(() => {
    if (!room.w) return 1;
    const byWidth = (room.w - 8) / layout.width;
    // The big window fits the whole map; the side panel fits its width, as
    // long as the map still fits on screen.
    const tall = big ? room.h - 8 : window.innerHeight * 0.6;
    const z = tall > 0 ? Math.min(byWidth, tall / layout.height) : byWidth;
    // In the side panel, keep the words readable (scroll for the rest) and
    // don't let a small map blow up past a comfortable size.
    return big ? clampZoom(z) : clampZoom(Math.min(Math.max(z, 0.65), 1.6));
  }, [room, layout, big]);
  const scale = zoom === "fit" ? fit : zoom;

  // Zoom around a point (in the scroller's own coordinates), keeping it still.
  const zoomTo = useCallback(
    (next: number, at?: { x: number; y: number }) => {
      const el = scroll.current;
      const z = clampZoom(next);
      if (!el) return setZoom(z);
      const px = at?.x ?? el.clientWidth / 2;
      const py = at?.y ?? el.clientHeight / 2;
      const fx = (el.scrollLeft + px) / scale;
      const fy = (el.scrollTop + py) / scale;
      setZoom(z);
      requestAnimationFrame(() => {
        el.scrollLeft = fx * z - px;
        el.scrollTop = fy * z - py;
      });
    },
    [scale],
  );

  // Ctrl/Cmd + wheel (and trackpad pinch) zooms the map instead of the page.
  useEffect(() => {
    const el = scroll.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoomTo(scale * Math.exp(-e.deltaY * 0.0025), { x: e.clientX - r.left, y: e.clientY - r.top });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomTo, scale, plan.length > 0]);

  if (!plan.length) {
    return (
      <p className="muted small">
        {phase === "probe"
          ? "The tutor is finding out what you already know. Then it plans the shortest route to your goal, and the plan shows up here."
          : "No plan yet."}
      </p>
    );
  }
  const done = plan.filter((p) => p.state === "done" || p.state === "known").length;
  const step = plan.find((p) => p.id === picked);
  return (
    <div className={`plan-map${big ? " is-big" : ""}`}>
      <div className="plan-map-bar">
        <span className="muted small">
          {done} of {plan.length} steps done
        </span>
        <span className="plan-zoom" role="group" aria-label="Map size">
          <button className="icon-button" title="Smaller (Ctrl + scroll)" aria-label="Zoom out" onClick={() => zoomTo(scale / 1.2)} disabled={scale <= MIN_ZOOM}>
            −
          </button>
          <button
            className={`plan-zoom-level${zoom === "fit" ? " is-active" : ""}`}
            title={zoom === "fit" ? "Fitting the map to the panel. Click for actual size." : "Fit the map to the panel"}
            onClick={() => (zoom === "fit" ? zoomTo(1) : setZoom("fit"))}
          >
            {zoom === "fit" ? "Fit" : `${Math.round(scale * 100)}%`}
          </button>
          <button className="icon-button" title="Larger (Ctrl + scroll)" aria-label="Zoom in" onClick={() => zoomTo(scale * 1.2)} disabled={scale >= MAX_ZOOM}>
            +
          </button>
          {onExpand && (
            <button className="icon-button" title="Open the map in a big window" aria-label="Open the map in a big window" onClick={onExpand}>
              ⤢
            </button>
          )}
        </span>
      </div>
      <div
        className="plan-map-scroll"
        ref={scroll}
        onPointerDown={(e) => {
          // Drag the background to move around a zoomed-in map.
          if ((e.target as Element).closest(".plan-node") || e.button !== 0) return;
          const el = scroll.current!;
          pan.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
          (e.currentTarget as Element).setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (!pan.current) return;
          const el = scroll.current!;
          el.scrollLeft = pan.current.left - (e.clientX - pan.current.x);
          el.scrollTop = pan.current.top - (e.clientY - pan.current.y);
        }}
        onPointerUp={() => (pan.current = null)}
        onPointerCancel={() => (pan.current = null)}
      >
        <div className="plan-map-sizer" style={{ width: layout.width * scale, height: layout.height * scale }}>
          <div className="plan-map-canvas" style={{ width: layout.width, height: layout.height, transform: `scale(${scale})` }}>
            <svg width={layout.width} height={layout.height} aria-hidden="true">
              <defs>
                <marker id={big ? "plan-arrow-big" : "plan-arrow"} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
                  <path d="M0,0 L8,4 L0,8 z" className="plan-arrow" />
                </marker>
              </defs>
              {plan.flatMap((p) =>
                p.needs.map((n) => {
                  const a = layout.pos.get(n);
                  const b = layout.pos.get(p.id);
                  if (!a || !b) return null;
                  // From the top of the step it builds on to the bottom of this one, curving.
                  const x1 = a.x + NODE_W / 2;
                  const y1 = a.y;
                  const x2 = b.x + NODE_W / 2;
                  const y2 = b.y + NODE_H;
                  const bend = Math.max(18, (y1 - y2) / 2);
                  return (
                    <path
                      key={`${n}-${p.id}`}
                      d={`M${x1},${y1} C${x1},${y1 - bend} ${x2},${y2 + bend} ${x2},${y2}`}
                      className={`plan-edge${picked && (picked === n || picked === p.id) ? " is-lit" : ""}`}
                      markerEnd={`url(#${big ? "plan-arrow-big" : "plan-arrow"})`}
                    />
                  );
                }),
              )}
            </svg>
            {plan.map((p) => {
              const at = layout.pos.get(p.id)!;
              return (
                <button
                  key={p.id}
                  className={`plan-node state-${p.state}${p.foundation ? " is-foundation" : ""}${picked === p.id ? " is-picked" : ""}`}
                  style={{ left: at.x, top: at.y, width: NODE_W, height: NODE_H }}
                  title={`${p.label} (${STATE_LABEL[p.state]})`}
                  onClick={() => setPicked(picked === p.id ? null : p.id)}
                >
                  <span>{p.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
      {step && (
        <div className="plan-step-detail">
          <strong>{step.label}</strong>
          <div className="muted small">
            {STATE_LABEL[step.state]}
            {step.foundation ? " · a foundation" : ""}
            {step.needs.length ? ` · builds on ${step.needs.map((n) => plan.find((x) => x.id === n)?.label ?? n).join(", ")}` : ""}
          </div>
          {canSkip && (step.state === "todo" || step.state === "current" || step.state === "shaky") && (
            <button
              className="small"
              onClick={() => {
                onKnow(step.id);
                setPicked(null);
              }}
            >
              I already know this
            </button>
          )}
        </div>
      )}
      <div className="plan-legend small">
        {(["current", "done", "known", "shaky", "todo"] as const).map((s) => (
          <span key={s}>
            <i className={`plan-dot state-${s}`} /> {STATE_LABEL[s]}
          </span>
        ))}
      </div>
    </div>
  );
}

/** The plan map in a big window, for when the side panel is too small. */
function PlanMapWindow(props: { plan: PlanStep[]; phase: Lesson["phase"]; canSkip: boolean; onKnow: (id: string) => void; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && props.onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div className="modal plan-map-window" role="dialog" aria-label="Lesson plan">
        <div className="modal-header">
          <h2>Lesson plan</h2>
          <button className="icon-button" aria-label="Close" onClick={props.onClose}>
            ×
          </button>
        </div>
        <PlanMap plan={props.plan} phase={props.phase} canSkip={props.canSkip} onKnow={props.onKnow} big />
      </div>
    </div>
  );
}

/** Rows by depth: a step sits one row above the deepest step it needs. */
function layoutPlan(plan: PlanStep[]) {
  const depth = new Map<string, number>();
  const ids = new Set(plan.map((p) => p.id));
  const visit = (id: string, seen: Set<string>): number => {
    if (depth.has(id)) return depth.get(id)!;
    if (seen.has(id)) return 0;
    seen.add(id);
    const p = plan.find((x) => x.id === id);
    const needs = (p?.needs ?? []).filter((n) => ids.has(n));
    const d = needs.length ? Math.max(...needs.map((n) => visit(n, seen))) + 1 : 0;
    depth.set(id, d);
    return d;
  };
  plan.forEach((p) => visit(p.id, new Set()));
  const rows: string[][] = [];
  for (const p of plan) (rows[depth.get(p.id)!] ??= []).push(p.id);
  const widest = Math.max(1, ...rows.map((r) => r?.length ?? 0));
  const width = widest * NODE_W + (widest - 1) * GAP_X + 8;
  const height = rows.length * NODE_H + (rows.length - 1) * GAP_Y + 8;
  const pos = new Map<string, { x: number; y: number }>();
  rows.forEach((row, r) => {
    if (!row) return;
    const rowWidth = row.length * NODE_W + (row.length - 1) * GAP_X;
    const left = (width - rowWidth) / 2;
    row.forEach((id, i) => {
      // Row 0 (foundations) at the bottom.
      pos.set(id, { x: left + i * (NODE_W + GAP_X), y: height - 4 - NODE_H - r * (NODE_H + GAP_Y) });
    });
  });
  return { width, height, pos };
}

/** Asks what to learn in a topic, then starts the lesson. */
export function StartLessonModal({
  topic,
  initialGoal,
  focus,
  status,
  onSetup,
  onStarted,
  onClose,
}: {
  topic: string;
  initialGoal?: string;
  /** Ideas picked in the graph to start from. */
  focus?: string[];
  status: AiStatus | null;
  onSetup: () => void;
  onStarted: (note: string) => void;
  onClose: () => void;
}) {
  const d = useDialogs();
  const [goal, setGoal] = useState(initialGoal ?? "");
  const [busy, setBusy] = useState(false);
  const [material, setMaterial] = useState<Material[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  /** The pages to read first, per PDF. */
  const [ranges, setRanges] = useState<Record<string, string>>({});
  const name = topic.split("/").pop() ?? topic;

  useEffect(() => {
    tutor
      .material(topic)
      .then((m) => {
        setMaterial(m);
        setPicked(new Set(m.map((x) => x.path)));
        setRanges(Object.fromEntries(m.filter((x) => x.range).map((x) => [x.path, x.range!])));
      })
      .catch(() => setMaterial([]));
  }, [topic]);
  const ideas = [`Understand ${name} from the ground up`, `Get ready for an exam on ${name}`, `Fix what I keep getting wrong in ${name}`];
  const start = async () => {
    if (!goal.trim()) return;
    setBusy(true);
    try {
      const l = await tutor.start(topic, goal.trim(), material
          ? material
              .filter((m) => picked.has(m.path))
              .map((m) => (m.kind === "pdf" && ranges[m.path]?.trim() ? `${m.path}#page=${ranges[m.path].trim()}` : m.path))
          : null,
        focus?.length ? focus : null,
      );
      onStarted(l.note);
    } catch (e) {
      d.toast(message(e), true);
      setBusy(false);
    }
  };
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal ai-modal start-lesson" role="dialog" aria-label="Learn with the tutor">
        <div className="modal-header">
          <h2>Learn {name} with the tutor</h2>
          <button className="icon-button" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        {!status?.ready ? (
          <NotReady status={status} onSetup={onSetup} />
        ) : (
          <>
            <p className="muted small">
              The tutor reads your notes and past answers, asks a few questions to find out what you already know, then
              teaches the shortest route to your goal, one step at a time.
            </p>
            <label className="field">
              <span>What would you like to be able to do?</span>
              <textarea
                autoFocus
                rows={3}
                value={goal}
                placeholder="For example: solve projectile problems without looking at my notes"
                onChange={(e) => setGoal(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void start();
                  }
                }}
              />
            </label>
            {focus && focus.length > 0 && (
              <div className="lesson-focus">
                <span className="muted small">Starting from {focus.length === 1 ? "this idea" : `these ${focus.length} ideas`} from your graph:</span>
                <ul>
                  {focus.map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
              </div>
            )}
            <div className="lesson-ideas">
              {ideas.map((i) => (
                <button key={i} className="chip" onClick={() => setGoal(i)}>
                  {i}
                </button>
              ))}
            </div>
            {material && material.length > 0 && (
              <div className="lesson-sources">
                <div className="lesson-sources-head">
                  <span>Teach from</span>
                  <span className="muted small">The tutor starts from these and cites their pages; it only goes beyond them where they don't cover something.</span>
                </div>
                <ul>
                  {material.map((m) => {
                    const rel = m.path.startsWith(`${topic}/`) ? m.path.slice(topic.length + 1) : m.path;
                    return (
                      <li key={m.path}>
                        <label>
                          <input
                            type="checkbox"
                            checked={picked.has(m.path)}
                            onChange={(e) =>
                              setPicked((p) => {
                                const n = new Set(p);
                                if (e.target.checked) n.add(m.path);
                                else n.delete(m.path);
                                return n;
                              })
                            }
                          />
                          <span>{m.kind === "pdf" ? "📕" : "📝"}</span>
                          <span className="lesson-source-name">{m.overview ? `${rel.replace(/\.md$/, "")} (overview)` : rel.replace(/\.md$/, "")}</span>
                          {m.kind === "pdf" && (
                            <span className="muted small">{m.pages ? `${m.pages} page${m.pages === 1 ? "" : "s"}` : "text not read yet: open it once"}</span>
                          )}
                        </label>
                        {m.kind === "pdf" && picked.has(m.path) && (
                          <label className="lesson-source-range" title="The pages this topic is on, read first. Link them from the topic's overview to keep them.">
                            <span className="muted small">Pages</span>
                            <input
                              value={ranges[m.path] ?? ""}
                              placeholder="all"
                              aria-label={`Pages of ${rel} to teach from`}
                              onChange={(e) => setRanges((r) => ({ ...r, [m.path]: e.target.value }))}
                            />
                          </label>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            {material && material.length === 0 && (
              <p className="muted small">
                This topic has no notes or PDFs yet, so the tutor teaches from what it knows. Import your textbook or lecture
                notes first to have it teach from them.
              </p>
            )}
            <p className="muted small">
              Lessons use your smart model and cost a few cents each. They're saved in this topic, and the tutor keeps a
              short learner profile here too, which you can read and edit.
            </p>
            <div className="dialog-buttons">
              <button onClick={onClose}>Cancel</button>
              <button className="primary" disabled={busy || !goal.trim()} onClick={() => void start()}>
                {busy ? "Starting…" : "Start the lesson"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
