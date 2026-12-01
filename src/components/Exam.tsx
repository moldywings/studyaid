// Exam mode: pick topics and a number of questions, answer them all (no
// timer), then everything is graded at the end. Mistakes come with the right
// answer, an explanation and a link back to their topic.
//
// Also the weak-areas view, which ranks topics and items by how often
// they're missed.

import { useEffect, useMemo, useState } from "react";
import { ai, api, newSeed } from "../lib/api";
import { baseName, examOwner } from "../lib/paths";
import type { Grade, Instance, Question, Response, TreeNode, WeakAreas } from "../lib/types";
import { useDialogs } from "./Dialogs";
import Markdown from "./Markdown";
import { AnswerArea, GradeBox, KIND_LABEL, describeAnswer, emptyResponse, hasAnswer } from "./Questions";
import type { WorkspaceActions } from "./Workspace";

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

interface Photo {
  mediaType: string;
  data: string;
  url: string;
}

interface Item {
  question: Question;
  instance: Instance;
  response: Response;
  photos: Photo[];
  grade?: Grade & { transcription?: string };
  /** Short answer with no AI available: the student marks it. */
  selfMark?: boolean;
  error?: string;
}

/** Shrinks a photo to at most 1,600 pixels on its longest side, as JPEG. */
async function loadPhoto(file: File): Promise<Photo> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const url = canvas.toDataURL("image/jpeg", 0.85);
  return { mediaType: "image/jpeg", data: url.slice(url.indexOf(",") + 1), url };
}

function allTopics(nodes: TreeNode[], depth = 0, out: { path: string; name: string; depth: number }[] = []) {
  for (const n of nodes) {
    if (n.kind !== "topic") continue;
    out.push({ path: n.path, name: n.name, depth });
    allTopics(n.children, depth + 1, out);
  }
  return out;
}

function ExamSetup({
  tree,
  initialTopics,
  defaultCount,
  onStart,
}: {
  tree: TreeNode[];
  initialTopics: string[];
  defaultCount: number;
  onStart: (topics: string[], count: number) => void;
}) {
  const topics = useMemo(() => allTopics(tree), [tree]);
  const [picked, setPicked] = useState<string[]>(initialTopics);
  const [count, setCount] = useState(defaultCount);
  const [available, setAvailable] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!picked.length) {
      setAvailable(0);
      return;
    }
    Promise.all(picked.map((t) => api.listQuestions(t, true).catch(() => [] as Question[]))).then((lists) => {
      if (!cancelled) setAvailable(new Set(lists.flat().map((q) => q.path)).size);
    });
    return () => {
      cancelled = true;
    };
  }, [picked]);

  // Ticking a topic covers its subtopics, so they're shown ticked too.
  const covered = (path: string) => picked.some((p) => path === p || path.startsWith(`${p}/`));
  const toggle = (path: string) =>
    setPicked((ps) =>
      ps.includes(path) ? ps.filter((p) => p !== path) : [...ps.filter((p) => !p.startsWith(`${path}/`)), path],
    );

  return (
    <div className="exam-setup">
      <h1>New exam</h1>
      <p className="muted">
        Pick the topics and how many questions. There's no time limit, and everything is graded when you finish.
      </p>
      <div className="exam-topics" role="group" aria-label="Topics">
        {topics.length === 0 && <p className="muted">Add a subject with some questions first.</p>}
        {topics.map((t) => {
          const inherited = covered(t.path) && !picked.includes(t.path);
          return (
            <label key={t.path} className="checkbox" style={{ paddingLeft: t.depth * 18 }}>
              <input type="checkbox" checked={covered(t.path)} disabled={inherited} onChange={() => toggle(t.path)} />
              {t.name}
            </label>
          );
        })}
      </div>
      <div className="exam-start">
        <label className="field inline">
          <span>Questions</span>
          <input type="number" min={1} max={200} value={count} onChange={(e) => setCount(Math.max(1, Math.min(200, Number(e.target.value) || 1)))} />
        </label>
        <span className="muted small">
          {available === null ? "" : available === 0 ? "No questions in these topics yet." : `${available} available${available < count ? `, so the exam will have ${available}` : ""}.`}
        </span>
        <span className="spacer" />
        <button className="primary big" disabled={!available} onClick={() => onStart(picked, count)}>
          Start exam
        </button>
      </div>
    </div>
  );
}

