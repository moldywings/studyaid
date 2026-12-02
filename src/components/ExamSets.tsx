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

/** Ask before a read that could cost more than this. */
const CONFIRM_ABOVE_USD = 0.1;

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

const GROUP_LABEL: Record<ExamGroup, string> = { mine: "My exams", past: "Past exams" };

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
  return isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

// ---- The Exams page ------------------------------------------------------------

function ExamRow({ set, actions }: { set: ExamSet; actions: WorkspaceActions }) {
  const last = set.runs[0];
  return (
    <li className="exam-row">
      <button className="exam-row-main" onClick={() => actions.open(set.path, { kind: "examset" })}>
        <span className="exam-row-name">
          {set.name}
          {set.graded && <span className="pill graded-pill">graded</span>}
        </span>
        <span className="muted small">
          {baseName(set.topic)} · {set.questions ? `${set.questions} question${set.questions === 1 ? "" : "s"}` : "no questions yet"}
          {last ? ` · last ${scoreText(last)} on ${shortDate(last.date)}` : ""}
        </span>
      </button>
      {set.questions > 0 ? (
        <button className="primary small" onClick={() => actions.takeExam(set.path)}>
          Take
        </button>
      ) : (
        <button className="small" onClick={() => actions.open(set.path, { kind: "examset" })}>
          Set up
        </button>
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
  const mine = sets.filter((s) => s.group === "mine");
  const past = sets.filter((s) => s.group === "past");
  const generated = runs.filter((r) => !r.exam);
  const shown = showAll ? generated : generated.slice(0, 8);
  const hasTopics = tree.some((n) => n.kind === "topic");

  return (
    <div className="exams-home">
      <header>
        <h1>Exams</h1>
        <p className="muted">
          Take an exam made from your questions, or upload one you have with its answer key. There's no time limit, and everything is graded when you
          finish.
        </p>
        <div className="exams-actions">
          <button className="primary" disabled={!hasTopics} onClick={() => actions.exam([])}>
            New exam from your questions
          </button>
          <button disabled={!hasTopics} onClick={() => actions.uploadExam()}>
            ⇪ Upload an exam
          </button>
        </div>
      </header>

      <section>
        <h2>My exams</h2>
        {mine.length ? (
          <ul className="exam-list">
            {mine.map((s) => (
              <ExamRow key={s.path} set={s} actions={actions} />
            ))}
          </ul>
        ) : (
          <p className="muted small">Quizzes and exams you upload, with their answer keys, are kept here.</p>
        )}
      </section>

      <section>
        <details className="exam-folder" open={past.length > 0 && past.length <= 5}>
          <summary>
            <span className="exam-folder-icon">📁</span> Past exams <span className="muted">({past.length})</span>
          </summary>
          {past.length ? (
            <ul className="exam-list">
              {past.map((s) => (
                <ExamRow key={s.path} set={s} actions={actions} />
              ))}
            </ul>
          ) : (
            <p className="muted small">Old exams you keep for practice. Choose "Past exam" when you upload one.</p>
          )}
        </details>
      </section>

      <section>
        <h2>Generated exams</h2>
        {generated.length ? (
          <>
            <ul className="exam-list">
              {shown.map((r) => (
                <li key={r.id} className="exam-row">
                  <div className="exam-row-main">
                    <span className="exam-row-name">{shortDate(r.date)}</span>
                    <span className="muted small">
                      {scoreText(r)} · {r.topics.map(baseName).slice(0, 4).join(", ")}
                      {r.topics.length > 4 ? ` and ${r.topics.length - 4} more` : ""}
                    </span>
                  </div>
                  <button className="small" onClick={() => actions.retakeExam(r.questions)}>
                    Retake these questions
                  </button>
                </li>
              ))}
            </ul>
            {generated.length > shown.length && (
              <button className="link small" onClick={() => setShowAll(true)}>
                Show all {generated.length}
              </button>
            )}
          </>
        ) : (
          <p className="muted small">Exams made from your questions show up here once you've taken one.</p>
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
        <h2>Couldn't open this exam</h2>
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
      d.toast(`Moved to ${GROUP_LABEL[to]}`);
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
            Exams
          </button>{" "}
          › {GROUP_LABEL[set.group]} ·{" "}
          <button className="link" onClick={() => actions.open(set.topic, { kind: "topic" })}>
            {baseName(set.topic)}
          </button>
        </p>
        <h1>
          {set.name}
          {set.graded && <span className="pill graded-pill">graded work</span>}
        </h1>
        <div className="topic-actions">
          <button className="primary" disabled={!questions.length} onClick={() => actions.takeExam(set.path)}>
            Take exam{questions.length ? ` (${questions.length})` : ""}
          </button>
          <button className="ai-button" disabled={!readable.length} onClick={() => actions.readExam(set.path)} title={readable.length ? "" : "Upload the paper first"}>
            ✦ Read questions from the paper
          </button>
          <button onClick={() => actions.editQuestion({ topic: set.path, topics })}>Add question</button>
          <button onClick={move}>Move to {set.group === "mine" ? "Past exams" : "My exams"}</button>
          <button className="danger" onClick={() => actions.trash(set.path)}>
            Delete
          </button>
        </div>
      </header>

      <section className="exam-files">
        <div>
          <span className="muted small">Paper</span>
          {set.paper.length ? set.paper.map(fileChip) : <span className="muted small"> not marked</span>}
        </div>
        <div>
          <span className="muted small">Answer key</span>
          {set.keyExam ? (
            <button className="file-chip" onClick={() => actions.open(set.keyExam!, { kind: "examset" })}>
              📋 {baseName(set.keyExam)}
            </button>
          ) : set.key.length ? (
            set.key.map(fileChip)
          ) : (
            <span className="muted small"> none</span>
          )}
          {set.graded && <KeyExamChoice set={set} onChange={setSet} />}
        </div>
        {set.graded && set.note && (
          <div>
            <span className="muted small">Your marks</span>
            <button className="file-chip" onClick={() => actions.open(set.note!, { newTab: true, kind: "note" })}>
              📝 Marks and comments
            </button>
          </div>
        )}
        {other.length > 0 && (
          <div>
            <span className="muted small">Other files</span>
            {other.map(fileChip)}
          </div>
        )}
      </section>

      {set.runs.length > 0 && (
        <section>
          <h2>Results</h2>
          <ul className="exam-runs">
            {set.runs.map((r) => (
              <li key={r.id}>
                <span>
                  {shortDate(r.date)}
                  {r.id.includes("#graded-") ? <span className="muted small"> · graded paper</span> : ""}
                </span>
                <span className="muted">{scoreText(r)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section>
        <h2>Questions</h2>
        {questions.length === 0 ? (
          <div className="empty-state small">
            <p className="muted">No questions yet.</p>
            <p className="muted small">
              {actions.ai.ready
                ? "Choose “✦ Read questions from the paper” and your AI turns the paper and key into questions for you to check."
                : "Set up AI in Settings to have the paper read into questions, or add them by hand."}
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
                  <span className="pill">{KIND_LABEL[q.kind]}</span>
                  <button className="icon-button" title="Move question to trash" onClick={() => actions.trash(q.path)}>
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
            <button className="icon-button" aria-label={`Remove ${f.name}`} onClick={() => onChange(files.filter((_, j) => j !== i))}>
              ×
            </button>
          </span>
        ))}
        <button className="small" onClick={pick}>
          {files.length ? "Add more…" : "Choose files…"}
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
    if (!mock) throw new Error("Uploading needs the desktop app.");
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

const examLabel = (e: ExamSet) => `${e.name} (${e.topic.split("/").join(" › ")}${e.questions ? `, ${e.questions} problems` : ", no problems yet"})`;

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
      else d.toast(`Uploaded ${set.name}`);
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="modal upload-exam" role="dialog" aria-label="Upload an exam">
        <div className="modal-header">
          <h2>{graded ? "Upload graded work" : "Upload an exam"}</h2>
        </div>
        <p className="muted small">
          {graded
            ? "Upload a paper your teacher has already marked (PDFs, Word files, scans or photos). If you uploaded its exam or answer key before, pick it, so the problems aren't added twice. "
            : "Upload a quiz or exam and its answer key (PDFs, Word files, scans or photos). "}
          {!actions.ai.ready
            ? "Once AI is set up, it can read them into questions for you; you can also add questions by hand."
            : graded
              ? "Your AI doesn't grade it again: it reads the teacher's marks, notes which problems you got right and wrong and why, and the ones you lost points on show in your weak areas."
              : "Your AI then reads them into questions, matched to the key, for you to check."}
        </p>
        <label className="checkbox graded-choice">
          <input type="checkbox" checked={graded} onChange={(e) => setGraded(e.target.checked)} />
          <span>
            This is my graded work <span className="muted small">(my answers and the marks are on the paper)</span>
          </span>
        </label>
        <label className="field">
          <span>Subject or topic</span>
          <select value={topic} onChange={(e) => setTopic(e.target.value)}>
            {topics.map((t) => (
              <option key={t} value={t}>
                {t.split("/").join(" › ")}
              </option>
            ))}
          </select>
        </label>
        <FilePicker
          label={graded ? "Graded paper" : "Exam paper"}
          hint={graded ? "Your work with the marks on it. Several files are read in order." : "The questions. Several files are read in order."}
          files={paper}
          onChange={setPaper}
        />
        {graded && (
          <label className="field">
            <span>Answer key</span>
            <select value={keyExam} onChange={(e) => setKeyExam(e.target.value)} aria-label="Answer key">
              <option value="">Upload it here, or there isn't one</option>
              {keyExams.length > 0 && (
                <optgroup label="Use an exam I uploaded before">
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
            Problems that are already in {baseName(keyExam)} are matched to it, not added again. Only your marks and the reasons you lost points are saved.
          </p>
        ) : (
          <FilePicker label="Answer key (optional)" hint="If the answers are in the paper itself, leave this empty." files={key} onChange={setKey} />
        )}
        <label className="field">
          <span>Name</span>
          <input value={shownName} onChange={(e) => setName(e.target.value)} placeholder="Unit 3 quiz" />
        </label>
        <fieldset className="radio-row">
          <label className="checkbox">
            <input type="radio" checked={group === "mine"} onChange={() => setGroup("mine")} />
            My exam
          </label>
          <label className="checkbox">
            <input type="radio" checked={group === "past"} onChange={() => setGroup("past")} />
            Past exam <span className="muted small">(kept in its own folder)</span>
          </label>
        </fieldset>
        {error && <p className="ai-error">{error}</p>}
        <div className="dialog-buttons">
          <button onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="primary" disabled={busy || !topic || !shownName.trim() || !paper.length} onClick={upload}>
            {busy ? "Uploading…" : "Upload"}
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
      setProgress("Reading the pages…");
      const paper = await readExamPart(paperFiles, "paper");
      const key = keyFiles.length ? await readExamPart(keyFiles, "key") : null;
      const pictures = paper.images.length + (key?.images.length ?? 0);
      if (pictures > MAX_PAGES_AS_PICTURES)
        throw new Error(
          `This exam has ${pictures} scanned pages or photos, and at most ${MAX_PAGES_AS_PICTURES} can be read at once. Upload it in parts as separate exams.`,
        );
      if (!paper.text.trim() && !paper.images.length) throw new Error("The paper looks empty.");
      const existing = keyQuestions.length
        ? keyQuestions.map((q, i) => ({ number: keyNumber(q, i), prompt: q.prompt, answer: q.answer || q.choices.filter((c) => c.correct).map((c) => c.text).join("; ") }))
        : null;
      const est = await ai.estimateExam(owner, topics, paper, key, graded, existing);
      if (est.remainingUsd !== null && est.maxCostUsd > est.remainingUsd) {
        throw new Error(
          `Reading this exam could take you past your spending limit (${money(Math.max(0, est.remainingUsd))} left), so it wasn't sent. Raise the limit in Settings to go ahead.`,
        );
      }
      if (est.remainingUsd !== null && (est.maxCostUsd > CONFIRM_ABOVE_USD || est.maxCostUsd > est.remainingUsd * 0.25)) {
        const ok = await d.confirm(
          "Read this exam?",
          `It could cost up to ${money(est.maxCostUsd)} (usually much less). You have ${money(est.remainingUsd)} left this month.`,
          { confirm: "Read exam" },
        );
        if (!ok) {
          setPhase("setup");
          return;
        }
      }
      setProgress(pictures ? `Your AI is reading the exam and ${pictures} page picture${pictures === 1 ? "" : "s"}. This can take a minute or two.` : "Your AI is reading the exam. This can take a minute.");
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
      d.toast(`Saved ${saved + matched} of ${keep.length}. ${failed[0]}`, true);
      setItems((xs) => xs.filter((x) => !x.keep || failed.some((f) => x.number && f.startsWith(`Question ${x.number}:`))));
      setPhase("review");
    } else {
      d.toast(
        (graded && matched
          ? `Noted your marks on ${matched} problem${matched === 1 ? "" : "s"} from ${baseName(keyExam ?? "")}${saved ? ` and added ${saved} new one${saved === 1 ? "" : "s"}` : ""}.`
          : `Added ${saved} question${saved === 1 ? "" : "s"} to ${baseName(path)}.`) +
          (of ? ` You got ${+got.toFixed(2)} of ${+of.toFixed(2)} marks${lost ? `; the ${lost} you lost points on count in your weak areas` : ""}.` : ""),
      );
      onClose();
    }
  };

  const kept = items.filter((q) => q.keep).length;
  const update = (i: number, patch: Partial<Draft>) => setItems((xs) => xs.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const notInKey = (q: Draft) => q.explanation.startsWith("Not in the answer key");

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && phase === "setup" && onClose()}>
      <div className="modal ai-modal read-exam" role="dialog" aria-label="Read exam questions">
        <div className="modal-header">
          <h2>Read questions from the paper</h2>
          <span className="muted small ai-from">{baseName(path)}</span>
        </div>
        {!status?.ready ? (
          <NotReadyNote onSetup={onSetup} problem={status?.problem ?? null} />
        ) : phase === "setup" || phase === "working" ? (
          <>
            <p className="muted small">
              {graded
                ? `This paper is already marked, so it isn't graded again. Your stronger model reads the teacher's marks and comments on each problem, notes what you got right and wrong and why you lost points${
                    keyExam ? `, and matches each problem to ${baseName(keyExam)} so nothing is added twice` : ""
                  }. The problems you lost points on show in your weak areas.`
                : `Your stronger model reads the paper${keyFiles.length ? " and the answer key" : ""} and writes each question with its answer${
                    keyFiles.length ? " from the key" : ""
                  }, filed under the topic it tests.`}{" "}
              You check them before anything is saved. Scanned pages and photos are sent as pictures.
            </p>
            {set && (
              <ul className="read-exam-files">
                <li>
                  <span className="muted small">Paper:</span> {paperFiles.map(baseName).join(", ") || "none"}
                </li>
                <li>
                  <span className="muted small">Answer key:</span>{" "}
                  {keyExam
                    ? `${baseName(keyExam)} (${keyQuestions.length} saved problem${keyQuestions.length === 1 ? "" : "s"})`
                    : keyFiles.map(baseName).join(", ") || (graded ? "none (the teacher's marks are enough)" : "none (your AI works out the answers)")}
                </li>
                {set.questions > 0 && (
                  <li className="muted small">This exam already has {set.questions} questions; the new ones are added alongside them.</li>
                )}
              </ul>
            )}
            {phase === "working" && <p className="muted small read-exam-progress">{progress}</p>}
            {error && <p className="ai-error">{error}</p>}
            <div className="dialog-buttons">
              <button onClick={onClose}>{phase === "working" ? "Stop" : "Cancel"}</button>
              <button className="primary" disabled={phase === "working" || !paperFiles.length} onClick={read}>
                {phase === "working" ? "Reading…" : "Read exam"}
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="muted small">
              {items.length} problem{items.length === 1 ? "" : "s"} found
              {graded && items.some((q) => q.sameAs) ? `, ${items.filter((q) => q.sameAs).length} of them already in ${baseName(keyExam ?? "")}` : ""}.{" "}
              {graded
                ? `Check your marks and the reasons you lost points (${(() => {
                    const g = items.filter((q) => q.keep && q.earned != null && q.possible);
                    const got = g.reduce((n, q) => n + q.earned!, 0);
                    const of = g.reduce((n, q) => n + q.possible!, 0);
                    return of ? `${+got.toFixed(2)} of ${+of.toFixed(2)} so far` : "none read";
                  })()}), and untick anything that shouldn't be kept.`
                : "Check each answer against your key, and untick anything that shouldn't be kept."}
              {items.some(notInKey) ? " Answers marked “not in key” were worked out by your AI." : ""}
            </p>
            <ol className="ai-cards ai-questions">
              {items.map((q, i) => (
                <li key={i} className={q.keep ? "" : "is-skipped"}>
                  <input type="checkbox" checked={q.keep} onChange={(e) => update(i, { keep: e.target.checked })} aria-label={`Keep question ${q.number || i + 1}`} />
                  <div className="ai-card-fields">
                    <div className="ai-question-head">
                      <input
                        className="exam-number-input"
                        value={q.number}
                        onChange={(e) => update(i, { number: e.target.value })}
                        aria-label="Number on the paper"
                      />
                      <span className="pill">{KIND_LABEL[q.kind]}</span>
                      {notInKey(q) && !q.sameAs && <span className="pill warn">not in key</span>}
                      {q.sameAs && (
                        <span className="pill same-as-pill" title="Your marks are noted on that problem; no copy is made">
                          same as {q.sameAs} in {baseName(keyExam ?? "")}
                        </span>
                      )}
                      {graded && (
                        <span className="graded-marks" title="Your marks: given / possible">
                          <input
                            type="number"
                            min={0}
                            step="any"
                            value={q.earned ?? ""}
                            onChange={(e) => update(i, { earned: e.target.value === "" ? null : Number(e.target.value), possible: q.possible ?? 1 })}
                            aria-label="Marks given"
                          />
                          /
                          <input
                            type="number"
                            min={0}
                            step="any"
                            value={q.possible ?? ""}
                            onChange={(e) => update(i, { possible: e.target.value === "" ? null : Number(e.target.value) })}
                            aria-label="Marks possible"
                          />
                        </span>
                      )}
                      {!q.sameAs && (
                      <select className="small" value={q.topic} onChange={(e) => update(i, { topic: e.target.value })} aria-label="Topic it tests">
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
                          {open === i ? "Done" : "Edit"}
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
                        {q.kind === "fill-blank" && <p className="muted small">Blanks: {[...q.prompt.matchAll(/\{\{(.*?)\}\}/g)].map((m) => m[1]).join(", ")}</p>}
                        {q.kind === "template" && (
                          <p className="muted small">
                            Answer: <span className="mono">{q.answer}</span>
                            {q.unit ? ` ${q.unit}` : ""} (checked to {q.decimals ?? 2} decimal place{q.decimals === 1 ? "" : "s"})
                          </p>
                        )}
                      </div>
                    )}
                    {graded && lostMarks(q) && (
                      <label className="field why-field small">
                        <span>Why I lost marks</span>
                        <input value={q.why ?? ""} onChange={(e) => update(i, { why: e.target.value })} placeholder="Dropped the negative sign in step 2" />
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
                {kept < items.length ? "Select all" : "Select none"}
              </button>
              <span className="spacer" />
              <button onClick={onClose} disabled={phase === "saving"}>
                Discard
              </button>
              <button className="primary" disabled={!kept || phase === "saving"} onClick={save}>
                {phase === "saving"
                  ? "Saving…"
                  : graded
                    ? `Save marks for ${kept} problem${kept === 1 ? "" : "s"}`
                    : `Add ${kept} question${kept === 1 ? "" : "s"}`}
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
      <p>{problem ?? "AI isn't set up yet."}</p>
      <p className="muted small">Reading an exam needs an AI provider. You can still add the questions by hand from the exam's page.</p>
      <div className="dialog-buttons">
        <button className="primary" onClick={onSetup}>
          Set up AI
        </button>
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
      aria-label="Use an exam I uploaded before as the answer key"
      onChange={(e) =>
        void api
          .setExamKeyExam(set.path, e.target.value || null)
          .then(onChange)
          .catch((err) => d.toast(message(err), true))
      }
    >
      <option value="">{set.keyExam ? "Don't use an earlier exam" : "Use an exam I uploaded before…"}</option>
      {exams.map((e) => (
        <option key={e.path} value={e.path}>
          {examLabel(e)}
        </option>
      ))}
    </select>
  );
}
