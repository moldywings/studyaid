// Exam mode: pick topics and a number of questions, answer them all (no
// timer), then everything is graded at the end. Mistakes come with the right
// answer, an explanation and a link back to their topic.
//
// Also the weak-areas view, which ranks topics and items by how often
// they're missed.

import { useEffect, useMemo, useState } from "react";
import { ai, api, newSeed } from "../lib/api";
import { readBookPages, MAX_BOOK_PAGES } from "../lib/examFiles";
import { examNumbers } from "../lib/examNumbers";
import { baseName, examOwner } from "../lib/paths";
import { weakFoundations } from "./PrereqView";
import type { ChainStep, ExampleQuestion, Grade, Instance, Question, Response, TreeNode, WeakAreas, WeakItem, WeakTopic, PaperStat, Graph } from "../lib/types";
import { isTiny, money } from "./Ai";
import { useDialogs } from "./Dialogs";
import Markdown from "./Markdown";
import { AnswerArea, GradeBox, KIND_LABEL, describeAnswer, emptyResponse, hasAnswer, nearMiss, toGrade } from "./Questions";
import type { WorkspaceActions } from "./Workspace";

import FolderPicker from "./FolderPicker";
import CheckTree from "./CheckTree";
import { pdfPicks } from "../lib/pickers";
import { tr, plural } from "../i18n";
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

/** Problems from the uploaded, past and graded exams that test the picked
 *  topics (or their subtopics), as examples for new problems. Alternates
 *  between exams so each is represented. */
async function examExamples(picked: string[]): Promise<Example[]> {
  const covered = (t: string) => picked.some((p) => t === p || t.startsWith(`${p}/`));
  const sets = await api.listExams().catch(() => []);
  const lists = await Promise.all(
    sets.map(async (set) => {
      const qs = await api.listQuestions(set.path, false).catch(() => [] as Question[]);
      return qs
        .filter((q) => covered(q.topic) || covered(set.topic))
        .map((q, i) => ({
          path: q.path,
          label: tr("{name}, question {v1}", { name: set.name, v1: q.number ?? i + 1 }),
          topic: covered(q.topic) ? q.topic : set.topic,
          kind: q.kind,
          prompt: q.prompt,
          answer: q.kind === "multiple-choice" ? q.choices.filter((c) => c.correct).map((c) => c.text).join("; ") : q.answer,
          exam: set,
        }));
    }),
  );
  const out: Example[] = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]);
  return out;
}

/** A textbook the picked topics link pages of (under "## Textbook pages"
 *  in their notes), or any other PDF in the library. */
interface Book {
  path: string;
  name: string;
  /** Pages linked from the picked topics, such as [3, 6]. */
  linked: [number, number] | null;
}

