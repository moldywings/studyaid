// Exams you bring yourself: upload a quiz or exam with its answer key, have
// your AI read it into questions you check, then take it like any exam.
//
// Also the Exams page, which keeps three things apart: your own exams, past
// exams (in a folder of their own) and the exams generated from your
// questions.

import { useEffect, useMemo, useRef, useState } from "react";
import { ai, api, dialogs, inTauri } from "../lib/api";
import { EXAM_FILE_TYPES, MAX_PAGES_AS_PICTURES, readExamPart } from "../lib/examFiles";
import { baseName, examOwner, extOf } from "../lib/paths";
import type { AiStatus, ExamGroup, ExamQuestion, ExamRun, ExamSet, Question, QuestionFields, TreeNode } from "../lib/types";
import { money } from "./Ai";
import { useDialogs } from "./Dialogs";
import Markdown from "./Markdown";
import { KIND_LABEL, QuestionFieldsEditor, readablePrompt } from "./Questions";
import type { WorkspaceActions } from "./Workspace";

import { tr, N_, plural, locale } from "../i18n";
/** Ask before a read that could cost more than this. */
const CONFIRM_ABOVE_USD = 0.1;

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

const GROUP_LABEL: Record<ExamGroup, string> = { mine: N_("My exams"), past: N_("Past exams") };

function allTopics(nodes: TreeNode[], out: string[] = []) {
  for (const n of nodes) {
    if (n.kind !== "topic") continue;
    out.push(n.path);
    allTopics(n.children, out);
  }
  return out;
}

/** A topic and everything under it. */
function topicsUnder(tree: TreeNode[], topic: string) {
  return allTopics(tree).filter((t) => t === topic || t.startsWith(`${topic}/`));
}

function scoreText(r: ExamRun) {
  const pct = r.total ? Math.round((r.score / r.total) * 100) : 0;
  return `${Math.round(r.score * 10) / 10} / ${r.total} (${pct}%)`;
}

function shortDate(iso: string) {
  const d = new Date(`${iso}T12:00:00`);
  return isNaN(d.getTime()) ? iso : d.toLocaleDateString(locale(), { day: "numeric", month: "short", year: "numeric" });
}

// ---- The Exams page ------------------------------------------------------------

function ExamRow({ set, actions }: { set: ExamSet; actions: WorkspaceActions }) {
  const last = set.runs[0];
  return (
    <li className="exam-row">
      <button className="exam-row-main" onClick={() => actions.open(set.path, { kind: "examset" })}>
        <span className="exam-row-name">
          {set.name}
          {set.graded && <span className="pill graded-pill">{tr("graded")}</span>}
        </span>
        <span className="muted small">
          {baseName(set.topic)} · {set.questions ? plural(set.questions, "{n} question", "{n} questions") : tr("no questions yet")}
          {last ? tr(" · last {v0} on {v1}", { v0: scoreText(last), v1: shortDate(last.date) }) : ""}
        </span>
      </button>
      {set.questions > 0 ? (
        <button className="primary small" onClick={() => actions.takeExam(set.path)}>
          {tr("Take")}</button>
      ) : (
        <button className="small" onClick={() => actions.open(set.path, { kind: "examset" })}>
          {tr("Set up")}</button>
      )}
    </li>
  );
}