function PhotoPicker({ photos, onChange, disabled }: { photos: Photo[]; onChange: (p: Photo[]) => void; disabled: boolean }) {
  const d = useDialogs();
  return (
    <div className="photo-picker">
      {photos.map((p, i) => (
        <div key={i} className="photo-thumb">
          <img src={p.url} alt={`Photo ${i + 1} of your working`} />
          {!disabled && (
            <button className="icon-button" aria-label="Remove photo" onClick={() => onChange(photos.filter((_, j) => j !== i))}>
              ×
            </button>
          )}
        </div>
      ))}
      {!disabled && photos.length < 4 && (
        <label className="button-like small">
          📷 {photos.length ? "Add another photo" : "Add a photo of your working"}
          <input
            type="file"
            accept="image/*"
            hidden
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              try {
                onChange([...photos, await loadPhoto(file)]);
              } catch (err) {
                d.toast(`Couldn't read that photo: ${message(err)}`, true);
              }
            }}
          />
        </label>
      )}
    </div>
  );
}

export function ExamView({
  tree,
  initialTopics,
  defaultCount,
  set,
  questions,
  actions,
}: {
  tree: TreeNode[];
  initialTopics: string[];
  defaultCount: number;
  /** An uploaded exam to take, in paper order. */
  set?: string;
  /** Particular questions to take again (from a past generated exam). */
  questions?: string[];
  actions: WorkspaceActions;
}) {
  const d = useDialogs();
  const fixed = !!set || !!questions?.length;
  const [phase, setPhase] = useState<"setup" | "loading" | "taking" | "grading" | "results">(fixed ? "loading" : "setup");
  const [items, setItems] = useState<Item[]>([]);
  const [examId, setExamId] = useState("");
  const [topics, setTopics] = useState<string[]>(initialTopics);
  const [progress, setProgress] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);

  const begin = async (qs: Question[], id: string) => {
    const built: Item[] = [];
    for (const q of qs) {
      try {
        built.push({ question: q, instance: await api.questionInstance(q.path, newSeed()), response: emptyResponse(), photos: [] });
      } catch {
        // A question that can't be shown (a broken template) is skipped.
      }
    }
    if (!built.length) throw new Error("None of those questions could be shown.");
    setTopics([...new Set(built.map((it) => it.question.topic))]);
    setItems(built);
    setExamId(id);
    setPhase("taking");
    window.scrollTo(0, 0);
  };

  const start = async (ts: string[], count: number) => {
    try {
      await begin(await api.examQuestions(ts, count, newSeed()), new Date().toISOString());
      setTopics(ts);
    } catch (e) {
      d.toast(message(e), true);
    }
  };

  // An uploaded exam, or the same questions as a past exam.
  const startFixed = async () => {
    setLoadError(null);
    try {
      if (set) {
        const qs = await api.listQuestions(set, false);
        if (!qs.length) throw new Error("This exam has no questions yet. Open it to read them from the paper or add them.");
        await begin(qs, `${set}#${new Date().toISOString()}`);
      } else {
        const qs: Question[] = [];
        for (const p of questions ?? []) {
          try {
            qs.push(await api.readQuestion(p));
          } catch {
            // Deleted since: left out.
          }
        }
        await begin(qs, new Date().toISOString());
      }
    } catch (e) {
      setLoadError(message(e));
    }
  };
  useEffect(() => {
    if (fixed) void startFixed();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const update = (i: number, patch: Partial<Item>) => setItems((xs) => xs.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  const finish = async () => {
    const blank = items.filter((it) => !hasAnswer(it.question.kind, it.response, it.instance) && !it.photos.length).length;
    if (blank) {
      const ok = await d.confirm(
        "Finish the exam?",
        `${blank} question${blank === 1 ? " has" : "s have"} no answer yet and will count as wrong.`,
        { confirm: "Finish and grade" },
      );
      if (!ok) return;
    }
    setPhase("grading");
    const out: Item[] = items.map((x) => ({ ...x }));
    // 1. Everything the app can mark itself, and the right answers.
    setProgress("Checking answers…");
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
      setProgress(`Grading photo ${n + 1} of ${withPhotos.length}…`);
      try {
        const r = await ai.gradePhoto(it.instance.prompt, it.grade!.expected, it.photos);
        it.grade = { correct: r.correct, score: r.score, expected: it.grade!.expected, feedback: r.feedback, transcription: r.transcription };
      } catch (e) {
        it.error = message(e);
        if (it.grade?.correct === null) it.selfMark = true;
      }
      actions.aiSpent();
    }
    // 3. Written answers, in batches.
    const written = out.filter((it) => it.grade?.correct === null && !it.photos.length && it.response.text.trim());
    if (written.length) {
      if (actions.ai.ready) {
        setProgress(`Grading ${written.length} written answer${written.length === 1 ? "" : "s"}…`);
        try {
          const r = await ai.gradeWritten(
            written.map((it) => ({ question: it.instance.prompt, expected: it.question.answer, given: it.response.text })),
          );
          written.forEach((it, i) => {
            it.grade = { ...r.grades[i], expected: it.question.answer };
          });
        } catch (e) {
          written.forEach((it) => {
            it.error = message(e);
            it.selfMark = true;
          });
        }
        actions.aiSpent();
      } else {
        written.forEach((it) => (it.selfMark = true));
      }
    }
    // Blank short answers are simply wrong.
    for (const it of out) {
      if (it.grade?.correct === null && !it.selfMark) it.grade = { ...it.grade, correct: false, score: 0 };
      if (it.grade && it.grade.correct !== null) {
        api.logAttempt({ path: it.question.path, correct: it.grade.correct, score: it.grade.score, mode: "exam", exam: examId }).catch(() => undefined);
      }
    }
    setItems(out);
    setPhase("results");
    window.scrollTo(0, 0);
  };

  const selfMark = (i: number, correct: boolean) => {
    const it = items[i];
    if (!it.grade) return;
    update(i, { grade: { ...it.grade, correct, score: correct ? 1 : 0 }, selfMark: false });
    api.logAttempt({ path: it.question.path, correct, mode: "exam", exam: examId }).catch(() => undefined);
  };

  if (phase === "setup") return <ExamSetup tree={tree} initialTopics={initialTopics} defaultCount={defaultCount} onStart={start} />;

  if (phase === "loading")
    return (
      <div className="empty-state">
        {loadError ? (
          <>
            <h2>Couldn't start this exam</h2>
            <p className="muted">{loadError}</p>
            {set && <button onClick={() => actions.open(set, { kind: "examset" })}>Open the exam</button>}
          </>
        ) : (
          <p className="muted">Getting the exam ready…</p>
        )}
      </div>
    );

  if (phase === "grading")
    return (
      <div className="empty-state">
        <h2>Grading your exam</h2>
        <p className="muted">{progress}</p>
      </div>
    );

  const graded = phase === "results";
  const marked = items.filter((it) => it.grade && it.grade.correct !== null);
  const score = marked.reduce((s, it) => s + (it.grade!.score ?? 0), 0);
  const byTopic = new Map<string, { score: number; n: number }>();
  for (const it of marked) {
    const t = byTopic.get(it.question.topic) ?? { score: 0, n: 0 };
    byTopic.set(it.question.topic, { score: t.score + it.grade!.score, n: t.n + 1 });
  }
  const answered = items.filter((it) => hasAnswer(it.question.kind, it.response, it.instance) || it.photos.length).length;

  return (
    <div className="exam-view">
      {graded ? (
        <header className="exam-summary">
          <h1>
            {Math.round(score * 10) / 10} / {items.length}
            <span className="muted"> ({items.length ? Math.round((score / items.length) * 100) : 0}%)</span>
          </h1>
          {items.length - marked.length > 0 && (
            <p className="muted">{items.length - marked.length} answer(s) still need you to mark them below.</p>
          )}
          {byTopic.size > 1 && (
            <ul className="topic-scores">
              {[...byTopic.entries()]
                .sort((a, b) => a[1].score / a[1].n - b[1].score / b[1].n)
                .map(([t, s]) => (
                  <li key={t}>
                    <button className="link" onClick={() => actions.open(t, { kind: "topic" })}>
                      {baseName(t)}
                    </button>
                    <span className="muted">
                      {Math.round(s.score * 10) / 10} / {s.n}
                    </span>
                  </li>
                ))}
            </ul>
          )}
          <div className="dialog-buttons">
            {set ? (
              <>
                <button onClick={() => actions.open(set, { kind: "examset" })}>Back to the exam</button>
                <button className="primary" onClick={startFixed}>
                  Take it again
                </button>
              </>
            ) : (
              <>
                <button onClick={() => setPhase("setup")}>New exam</button>
                <button onClick={() => begin(items.map((it) => it.question), new Date().toISOString()).catch((e) => d.toast(message(e), true))}>
                  Retake these questions
                </button>
                <button className="primary" onClick={() => start(topics, items.length)}>
                  Retake with new questions
                </button>
              </>
            )}
          </div>
        </header>
      ) : (
        <header className="exam-summary">
          <h1>{set ? baseName(set) : "Exam"}</h1>
          <p className="muted">
            {items.length} questions · {set ? `${set.includes("/Past exams/") ? "past exam" : "your exam"}, ${baseName(examOwner(set) ?? "")}` : topics.map(baseName).join(", ")} · no time limit
          </p>
        </header>
      )}

      <ol className="exam-questions">
        {items.map((it, i) => {
          const canPhoto = actions.ai.ready && (it.question.kind === "template" || it.question.kind === "short-answer");
          return (
            <li key={i} className={`exam-question${graded ? (it.grade?.correct ? " is-right" : it.grade?.correct === false ? " is-wrong" : "") : ""}`}>
              <div className="exam-question-head">
                <span className="exam-number">{it.question.number ?? i + 1}</span>
                <span className="pill">{baseName(it.question.topic)}</span>
                <span className="muted small">{KIND_LABEL[it.question.kind]}</span>
              </div>
              <div className="question-prompt">
                <Markdown text={it.instance.prompt} sourcePath={it.question.path} actions={actions} />
              </div>
              <AnswerArea
                kind={it.question.kind}
                instance={it.instance}
                value={it.response}
                onChange={(r) => update(i, { response: r })}
                disabled={graded}
                sourcePath={it.question.path}
              />
              {(canPhoto || it.photos.length > 0) && (
                <PhotoPicker photos={it.photos} onChange={(p) => update(i, { photos: p })} disabled={graded} />
              )}
              {graded && it.error && <p className="ai-error">{it.error}</p>}
              {graded && it.grade && (
                <GradeBox
                  grade={it.grade}
                  transcription={it.grade.transcription}
                  explanation={it.instance.explanation}
                  sourcePath={it.question.path}
                  onExplain={
                    !it.grade.correct
                      ? () =>
                          actions.explain({
                            passage: it.instance.prompt,
                            context: `The correct answer is: ${it.grade?.expected}\nThe student answered: ${describeAnswer(it.question.kind, it.response, it.instance) || "(nothing)"}\nExplain why the correct answer is right and where the student's answer goes wrong.`,
                            topic: it.question.topic,
                            source: it.question.path,
                          })
                      : undefined
                  }
                />
              )}
              {graded && it.selfMark && (
                <div className="self-mark">
                  <span className="muted small">
                    {actions.ai.ready ? "This one couldn't be graded automatically." : "AI grading isn't set up, so compare with the model answer and mark it yourself:"}
                  </span>
                  <button onClick={() => selfMark(i, false)}>I got it wrong</button>
                  <button className="primary" onClick={() => selfMark(i, true)}>
                    I got it right
                  </button>
                </div>
              )}
              {graded && !it.grade?.correct && (
                <button className="link small" onClick={() => actions.open(it.question.topic, { kind: "topic" })}>
                  Review {baseName(it.question.topic)}
                </button>
              )}
            </li>
          );
        })}
      </ol>

      {!graded && (
        <div className="exam-finish">
          <span className="muted">
            {answered} of {items.length} answered
          </span>
          <button className="primary big" onClick={finish}>
            Finish and grade
          </button>
        </div>
      )}
    </div>
  );
}

// ---- Weak areas -----------------------------------------------------------------

export function WeakAreasView({ actions }: { actions: WorkspaceActions }) {
  const [data, setData] = useState<WeakAreas | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .weakAreas(90, null)
      .then(setData)
      .catch((e) => setError(message(e)));
  }, [actions.version]);

  if (error) return <div className="empty-state ai-error">{error}</div>;
  if (!data) return <div className="study-view loading" />;
  const ranked = data.topics.filter((t) => t.answers >= 3);
  const weakest = ranked.filter((t) => t.accuracy < 0.85).slice(0, 3);

  if (!data.topics.length)
    return (
      <div className="empty-state">
        <h2>Nothing to show yet</h2>
        <p className="muted">Study some cards or take a quiz or exam, and the topics you miss most will show up here.</p>
        <p className="muted">Studied with ChatGPT or another AI? Import the chat, and what you struggled with counts here too.</p>
        <p className="muted">Have graded homework or tests? Upload them, and the problems you lost points on count here too.</p>
        <div className="empty-actions">
          <button onClick={() => actions.importChat(null)}>Import a chat</button>
          <button onClick={() => actions.uploadExam(undefined, true)}>Upload graded work</button>
        </div>
      </div>
    );

  return (
    <div className="weak-view">
      <header>
        <h1>Weak areas</h1>
        <p className="muted">From your answers over the last 90 days. Recent answers count more.</p>
        <button onClick={() => actions.importChat(null)} title="Import a study chat with ChatGPT or another AI, to find your weak points">
          Import a chat
        </button>
        <button onClick={() => actions.uploadExam(undefined, true)} title="Upload work you've had graded, so the problems you lost points on count here">
          Upload graded work
        </button>
        {weakest.length > 0 && (
          <button className="primary" onClick={() => actions.exam(weakest.map((t) => t.topic))}>
            Exam on my {weakest.length === 1 ? "weakest topic" : `${weakest.length} weakest topics`}
          </button>
        )}
      </header>

      <section>
        <h3>Topics</h3>
        <table className="weak-table">
          <thead>
            <tr>
              <th>Topic</th>
              <th>Right</th>
              <th className="num">Answers</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.topics.map((t) => {
              const pct = Math.round(t.accuracy * 100);
              const level = t.answers < 3 ? "" : pct < 60 ? "is-high" : pct < 80 ? "is-warn" : "is-ok";
              return (
                <tr key={t.topic}>
                  <td>
                    <button className="link" onClick={() => actions.open(t.topic, { kind: "topic" })} title={t.topic}>
                      {baseName(t.topic)}
                    </button>
                    <span className="muted small"> {t.topic.includes("/") ? t.topic.slice(0, t.topic.lastIndexOf("/")) : ""}</span>
                  </td>
                  <td>
                    <div className={`accuracy ${level}`} title={`${pct}% right`}>
                      <div className="spending-bar">
                        <div style={{ width: `${pct}%` }} />
                      </div>
                      <span>{t.answers < 3 ? "too few to tell" : `${pct}%`}</span>
                    </div>
                  </td>
                  <td className="num">{t.answers}</td>
                  <td className="row-actions">
                    <button className="small" onClick={() => actions.quiz(t.topic)}>
                      Quiz
                    </button>
                    <button className="small" onClick={() => actions.practice(t.topic)}>
                      Cards
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      {data.items.length > 0 && (
        <section>
          <h3>Missed most</h3>
          <ul className="weak-items">
            {data.items.map((it) => (
              <li key={it.path}>
                <span className="pill">{it.kind === "card" ? "Card" : it.kind === "chat" ? "Chat" : "Question"}</span>
                <button
                  className="link weak-label"
                  onClick={async () => {
                    if (it.kind === "chat") {
                      actions.open(it.path.replace(/#\d+$/, ""), { newTab: true, kind: "note" });
                    } else if (it.kind === "card") {
                      const cards = await api.listCards(it.topic, false);
                      const card = cards.find((c) => c.path === it.path);
                      if (card) actions.editCard({ topic: card.topic, card });
                    } else {
                      const qs = await api.listQuestions(it.topic, false);
                      const q = qs.find((x) => x.path === it.path);
                      if (q) actions.editQuestion({ topic: q.topic, question: q });
                    }
                  }}
                >
                  <Markdown text={it.label} sourcePath={it.path} />
                </button>
                <span className="muted small">
                  {baseName(it.topic)} · missed {it.misses} of {it.answers}
                  {it.lastCorrect ? " · right last time" : ""}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
