// Quiz options: take the quiz on screen, or make a worksheet PDF to solve on
// paper or a tablet, then upload the solved pages to have them graded.

import { useCallback, useEffect, useRef, useState } from "react";
import { ai, api, dialogs, inTauri, newSeed } from "../lib/api";
import { readExamPart } from "../lib/examFiles";
import { baseName } from "../lib/paths";
import type { Grade, Instance, Question, Response, Worksheet, WorksheetAnswer, WorksheetQuestion } from "../lib/types";
import { money } from "./Ai";
import { useDialogs } from "./Dialogs";
import Markdown from "./Markdown";
import { GradeBox, KIND_LABEL, emptyResponse } from "./Questions";
import type { WorkspaceActions } from "./Workspace";
import { ProjectList } from "./Projects";

import { tr, plural } from "../i18n";

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

const WORK_FILE_TYPES = ["pdf", "png", "jpg", "jpeg", "webp", "gif"];
const MAX_QUESTIONS = 40;

function shuffle<T>(items: T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Makes (or makes again) a worksheet's PDF and saves it in its folder. */
async function makePdf(w: Worksheet): Promise<string> {
  const { worksheetPdf } = await import("../lib/worksheetPdf");
  const entries: { question: Question; instance: Instance }[] = [];
  for (const it of w.items) {
    try {
      entries.push({ question: await api.readQuestion(it.path), instance: await api.questionInstance(it.path, it.seed) });
    } catch {
      // A question deleted since is left out.
    }
  }
  if (!entries.length) throw new Error(tr("The questions on this worksheet were deleted."));
  const bytes = await worksheetPdf(w.name, baseName(w.topic), entries);
  if (w.pdf) {
    await api.writeFile(w.pdf, bytes);
    return w.pdf;
  }
  return api.addFile(w.path, `${w.name}.pdf`, bytes);
}

/** Offers to save a copy of the PDF outside the library (desktop only). */
async function saveCopy(pdf: string, name: string, toast: (t: string, error?: boolean) => void) {
  const dest = await dialogs.saveAs(tr("Save the worksheet"), `${name}.pdf`, "pdf", tr("PDF"));
  if (!dest) return false;
  try {
    await api.exportFile(pdf, dest);
    toast(tr("Saved {name}.", { name: dest.split(/[\\/]/).pop() ?? dest }));
    return true;
  } catch (e) {
    toast(message(e), true);
    return false;
  }
}

// ---- Choosing how to quiz ---------------------------------------------------------

export function QuizStart({
  topic,
  actions,
  onQuiz,
  onGrade,
  onProject,
}: {
  topic: string;
  actions: WorkspaceActions;
  onQuiz: () => void;
  onGrade: (worksheet: string) => void;
  onProject: () => void;
}) {
  const d = useDialogs();
  const [questions, setQuestions] = useState<Question[] | null>(null);
  const [sheets, setSheets] = useState<Worksheet[]>([]);
  const [count, setCount] = useState(10);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(() => {
    api.listWorksheets(topic).then(setSheets, () => setSheets([]));
  }, [topic]);
  useEffect(() => {
    api.listQuestions(topic, true).then(setQuestions, () => setQuestions([]));
    load();
  }, [topic, load, actions.version]);

  const n = questions?.length ?? 0;
  const shown = Math.max(1, Math.min(count, n, MAX_QUESTIONS));
  const defaultName = tr("{topic} worksheet {n}", { topic: baseName(topic), n: sheets.length + 1 });

  const make = async () => {
    if (!questions?.length) return;
    setBusy("make");
    try {
      const picked = shuffle(questions).slice(0, shown);
      const w = await api.createWorksheet(
        topic,
        (name.trim() || defaultName).replace(/[\\/:*?"<>|#^[\]]/g, "-"),
        picked.map((q) => ({ path: q.path, seed: newSeed() })),
      );
      const pdf = await makePdf(w);
      setName("");
      load();
      actions.refresh();
      if (inTauri) await saveCopy(pdf, w.name, d.toast);
      else d.toast(tr("Made {name}. It's kept with this topic's worksheets below.", { name: w.name }));
    } catch (e) {
      d.toast(message(e), true);
      load();
    } finally {
      setBusy(null);
    }
  };

  const remake = async (w: Worksheet) => {
    setBusy(w.path);
    try {
      await makePdf(w);
      load();
    } catch (e) {
      d.toast(message(e), true);
    } finally {
      setBusy(null);
    }
  };

  if (!questions) return <div className="study-view loading" />;
  const projectCard = (
    <section className="quiz-mode">
      <h2>{tr("Project")}</h2>
      <p className="muted">
        {tr("An assignment to do in your own tools, like a program to write or a part to model. Hand in your files and your AI grades them against a rubric.")}</p>
      <span className="spacer" />
      <button className="primary" onClick={onProject}>
        {tr("✦ New project")}</button>
    </section>
  );

  if (!questions.length)
    return (
      <div className="quiz-start">
        <div className="empty-state">
          <h2>{tr("No questions in {v0} yet", { v0: baseName(topic) })}</h2>
          <p className="muted">{tr("Add some on the topic's Questions tab, or have your AI write some from a note or PDF.")}</p>
          <button onClick={() => actions.open(topic, { kind: "topic" })}>{tr("Go to {v0}", { v0: baseName(topic) })}</button>
        </div>
        <div className="quiz-modes">{projectCard}</div>
        <ProjectList topic={topic} actions={actions} />
      </div>
    );

  return (
    <div className="quiz-start">
      <h1>{tr("Quiz on {topic}", { topic: baseName(topic) })}</h1>
      <p className="muted">{plural(n, "{n} practice question", "{n} practice questions")}</p>
      <div className="quiz-modes">
        <section className="quiz-mode">
          <h2>{tr("On screen")}</h2>
          <p className="muted">{tr("One question at a time, checked as you go.")}</p>
          <span className="spacer" />
          <button className="primary" onClick={onQuiz}>
            {tr("Start quiz")}</button>
        </section>
        <section className="quiz-mode">
          <h2>{tr("Worksheet (PDF)")}</h2>
          <p className="muted">
            {tr("A PDF to print or write on with a tablet. When you're done, upload a scan, photos or the PDF you wrote on, and your AI grades it.")}</p>
          <div className="worksheet-options">
            <label className="field inline">
              <span>{tr("Questions")}</span>
              <input
                type="number"
                min={1}
                max={Math.min(n, MAX_QUESTIONS)}
                value={shown}
                onChange={(e) => setCount(Math.max(1, Math.min(MAX_QUESTIONS, Number(e.target.value) || 1)))}
              />
            </label>
            <label className="field inline grow">
              <span>{tr("Name")}</span>
              <input value={name} placeholder={defaultName} onChange={(e) => setName(e.target.value)} />
            </label>
          </div>
          <button className="primary" disabled={!!busy} onClick={make}>
            {busy === "make" ? tr("Making the PDF…") : tr("Make worksheet")}</button>
        </section>
        {projectCard}
      </div>

      {sheets.length > 0 && (
        <section className="worksheet-list">
          <h2>{tr("Your worksheets")}</h2>
          <ul>
            {sheets.map((w) => (
              <li key={w.path} className="worksheet-row">
                <div className="worksheet-row-main">
                  <strong>{w.name}</strong>
                  <span className="muted small">
                    {[w.created, plural(w.items.length, "{n} question", "{n} questions")].filter(Boolean).join(" · ")}
                  </span>
                </div>
                {w.graded ? (
                  <span className="pill is-graded" title={tr("Graded {date}", { date: w.graded })}>
                    {tr("Graded: {score}", { score: w.score ?? "" })}</span>
                ) : (
                  <span className="pill">{w.solved.length ? tr("Work uploaded") : tr("Not graded yet")}</span>
                )}
                <div className="worksheet-row-buttons">
                  {w.pdf ? (
                    <>
                      <button className="small" onClick={() => actions.open(w.pdf!, { newTab: true })}>
                        {tr("Open")}</button>
                      {inTauri && (
                        <>
                          <button className="small" title={tr("Open it in your computer's PDF app, to print it or write on it")} onClick={() => api.openInSystem(w.pdf!).catch((e) => d.toast(message(e), true))}>
                            {tr("Open in PDF app")}</button>
                          <button className="small" onClick={() => void saveCopy(w.pdf!, w.name, d.toast)}>
                            {tr("Save a copy…")}</button>
                        </>
                      )}
                    </>
                  ) : (
                    <button className="small" disabled={!!busy} onClick={() => remake(w)}>
                      {busy === w.path ? tr("Making the PDF…") : tr("Make the PDF")}</button>
                  )}
                  {w.graded && (
                    <button className="small" onClick={() => actions.open(w.note, { kind: "note", newTab: true })}>
                      {tr("Results")}</button>
                  )}
                  <button className="small primary" onClick={() => onGrade(w.path)}>
                    {w.graded ? tr("Grade again") : tr("Upload work and grade")}</button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      <ProjectList topic={topic} actions={actions} />
    </div>
  );
}

// ---- Grading a solved worksheet ------------------------------------------------------

interface Row {
  question: Question;
  instance: Instance;
  seed: number;
  /** The right answer for this version. */
  expected: string;
  answer?: WorksheetAnswer;
  grade?: Grade;
}

/** Turns what the AI read into an answer the app can check itself. */
function responseFrom(row: Row, a: WorksheetAnswer): Response | null {
  const r = emptyResponse();
  const letters = (xs: string[]) =>
    xs
      .flatMap((x) => x.toUpperCase().match(/[A-Z]/g) ?? [])
      .map((l) => l.charCodeAt(0) - 65)
      .filter((i) => i >= 0 && i < row.instance.choices.length);
  switch (row.question.kind) {
    case "multiple-choice": {
      const picked = [...new Set(letters(a.choices.length ? a.choices : [a.answer.replace(/[^A-Za-z]/g, "").slice(0, 1)]))].sort();
      return picked.length ? { ...r, choices: picked } : null;
    }
    case "true-false": {
      const said = `${a.choices[0] ?? a.answer}`.trim().toLowerCase();
      if (/^(t|true)\b/.test(said)) return { ...r, choices: [0] };
      if (/^(f|false)\b/.test(said)) return { ...r, choices: [1] };
      return null;
    }
    case "fill-blank":
      return a.blanks.length ? { ...r, blanks: a.blanks } : null;
    case "template":
      return a.answer.trim() ? { ...r, text: a.answer.replace(/\$/g, "").trim() } : null;
    default:
      return null;
  }
}

/** The results, written into the worksheet's note. */
function resultsMarkdown(rows: Row[]) {
  return rows
    .map((row, i) => {
      const g = row.grade;
      const mark = !g ? "–" : g.correct ? (g.score < 1 ? `✓ ${Math.round(g.score * 100)}%` : "✓") : g.score > 0 ? `✗ ${Math.round(g.score * 100)}%` : "✗";
      const lines = [`${i + 1}. **${mark}** [[${row.question.path.replace(/\.md$/, "")}|${baseName(row.question.topic)}]]`];
      if (row.answer?.answer) lines.push(`    - ${tr("You wrote")}: ${row.answer.answer.replace(/\n+/g, " ")}`);
      if (g && !g.correct && row.expected) lines.push(`    - ${tr("Answer")}: ${row.expected.replace(/\n+/g, " ")}`);
      if (g?.feedback) lines.push(`    - ${g.feedback.replace(/\n+/g, " ")}`);
      return lines.join("\n");
    })
    .join("\n");
}

export function WorksheetGrader({ path, actions, onBack }: { path: string; actions: WorkspaceActions; onBack: () => void }) {
  const d = useDialogs();
  const input = useRef<HTMLInputElement>(null);
  const [sheet, setSheet] = useState<Worksheet | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [phase, setPhase] = useState<"upload" | "grading" | "results">("upload");
  const [progress, setProgress] = useState("");
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const w = await api.readWorksheet(path);
    setSheet(w);
    // Newly uploaded files are picked; ones taken off stay off.
    setPicked((p) => [...new Set([...p.filter((f) => w.solved.includes(f)), ...w.solved.filter((f) => !p.includes(f))])]);
    return w;
  }, [path]);
  useEffect(() => {
    load().catch((e) => setError(message(e)));
  }, [load]);

  const add = async (files: { path?: string; file?: File }[]) => {
    if (!sheet) return;
    try {
      const paths = files.filter((f) => f.path).map((f) => f.path!);
      const added = paths.length ? await api.importFiles(sheet.path, paths) : [];
      for (const f of files.filter((x) => x.file)) {
        // Browser preview only: put the bytes into the sample vault.
        const bytes = new Uint8Array(await f.file!.arrayBuffer());
        let bin = "";
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        const mock = (globalThis as { __studyaidMock?: (cmd: string, args: unknown) => Promise<unknown> }).__studyaidMock;
        if (!mock) throw new Error(tr("Uploading needs the desktop app."));
        const to = `${sheet.path}/${f.file!.name}`;
        await mock("mock_put_file", { path: to, base64: btoa(bin) });
        added.push(to);
      }
      setPicked((p) => [...new Set([...p, ...added])]);
      await load();
      actions.refresh();
    } catch (e) {
      d.toast(message(e), true);
    }
  };

  const choose = async () => {
    if (inTauri) {
      const paths = await dialogs.pickFiles(tr("Your solved worksheet"), WORK_FILE_TYPES);
      if (paths.length) await add(paths.map((p) => ({ path: p })));
    } else input.current?.click();
  };

  const grade = async () => {
    if (!sheet || !picked.length) return;
    setError(null);
    setPhase("grading");
    try {
      setProgress(tr("Getting the questions…"));
      const built: Row[] = [];
      for (const it of sheet.items) {
        try {
          const question = await api.readQuestion(it.path);
          const instance = await api.questionInstance(it.path, it.seed);
          const expected = (await api.gradeAnswer(it.path, it.seed, emptyResponse())).expected;
          built.push({ question, instance, seed: it.seed, expected });
        } catch {
          // Deleted since: left out.
        }
      }
      if (!built.length) throw new Error(tr("The questions on this worksheet were deleted."));
      const qs: WorksheetQuestion[] = built.map((r, i) => ({
        number: String(i + 1),
        kind: r.question.kind,
        prompt: r.instance.prompt,
        choices: r.question.kind === "multiple-choice" ? r.instance.choices : [],
        blanks: r.instance.blanks,
        expected: r.expected,
        language: r.question.language ?? null,
      }));
      setProgress(tr("Reading your pages…"));
      const work = await readExamPart(picked, "work", { pictures: true });
      if (!work.images.length) throw new Error(tr("No pages could be read from those files."));
      const est = await ai.estimateWorksheet(qs, work);
      if (est.remainingUsd !== null && est.maxCostUsd > est.remainingUsd)
        throw new Error(tr("Grading could take you past your spending limit ({v0} left), so it wasn't sent.", { v0: money(Math.max(0, est.remainingUsd)) }));
      setProgress(tr("Your AI is reading and grading {n} questions…", { n: qs.length }));
      let answers: WorksheetAnswer[];
      try {
        answers = (await ai.gradeWorksheet(qs, work)).answers;
      } finally {
        actions.aiSpent();
      }
      // Check what can be checked exactly; the AI's judgement covers the rest.
      for (const [i, row] of built.entries()) {
        const a = answers[i];
        row.answer = a;
        const resp = a ? responseFrom(row, a) : null;
        let exact: Grade | null = null;
        if (resp) exact = await api.gradeAnswer(row.question.path, row.seed, resp).catch(() => null);
        const right = !!exact?.correct || !!a?.correct;
        row.grade = {
          correct: right,
          score: exact?.correct ? 1 : (a?.score ?? 0),
          expected: row.expected,
          feedback: a?.feedback ?? "",
        };
        api
          .logAttempt({ path: row.question.path, correct: right, score: row.grade.score, mode: "worksheet", myAnswer: a?.answer })
          .catch(() => undefined);
      }
      const score = built.reduce((s, r) => s + (r.grade?.score ?? 0), 0);
      await api.saveWorksheetResults(sheet.path, score, built.length, resultsMarkdown(built));
      setRows(built);
      setPhase("results");
      await load();
      actions.refresh();
      window.scrollTo(0, 0);
    } catch (e) {
      setError(message(e));
      setPhase("upload");
    }
  };

  if (!sheet) return <div className="empty-state">{error ? <p className="ai-error">{error}</p> : <p className="muted">{tr("Loading…")}</p>}</div>;

  if (phase === "grading")
    return (
      <div className="empty-state">
        <h2>{tr("Grading {name}", { name: sheet.name })}</h2>
        <p className="muted">{progress}</p>
      </div>
    );

  if (phase === "results" && rows) {
    const score = rows.reduce((s, r) => s + (r.grade?.score ?? 0), 0);
    const misses = rows.filter((r) => (r.grade?.score ?? 0) < 1);
    return (
      <div className="exam-view worksheet-results">
        <header className="exam-summary">
          <h1>
            {Math.round(score * 10) / 10} / {rows.length}
            <span className="muted"> ({rows.length ? Math.round((score / rows.length) * 100) : 0}%)</span>
          </h1>
          <p className="muted">{tr("{name}, graded from your uploaded work. The results are saved in the worksheet's note.", { name: sheet.name })}</p>
          <div className="dialog-buttons">
            {misses.length > 0 && (
              <button
                onClick={() =>
                  actions.practiceWithTutor(sheet.topic, {
                    about: "The kind of problems I missed on a worksheet",
                    focus: misses.map((r) => r.instance.prompt.replace(/\s+/g, " ").slice(0, 300)),
                  })
                }
              >
                {tr("✦ Practice what I missed")}</button>
            )}
            <button onClick={() => actions.open(sheet.note, { kind: "note", newTab: true })}>{tr("Open the results note")}</button>
            <button className="primary" onClick={onBack}>
              {tr("Done")}</button>
          </div>
        </header>
        <ol className="exam-questions">
          {rows.map((r, i) => (
            <li key={i} className={`exam-question${r.grade?.correct ? " is-right" : " is-wrong"}`}>
              <div className="exam-question-head">
                <span className="exam-number">{i + 1}</span>
                <span className="pill">{baseName(r.question.topic)}</span>
                <span className="muted small">{tr(KIND_LABEL[r.question.kind])}</span>
              </div>
              <div className="question-prompt">
                <Markdown text={r.instance.prompt} sourcePath={r.question.path} actions={actions} />
              </div>
              {r.grade && (
                <GradeBox
                  grade={r.grade}
                  transcription={[r.answer?.answer, r.answer?.working].filter(Boolean).join("\n\n") || undefined}
                  transcriptionLabel={tr("What the AI read on your worksheet")}
                  explanation={r.instance.explanation}
                  sourcePath={r.question.path}
                />
              )}
            </li>
          ))}
        </ol>
      </div>
    );
  }

  return (
    <div className="worksheet-grade">
      <h1>{tr("Grade {name}", { name: sheet.name })}</h1>
      <p className="muted">
        {tr("Upload your solved worksheet: the PDF you wrote on, a scan, or a photo of each page. Your AI reads your answers and working, and grades every question.")}</p>
      {sheet.graded && <p className="muted small">{tr("Last graded {date}: {score}. Grading again replaces those results.", { date: sheet.graded, score: sheet.score ?? "" })}</p>}
      <div className="field upload-files">
        <span>{tr("Your work")}</span>
        <div className="upload-file-list">
          {sheet.solved.map((f) => (
            <label key={f} className={`file-chip${picked.includes(f) ? "" : " is-off"}`}>
              <input
                type="checkbox"
                checked={picked.includes(f)}
                onChange={(e) => setPicked((p) => (e.target.checked ? [...p, f] : p.filter((x) => x !== f)))}
              />
              {baseName(f)}
            </label>
          ))}
          <button className="small" onClick={choose}>
            {sheet.solved.length ? tr("Add more…") : tr("Choose files…")}</button>
          <input
            ref={input}
            type="file"
            multiple
            hidden
            accept={WORK_FILE_TYPES.map((e) => `.${e}`).join(",")}
            onChange={(e) => {
              const list = [...(e.target.files ?? [])];
              e.target.value = "";
              void add(list.map((file) => ({ file })));
            }}
          />
        </div>
        <span className="muted small">{tr("Files are kept with the worksheet. Ticked files are graded, in order.")}</span>
      </div>
      {error && <p className="ai-error">{error}</p>}
      {!actions.ai.ready && <p className="muted">{tr("Set up AI in Settings to have worksheets graded.")}</p>}
      <div className="dialog-buttons">
        <button onClick={onBack}>{tr("Back")}</button>
        <button className="primary" disabled={!picked.length || !actions.ai.ready} onClick={grade}>
          {tr("Grade my work")}</button>
      </div>
    </div>
  );
}