export function ExamsHome({ tree, actions }: { tree: TreeNode[]; actions: WorkspaceActions }) {
  const [sets, setSets] = useState<ExamSet[] | null>(null);
  const [runs, setRuns] = useState<ExamRun[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    Promise.all([api.listExams(), api.examRuns()])
      .then(([s, r]) => {
        setSets(s);
        setRuns(r);
      })
      .catch((e) => setError(message(e)));
  }, [actions.version]);

  if (error) return <div className="empty-state"><p className="ai-error">{error}</p></div>;
  if (!sets) return null;
  const mine = sets.filter((s) => s.group === "mine" && !s.graded);
  const past = sets.filter((s) => s.group === "past" && !s.graded);
  const graded = sets.filter((s) => s.graded);
  const generated = runs.filter((r) => !r.exam);
  const shown = showAll ? generated : generated.slice(0, 8);
  const hasTopics = tree.some((n) => n.kind === "topic");

  return (
    <div className="exams-home">
      <header>
        <h1>{tr("Exams")}</h1>
        <p className="muted">
          {tr("Take an exam made from your questions, or upload one you have with its answer key. There's no time limit, and everything is graded when you finish.")}</p>
        <div className="exams-actions">
          <button className="primary" disabled={!hasTopics} onClick={() => actions.exam([])}>
            {tr("New exam from your questions")}</button>
          <button disabled={!hasTopics} onClick={() => actions.uploadExam()}>
            {tr("⇪ Upload an exam")}</button>
        </div>
      </header>

      <section>
        <h2>{tr("My exams")}</h2>
        {mine.length ? (
          <ul className="exam-list">
            {mine.map((s) => (
              <ExamRow key={s.path} set={s} actions={actions} />
            ))}
          </ul>
        ) : (
          <p className="muted small">{tr("Quizzes and exams you upload, with their answer keys, are kept here.")}</p>
        )}
      </section>

      <section>
        <details className="exam-folder" open={graded.length > 0 && graded.length <= 5}>
          <summary>
            <span className="exam-folder-icon">✅</span> {" "}{tr("Graded work")}{" "}<span className="muted">({graded.length})</span>
          </summary>
          {graded.length ? (
            <ul className="exam-list">
              {graded.map((s) => (
                <ExamRow key={s.path} set={s} actions={actions} />
              ))}
            </ul>
          ) : (
            <p className="muted small">{tr("Your marked exams and worksheets, uploaded so the AI can find what you got wrong. Tick \"This is my graded work\" when you upload one.")}</p>
          )}
        </details>
      </section>

      <section>
        <details className="exam-folder" open={past.length > 0 && past.length <= 5}>
          <summary>
            <span className="exam-folder-icon">📁</span> {" "}{tr("Past exams")}{" "}<span className="muted">({past.length})</span>
          </summary>
          {past.length ? (
            <ul className="exam-list">
              {past.map((s) => (
                <ExamRow key={s.path} set={s} actions={actions} />
              ))}
            </ul>
          ) : (
            <p className="muted small">{tr("Old exams you keep for practice. Choose \"Past exam\" when you upload one.")}</p>
          )}
        </details>
      </section>

      <section>
        <h2>{tr("Generated exams")}</h2>
        {generated.length ? (
          <>
            <ul className="exam-list">
              {shown.map((r) => (
                <li key={r.id} className="exam-row">
                  <div className="exam-row-main">
                    <span className="exam-row-name">{shortDate(r.date)}</span>
                    <span className="muted small">
                      {scoreText(r)} · {r.topics.map(baseName).slice(0, 4).join(", ")}
                      {r.topics.length > 4 ? tr(" and {v0} more", { v0: r.topics.length - 4 }) : ""}
                    </span>
                  </div>
                  <button className="small" onClick={() => actions.retakeExam(r.questions)}>
                    {tr("Retake these questions")}</button>
                </li>
              ))}
            </ul>
            {generated.length > shown.length && (
              <button className="link small" onClick={() => setShowAll(true)}>
                {tr("Show all {length}", { length: generated.length })}
              </button>
            )}
          </>
        ) : (
          <p className="muted small">{tr("Exams made from your questions show up here once you've taken one.")}</p>
        )}
      </section>
    </div>
  );
}

// ---- One uploaded exam ----------------------------------------------------------