const PAGE_LINK = /\[\[([^\]|#]+\.pdf)#page=(\d+)(?:-(\d+))?(?:\|[^\]]*)?\]\]/gi;

async function findBooks(picked: string[], tree: TreeNode[]): Promise<Book[]> {
  const out = new Map<string, Book>();
  const inPicked = (p: string) => picked.some((t) => p === t || p.startsWith(`${t}/`));
  const topics = allTopics(tree).filter((t) => inPicked(t.path));
  for (const t of topics) {
    const note = `${t.path}/${t.name}.md`;
    const text = await api.readText(note).catch(() => "");
    const at = text.indexOf("## Textbook pages");
    if (at < 0) continue;
    const section = text.slice(at).split(/\n#{1,2} /)[0];
    for (const m of section.matchAll(PAGE_LINK)) {
      const path = await api.resolveLink(m[1], note).catch(() => null);
      if (!path) continue;
      const a = Number(m[2]);
      const b = Number(m[3] ?? m[2]);
      const old = out.get(path)?.linked;
      out.set(path, { path, name: baseName(path), linked: old ? [Math.min(old[0], a), Math.max(old[1], b)] : [a, b] });
    }
  }
  const pdfs: string[] = [];
  const walk = (nodes: TreeNode[]) => {
    for (const n of nodes) {
      if (n.kind === "pdf") pdfs.push(n.path);
      if (n.kind === "topic") walk(n.children);
    }
  };
  walk(tree);
  // Linked books first, then PDFs in the picked topics, then the rest.
  const rest = pdfs.filter((p) => !out.has(p)).sort((a, b) => Number(inPicked(b)) - Number(inPicked(a)) || a.localeCompare(b));
  return [...out.values(), ...rest.map((path) => ({ path, name: baseName(path), linked: null }))];
}

/** Whether a question was made from (or copied out of) this book. */
const fromBook = (q: Question, book: string) => {
  const src = q.source ?? "";
  return src.includes(`[[${book}#`) || src.includes(`[[${book}|`) || src.includes(`[[${book}]]`) || src.includes(`[[${baseName(book)}#`) || src.includes(`[[${baseName(book)}]]`) || src.includes(`[[${baseName(book)}|`);
};

/** Only the textbook's problems: which book, which pages, and how many new ones to copy. */
export interface TextbookChoice {
  book: string;
  from: number;
  to: number;
  /** How many more problems to copy from those pages with AI (0 for none). */
  copy: number;
}

/** Where a problem came from, shown with the results (not while taking
 *  the exam): a past paper and its number there, or the past exam a new
 *  AI problem was modeled on. */
function origin(q: Question, paper: string | null, takingThatExam: boolean): string | null {
  if (q.exam) {
    const no = (q.number ?? "").trim();
    if (takingThatExam) return paper ? tr("Question {paper} on the paper.", { paper }) : null;
    return no ? tr("From {exam}, question {no}.", { exam: baseName(q.exam), no }) : tr("From {exam}.", { exam: baseName(q.exam) });
  }
  const m = /\[\[([^\]|]*\/Exams\/(?:My|Past) exams\/[^\]|]*)(?:\|([^\]]*))?\]\]/.exec(q.source ?? "");
  if (m) return tr("A new problem modeled on {exam}.", { exam: m[2] || baseName(paths(m[1])) });
  const book = /\[\[([^\]|#]+\.pdf)#page=(\d+)[^\]|]*(?:\|([^\]]*))?\]\]/i.exec(q.source ?? "");
  if (book) return book[3] ? tr("From {book}.", { book: book[3] }) : tr("From {book}, page {page}.", { book: baseName(book[1]), page: book[2] });
  return null;
}
const paths = (note: string) => note.replace(/\/[^/]*$/, "");

function shuffle<T>(xs: T[]): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

type Example = ExampleQuestion & { path: string; exam: { path: string; name: string; note: string | null } };

/** How many new problems to write, modeled on past exams. */
export interface Modeled {
  examples: Example[];
  count: number;
}

function ExamSetup({
  tree,
  initialTopics,
  review,
  defaultCount,
  aiReady,
  onStart,
}: {
  tree: TreeNode[];
  initialTopics: string[];
  /** Review the prerequisites of this topic. */
  review?: string;
  defaultCount: number;
  aiReady: boolean;
  onStart: (topics: string[], count: number, modeled: Modeled | null, past: string[], textbook?: TextbookChoice | null) => void;
}) {
  const topics = useMemo(() => allTopics(tree), [tree]);
  const [onlyBook, setOnlyBook] = useState(false);
  const [books, setBooks] = useState<Book[]>([]);
  const [book, setBook] = useState("");
  const [pageFrom, setPageFrom] = useState("");
  const [pageTo, setPageTo] = useState("");
  const [bookQuestions, setBookQuestions] = useState<number | null>(null);
  const [copyOn, setCopyOn] = useState(true);
  const [copyCount, setCopyCount] = useState(10);
  const [picked, setPicked] = useState<string[]>(initialTopics);
  const [whole, setWhole] = useState(true);
  const [chainEmpty, setChainEmpty] = useState(false);
  const [usePast, setUsePast] = useState(!!review);

  // Reviewing prerequisites: tick the prerequisites, direct or the whole chain.
  useEffect(() => {
    if (!review) return;
    let cancelled = false;
    api
      .prerequisiteChain(review, whole)
      .then((chain) => {
        if (cancelled) return;
        const ts = chain.map((s) => s.topic);
        setChainEmpty(!ts.length);
        setPicked(ts.filter((t) => !ts.some((o) => o !== t && t.startsWith(`${o}/`))));
      })
      .catch(() => !cancelled && setChainEmpty(true));
    return () => {
      cancelled = true;
    };
  }, [review, whole]);
  const [count, setCount] = useState(defaultCount);
  const [available, setAvailable] = useState<number | null>(null);
  const [examples, setExamples] = useState<Example[]>([]);
  const [useModeled, setUseModeled] = useState(true);
  const [modeledCount, setModeledCount] = useState(Math.min(10, defaultCount));
  const [cost, setCost] = useState<string>("");

  useEffect(() => {
    let cancelled = false;
    setExamples([]);
    if (!picked.length) return;
    examExamples(picked).then((ex) => !cancelled && setExamples(ex));
    return () => {
      cancelled = true;
    };
  }, [picked]);

  const exams = new Set(examples.map((e) => e.exam.path)).size;
  const newCount = Math.min(modeledCount, count, 20);
  const modeledOn = aiReady && useModeled && examples.length > 0;

  useEffect(() => {
    let cancelled = false;
    setCost("");
    if (!modeledOn) return;
    const t = setTimeout(() => {
      ai.estimateModeled(examples, picked, newCount)
        .then((e) => {
          if (cancelled) return;
          const over = e.remainingUsd !== null && e.maxCostUsd > e.remainingUsd;
          setCost(
            over
              ? tr("That could cost up to {cost}, more than the {left} left in your spending limit.", { cost: money(e.maxCostUsd), left: money(Math.max(0, e.remainingUsd ?? 0)) })
              : isTiny(e.maxCostUsd)
                ? tr("Costs {cost}.", { cost: money(e.maxCostUsd) })
                : tr("Could cost up to {cost} (usually much less).", { cost: money(e.maxCostUsd) }),
          );
        })
        .catch((e) => !cancelled && setCost(message(e)));
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [modeledOn, examples, picked, newCount]);

  useEffect(() => {
    let cancelled = false;
    if (!picked.length) {
      setAvailable(0);
      return;
    }
    Promise.all(picked.map((t) => api.listQuestions(t, true).catch(() => [] as Question[]))).then((lists) => {
      if (!cancelled) setAvailable(new Set(lists.flat().map((q) => q.path)).size);
    });
    // (Problems from past exams are added on top when they're included.)
    return () => {
      cancelled = true;
    };
  }, [picked]);

  // Textbooks the picked topics link, and the questions already taken from the chosen one.
  useEffect(() => {
    if (!onlyBook) return;
    let cancelled = false;
    findBooks(picked, tree).then((bs) => {
      if (cancelled) return;
      setBooks(bs);
      const keep = bs.find((b) => b.path === book) ?? bs[0];
      setBook(keep?.path ?? "");
      if (keep?.linked && (keep.path !== book || !pageFrom)) {
        setPageFrom(String(keep.linked[0]));
        setPageTo(String(keep.linked[1]));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [onlyBook, picked, tree]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    let cancelled = false;
    setBookQuestions(null);
    if (!onlyBook || !book) return;
    Promise.all(picked.map((t) => api.listQuestions(t, true).catch(() => [] as Question[]))).then((lists) => {
      if (cancelled) return;
      const qs = new Map(lists.flat().map((q) => [q.path, q]));
      setBookQuestions([...qs.values()].filter((q) => fromBook(q, book)).length);
    });
    return () => {
      cancelled = true;
    };
  }, [onlyBook, book, picked]);
  const pickBook = (path: string) => {
    setBook(path);
    const b = books.find((x) => x.path === path);
    setPageFrom(b?.linked ? String(b.linked[0]) : "");
    setPageTo(b?.linked ? String(b.linked[1]) : "");
  };
  const fromN = Number(pageFrom);
  const toN = Number(pageTo || pageFrom);
  const pagesOk = fromN >= 1 && toN >= fromN;
  const copyOnNow = onlyBook && aiReady && copyOn && pagesOk && !!book;

  // Ticking a topic covers its subtopics, so they're shown ticked too.
  const covered = (path: string) => picked.some((p) => path === p || path.startsWith(`${p}/`));
  const toggle = (path: string) =>
    setPicked((ps) =>
      ps.includes(path) ? ps.filter((p) => p !== path) : [...ps.filter((p) => !p.startsWith(`${path}/`)), path],
    );

  const pastOn = usePast && examples.length > 0;
  const pool = (available ?? 0) + (pastOn ? examples.length : 0);

  return (
    <div className="exam-setup">
      <h1>{review ? tr("Review what comes before {v0}", { v0: baseName(review) }) : tr("New exam")}</h1>
      {review ? (
        <>
          <p className="muted">
            {tr("An exam on {v0}'s prerequisites, made from their practice questions and the problems on their past exams. There's no time limit, and everything is graded when you finish.", { v0: baseName(review) })}</p>
          <div className="graph-seg review-scope">
            <button className={whole ? "is-active" : ""} onClick={() => setWhole(true)}>
              {tr("The whole chain")}</button>
            <button className={!whole ? "is-active" : ""} onClick={() => setWhole(false)}>
              {tr("Direct prerequisites only")}</button>
          </div>
          {chainEmpty && <p className="muted">{tr("{v0} has no prerequisites yet. Add them on its topic page, or pick topics below.", { v0: baseName(review) })}</p>}
        </>
      ) : (
        <p className="muted">
          {tr("Pick the topics and how many questions. There's no time limit, and everything is graded when you finish.")}</p>
      )}
      <div className="exam-topics" role="group" aria-label={tr("Topics")}>
        {topics.length === 0 && <p className="muted">{tr("Add a subject with some questions first.")}</p>}
        <CheckTree tree={tree} checked={covered} disabled={(p) => covered(p) && !picked.includes(p)} onToggle={toggle} />
      </div>
      <div className="exam-source">
        <span className="muted small">{tr("Questions from")}</span>
        <div className="graph-seg">
          <button className={!onlyBook ? "is-active" : ""} aria-pressed={!onlyBook} onClick={() => setOnlyBook(false)}>
            {tr("All my questions")}</button>
          <button className={onlyBook ? "is-active" : ""} aria-pressed={onlyBook} onClick={() => setOnlyBook(true)}>
            {tr("Only the textbook")}</button>
        </div>
      </div>
      {onlyBook && (
        <div className="exam-textbook">
          {books.length === 0 ? (
            <p className="muted">{tr("There are no PDFs in your library yet. Import your textbook first.")}</p>
          ) : (
            <>
              <div className="field-row">
                <label className="field grow">
                  <span>{tr("Textbook")}</span>
                  <FolderPicker
                    options={pdfPicks(tree, (p) => {
                      const b = books.find((x) => x.path === p);
                      return b?.linked ? tr("linked: pages {from}–{to}", { from: b.linked[0], to: b.linked[1] }) : undefined;
                    }).filter((o) => books.some((b) => b.path === o.value))}
                    value={book}
                    onChange={pickBook}
                    ariaLabel={tr("Textbook")}
                  />
                </label>
                <label className="field">
                  <span>{tr("From page")}</span>
                  <input type="number" min={1} value={pageFrom} onChange={(e) => setPageFrom(e.target.value)} />
                </label>
                <label className="field">
                  <span>{tr("To page")}</span>
                  <input type="number" min={1} value={pageTo} onChange={(e) => setPageTo(e.target.value)} />
                </label>
              </div>
              <p className="muted small">
                {bookQuestions === null
                  ? ""
                  : bookQuestions
                    ? plural(bookQuestions, "{n} question in these topics already comes from this book.", "{n} questions in these topics already come from this book.")
                    : tr("No questions in these topics come from this book yet.")}
                {" "}
                {!books.find((b) => b.path === book)?.linked && tr("Tip: link the pages a topic is on (📖 Link textbook pages on its page) and they're filled in here.")}
              </p>
              <div className="modeled-row">
                <label className="checkbox">
                  <input type="checkbox" checked={copyOnNow} disabled={!aiReady || !pagesOk} onChange={(e) => setCopyOn(e.target.checked)} />
                  {tr("✦ Copy up to")}</label>
                <input
                  type="number"
                  className="inline-number"
                  aria-label={tr("Problems to copy")}
                  min={1}
                  max={25}
                  value={copyCount}
                  disabled={!copyOnNow}
                  onChange={(e) => setCopyCount(Math.max(1, Math.min(25, Number(e.target.value) || 1)))}
                />
                <span>{tr("more problems printed on these pages")}</span>
              </div>
              <p className="muted small">
                {aiReady
                  ? tr("Your AI copies the book's own exercises and review questions (not worked examples), with answers from the book where the pages have them. They're saved as practice questions, so next time they're already here. At most {max} pages at a time.", { max: MAX_BOOK_PAGES })
                  : tr("Set up AI in Settings to copy problems out of the book. Without it, the exam uses questions you already made from it.")}
              </p>
            </>
          )}
        </div>
      )}
      {!onlyBook && examples.length > 0 && (
        <div className="exam-modeled">
          <label className="checkbox exam-past">
            <input type="checkbox" checked={pastOn} onChange={(e) => setUsePast(e.target.checked)} /> {" "}{tr("Include the {length} problem", { length: examples.length })}{examples.length === 1 ? "" : "s"} {" "}{tr("from {exams} past exam", { exams })}{exams === 1 ? "" : "s"} {" "}{tr("on these topics")}</label>
          <div className="modeled-row">
            <label className="checkbox">
              <input type="checkbox" checked={modeledOn} disabled={!aiReady} onChange={(e) => setUseModeled(e.target.checked)} />{tr("✦ Write")}</label>
            <input
              type="number"
              className="inline-number"
              aria-label={tr("New problems")}
              min={1}
              max={20}
              value={modeledCount}
              disabled={!modeledOn}
              onChange={(e) => setModeledCount(Math.max(1, Math.min(20, Number(e.target.value) || 1)))}
            />
            <span>{tr("new problems modeled on your past exams")}</span>
          </div>
          <p className="muted small">
            {aiReady
              ? tr("Your AI studies the {length} problem{v1} in {exams} exam{v3} on these topics (past exams, your own and graded work) and writes new ones like them, with the numbers and details changed. They're saved as practice questions in their topics and make up {newCount} of the {count} questions. {cost}", { length: examples.length, v1: examples.length === 1 ? "" : "s", exams, v3: exams === 1 ? "" : "s", newCount, count, cost })
              : tr("Set up AI in Settings to have new problems written like the ones on your past exams.")}
          </p>
        </div>
      )}
      <div className="exam-start">
        <label className="field inline">
          <span>{tr("Questions")}</span>
          <input type="number" min={1} max={200} value={count} onChange={(e) => setCount(Math.max(1, Math.min(200, Number(e.target.value) || 1)))} />
        </label>
        <span className="muted small">
          {onlyBook
            ? copyOnNow
              ? bookQuestions
                ? tr("Up to {copy} copied from the book, and the rest from the {have} you already have from it.", { copy: Math.min(copyCount, count), have: bookQuestions })
                : tr("Up to {copy} copied from the book.", { copy: Math.min(copyCount, count) })
              : (bookQuestions ?? 0) === 0
                ? tr("No questions from this book yet.")
                : tr("{have} available from this book.", { have: bookQuestions })
            : available === null
            ? ""
            : modeledOn
              ? tr("{newCount} new, and {v1} from the {pool} {v3} you have.", { newCount, v1: Math.min(pool, count - newCount), pool, v3: pastOn ? "questions and past exam problems" : `practice question${pool === 1 ? "" : "s"}` })
              : pool === 0
                ? tr("No questions in these topics yet.")
                : tr("{pool} available", { pool }) + (pastOn && available ? tr(" ({available} practice questions and {examples} from past exams)", { available, examples: examples.length }) : "") + (pool < count ? tr(", so the exam will have {pool}", { pool }) : "") + tr(".")}
        </span>
        <span className="spacer" />
        <button
          className="primary big"
          disabled={onlyBook ? !book || (!copyOnNow && !bookQuestions) : !pool && !modeledOn}
          onClick={() =>
            onlyBook
              ? onStart(picked, count, null, [], { book, from: pagesOk ? fromN : 0, to: pagesOk ? toN : 0, copy: copyOnNow ? Math.min(copyCount, count) : 0 })
              : onStart(picked, count, modeledOn ? { examples, count: newCount } : null, pastOn ? examples.map((e) => e.path) : [])
          }
        >
          {tr("Start exam")}</button>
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
          <img src={p.url} alt={tr("Photo {v0} of your working", { v0: i + 1 })} />
          {!disabled && (
            <button className="icon-button" aria-label={tr("Remove photo")} onClick={() => onChange(photos.filter((_, j) => j !== i))}>
              ×
            </button>
          )}
        </div>
      ))}
      {!disabled && photos.length < 4 && (
        <label className="button-like small">
          📷 {photos.length ? tr("Add another photo") : tr("Add a photo of your working")}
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
                d.toast(tr("Couldn't read that photo: {v0}", { v0: message(err) }), true);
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
  review,
  defaultCount,
  set,
  questions,
  actions,
}: {
  tree: TreeNode[];
  initialTopics: string[];
  /** Review the prerequisites of this topic. */
  review?: string;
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
  /** The textbook the last exam came from, so a retake stays with it. */
  const [lastBook, setLastBook] = useState<TextbookChoice | null>(null);

  const begin = async (qs: Question[], id: string) => {
    const built: Item[] = [];
    for (const q of qs) {
      try {
        built.push({ question: q, instance: await api.questionInstance(q.path, newSeed()), response: emptyResponse(), photos: [] });
      } catch {
        // A question that can't be shown (a broken template) is skipped.
      }
    }
    if (!built.length) throw new Error(tr("None of those questions could be shown."));
    setTopics([...new Set(built.map((it) => it.question.topic))]);
    setItems(built);
    setExamId(id);
    setPhase("taking");
    window.scrollTo(0, 0);
  };

  const start = async (ts: string[], count: number, modeled: Modeled | null, past: string[] = [], textbook: TextbookChoice | null = null) => {
    if (textbook) return startFromBook(ts, count, textbook);
    setLastBook(null);
    try {
      const made: Question[] = [];
      if (modeled) {
        setPhase("loading");
        setProgress(tr("Writing {count} new problem{v1} like the ones on your past exams…", { count: modeled.count, v1: modeled.count === 1 ? "" : "s" }));
        const est = await ai.estimateModeled(modeled.examples, ts, modeled.count);
        if (est.remainingUsd !== null && est.maxCostUsd > est.remainingUsd)
          throw new Error(tr("Writing new problems could take you past your spending limit ({v0} left), so it wasn't sent.", { v0: money(Math.max(0, est.remainingUsd)) }));
        try {
          const r = await ai.modeledQuestions(modeled.examples, ts, modeled.count);
          for (const q of r.questions) {
            const ex = modeled.examples[Number(q.number) - 1];
            const topic = q.topic || ex?.topic || ts[0];
            const { number: _n, topic: _t, myAnswer: _m, earned: _e, possible: _p, feedback: _f, ...fields } = q;
            const source = ex?.exam.note ? `[[${ex.exam.note.replace(/\.md$/, "")}|${ex.exam.name}]]` : null;
            try {
              made.push(await api.saveQuestion({ ...fields, path: null, topic, covers: null, number: null, source }));
            } catch {
              // One that can't be saved is left out.
            }
          }
        } finally {
          actions.aiSpent();
        }
        actions.refresh();
      }
      const rest = Math.max(0, count - made.length);
      let pool = rest ? (await api.examQuestions(ts, count, newSeed())).filter((q) => !made.some((m) => m.path === q.path)) : [];
      if (rest && past.length) {
        // Past exam problems join the practice questions, picked at random.
        const fromExams: Question[] = [];
        for (const p of past) {
          try {
            fromExams.push(await api.readQuestion(p));
          } catch {
            // Gone since: left out.
          }
        }
        pool = shuffle([...pool, ...fromExams]);
      }
      await begin([...made, ...pool.slice(0, rest)], new Date().toISOString());
      setTopics(ts);
    } catch (e) {
      setPhase("setup");
      d.toast(message(e), true);
    }
  };

  // Only the textbook's problems: ones already taken from it, and new ones copied now.
  const startFromBook = async (ts: string[], count: number, tb: TextbookChoice) => {
    setLastBook({ ...tb, copy: 0 });
    try {
      const made: Question[] = [];
      if (tb.copy > 0) {
        setPhase("loading");
        setProgress(tr("Reading pages {from}–{to} of {book}…", { from: tb.from, to: tb.to, book: baseName(tb.book) }));
        const pages = await readBookPages(tb.book, tb.from, tb.to);
        if (!pages.text.trim() && !pages.images.length) throw new Error(tr("Those pages couldn't be read."));
        const est = await ai.estimateTextbook(baseName(tb.book), ts, pages, tb.copy);
        if (est.remainingUsd !== null && est.maxCostUsd > est.remainingUsd)
          throw new Error(tr("Copying problems could take you past your spending limit ({v0} left), so it wasn't sent.", { v0: money(Math.max(0, est.remainingUsd)) }));
        setProgress(tr("Copying problems from {book}…", { book: baseName(tb.book) }));
        try {
          const r = await ai.textbookProblems(baseName(tb.book), ts, pages, tb.copy);
          const existing = (await Promise.all(ts.map((t) => api.listQuestions(t, true).catch(() => [] as Question[])))).flat();
          const norm = (t: string) => t.replace(/\s+/g, " ").trim().toLowerCase();
          for (const p of r.problems) {
            const { number, page, topic, ...fields } = p;
            const label = number ? tr("{book}, problem {number}", { book: baseName(tb.book), number }) : "";
            const source = `[[${baseName(tb.book)}${page ? `#page=${page}` : ""}${label ? `|${label}` : ""}]]`;
            // Copied before: use the saved one.
            const same = existing.find((q) => fromBook(q, tb.book) && norm(q.prompt) === norm(fields.prompt));
            if (same) {
              made.push(same);
              continue;
            }
            try {
              made.push(await api.saveQuestion({ ...fields, path: null, topic: topic || ts[0], covers: null, number: null, source }));
            } catch {
              // One that can't be saved is left out.
            }
          }
        } finally {
          actions.aiSpent();
        }
        actions.refresh();
      }
      const all = (await Promise.all(ts.map((t) => api.listQuestions(t, true).catch(() => [] as Question[])))).flat();
      const seen = new Set(made.map((q) => q.path));
      const pool = shuffle(all.filter((q) => fromBook(q, tb.book) && !seen.has(q.path) && (seen.add(q.path), true)));
      const picked = [...made, ...pool].slice(0, count);
      if (!picked.length) throw new Error(tr("No questions from {book} yet. Tick “Copy” to have your AI copy problems from its pages.", { book: baseName(tb.book) }));
      await begin(shuffle(picked), new Date().toISOString());
      setTopics(ts);
    } catch (e) {
      setPhase("setup");
      d.toast(message(e), true);
    }
  };

  // An uploaded exam, or the same questions as a past exam.
  const startFixed = async () => {
    setLoadError(null);
    try {
      if (set) {
        const qs = await api.listQuestions(set, false);
        if (!qs.length) throw new Error(tr("This exam has no questions yet. Open it to read them from the paper or add them."));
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

  // Worked out from the order, not from what the AI wrote: see examNumbers.
  const numbers = useMemo(() => examNumbers(items.map((it) => it.question.number), !!set), [items, set]);
  const update = (i: number, patch: Partial<Item>) => setItems((xs) => xs.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  const finish = async () => {
    const blank = items.filter((it) => !hasAnswer(it.question.kind, it.response, it.instance) && !it.photos.length).length;
    if (blank) {
      const ok = await d.confirm(
        tr("Finish the exam?"),
        tr("{blank} question{v1} no answer yet and will count as wrong.", { blank, v1: blank === 1 ? " has" : "s have" }),
        { confirm: tr("Finish and grade") },
      );
      if (!ok) return;
    }
    setPhase("grading");
    const out: Item[] = items.map((x) => ({ ...x }));
    // 1. Everything the app can mark itself, and the right answers.
    setProgress(tr("Checking answers…"));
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
      setProgress(tr("Grading photo {v0} of {length}…", { v0: n + 1, length: withPhotos.length }));
      try {
        const r = await ai.gradePhoto(it.instance.prompt, it.grade!.expected, it.photos);
        it.grade = { correct: r.correct, score: r.score, expected: it.grade!.expected, feedback: r.feedback, transcription: r.transcription };
      } catch (e) {
        it.error = message(e);
        if (it.grade?.correct === null) it.selfMark = true;
      }
      actions.aiSpent();
    }
    // 3. Written answers, in batches, with a second look at blanks and
    // numbers that only just miss an exact match.
    const written = out.filter(
      (it) =>
        it.grade &&
        !it.photos.length &&
        ((it.grade.correct === null && it.response.text.trim()) || (actions.ai.secondLook && nearMiss(it.question.kind, it.response, it.grade))),
    );
    if (written.length) {
      if (actions.ai.ready) {
        setProgress(tr("Grading {length} written answer{v1}…", { length: written.length, v1: written.length === 1 ? "" : "s" }));
        try {
          const r = await ai.gradeWritten(
            written.map((it) => toGrade(it.question, it.instance, it.response, it.grade!)),
          );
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

  if (phase === "setup")
    return (
      <ExamSetup tree={tree} initialTopics={initialTopics} review={review} defaultCount={defaultCount} aiReady={actions.ai.ready} onStart={start} />
    );

  if (phase === "loading")
    return (
      <div className="empty-state">
        {loadError ? (
          <>
            <h2>{tr("Couldn't start this exam")}</h2>
            <p className="muted">{loadError}</p>
            {set && <button data-nav onClick={() => actions.open(set, { kind: "examset" })}>{tr("Open the exam")}</button>}
          </>
        ) : (
          <p className="muted">{progress || tr("Getting the exam ready…")}</p>
        )}
      </div>
    );

  if (phase === "grading")
    return (
      <div className="empty-state">
        <h2>{tr("Grading your exam")}</h2>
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
  // A slip in an answer that counts as right isn't a miss.
  const misses = marked.filter((it) => !it.grade!.correct);
  const practiceMisses = () => {
    const count = new Map<string, number>();
    for (const it of misses) count.set(it.question.topic, (count.get(it.question.topic) ?? 0) + 1);
    const topic = [...count.entries()].sort((a, b) => b[1] - a[1])[0][0];
    actions.practiceWithTutor(topic, {
      about: "The kind of problems I missed on an exam",
      focus: misses.map((it) => it.instance.prompt.replace(/\s+/g, " ").slice(0, 300)),
    });
  };

  return (
    <div className="exam-view">
      {graded ? (
        <header className="exam-summary">
          <h1>
            {Math.round(score * 10) / 10} / {items.length}
            <span className="muted"> ({items.length ? Math.round((score / items.length) * 100) : 0}%)</span>
          </h1>
          {items.length - marked.length > 0 && (
            <p className="muted">{tr("{v0} answer(s) still need you to mark them below.", { v0: items.length - marked.length })}</p>
          )}
          {byTopic.size > 1 && (
            <ul className="topic-scores">
              {[...byTopic.entries()]
                .sort((a, b) => a[1].score / a[1].n - b[1].score / b[1].n)
                .map(([t, s]) => (
                  <li key={t}>
                    <button className="link" data-nav onClick={() => actions.open(t, { kind: "topic" })}>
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
            {misses.length > 0 && (
              <button onClick={practiceMisses} title={tr("Practice problems like the ones you missed, with the tutor")}>
                {tr("✦ Practice what I missed")}</button>
            )}
            {set ? (
              <>
                <button data-nav onClick={() => actions.open(set, { kind: "examset" })}>{tr("Back to the exam")}</button>
                <button className="primary" onClick={startFixed}>
                  {tr("Take it again")}</button>
              </>
            ) : (
              <>
                <button onClick={() => setPhase("setup")}>{tr("New exam")}</button>
                <button onClick={() => begin(items.map((it) => it.question), new Date().toISOString()).catch((e) => d.toast(message(e), true))}>
                  {tr("Retake these questions")}</button>
                <button className="primary" onClick={() => start(topics, items.length, null, [], lastBook)}>
                  {tr("Retake with new questions")}</button>
              </>
            )}
          </div>
        </header>
      ) : (
        <header className="exam-summary">
          <h1>{set ? baseName(set) : tr("Exam")}</h1>
          <p className="muted">
            {tr("{length} questions ·", { length: items.length })}{" "}{set ? `${set.includes("/Past exams/") ? "past exam" : "your exam"}, ${baseName(examOwner(set) ?? "")}` : topics.map(baseName).join(", ")} {" "}{tr("· no time limit")}</p>
        </header>
      )}

      <ol className="exam-questions">
        {items.map((it, i) => {
          const shown = numbers[i];
          const canPhoto = actions.ai.ready && (it.question.kind === "template" || it.question.kind === "short-answer");
          return (
            <li key={i} className={`exam-question${graded ? (it.grade?.correct ? " is-right" : it.grade?.correct === false ? " is-wrong" : "") : ""}`}>
              <div className="exam-question-head">
                <span className="exam-number">{shown.label}</span>
                <span className="pill">{baseName(it.question.topic)}</span>
                <span className="muted small">{tr(KIND_LABEL[it.question.kind])}</span>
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
                language={it.question.language}
              />
              {(canPhoto || it.photos.length > 0) && (
                <PhotoPicker photos={it.photos} onChange={(p) => update(i, { photos: p })} disabled={graded} />
              )}
              {graded && origin(it.question, shown.paper, !!set) && <p className="muted small exam-origin">{origin(it.question, shown.paper, !!set)}</p>}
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
                    {actions.ai.ready ? tr("This one couldn't be graded automatically.") : tr("AI grading isn't set up, so compare with the model answer and mark it yourself:")}
                  </span>
                  <button onClick={() => selfMark(i, false)}>{tr("I got it wrong")}</button>
                  <button className="primary" onClick={() => selfMark(i, true)}>
                    {tr("I got it right")}</button>
                </div>
              )}
              {graded && !it.grade?.correct && (
                <button className="link small" data-nav onClick={() => actions.open(it.question.topic, { kind: "topic" })}>
                  {tr("Review {v0}", { v0: baseName(it.question.topic) })}
                </button>
              )}
            </li>
          );
        })}
      </ol>

      {!graded && (
        <div className="exam-finish">
          <span className="muted">
            {tr("{answered} of {length} answered", { answered, length: items.length })}</span>
          <button className="primary big" onClick={finish}>
            {tr("Finish and grade")}</button>
        </div>
      )}
    </div>
  );
}

// ---- Weak areas -----------------------------------------------------------------

interface WeakGroup {
  name: string;
  /** The section's topic, or null for the subject's "Other" topics. */
  path: string | null;
  topics: WeakTopic[];
  answers: number;
  misses: number;
  accuracy: number;
}
interface WeakSubject extends WeakGroup {
  groups: WeakGroup[];
  /** Graded papers filed under no listed topic. */
  papers: PaperStat[];
}

const under = (path: string, folder: string) => path === folder || path.startsWith(folder + "/");

/** Accuracy weighted by answers; the core's per-topic accuracy already favours recent answers. */
function tally(g: WeakGroup) {
  g.answers = g.topics.reduce((n, t) => n + t.answers, 0);
  g.misses = g.topics.reduce((n, t) => n + t.misses, 0);
  g.accuracy = g.answers ? g.topics.reduce((n, t) => n + t.accuracy * t.answers, 0) / g.answers : 1;
}

/**
 * Orders items so whatever must come first (a prerequisite) comes first,
 * keeping the given order otherwise. Cycles fall back to the given order.
 */
export function prereqOrder<T>(items: T[], comesBefore: (a: T, b: T) => boolean): T[] {
  const left = [...items];
  const out: T[] = [];
  while (left.length) {
    let i = left.findIndex((b) => !left.some((a) => a !== b && comesBefore(a, b) && !comesBefore(b, a)));
    if (i < 0) i = 0;
    out.push(left.splice(i, 1)[0]);
  }
  return out;
}

/** Each topic's prerequisites, direct and indirect, from the graph's prerequisite links. */
export function prereqReach(graph: Graph | null) {
  const direct = new Map<string, string[]>();
  for (const e of graph?.edges ?? [])
    if (e.kind === "prerequisite") direct.set(e.target, [...(direct.get(e.target) ?? []), e.source]);
  const memo = new Map<string, Set<string>>();
  const reach = (t: string): Set<string> => {
    let r = memo.get(t);
    if (r) return r;
    memo.set(t, (r = new Set()));
    for (const p of direct.get(t) ?? []) {
      r.add(p);
      for (const q of reach(p)) r.add(q);
    }
    return r;
  };
  return reach;
}

/**
 * Weak areas grouped by subject, then by section (the subject's course folders,
 * such as Math/Calculus 1), with topics in no section under "Other". Sections and
 * the topics in them run from the most basic prerequisite down to what builds on it.
 */
export function bySubject(data: WeakAreas, graph: Graph | null): WeakSubject[] {
  const top = (t: string) => t.split("/")[0];
  const listed = new Set(data.topics.map((t) => t.topic));
  const folders = new Set((graph?.nodes ?? []).filter((n) => n.kind === "topic" && n.parent).map((n) => n.parent!));
  const topics = (graph?.nodes ?? []).filter((n) => n.kind === "topic").map((n) => n.id);
  const reach = prereqReach(graph);
  const needs = (b: string, a: string) => reach(b).has(a) || [...reach(b)].some((p) => under(p, a));

  const subjects = new Map<string, WeakSubject>();
  const get = (name: string) => {
    let s = subjects.get(name);
    if (!s) subjects.set(name, (s = { name, path: name, topics: [], groups: [], papers: [], answers: 0, misses: 0, accuracy: 1 }));
    return s;
  };
  for (const t of data.topics) get(top(t.topic)).topics.push(t);
  for (const p of data.papers) if (!listed.has(p.topic)) get(top(p.topic) || p.exam.split("/")[0]).papers.push(p);

  for (const s of subjects.values()) {
    tally(s);
    const sections = new Map<string, WeakGroup>();
    const other: WeakGroup = { name: tr("Other"), path: null, topics: [], answers: 0, misses: 0, accuracy: 1 };
    for (const t of s.topics) {
      const segs = t.topic.split("/");
      const section = segs.length >= 3 || (segs.length === 2 && folders.has(t.topic)) ? segs.slice(0, 2).join("/") : null;
      if (!section) {
        other.topics.push(t);
        continue;
      }
      let g = sections.get(section);
      if (!g) sections.set(section, (g = { name: section.split("/")[1], path: section, topics: [], answers: 0, misses: 0, accuracy: 1 }));
      g.topics.push(t);
    }
    // A section comes after another when something in it needs something in the other.
    const inside = (folder: string) => [folder, ...topics.filter((t) => under(t, folder))];
    const groups = prereqOrder(
      [...sections.values()].sort((a, b) => a.name.localeCompare(b.name)),
      (a, b) => inside(b.path!).some((t) => needs(t, a.path!)),
    );
    if (other.topics.length) groups.push(other);
    for (const g of groups) {
      tally(g);
      // Weakest first, then each topic after its prerequisites.
      g.topics = prereqOrder(g.topics, (a, b) => needs(b.topic, a.topic) || (b.topic !== a.topic && under(b.topic, a.topic)));
    }
    s.groups = groups;
  }
  return [...subjects.values()].sort(
    (a, b) => Number(b.answers >= 3) - Number(a.answers >= 3) || a.accuracy - b.accuracy || a.name.localeCompare(b.name),
  );
}

function PaperList({ papers, actions }: { papers: PaperStat[]; actions: WorkspaceActions }) {
  return (
    <ul className="weak-papers">
      {papers.map((p) => (
        <li key={`${p.exam}@${p.date}`}>
          <span className="pill graded-pill">{tr("graded paper")}</span>
          <button className="link" data-nav onClick={() => actions.open(p.exam, { kind: "examset" })}>
            {baseName(p.exam)}
          </button>
          <span className="muted small">
            {tr("{date} · {v1}% · lost points on {missed} of {problems}", { date: p.date, v1: Math.round(p.score * 100), missed: p.missed, problems: p.problems })}
          </span>
        </li>
      ))}
    </ul>
  );
}

function MissedItem({ it, actions }: { it: WeakItem; actions: WorkspaceActions }) {
  return (
    <li>
      <span className="pill">{it.kind === "card" ? tr("Card") : it.kind === "chat" ? tr("Chat") : it.kind === "lesson" ? tr("Lesson") : it.kind === "project" ? tr("Project") : tr("Question")}</span>
      <button
        className="link weak-label"
        data-nav={it.kind !== "card" && it.kind !== "question" ? true : undefined}
        onClick={async () => {
          if (it.kind === "chat") {
            actions.open(it.path.replace(/#\d+$/, ""), { kind: "note" });
          } else if (it.kind === "project") {
            actions.open(it.path.replace(/#[^#]*$/, ""), { kind: "project" });
          } else if (it.kind === "lesson") {
            actions.open(it.path.replace(/#[^#]*$/, ""), { kind: "lesson" });
          } else if (it.kind === "card") {
            const cards = await api.listCards(it.topic, false);
            const card = cards.find((c) => c.path === it.path);
            if (card) actions.editCard({ topic: card.topic, card });
          } else {
            const q = await api.readQuestion(it.path).catch(() => null);
            if (q) actions.editQuestion({ topic: q.topic, question: q });
          }
        }}
      >
        <Markdown text={it.label} sourcePath={it.path} />
      </button>
      <span className="muted small">
        {tr("missed {misses} of {answers}", { misses: it.misses, answers: it.answers })}
        {it.lastCorrect ? tr(" · right last time") : ""}
        {it.paper && (
          <>
            {tr(" · on ")}
            <button className="link" data-nav onClick={() => actions.open(it.paper!, { kind: "examset" })}>
              {baseName(it.paper)}
            </button>
          </>
        )}
      </span>
      {it.why && <span className="weak-why small">{tr("Why: {why}", { why: it.why })}</span>}
    </li>
  );
}

const WEAK_OPEN_KEY = "studyaid.weakAreas.open";

export function WeakAreasView({ actions }: { actions: WorkspaceActions }) {
  const [data, setData] = useState<WeakAreas | null>(null);
  // Everything starts closed; what's opened is remembered until the app closes.
  const [open, setOpen] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(WEAK_OPEN_KEY) ?? "{}");
    } catch {
      return {};
    }
  });
  const toggle = (key: string) =>
    setOpen((o) => {
      const next = { ...o, [key]: !o[key] };
      try {
        sessionStorage.setItem(WEAK_OPEN_KEY, JSON.stringify(next));
      } catch {
        // Not remembered, which is fine.
      }
      return next;
    });
  const [error, setError] = useState<string | null>(null);
  const [graph, setGraph] = useState<Graph | null>(null);
  const [foundations, setFoundations] = useState<{ topic: string; weak: ChainStep[] }[]>([]);

  useEffect(() => {
    api
      .weakAreas(90, null)
      .then(setData)
      .catch((e) => setError(message(e)));
    // For sections and prerequisite order; without it topics are just weakest first.
    api
      .graph(false)
      .then(setGraph)
      .catch(() => setGraph(null));
  }, [actions.version]);

  // Weak topics whose prerequisites are weak too.
  useEffect(() => {
    let cancelled = false;
    if (!data) return;
    const struggling = [...new Set(data.topics.filter((t) => t.answers >= 3 && t.accuracy < 0.7).map((t) => t.topic))];
    Promise.all(
      struggling.map(async (topic) => ({ topic, weak: weakFoundations(data, topic, await api.prerequisiteChain(topic, true).catch(() => [])) })),
    ).then((found) => !cancelled && setFoundations(found.filter((f) => f.weak.length)));
    return () => {
      cancelled = true;
    };
  }, [data]);

  if (error) return <div className="empty-state ai-error">{error}</div>;
  if (!data) return <div className="study-view loading" />;
  const ranked = data.topics.filter((t) => t.answers >= 3);
  const subjects = bySubject(data, graph);
  const itemsOf = (topic: string) => data.items.filter((it) => it.topic === topic);
  const papersOf = (topic: string) => data.papers.filter((p) => p.topic === topic);
  const inside = (topic: string, folder: string) => {
    const mid = topic.slice(folder.length + 1, Math.max(folder.length + 1, topic.lastIndexOf("/")));
    return mid ? mid.split("/").join(" › ") : "";
  };
  const stats = (g: WeakGroup) => (
    <span className="muted small">
      {" "}
      {tr("{answers} answer", { answers: g.answers })}{g.answers === 1 ? "" : "s"}
      {g.answers >= 3 ? tr(", {v0}% right", { v0: Math.round(g.accuracy * 100) }) : ""}
    </span>
  );
  const toggleButton = (key: string, label: string) => (
    <button className="weak-toggle" aria-expanded={!!open[key]} aria-label={open[key] ? tr("Close {v0}", { v0: label }) : tr("Open {v0}", { v0: label })} onClick={() => toggle(key)}>
      {open[key] ? "▾" : "▸"}
    </button>
  );

  const topicRow = (t: WeakTopic, folder: string) => {
    const pct = Math.round(t.accuracy * 100);
    const level = t.answers < 3 ? "" : pct < 60 ? "is-high" : pct < 80 ? "is-warn" : "is-ok";
    const missed = itemsOf(t.topic);
    const papers = papersOf(t.topic);
    const more = missed.length + papers.length;
                  const isOpen = more > 0 && !!open[`t:${t.topic}`];
    return (
      <li key={t.topic} className={`weak-topic${isOpen ? " is-open" : ""}`} data-topic={t.topic}>
        <div className="weak-topic-row">
          <button
            className="weak-toggle"
            disabled={!more}
            aria-expanded={isOpen}
            aria-label={isOpen ? tr("Hide what you missed") : tr("Show what you missed")}
            onClick={() => toggle(`t:${t.topic}`)}
          >
            {more ? (isOpen ? "▾" : "▸") : ""}
          </button>
          <span className="weak-topic-name">
            <button className="link" data-nav onClick={() => actions.open(t.topic, { kind: "topic" })} title={t.topic}>
              {baseName(t.topic)}
            </button>
            <span className="muted small"> {inside(t.topic, folder)}</span>
          </span>
          <div className={`accuracy ${level}`} title={tr("{pct}% right", { pct })}>
            <div className="spending-bar">
              <div style={{ width: `${pct}%` }} />
            </div>
            <span>{t.answers < 3 ? "too few to tell" : `${pct}%`}</span>
          </div>
          <span className="muted small weak-counts">
            {tr("{misses} missed of {answers}", { misses: t.misses, answers: t.answers })}
          </span>
          <span className="row-actions">
            <button className="small" data-nav onClick={() => actions.quiz(t.topic)}>
              {tr("Quiz")}</button>
            <button className="small" data-nav onClick={() => actions.practice(t.topic)}>
              {tr("Cards")}</button>
            <button
              className="small"
              title={tr("Practice problems on what you miss here, with the tutor")}
              onClick={() =>
                actions.practiceWithTutor(t.topic, {
                  about: "What I keep missing here",
                  focus: itemsOf(t.topic)
                    .slice(0, 15)
                    .map((it) => (it.why ? `${it.label} (lost marks because: ${it.why})` : it.label)),
                })
              }
            >
              {tr("✦ Practice")}</button>
          </span>
        </div>
        {isOpen && (
          <div className="weak-topic-detail">
            {papers.length > 0 && <PaperList papers={papers} actions={actions} />}
            {missed.length > 0 && (
              <ul className="weak-items">
                {missed.map((it) => (
                  <MissedItem key={it.path} it={it} actions={actions} />
                ))}
              </ul>
            )}
          </div>
        )}
      </li>
    );
  };
  const topicList = (topics: WeakTopic[], folder: string) => <ul className="weak-topics">{topics.map((t) => topicRow(t, folder))}</ul>;

  const weakest = ranked.filter((t) => t.accuracy < 0.85).slice(0, 3);

  if (!data.topics.length)
    return (
      <div className="empty-state">
        <h2>{tr("Nothing to show yet")}</h2>
        <p className="muted">{tr("Study some cards or take a quiz or exam, and the topics you miss most will show up here.")}</p>
        <p className="muted">{tr("Studied with ChatGPT or another AI? Import the chat, and what you struggled with counts here too.")}</p>
        <p className="muted">{tr("Have graded homework or tests? Upload them, and the problems you lost points on count here too.")}</p>
        <div className="empty-actions">
          <button onClick={() => actions.importChat(null)}>{tr("Import a chat")}</button>
          <button onClick={() => actions.uploadExam(undefined, true)}>{tr("Upload graded work")}</button>
        </div>
      </div>
    );

  return (
    <div className="weak-view">
      <header>
        <h1>{tr("Weak areas")}</h1>
        <p className="muted">{tr("From your answers over the last 90 days. Recent answers count more.")}</p>
        <button onClick={() => actions.importChat(null)} title={tr("Import a study chat with ChatGPT or another AI, to find your weak points")}>
          {tr("Import a chat")}</button>
        <button onClick={() => actions.uploadExam(undefined, true)} title={tr("Upload work you've had graded, so the problems you lost points on count here")}>
          {tr("Upload graded work")}</button>
        {weakest.length > 0 && (
          <button className="primary" data-nav onClick={() => actions.exam(weakest.map((t) => t.topic))}>
            {tr("Exam on my")}{" "}{weakest.length === 1 ? "weakest topic" : tr("{length} weakest topics", { length: weakest.length })}
          </button>
        )}
      </header>

      {foundations.length > 0 && (
        <section className="weak-foundations">
          <h3>{tr("Weak foundations")}</h3>
          <ul>
            {foundations.map((f) => (
              <li key={f.topic} className="weak-foundation">
                {tr("You're missing questions in")}{" "}<b>{baseName(f.topic)}</b>{tr(", and also in")}{" "}
                {f.weak.map((s, i) => (
                  <span key={s.topic}>
                    {i > 0 && (i === f.weak.length - 1 ? " and " : ", ")}
                    <button className="link" data-nav onClick={() => actions.open(s.topic, { kind: "topic" })}>
                      {baseName(s.topic)}
                    </button>
                  </span>
                ))}
                {tr(", which come")}{f.weak.length === 1 ? "s" : ""} {" "}{tr("before it.")}{" "}
                <button className="small" data-nav onClick={() => actions.reviewPrereqs(f.topic)}>
                  {tr("Review prerequisites")}</button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {subjects.map((sub) => {
        const subOpen = !!open[`s:${sub.name}`];
        const sectioned = sub.groups.some((g) => g.path);
        return (
          <section key={sub.name} className={`weak-subject${subOpen ? " is-open" : ""}`}>
            <h3 className="weak-subject-head">
              {toggleButton(`s:${sub.name}`, sub.name)}
              <button className="link" data-nav onClick={() => actions.open(sub.name, { kind: "topic" })}>
                {sub.name}
              </button>
              {stats(sub)}
            </h3>
            {subOpen && (
              <>
                {sectioned
                  ? sub.groups.map((g) => {
                      const key = `g:${sub.name}/${g.path ?? ""}`;
                      return (
                        <div key={key} className={`weak-section${open[key] ? " is-open" : ""}`}>
                          <h4 className="weak-section-head">
                            {toggleButton(key, g.name)}
                            {g.path ? (
                              <button className="link" data-nav onClick={() => actions.open(g.path!, { kind: "topic" })} title={g.path}>
                                {g.name}
                              </button>
                            ) : (
                              <span>{g.name}</span>
                            )}
                            {stats(g)}
                          </h4>
                          {open[key] && topicList(g.topics, g.path ?? sub.name)}
                        </div>
                      );
                    })
                  : topicList(sub.groups.flatMap((g) => g.topics), sub.name)}
                {sub.papers.length > 0 && (
                  <div className="weak-subject-papers">
                    <PaperList papers={sub.papers} actions={actions} />
                  </div>
                )}
              </>
            )}
          </section>
        );
      })}
    </div>
  );
}