export function ExamSetView({ path, tree, actions }: { path: string; tree: TreeNode[]; actions: WorkspaceActions }) {
  const d = useDialogs();
  const [set, setSet] = useState<ExamSet | null>(null);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([api.readExam(path), api.listQuestions(path, false)])
      .then(([s, qs]) => {
        setSet(s);
        setQuestions(qs);
        setError(null);
      })
      .catch((e) => setError(message(e)));
  }, [path, actions.version]);

  if (error)
    return (
      <div className="empty-state">
        <h2>{tr("Couldn't open this exam")}</h2>
        <p className="muted">{error}</p>
      </div>
    );
  if (!set) return null;

  const topics = topicsUnder(tree, set.topic);
  const other = set.files.filter((f) => !set.paper.includes(f) && !set.key.includes(f));
  const readable = set.files.filter((f) => EXAM_FILE_TYPES.includes(extOf(f)));
  const move = async () => {
    const to: ExamGroup = set.group === "mine" ? "past" : "mine";
    try {
      const moved = await api.setExamGroup(set.path, to);
      actions.refresh();
      actions.open(moved, { kind: "examset" });
      d.toast(tr("Moved to {v0}", { v0: tr(GROUP_LABEL[to]) }));
    } catch (e) {
      d.toast(message(e), true);
    }
  };
  const fileChip = (f: string) => (
    <button key={f} className="file-chip" onClick={() => actions.open(f, { newTab: true })} title={f}>
      {extOf(f) === "pdf" ? "📕" : ["png", "jpg", "jpeg", "webp", "gif"].includes(extOf(f)) ? "🖼" : "📄"} {baseName(f)}
    </button>
  );

  return (
    <div className="exam-set-view">
      <header>
        <p className="muted small exam-set-crumb">
          <button className="link" onClick={() => actions.exams()}>
            {tr("Exams")}</button>{" "}
          › {tr(GROUP_LABEL[set.group])} ·{" "}
          <button className="link" onClick={() => actions.open(set.topic, { kind: "topic" })}>
            {baseName(set.topic)}
          </button>
        </p>
        <h1>
          {set.name}
          {set.graded && <span className="pill graded-pill">{tr("graded work")}</span>}
        </h1>
        <div className="topic-actions">
          <button className="primary" disabled={!questions.length} onClick={() => actions.takeExam(set.path)}>
            {tr("Take exam")}{questions.length ? ` (${questions.length})` : ""}
          </button>
          <button className="ai-button" disabled={!readable.length} onClick={() => actions.readExam(set.path)} title={readable.length ? "" : tr("Upload the paper first")}>
            {tr("✦ Read questions from the paper")}</button>
          <button onClick={() => actions.editQuestion({ topic: set.path, topics })}>{tr("Add question")}</button>
          <button onClick={move}>{tr("Move to")}{" "}{set.group === "mine" ? tr("Past exams") : tr("My exams")}</button>
          <button className="danger" onClick={() => actions.trash(set.path)}>
            {tr("Delete")}</button>
        </div>
      </header>

      <section className="exam-files">
        <div>
          <span className="muted small">{tr("Paper")}</span>
          {set.paper.length ? set.paper.map(fileChip) : <span className="muted small"> {" "}{tr("not marked")}</span>}
        </div>
        <div>
          <span className="muted small">{tr("Answer key")}</span>
          {set.keyExam ? (
            <button className="file-chip" onClick={() => actions.open(set.keyExam!, { kind: "examset" })}>
              📋 {baseName(set.keyExam)}
            </button>
          ) : set.key.length ? (
            set.key.map(fileChip)
          ) : (
            <span className="muted small"> {" "}{tr("none")}</span>
          )}
          {set.graded && <KeyExamChoice set={set} onChange={setSet} />}
        </div>
        {set.graded && set.note && (
          <div>
            <span className="muted small">{tr("Your marks")}</span>
            <button className="file-chip" onClick={() => actions.open(set.note!, { newTab: true, kind: "note" })}>
              {tr("📝 Marks and comments")}</button>
          </div>
        )}
        {other.length > 0 && (
          <div>
            <span className="muted small">{tr("Other files")}</span>
            {other.map(fileChip)}
          </div>
        )}
      </section>

      {set.runs.length > 0 && (
        <section>
          <h2>{tr("Results")}</h2>
          <ul className="exam-runs">
            {set.runs.map((r) => (
              <li key={r.id}>
                <span>
                  {shortDate(r.date)}
                  {r.id.includes("#graded-") ? <span className="muted small"> {" "}{tr("· graded paper")}</span> : ""}
                </span>
                <span className="muted">{scoreText(r)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section>
        <h2>{tr("Questions")}</h2>
        {questions.length === 0 ? (
          <div className="empty-state small">
            <p className="muted">{tr("No questions yet.")}</p>
            <p className="muted small">
              {actions.ai.ready
                ? tr("Choose “✦ Read questions from the paper” and your AI turns the paper and key into questions for you to check.")
                : tr("Set up AI in Settings to have the paper read into questions, or add them by hand.")}
            </p>
          </div>
        ) : (
          <ul className="cards">
            {questions.map((q) => (
              <li key={q.path} className="card-row">
                <div
                  role="button"
                  tabIndex={0}
                  className="card-row-main"
                  onClick={() => actions.editQuestion({ topic: set.path, question: q, topics })}
                  onKeyDown={(e) => e.key === "Enter" && actions.editQuestion({ topic: set.path, question: q, topics })}
                >
                  <span className="exam-number">{q.number ?? "·"}</span>
                  <div className="card-front">
                    <Markdown text={readablePrompt(q.kind, q.prompt)} sourcePath={q.path} />
                  </div>
                </div>
                <div className="card-meta">
                  {q.topic !== set.topic && <span className="pill">{q.topic.slice(set.topic.length + 1) || baseName(q.topic)}</span>}
                  <span className="pill">{tr(KIND_LABEL[q.kind])}</span>
                  <button className="icon-button" title={tr("Move question to trash")} onClick={() => actions.trash(q.path)}>
                    🗑
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

// ---- Uploading ------------------------------------------------------------------

/** A file picked for upload: a path on the computer (desktop app) or a
 *  browser File (preview). */
type Picked = { name: string; path?: string; file?: File };

function FilePicker({ label, hint, files, onChange }: { label: string; hint: string; files: Picked[]; onChange: (f: Picked[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const pick = async () => {
    if (inTauri) {
      const paths = await dialogs.pickFiles(label, EXAM_FILE_TYPES);
      onChange([...files, ...paths.map((p) => ({ name: p.split(/[\\/]/).pop() ?? p, path: p }))]);
    } else {
      input.current?.click();
    }
  };
  return (
    <div className="field upload-files">
      <span>{label}</span>
      <div className="upload-file-list">
        {files.map((f, i) => (
          <span key={i} className="file-chip">
            {f.name}
            <button className="icon-button" aria-label={tr("Remove {name}", { name: f.name })} onClick={() => onChange(files.filter((_, j) => j !== i))}>
              ×
            </button>
          </span>
        ))}
        <button className="small" onClick={pick}>
          {files.length ? tr("Add more…") : tr("Choose files…")}
        </button>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          accept={EXAM_FILE_TYPES.map((e) => `.${e}`).join(",")}
          onChange={(e) => {
            const list = [...(e.target.files ?? [])];
            e.target.value = "";
            onChange([...files, ...list.map((file) => ({ name: file.name, file }))]);
          }}
        />
      </div>
      <span className="muted small">{hint}</span>
    </div>
  );
}

/** Copies picked files into the exam's folder; returns their vault paths. */
async function storeFiles(folder: string, files: Picked[]): Promise<string[]> {
  const paths = files.filter((f) => f.path).map((f) => f.path!);
  const out = paths.length ? await api.importFiles(folder, paths) : [];
  for (const f of files.filter((x) => x.file)) {
    // Browser preview only: put the bytes into the sample vault.
    const bytes = new Uint8Array(await f.file!.arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    const mock = (globalThis as { __studyaidMock?: (cmd: string, args: unknown) => Promise<unknown> }).__studyaidMock;
    if (!mock) throw new Error(tr("Uploading needs the desktop app."));
    const path = `${folder}/${f.name}`;
    await mock("mock_put_file", { path, base64: btoa(bin) });
    out.push(path);
  }
  return out;
}

/** Exams uploaded earlier that can serve as a graded paper's answer key: not graded work, not itself. */
function useKeyExams(except: string | null, subject: string) {
  const [exams, setExams] = useState<ExamSet[]>([]);
  useEffect(() => {
    api
      .listExams()
      .then((all) => {
        const top = (t: string) => t.split("/")[0];
        setExams(
          all
            .filter((e) => !e.graded && e.path !== except)
            // The same subject first, then the rest by name.
            .sort((a, b) => Number(top(b.topic) === subject) - Number(top(a.topic) === subject) || a.path.localeCompare(b.path)),
        );
      })
      .catch(() => setExams([]));
  }, [except, subject]);
  return exams;
}

const examLabel = (e: ExamSet) => `${e.name} (${e.topic.split("/").join(" › ")}${e.questions ? tr(", {n} problems", { n: e.questions }) : tr(", no problems yet")})`;

export function UploadExamModal({
  tree,
  initialTopic,
  initialGraded = false,
  actions,
  onClose,
}: {
  tree: TreeNode[];
  initialTopic: string;
  initialGraded?: boolean;
  actions: WorkspaceActions;
  onClose: () => void;
}) {
  const d = useDialogs();
  const topics = useMemo(() => allTopics(tree), [tree]);
  const [topic, setTopic] = useState(initialTopic && topics.includes(initialTopic) ? initialTopic : (topics[0] ?? ""));
  const [name, setName] = useState("");
  const [group, setGroup] = useState<ExamGroup>("mine");
  const [graded, setGraded] = useState(initialGraded);
  const [paper, setPaper] = useState<Picked[]>([]);
  const [key, setKey] = useState<Picked[]>([]);
  /** For graded work: an exam uploaded earlier whose problems and answers this paper uses. */
  const [keyExam, setKeyExam] = useState("");
  const keyExams = useKeyExams(null, topic.split("/")[0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Name it after the paper unless a name was typed.
  const shownName = name || (paper[0]?.name.replace(/\.[^.]+$/, "") ?? "");

  const upload = async () => {
    setBusy(true);
    setError(null);
    try {
      const set = await api.createExam(topic, shownName.trim(), group);
      const paperPaths = await storeFiles(set.path, paper);
      const useKeyExam = graded && !!keyExam;
      const keyPaths = useKeyExam ? [] : await storeFiles(set.path, key);
      await api.setExamFiles(set.path, paperPaths, keyPaths);
      if (graded) await api.setExamGraded(set.path, true);
      if (useKeyExam) await api.setExamKeyExam(set.path, keyExam);
      actions.refresh();
      onClose();
      actions.open(set.path, { kind: "examset", newTab: true });
      if (actions.ai.ready && paperPaths.length) actions.readExam(set.path);
      else d.toast(tr("Uploaded {name}", { name: set.name }));
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="modal upload-exam" role="dialog" aria-label={tr("Upload an exam")}>
        <div className="modal-header">
          <h2>{graded ? tr("Upload graded work") : tr("Upload an exam")}</h2>
        </div>
        <p className="muted small">
          {graded
            ? tr("Upload a paper your teacher has already marked (PDFs, Word files, scans or photos). If you uploaded its exam or answer key before, pick it, so the problems aren't added twice. ")
            : tr("Upload a quiz or exam and its answer key (PDFs, Word files, scans or photos). ")}
          {!actions.ai.ready
            ? tr("Once AI is set up, it can read them into questions for you; you can also add questions by hand.")
            : graded
              ? tr("Your AI doesn't grade it again: it reads the teacher's marks, notes which problems you got right and wrong and why, and the ones you lost points on show in your weak areas.")
              : tr("Your AI then reads them into questions, matched to the key, for you to check.")}
        </p>
        <label className="checkbox graded-choice">
          <input type="checkbox" checked={graded} onChange={(e) => setGraded(e.target.checked)} />
          <span>
            {tr("This is my graded work")}{" "}<span className="muted small">{tr("(my answers and the marks are on the paper)")}</span>
          </span>
        </label>
        <label className="field">
          <span>{tr("Subject or topic")}</span>
          <select value={topic} onChange={(e) => setTopic(e.target.value)}>
            {topics.map((t) => (
              <option key={t} value={t}>
                {t.split("/").join(" › ")}
              </option>
            ))}
          </select>
        </label>
        <FilePicker
          label={graded ? tr("Graded paper") : tr("Exam paper")}
          hint={graded ? tr("Your work with the marks on it. Several files are read in order.") : tr("The questions. Several files are read in order.")}
          files={paper}
          onChange={setPaper}
        />
        {graded && (
          <label className="field">
            <span>{tr("Answer key")}</span>
            <select value={keyExam} onChange={(e) => setKeyExam(e.target.value)} aria-label={tr("Answer key")}>
              <option value="">{tr("Upload it here, or there isn't one")}</option>
              {keyExams.length > 0 && (
                <optgroup label={tr("Use an exam I uploaded before")}>
                  {keyExams.map((e) => (
                    <option key={e.path} value={e.path}>
                      {examLabel(e)}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
        )}
        {graded && keyExam ? (
          <p className="muted small key-exam-hint">
            {tr("Problems that are already in {v0} are matched to it, not added again. Only your marks and the reasons you lost points are saved.", { v0: baseName(keyExam) })}</p>
        ) : (
          <FilePicker label={tr("Answer key (optional)")} hint={tr("If the answers are in the paper itself, leave this empty.")} files={key} onChange={setKey} />
        )}
        <label className="field">
          <span>{tr("Name")}</span>
          <input value={shownName} onChange={(e) => setName(e.target.value)} placeholder={tr("Unit 3 quiz")} />
        </label>
        <fieldset className="radio-row">
          <label className="checkbox">
            <input type="radio" checked={group === "mine"} onChange={() => setGroup("mine")} />
            {tr("My exam")}</label>
          <label className="checkbox">
            <input type="radio" checked={group === "past"} onChange={() => setGroup("past")} />
            {tr("Past exam")}{" "}<span className="muted small">{tr("(kept in its own folder)")}</span>
          </label>
        </fieldset>
        {error && <p className="ai-error">{error}</p>}
        <div className="dialog-buttons">
          <button onClick={onClose} disabled={busy}>
            {tr("Cancel")}</button>
          <button className="primary" disabled={busy || !topic || !shownName.trim() || !paper.length} onClick={upload}>
            {busy ? tr("Uploading…") : tr("Upload")}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---- Reading an exam with AI ----------------------------------------------------

type Draft = QuestionFields & {
  number: string;
  topic: string;
  keep: boolean;
  myAnswer?: string;
  earned?: number | null;
  possible?: number | null;
  feedback?: string;
  why?: string;
  /** The answer key's problem number this is the same as (graded paper with an earlier key). */
  sameAs?: string;
};

/** Marks as text: 3/5, 2.5/4. */
const marks = (q: { earned?: number | null; possible?: number | null }) =>
  q.earned != null && q.possible ? `${+q.earned.toFixed(2)}/${+q.possible.toFixed(2)}` : "";

/** The graded paper's results, as a section for the exam's note. */
function marksSection(items: Draft[]) {
  const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
  const rows = items.map(
    (q) => `| ${cell(q.number || "")} | ${cell(marks(q) || "?")} | ${cell(q.myAnswer || "")} | ${cell(q.why || "")} | ${cell(q.feedback || "")} |`,
  );
  const got = items.reduce((n, q) => n + (q.earned != null && q.possible ? q.earned : 0), 0);
  const of = items.reduce((n, q) => n + (q.earned != null && q.possible ? q.possible : 0), 0);
  return [
    "## My marks",
    "",
    of ? `${+got.toFixed(2)} out of ${+of.toFixed(2)} (${Math.round((got / of) * 100)}%)` : "",
    "",
    "| Question | Marks | My answer | Why I lost marks | Teacher's comments |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

export function ReadExamModal({
  path,
  tree,
  status,
  actions,
  onClose,
  onSetup,
  onSpent,
}: {
  path: string;
  tree: TreeNode[];
  status: AiStatus | null;
  actions: WorkspaceActions;
  onClose: () => void;
  onSetup: () => void;
  onSpent: () => void;
}) {
  const d = useDialogs();
  const [set, setSet] = useState<ExamSet | null>(null);
  const [phase, setPhase] = useState<"setup" | "working" | "review" | "saving">("setup");
  const [progress, setProgress] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<Draft[]>([]);
  const [open, setOpen] = useState<number | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    api.readExam(path).then(setSet).catch((e) => setError(message(e)));
    return () => {
      alive.current = false;
    };
  }, [path]);

  const owner = examOwner(path) ?? "";
  const topics = useMemo(() => topicsUnder(tree, owner), [tree, owner]);
  const paperFiles = set ? (set.paper.length ? set.paper : set.files.filter((f) => !set.key.includes(f))) : [];
  const graded = !!set?.graded;
  const keyFiles = set?.key ?? [];
  // A graded paper's answer key, when it's an exam uploaded earlier: its saved problems.
  const [keyQuestions, setKeyQuestions] = useState<Question[]>([]);
  const keyExam = graded ? (set?.keyExam ?? null) : null;
  useEffect(() => {
    if (!keyExam) return setKeyQuestions([]);
    api
      .listQuestions(keyExam, false)
      .then(setKeyQuestions)
      .catch(() => setKeyQuestions([]));
  }, [keyExam]);
  const keyNumber = (q: Question, i: number) => (q.number || String(i + 1)).trim();
  const keyByNumber = useMemo(() => new Map(keyQuestions.map((q, i) => [keyNumber(q, i), q])), [keyQuestions]);
  const lostMarks = (q: Draft) => q.earned != null && !!q.possible && q.earned < q.possible;

  const read = async () => {
    setError(null);
    setPhase("working");
    try {
      setProgress(tr("Reading the pages…"));
      const paper = await readExamPart(paperFiles, "paper");
      const key = keyFiles.length ? await readExamPart(keyFiles, "key") : null;
      const pictures = paper.images.length + (key?.images.length ?? 0);
      if (pictures > MAX_PAGES_AS_PICTURES)
        throw new Error(
          tr("This exam has {pictures} scanned pages or photos, and at most {MAX_PAGES_AS_PICTURES} can be read at once. Upload it in parts as separate exams.", { pictures, MAX_PAGES_AS_PICTURES }),
        );
      if (!paper.text.trim() && !paper.images.length) throw new Error(tr("The paper looks empty."));
      const existing = keyQuestions.length
        ? keyQuestions.map((q, i) => ({ number: keyNumber(q, i), prompt: q.prompt, answer: q.answer || q.choices.filter((c) => c.correct).map((c) => c.text).join("; ") }))
        : null;
      const est = await ai.estimateExam(owner, topics, paper, key, graded, existing);
      if (est.remainingUsd !== null && est.maxCostUsd > est.remainingUsd) {
        throw new Error(
          tr("Reading this exam could take you past your spending limit ({v0} left), so it wasn't sent. Raise the limit in Settings to go ahead.", { v0: money(Math.max(0, est.remainingUsd)) }),
        );
      }
      if (est.remainingUsd !== null && (est.maxCostUsd > CONFIRM_ABOVE_USD || est.maxCostUsd > est.remainingUsd * 0.25)) {
        const ok = await d.confirm(
          tr("Read this exam?"),
          tr("It could cost up to {v0} (usually much less). You have {v1} left this month.", { v0: money(est.maxCostUsd), v1: money(est.remainingUsd) }),
          { confirm: tr("Read exam") },
        );
        if (!ok) {
          setPhase("setup");
          return;
        }
      }
      setProgress(pictures ? tr("Your AI is reading the exam and {pictures} page picture{v1}. This can take a minute or two.", { pictures, v1: pictures === 1 ? "" : "s" }) : tr("Your AI is reading the exam. This can take a minute."));
      const r = await ai.readExam(owner, topics, paper, key, graded, existing);
      if (!alive.current) return;
      setItems(
        r.questions.map((q: ExamQuestion) => {
          const same = q.sameAs ? keyByNumber.get(q.sameAs.trim()) : undefined;
          // A problem already in the key is that problem: show it, don't make a copy.
          return same
            ? { ...q, sameAs: q.sameAs!.trim(), kind: same.kind, prompt: same.prompt, choices: same.choices, answer: same.answer, topic: q.topic || owner, keep: true }
            : { ...q, sameAs: undefined, topic: q.topic || owner, keep: true };
        }),
      );
      setPhase("review");
    } catch (e) {
      if (!alive.current) return;
      setError(message(e));
      setPhase("setup");
    } finally {
      onSpent();
    }
  };

  const save = async () => {
    const keep = items.filter((q) => q.keep);
    setPhase("saving");
    let saved = 0;
    const failed: string[] = [];
    // A graded paper's marks are logged as one run of the exam.
    const run = `${path}#graded-${new Date().toISOString()}`;
    let got = 0;
    let of = 0;
    let lost = 0;
    let matched = 0;
    for (const { keep: _k, number, topic, myAnswer, earned, possible, feedback: _f, why, sameAs, ...q } of keep) {
      try {
        const same = sameAs ? keyByNumber.get(sameAs) : undefined;
        const target = same ? same.path : (await api.saveQuestion({ ...q, path: null, topic: path, covers: topic, number: number || null, source: null })).path;
        if (same) matched++;
        else saved++;
        if (graded && earned != null && possible) {
          await api.logAttempt({
            path: target,
            correct: earned >= possible,
            score: earned / possible,
            mode: "graded",
            exam: run,
            why: earned < possible ? why?.trim() || undefined : undefined,
            myAnswer: myAnswer?.trim() || undefined,
          });
          got += earned;
          of += possible;
          if (earned < possible) lost++;
        }
      } catch (e) {
        failed.push(`${number ? `Question ${number}: ` : ""}${message(e)}`);
      }
    }
    if (graded && saved + matched) {
      try {
        const fresh = await api.readExam(path);
        const note = fresh.note ?? `${path}/${fresh.name}.md`;
        const text = await api.readText(note).catch(() => `# ${fresh.name}\n`);
        const body = text.replace(/\n## My marks\n[\s\S]*?(?=\n## |$)/, "").trimEnd();
        await api.writeNote(note, `${body}\n\n${marksSection(keep)}`);
      } catch {
        // The marks are logged even if the note can't be updated.
      }
    }
    actions.refresh();
    if (failed.length) {
      d.toast(tr("Saved {v0} of {length}. {v2}", { v0: saved + matched, length: keep.length, v2: failed[0] }), true);
      setItems((xs) => xs.filter((x) => !x.keep || failed.some((f) => x.number && f.startsWith(`Question ${x.number}:`))));
      setPhase("review");
    } else {
      d.toast(
        (graded && matched
          ? tr("Noted your marks on {matched} problem{s} from {exam}", { matched, s: matched === 1 ? "" : "s", exam: baseName(keyExam ?? "") }) + (saved ? tr(" and added {saved} new one{s}", { saved, s: saved === 1 ? "" : "s" }) : "") + tr(".")
          : tr("Added {saved} question{s} to {name}.", { saved, s: saved === 1 ? "" : "s", name: baseName(path) })) +
          (of ? tr(" You got {got} of {of} marks", { got: +got.toFixed(2), of: +of.toFixed(2) }) + (lost ? tr("; the {lost} you lost points on count in your weak areas", { lost }) : "") + tr(".") : ""),
      );
      onClose();
    }
  };

  const kept = items.filter((q) => q.keep).length;
  const update = (i: number, patch: Partial<Draft>) => setItems((xs) => xs.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const notInKey = (q: Draft) => q.explanation.startsWith("Not in the answer key");

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && phase === "setup" && onClose()}>
      <div className="modal ai-modal read-exam" role="dialog" aria-label={tr("Read exam questions")}>
        <div className="modal-header">
          <h2>{tr("Read questions from the paper")}</h2>
          <span className="muted small ai-from">{baseName(path)}</span>
        </div>
        {!status?.ready ? (
          <NotReadyNote onSetup={onSetup} problem={status?.problem ?? null} />
        ) : phase === "setup" || phase === "working" ? (
          <>
            <p className="muted small">
              {graded
                ? tr("This paper is already marked, so it isn't graded again. Your stronger model reads the teacher's marks and comments on each problem, notes what you got right and wrong and why you lost points{v0}. The problems you lost points on show in your weak areas.", { v0: keyExam ? `, and matches each problem to ${baseName(keyExam)} so nothing is added twice` : "" })
                : tr("Your stronger model reads the paper{v0} and writes each question with its answer{v1}, filed under the topic it tests.", { v0: keyFiles.length ? " and the answer key" : "", v1: keyFiles.length ? " from the key" : "" })}{" "}
              {tr("You check them before anything is saved. Scanned pages and photos are sent as pictures.")}</p>
            {set && (
              <ul className="read-exam-files">
                <li>
                  <span className="muted small">{tr("Paper:")}</span> {paperFiles.map(baseName).join(", ") || "none"}
                </li>
                <li>
                  <span className="muted small">{tr("Answer key:")}</span>{" "}
                  {keyExam
                    ? tr("{v0} ({length} saved problem{v2})", { v0: baseName(keyExam), length: keyQuestions.length, v2: keyQuestions.length === 1 ? "" : "s" })
                    : keyFiles.map(baseName).join(", ") || (graded ? tr("none (the teacher's marks are enough)") : tr("none (your AI works out the answers)"))}
                </li>
                {set.questions > 0 && (
                  <li className="muted small">{tr("This exam already has {questions} questions; the new ones are added alongside them.", { questions: set.questions })}</li>
                )}
              </ul>
            )}
            {phase === "working" && <p className="muted small read-exam-progress">{progress}</p>}
            {error && <p className="ai-error">{error}</p>}
            <div className="dialog-buttons">
              <button onClick={onClose}>{phase === "working" ? tr("Stop") : tr("Cancel")}</button>
              <button className="primary" disabled={phase === "working" || !paperFiles.length} onClick={read}>
                {phase === "working" ? tr("Reading…") : tr("Read exam")}
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="muted small">
              {tr("{length} problem", { length: items.length })}{items.length === 1 ? "" : "s"} {" "}{tr("found")}{graded && items.some((q) => q.sameAs) ? tr(", {length} of them already in {v1}", { length: items.filter((q) => q.sameAs).length, v1: baseName(keyExam ?? "") }) : ""}.{" "}
              {graded
                ? tr("Check your marks and the reasons you lost points ({v0}), and untick anything that shouldn't be kept.", { v0: (() => {
                    const g = items.filter((q) => q.keep && q.earned != null && q.possible);
                    const got = g.reduce((n, q) => n + q.earned!, 0);
                    const of = g.reduce((n, q) => n + q.possible!, 0);
                    return of ? `${+got.toFixed(2)} of ${+of.toFixed(2)} so far` : "none read";
                  })() })
                : tr("Check each answer against your key, and untick anything that shouldn't be kept.")}
              {items.some(notInKey) ? tr(" Answers marked “not in key” were worked out by your AI.") : ""}
            </p>
            <ol className="ai-cards ai-questions">
              {items.map((q, i) => (
                <li key={i} className={q.keep ? "" : "is-skipped"}>
                  <input type="checkbox" checked={q.keep} onChange={(e) => update(i, { keep: e.target.checked })} aria-label={tr("Keep question {v0}", { v0: q.number || i + 1 })} />
                  <div className="ai-card-fields">
                    <div className="ai-question-head">
                      <input
                        className="exam-number-input"
                        value={q.number}
                        onChange={(e) => update(i, { number: e.target.value })}
                        aria-label={tr("Number on the paper")}
                      />
                      <span className="pill">{tr(KIND_LABEL[q.kind])}</span>
                      {notInKey(q) && !q.sameAs && <span className="pill warn">{tr("not in key")}</span>}
                      {q.sameAs && (
                        <span className="pill same-as-pill" title={tr("Your marks are noted on that problem; no copy is made")}>
                          {tr("same as {sameAs} in", { sameAs: q.sameAs })}{" "}{baseName(keyExam ?? "")}
                        </span>
                      )}
                      {graded && (
                        <span className="graded-marks" title={tr("Your marks: given / possible")}>
                          <input
                            type="number"
                            min={0}
                            step="any"
                            value={q.earned ?? ""}
                            onChange={(e) => update(i, { earned: e.target.value === "" ? null : Number(e.target.value), possible: q.possible ?? 1 })}
                            aria-label={tr("Marks given")}
                          />
                          /
                          <input
                            type="number"
                            min={0}
                            step="any"
                            value={q.possible ?? ""}
                            onChange={(e) => update(i, { possible: e.target.value === "" ? null : Number(e.target.value) })}
                            aria-label={tr("Marks possible")}
                          />
                        </span>
                      )}
                      {!q.sameAs && (
                      <select className="small" value={q.topic} onChange={(e) => update(i, { topic: e.target.value })} aria-label={tr("Topic it tests")}>
                        {topics.map((t) => (
                          <option key={t} value={t}>
                            {t === owner ? baseName(t) : t.slice(owner.length + 1)}
                          </option>
                        ))}
                      </select>
                      )}
                      <span className="spacer" />
                      {!q.sameAs && (
                        <button className="link small" onClick={() => setOpen(open === i ? null : i)}>
                          {open === i ? tr("Done") : tr("Edit")}
                        </button>
                      )}
                    </div>
                    {open === i && !q.sameAs ? (
                      <QuestionFieldsEditor fields={q} onChange={(f) => update(i, f)} sourcePath={path} compact />
                    ) : (
                      <div className="ai-question-summary">
                        <Markdown text={readablePrompt(q.kind, q.prompt)} sourcePath={path} />
                        {q.kind === "multiple-choice" && (
                          <ul className="preview-choices">
                            {q.choices.map((c, j) => (
                              <li key={j} className={c.correct ? "is-correct" : ""}>
                                <Markdown text={c.text} sourcePath={path} />
                              </li>
                            ))}
                          </ul>
                        )}
                        {(q.kind === "true-false" || q.kind === "short-answer") && (
                          <div className="muted small exam-answer">
                            <Markdown text={`**Answer:** ${q.answer}`} sourcePath={path} />
                          </div>
                        )}
                        {q.kind === "fill-blank" && <p className="muted small">{tr("Blanks:")}{" "}{[...q.prompt.matchAll(/\{\{(.*?)\}\}/g)].map((m) => m[1]).join(", ")}</p>}
                        {q.kind === "template" && (
                          <p className="muted small">
                            {tr("Answer:")}{" "}<span className="mono">{q.answer}</span>
                            {q.unit ? ` ${q.unit}` : ""} {" "}{tr("(checked to")}{" "}{q.decimals ?? 2} {" "}{tr("decimal place")}{q.decimals === 1 ? "" : "s"})
                          </p>
                        )}
                      </div>
                    )}
                    {graded && lostMarks(q) && (
                      <label className="field why-field small">
                        <span>{tr("Why I lost marks")}</span>
                        <input value={q.why ?? ""} onChange={(e) => update(i, { why: e.target.value })} placeholder={tr("Dropped the negative sign in step 2")} />
                      </label>
                    )}
                    {graded && (q.myAnswer || q.feedback) && (
                      <div className="graded-work small">
                        {q.myAnswer && (
                          <div className={q.earned != null && q.possible && q.earned < q.possible ? "is-lost" : ""}>
                            <Markdown text={`**My answer:** ${q.myAnswer}`} sourcePath={path} />
                          </div>
                        )}
                        {q.feedback && (
                          <div className="muted">
                            <Markdown text={`**Comment:** ${q.feedback}`} sourcePath={path} />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </li>
              ))}
            </ol>
            <div className="dialog-buttons">
              <button className="link" onClick={() => setItems((xs) => xs.map((x) => ({ ...x, keep: kept < xs.length })))}>
                {kept < items.length ? tr("Select all") : tr("Select none")}
              </button>
              <span className="spacer" />
              <button onClick={onClose} disabled={phase === "saving"}>
                {tr("Discard")}</button>
              <button className="primary" disabled={!kept || phase === "saving"} onClick={save}>
                {phase === "saving"
                  ? tr("Saving…")
                  : graded
                    ? tr("Save marks for {kept} problem{v1}", { kept, v1: kept === 1 ? "" : "s" })
                    : tr("Add {kept} question{v1}", { kept, v1: kept === 1 ? "" : "s" })}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function NotReadyNote({ problem, onSetup }: { problem: string | null; onSetup: () => void }) {
  return (
    <div className="ai-not-ready">
      <p>{problem ?? tr("AI isn't set up yet.")}</p>
      <p className="muted small">{tr("Reading an exam needs an AI provider. You can still add the questions by hand from the exam's page.")}</p>
      <div className="dialog-buttons">
        <button className="primary" onClick={onSetup}>
          {tr("Set up AI")}</button>
      </div>
    </div>
  );
}

/** Pick, change or clear the earlier exam a graded paper uses as its answer key. */
function KeyExamChoice({ set, onChange }: { set: ExamSet; onChange: (s: ExamSet) => void }) {
  const d = useDialogs();
  const exams = useKeyExams(set.path, set.topic.split("/")[0]);
  if (!exams.length && !set.keyExam) return null;
  return (
    <select
      className="small key-exam-select"
      value={set.keyExam ?? ""}
      aria-label={tr("Use an exam I uploaded before as the answer key")}
      onChange={(e) =>
        void api
          .setExamKeyExam(set.path, e.target.value || null)
          .then(onChange)
          .catch((err) => d.toast(message(err), true))
      }
    >
      <option value="">{set.keyExam ? tr("Don't use an earlier exam") : tr("Use an exam I uploaded before…")}</option>
      {exams.map((e) => (
        <option key={e.path} value={e.path}>
          {examLabel(e)}
        </option>
      ))}
    </select>
  );
}
