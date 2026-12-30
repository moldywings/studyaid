// An in-memory sample vault used when the UI runs in an ordinary browser
// (`npm run dev` without Tauri). It mimics the Rust commands closely enough to
// click through every screen. Nothing here is used by the desktop app.

import type { FileKind, Placement, SortFile } from "./types";
import type { AiSettings, Card, CardInput, DeckSummary, Hit, ModelInfo, ProviderKind, Rating, Schedule, Settings, TreeNode } from "./types";
import { DEFAULT_SETTINGS } from "./types";
import type { ExamGroup, ExamPart, ExamRun, ExamSet, KeyQuestion, QuestionFields, QuestionInput, Response, Worksheet } from "./types";
import * as Q from "./mockQuestions";
import * as G from "./mockGraph";
import { tutorCommands } from "./mockTutor";
import { projectCommands } from "./mockProjects";
import { DEFAULT_TUTOR } from "./types";

const files = new Map<string, string | Uint8Array>();
const packs = new Map<string, { info: { format: number; name: string; exported: string; counts: Record<string, number>; order: Record<string, string[]> }; files: [string, string | Uint8Array][] }>();
let lastPack: string | null = null;
const history = new Map<string, { id: string; at: string; text: string }[]>();
const backups: { info: import("./types").BackupInfo; files: [string, string | Uint8Array][]; dirs: string[] }[] = [];
function mockBackup(reason: import("./types").BackupInfo["reason"]) {
  const all = [...files.entries()];
  const size = all.reduce((n, [, v]) => n + (typeof v === "string" ? v.length : v.byteLength), 0);
  const at = new Date(Math.max(Date.now(), backups.length ? Date.parse(backups[backups.length - 1].info.at) + 1000 : 0));
  const info = { format: 1, vault: "Sample vault", at: at.toISOString(), reason, files: all.length, size, file: `backup-${at.getTime()}.zip`, bytes: Math.round(size * 0.4) };
  backups.push({ info, files: all, dirs: [...dirs] });
  return info;
}
const studyTime = new Map<string, { notes: number; practice: number }>();
/** A made-up year of studying for the preview, steady from run to run. */
function mockStats(days: number) {
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const out: import("./types").DayStats[] = [];
  const now = new Date(`${today()}T12:00:00`);
  for (let i = 364; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(now.getDate() - i);
    const date = d.toISOString().slice(0, 10);
    const busy = i < 120 && i > 0 && rand() < (i < 10 ? 1 : 0.6);
    const cards = busy ? Math.round(rand() * 40) : 0;
    const questions = busy ? Math.round(rand() * 12) : 0;
    const added = studyTime.get(date) ?? { notes: 0, practice: 0 };
    out.push({
      date,
      minutes: { notes: (busy ? Math.round(rand() * 40) : 0) + added.notes, practice: (busy ? Math.round(rand() * 30) : 0) + added.practice },
      cards,
      cardsMissed: Math.round(cards * (0.35 - Math.min(0.25, (120 - i) / 500)) * rand() * 1.5),
      questions,
      questionsRight: Math.round(questions * (0.55 + rand() * 0.35)),
    });
  }
  const studied = (x: (typeof out)[number]) => x.cards + x.questions > 0 || x.minutes.notes + x.minutes.practice >= 5;
  let streak = 0;
  for (let i = out.length - 1; i >= 0; i--) {
    if (studied(out[i])) streak++;
    else if (i !== out.length - 1) break;
  }
  let best = 0;
  let run = 0;
  for (const x of out) best = Math.max(best, (run = studied(x) ? run + 1 : 0));
  return {
    days: out.slice(-days),
    streak,
    bestStreak: best,
    studiedToday: studied(out[out.length - 1]),
    subjects: [
      { subject: "Biology", answers: 1840, right: 1490 },
      { subject: "Math", answers: 960, right: 700 },
    ],
  };
}
function snapshot(path: string, text: string) {
  const list = history.get(path) ?? [];
  const at = new Date(Math.max(Date.now(), list.length ? Date.parse(list[list.length - 1].at) + 1 : 0));
  list.push({ id: String(at.getTime()), at: at.toISOString(), text });
  history.set(path, list.slice(-100));
}
const dirs = new Set<string>([""]);
let settings: Settings = { ...DEFAULT_SETTINGS };
let vaultOpen = true;

const today = () => new Date().toISOString().slice(0, 10);
const parent = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const join = (a: string, b: string) => (a ? `${a}/${b}` : b);
const ext = (p: string) => (base(p).includes(".") ? base(p).split(".").pop()!.toLowerCase() : "");

function mkdirs(p: string) {
  let cur = "";
  for (const part of p.split("/").filter(Boolean)) {
    cur = join(cur, part);
    dirs.add(cur);
  }
}
function put(p: string, content: string | Uint8Array) {
  mkdirs(parent(p));
  files.set(p, content);
}

function samplePdf(): Uint8Array {
  const lines = [
    "Lecture 3: The Cell Cycle",
    "",
    "Interphase: the cell grows and copies its DNA (G1, S, G2).",
    "Mitosis: the nucleus divides in four phases.",
    "  Prophase - chromosomes condense, spindle forms.",
    "  Metaphase - chromosomes line up at the middle.",
    "  Anaphase - sister chromatids pull apart.",
    "  Telophase - two nuclei form.",
    "Cytokinesis: the cytoplasm splits into two daughter cells.",
  ];
  const text = lines
    .map((l, i) => `BT /F1 ${i === 0 ? 20 : 13} Tf 60 ${740 - i * 28} Td (${l.replace(/[()\\]/g, "\\$&")}) Tj ET`)
    .join("\n");
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

/** A small textbook with contents: an outline, a contents page whose lines
 *  link to their chapters, and a web link. */
function sampleTextbook(): Uint8Array {
  const chapters = ["Cells and their parts", "The cell membrane", "The cell cycle", "Mitosis step by step", "Meiosis"];
  const esc = (t: string) => t.replace(/[()\\]/g, "\\$&");
  const pageCount = 2 + chapters.length * 2;
  // Objects: 1 catalog, 2 pages, 3 font, 4 outlines, then per page: page, content.
  const objs: string[] = [];
  const pageObj = (i: number) => 5 + chapters.length + i * 2; // 0-based page index
  const chapterPage = (c: number) => 2 + c * 2;
  objs[1] = "<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R /PageMode /UseOutlines >>";
  objs[2] = `<< /Type /Pages /Kids [${Array.from({ length: pageCount }, (_, i) => `${pageObj(i)} 0 R`).join(" ")}] /Count ${pageCount} >>`;
  objs[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  objs[4] = `<< /Type /Outlines /First 5 0 R /Last ${4 + chapters.length} 0 R /Count ${chapters.length} >>`;
  chapters.forEach((c, i) => {
    const prev = i > 0 ? ` /Prev ${4 + i} 0 R` : "";
    const next = i < chapters.length - 1 ? ` /Next ${6 + i} 0 R` : "";
    objs[5 + i] = `<< /Title (${esc(`Chapter ${i + 1}: ${c}`)}) /Parent 4 0 R${prev}${next} /Dest [${pageObj(chapterPage(i))} 0 R /XYZ 0 792 null] >>`;
  });
  for (let i = 0; i < pageCount; i++) {
    let lines: string[];
    let annots = "";
    if (i === 0) lines = ["Biology for Beginners", "", "A sample textbook"];
    else if (i === 1) {
      lines = ["Contents", "", ...chapters.map((c, k) => `Chapter ${k + 1}: ${c} .......... ${chapterPage(k) + 1}`), "", "Website: example.org/biology"];
      const links = chapters.map(
        (_, k) => `<< /Type /Annot /Subtype /Link /Rect [56 ${735 - (k + 2) * 28} 540 ${755 - (k + 2) * 28}] /Border [0 0 0] /Dest [${pageObj(chapterPage(k))} 0 R /XYZ 0 792 null] >>`,
      );
      links.push(`<< /Type /Annot /Subtype /Link /Rect [56 ${735 - (chapters.length + 3) * 28} 300 ${755 - (chapters.length + 3) * 28}] /Border [0 0 0] /A << /S /URI /URI (https://example.org/biology) >> >>`);
      annots = ` /Annots [${links.join(" ")}]`;
    } else {
      const c = Math.floor((i - 2) / 2);
      lines = i % 2 === 0 ? [`Chapter ${c + 1}: ${chapters[c]}`, "", `This chapter is about ${chapters[c].toLowerCase()}.`] : [`${chapters[c]}, continued`, "", "More detail and worked examples."];
    }
    const text = lines.map((l, k) => `BT /F1 ${k === 0 ? 20 : 13} Tf 60 ${740 - k * 28} Td (${esc(l)}) Tj ET`).join("\n");
    objs[pageObj(i)] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${pageObj(i) + 1} 0 R /Resources << /Font << /F1 3 0 R >> >>${annots} >>`;
    objs[pageObj(i) + 1] = `<< /Length ${text.length} >>\nstream\n${text}\nendstream`;
  }
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let n = 1; n < objs.length; n++) {
    offsets.push(out.length);
    out += `${n} 0 obj\n${objs[n]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

function card(topic: string, slug: string, front: string, back: string, extra = "") {
  put(
    `${topic}/Cards/${slug}.md`,
    `---\nid: ${slug}\ntype: flashcard\ncreated: ${today()}\n${extra}interval: 0\nease: 2.5\nreps: 0\nlapses: 0\n---\n${front}\n\n---\n\n${back}\n`,
  );
}

function seed() {
  put("Biology/Biology.md", "# Biology\n\nThe study of living things. Start with [[Cell Biology]].\n");
  put(
    "Biology/Cell Biology/Cell Biology.md",
    [
      "---",
      "tags:",
      "  - biology/cells",
      "prerequisites:",
      '  - "[[Chemistry]]"',
      "---",
      "# Cell Biology",
      "",
      "Cells are the basic unit of life. Every cell comes from another cell by **division**, see [[Mitosis]].",
      "",
      "> [!tip] Remember",
      "> The ==mitochondria== make most of the cell's ATP.",
      "",
      "## Key numbers",
      "",
      "| Organelle | Job |",
      "| --- | --- |",
      "| Nucleus | Holds the DNA |",
      "| Ribosome | Builds proteins |",
      "",
      "Lecture slides: [[Lecture 3 - The Cell Cycle.pdf]]",
      "",
      "- [x] Read chapter 4",
      "- [ ] Make cards for organelles #todo",
      "",
      "%% This comment is hidden when reading. %%",
      "",
      "## Textbook pages",
      "",
      "- [[Biology Textbook.pdf#page=3-6]]",
    ].join("\n"),
  );
  put("Biology/Cell Biology/Lecture 3 - The Cell Cycle.pdf", samplePdf());
  put("Biology/Biology Textbook.pdf", sampleTextbook());
  put("Biology/Cell Biology/Worksheet 2 - Organelles.pdf", samplePdf());
  put(
    "Biology/Cell Biology/Mitosis/Mitosis.md",
    "# Mitosis\n\nNuclear division in four phases: prophase, metaphase, anaphase and telophase.[^1]\n\n[^1]: Cytokinesis usually overlaps with telophase.\n",
  );
  card("Biology/Cell Biology", "powerhouse", "What is the powerhouse of the cell?", "The **mitochondria**.");
  card("Biology/Cell Biology", "ribosome", "What do ribosomes build?", "Proteins.");
  card(
    "Biology/Cell Biology/Mitosis",
    "phases",
    "List the phases of mitosis in order.",
    "Prophase, metaphase, anaphase, telophase.",
    'source: "[[Lecture 3 - The Cell Cycle.pdf#page=1]]"\n',
  );
  put("Math/Math.md", "# Math\n");
  put(
    "Math/Calculus 1/Calculus 1.md",
    "# Calculus 1\n\nThe derivative of $f$ at $a$ is\n\n$$\nf'(a) = \\lim_{h \\to 0} \\frac{f(a+h) - f(a)}{h}\n$$\n\nSee [[Derivative rules]].\n",
  );
  put(
    "Math/Calculus 1/Derivative rules.md",
    "# Derivative rules\n\n- Power rule: $\\frac{d}{dx} x^n = n x^{n-1}$\n- Product rule: $(fg)' = f'g + fg'$\n",
  );
  put(
    "Biology/Cell Biology/Mitosis/Cell growth.md",
    "# Cell growth\n\nEach division doubles the number of cells, so a population of cells grows exponentially: $N(t) = N_0 \\cdot 2^{t/T}$, where $T$ is the doubling time. Bacteria divide every 20 minutes in good conditions, so the population doubling is fast; growth slows when nutrients run out.\n",
  );
  put(
    "Math/Calculus 2/Calculus 2.md",
    "---\nprerequisites:\n- '[[Calculus 1]]'\n---\n# Calculus 2\n\nIntegrals, series and differential equations.\n",
  );
  put(
    "Math/Calculus 2/Exponential growth.md",
    "# Exponential growth\n\nWhen a population grows at a rate proportional to its size, $\\frac{dN}{dt} = kN$, so $N = N_0 e^{kt}$. The doubling time is $T = \\ln 2 / k$. Bacteria cells dividing in a dish are the classic example: the population doubles every doubling time until growth slows.\n",
  );
  put("Programming/Programming.md", "# Programming\n");
  put("Programming/Python/Python.md", "# Python\n\nLists, loops, functions and strings in Python 3.\n\n```python\ndef greet(name):\n    return f\"Hello, {name}!\"\n```\n");
  card("Math/Calculus 1", "power-rule", "What is $\\frac{d}{dx} x^n$?", "$n x^{n-1}$", `due: ${today()}\n`);
}
seed();

// ---- Tree ------------------------------------------------------------------

function kindOf(name: string): TreeNode["kind"] {
  const e = ext(name);
  if (e === "md") return "note";
  if (e === "pdf") return "pdf";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"].includes(e)) return "image";
  return "other";
}

function children(dir: string): TreeNode[] {
  const topics: TreeNode[] = [];
  const out: TreeNode[] = [];
  for (const d of dirs) {
    if (!d || parent(d) !== dir) continue;
    const name = base(d);
    if (name === "Cards" || name === "Questions" || name === "Attachments" || name === "Lessons") continue;
    if (name === "Exams" && [...dirs].some((x) => (Q.examOwner(x) !== null || /\/Exams\/(Worksheets|Projects)\/[^/]+$/.test(x)) && x.startsWith(`${d}/`))) continue;
    const note = files.has(join(d, `${name}.md`)) ? join(d, `${name}.md`) : undefined;
    const cardCount = [...files.keys()].filter((f) => parent(f) === join(d, "Cards")).length;
    topics.push({ name, path: d, kind: "topic", note, cardCount, children: children(d), ...(circles.has(d) ? { circle: true } : {}) });
  }
  for (const f of files.keys()) {
    if (parent(f) !== dir) continue;
    if (dir && base(f) === `${base(dir)}.md`) continue;
    const kind = kindOf(f);
    out.push({ name: base(f), path: f, kind, cardCount: 0, children: [], ...(kind === "pdf" ? { group: mockKind(f) } : {}) });
  }
  if (dir) for (const f of examPdfs(dir)) out.push({ name: base(f), path: f, kind: "pdf", cardCount: 0, children: [], group: mockKind(f) });
  const byName = (a: TreeNode, b: TreeNode) => a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  topics.sort(byName);
  const saved = order.get(dir);
  if (saved) {
    const rank = (n: TreeNode) => (saved.includes(n.name) ? saved.indexOf(n.name) : Infinity);
    topics.sort((a, b) => rank(a) - rank(b));
  }
  return [...topics, ...out.sort(byName)];
}

// Topic order within each folder, like `.studyaid/order.json`.
const order = new Map<string, string[]>();
const trashed = new Map<string, { path: string; dirs: string[]; files: Map<string, string | Uint8Array> }>();
let trashCount = 1;
/** PDF text saved for search, by path. */
const pdfText = new Map<string, string[]>();

/** Moves a folder (and everything in it) or a file, keeping saved orders in step. */
function moveTree(from: string, to: string) {
  for (const [k, v] of [...fileKinds]) if (k === from || k.startsWith(`${from}/`)) {
    fileKinds.delete(k);
    fileKinds.set(to + k.slice(from.length), v);
  }
  if (dirs.has(from)) {
    for (const d of [...dirs]) if (d === from || d.startsWith(`${from}/`)) {
      dirs.delete(d);
      dirs.add(to + d.slice(from.length));
    }
    for (const [f, c] of [...files]) if (f.startsWith(`${from}/`)) {
      files.delete(f);
      let nf = to + f.slice(from.length);
      if (nf === join(to, `${base(from)}.md`)) nf = join(to, `${base(to)}.md`);
      files.set(nf, c);
    }
    for (const [k, v] of [...order]) if (k === from || k.startsWith(`${from}/`)) {
      order.delete(k);
      order.set(to + k.slice(from.length), v);
    }
    const list = order.get(parent(from));
    if (list) {
      if (parent(from) === parent(to)) order.set(parent(from), list.map((n) => (n === base(from) ? base(to) : n)));
      else order.set(parent(from), list.filter((n) => n !== base(from)));
    }
  } else {
    const c = files.get(from)!;
    files.delete(from);
    files.set(to, c);
  }
}

// ---- Cards -----------------------------------------------------------------

function parseCard(path: string): Card {
  const text = files.get(path) as string;
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  const props: Record<string, string> = {};
  if (m) for (const l of m[1].split("\n")) {
    const kv = /^(\w+):\s*(.*)$/.exec(l);
    if (kv) props[kv[1]] = kv[2].replace(/^"(.*)"$/, "$1");
  }
  const body = m ? text.slice(m[0].length) : text;
  const lines = body.split("\n");
  const sep = lines.findIndex((l) => l.trim() === "---");
  const front = (sep < 0 ? lines : lines.slice(0, sep)).join("\n").trim();
  const back = sep < 0 ? "" : lines.slice(sep + 1).join("\n").trim();
  return {
    id: props.id ?? path,
    path,
    topic: parent(parent(path)),
    front,
    back,
    source: props.source || null,
    created: props.created || null,
    schedule: {
      due: props.due || null,
      interval: Number(props.interval ?? 0),
      ease: Number(props.ease ?? 2.5),
      reps: Number(props.reps ?? 0),
      lapses: Number(props.lapses ?? 0),
      last_reviewed: props.last_reviewed || null,
    },
  };
}

function writeCard(c: Card) {
  const s = c.schedule;
  const props = [
    `id: ${c.id}`,
    "type: flashcard",
    c.created ? `created: ${c.created}` : "",
    c.source ? `source: "${c.source}"` : "",
    s.due ? `due: ${s.due}` : "",
    `interval: ${s.interval}`,
    `ease: ${s.ease}`,
    `reps: ${s.reps}`,
    `lapses: ${s.lapses}`,
    s.last_reviewed ? `last_reviewed: ${s.last_reviewed}` : "",
  ].filter(Boolean);
  files.set(c.path, `---\n${props.join("\n")}\n---\n${c.front}\n\n---\n\n${c.back}\n`);
}

function addDays(d: string, n: number) {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

// Same rules as crates/studyaid-core/src/srs.rs (without the late-review bonus).
function review(s: Schedule, r: Rating): Schedule {
  const next = { ...s, last_reviewed: today() };
  const learned = s.reps > 0 && s.interval > 0;
  const good = () => (s.reps === 0 || s.interval === 0 ? 1 : s.interval === 1 && s.reps === 1 ? 3 : Math.max(Math.round(s.interval * s.ease), Math.max(Math.round(s.interval * 1.2), s.interval + 1) + 1));
  let iv: number;
  if (r === "again") {
    if (learned) next.lapses++;
    next.reps = 0;
    next.ease = Math.max(1.3, s.ease - 0.2);
    iv = 0;
  } else if (r === "hard") {
    next.reps++;
    next.ease = Math.max(1.3, s.ease - 0.15);
    iv = learned ? Math.max(Math.round(s.interval * 1.2), s.interval + 1) : 1;
  } else if (r === "good") {
    next.reps++;
    iv = good();
  } else {
    next.reps++;
    next.ease = s.ease + 0.15;
    iv = learned ? Math.max(Math.round(s.interval * s.ease * 1.3), good() + 1) : 4;
  }
  next.ease = Math.round(next.ease * 100) / 100;
  next.interval = iv;
  next.due = addDays(today(), iv);
  return next;
}

function cardsUnder(topic: string, recursive: boolean): Card[] {
  return [...files.keys()]
    .filter((f) => f.endsWith(".md") && base(parent(f)) === "Cards")
    .filter((f) => {
      const t = parent(parent(f));
      return recursive ? t === topic || t.startsWith(`${topic}/`) || topic === "" : t === topic;
    })
    .map(parseCard);
}

// ---- Commands --------------------------------------------------------------

// The sample vault starts out in "Your vaults", as if opened before.
let sampleRemembered = true;
let sampleOpenedAt = new Date().toISOString();

function fail(msg: string): never {
  throw msg;
}

const qfs: Q.MockFs = { files, put, parent, base, today, fail };
Q.seedQuestions(qfs);
const gfs: G.GraphFs = {
  ...qfs,
  topics() {
    const out: string[] = [];
    const walk = (nodes: TreeNode[]) => nodes.forEach((n) => n.kind === "topic" && (out.push(n.path), walk(n.children)));
    walk(children(""));
    return out;
  },
};

function logCard(path: string, rating: Rating) {
  const c = parseCard(path);
  Q.attempts.push({ date: today(), path, topic: c.topic, correct: rating !== "again", kind: "card", label: c.front });
}

const shuffled = <T,>(xs: T[]) => xs.map((x) => [Math.random(), x] as const).sort((a, b) => a[0] - b[0]).map((p) => p[1]);

function examRuns(): ExamRun[] {
  const runs = new Map<string, ExamRun>();
  for (const a of Q.attempts) {
    if (!a.exam) continue;
    let r = runs.get(a.exam);
    if (!r) {
      r = { id: a.exam, exam: a.exam.includes("#") ? a.exam.slice(0, a.exam.indexOf("#")) : null, date: a.date, score: 0, total: 0, questions: [], topics: [] };
      runs.set(a.exam, r);
    }
    if (!r.questions.includes(a.path)) {
      r.questions.push(a.path);
      r.total++;
    }
    r.score += a.score ?? (a.correct ? 1 : 0);
    if (!r.topics.includes(a.topic)) r.topics.push(a.topic);
  }
  return [...runs.values()].reverse();
}

// Which files of each uploaded exam are the paper and the key (the desktop
// app keeps this in the exam's note).
const examFiles = new Map<string, { paper: string[]; key: string[] }>();

function readWorksheet(path: string): Worksheet {
  const name = base(path);
  const note = `${path}/${name}.md`;
  const text = (files.get(note) as string | undefined) ?? "";
  const prop = (k: string) => new RegExp(`\\n${k}: (.*)`).exec(text)?.[1]?.trim() ?? null;
  const items = [...text.matchAll(/^ {2}- (.+)#(\d+)$/gm)].map((m) => ({ path: m[1], seed: Number(m[2]) }));
  const inside = [...files.keys()].filter((f) => parent(f) === path && f !== note).sort();
  return {
    path,
    name,
    topic: path.replace(/\/Exams\/Worksheets\/[^/]+$/, ""),
    created: prop("created"),
    note,
    items,
    pdf: inside.find((f) => f === `${path}/${name}.pdf`) ?? null,
    solved: inside.filter((f) => f !== `${path}/${name}.pdf`),
    graded: prop("graded"),
    score: prop("score"),
  };
}

// A graded quiz in the sample, so the sidebar's Graded work folder shows.
{
  const ex = "Biology/Cell Biology/Exams/My exams/Unit 1 quiz";
  put(`${ex}/Unit 1 quiz.md`, "---\ntype: exam\ncreated: 2026-11-20\ngraded: true\npaper:\n- Unit 1 quiz (marked).pdf\n---\n# Unit 1 quiz\n");
  put(`${ex}/Unit 1 quiz (marked).pdf`, samplePdf());
  examFiles.set(ex, { paper: ["Unit 1 quiz (marked).pdf"], key: [] });
}

// ---- Kinds of PDFs (like kinds.rs) ------------------------------------------

/** PDFs filed as a kind, like `.studyaid/file-kinds.json`. */
const fileKinds = new Map<string, FileKind>();
/** Topics marked to show as circles in the graph. */
const circles = new Set<string>();

function kindByName(name: string): FileKind | null {
  const stem = name.replace(/\.[^.]+$/, "").toLowerCase();
  const words = stem.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const has = (l: string[]) => words.some((w) => l.includes(w));
  const starts = (l: string[]) => words.some((w) => l.some((p) => w.startsWith(p)));
  if (has(["graded", "marked", "corrected", "feedback"]) || stem.includes("my answers")) return "graded";
  if (has(["exam", "exams", "midterm", "midterms", "final", "finals", "quiz", "quizzes", "test", "tests"]) || stem.includes("past paper")) return "exam";
  if (starts(["worksheet", "homework", "assignment", "exercise"]) || has(["hw", "pset", "psets", "problems", "practice"]) || stem.includes("problem set") || words.some((w) => /^hw\d+$/.test(w)))
    return "worksheet";
  if (starts(["textbook", "book"]) || has(["edition", "ed", "chapter", "chapters", "ch", "isbn"]) || words.some((w) => /^\d{1,2}(e|ed|th|rd|nd|st)$/.test(w))) return "textbook";
  if (starts(["lecture", "slide", "handout", "note", "lec"]) || has(["notes", "summary", "week"])) return "slides";
  return null;
}

function mockKind(path: string): FileKind {
  const filed = fileKinds.get(path);
  if (filed) return filed;
  const dir = parent(path);
  const m = /(^|\/)Exams\/(My exams|Past exams|Worksheets)\/[^/]+$/.exec(dir);
  if (m) {
    const note = files.get(`${dir}/${base(dir)}.md`);
    const text = typeof note === "string" ? note : "";
    if (m[2] === "Worksheets" || /^type: worksheet$/m.test(text)) return base(path).replace(/\.[^.]+$/, "") === base(dir) ? "worksheet" : "graded";
    if (/^graded: true$/m.test(text)) return "graded";
    const k = kindByName(base(path));
    return k === "worksheet" || k === "graded" ? k : "exam";
  }
  if (files.has(path.replace(/\.pdf$/i, ".pptx"))) return "slides";
  return kindByName(base(path)) ?? "other";
}

/** The PDFs kept with a topic's own exams and worksheets. */
function examPdfs(topic: string): string[] {
  const out: string[] = [];
  for (const g of ["My exams", "Past exams", "Worksheets"]) {
    const dir = `${topic}/Exams/${g}`;
    const exams = [...dirs].filter((d) => parent(d) === dir).sort();
    for (const ex of exams) out.push(...[...files.keys()].filter((f) => parent(f) === ex && ext(f) === "pdf").sort());
  }
  return out;
}

function readExam(path: string): ExamSet {
  const name = base(path);
  const note = files.has(`${path}/${name}.md`) ? `${path}/${name}.md` : null;
  const created = note ? (/created: (\S+)/.exec(files.get(note) as string)?.[1] ?? null) : null;
  return {
    path,
    name,
    topic: Q.examOwner(path)!,
    group: parent(path).endsWith("Past exams") ? "past" : "mine",
    created,
    note,
    files: [...files.keys()].filter((f) => parent(f) === path && f !== note).sort(),
    paper: (examFiles.get(path)?.paper ?? []).map((n) => `${path}/${n}`).filter((f) => files.has(f)),
    key: (examFiles.get(path)?.key ?? []).map((n) => `${path}/${n}`).filter((f) => files.has(f)),
    questions: Q.questionsUnder(qfs, path, false).length,
    graded: note ? /^graded: true$/m.test(files.get(note) as string) : false,
    keyExam: note ? (/^key-exam: "?(.*?)"?$/m.exec(files.get(note) as string)?.[1] ?? null) : null,
    runs: examRuns().filter((r) => r.exam === path),
  };
}

const commands: Record<string, (a: any) => unknown> = {
  startup: () => ({ settings, vault: vaultOpen ? { name: "Sample vault (browser preview)", path: "(in memory)" } : null }),
  save_settings: ({ settings: s }: { settings: Settings }) => {
    settings = s;
  },
  open_vault: () => {
    vaultOpen = true;
    sampleRemembered = true;
    sampleOpenedAt = new Date().toISOString();
    return { name: "Sample vault (browser preview)", path: "(in memory)" };
  },
  close_vault: () => {
    vaultOpen = false;
  },
  known_vaults: () => (sampleRemembered ? [{ path: "(in memory)", name: "Sample vault (browser preview)", lastOpened: sampleOpenedAt, source: "studyaid", exists: true }] : []),
  forget_vault: () => {
    sampleRemembered = false;
  },
  tree: () => children(""),
  read_text: ({ path }: { path: string }) => {
    const f = files.get(path);
    if (typeof f !== "string") fail(`${path} was not found`);
    return f;
  },
  read_bytes: ({ path }: { path: string }) => {
    const f = files.get(path);
    if (f === undefined) fail(`${path} was not found`);
    return typeof f === "string" ? new TextEncoder().encode(f) : f;
  },
  write_note: ({ path, content }: { path: string; content: string }) => {
    if (!path.endsWith(".md")) fail(`${path} is not a note`);
    const old = files.get(path);
    if (typeof old === "string" && old !== content && old.trim() && !/\/(Cards|Questions)\//.test(path)) {
      const list = history.get(path) ?? [];
      const last = list[list.length - 1];
      if (!last || Date.now() - Date.parse(last.at) > 10 * 60_000) snapshot(path, old);
    }
    files.set(path, content);
  },
  note_versions: ({ path }: { path: string }) =>
    [...(history.get(path) ?? [])].reverse().map((v) => ({ id: v.id, at: v.at, chars: v.text.length, preview: (v.text.split("\n").map((l) => l.replace(/^#+/, "").trim()).find((l) => l && l !== "---") ?? "").slice(0, 120) })),
  read_note_version: ({ path, id }: { path: string; id: string }) => {
    const v = history.get(path)?.find((x) => x.id === id);
    if (!v) fail(`${path} version ${id} was not found`);
    return v.text;
  },
  add_study_minutes: ({ kind, minutes }: { kind: "notes" | "practice"; minutes: number }) => {
    const m = studyTime.get(today()) ?? { notes: 0, practice: 0 };
    m[kind] += minutes;
    studyTime.set(today(), m);
  },
  study_stats: ({ days }: { days: number }) => mockStats(days),
  add_sample_subject: () => {
    // A shorter copy of the desktop app's sample subject.
    let name = "Sample Physics";
    for (let n = 2; dirs.has(name); n++) name = `Sample Physics ${n}`;
    commands.create_topic({ parent: "", name });
    files.set(`${name}/${name}.md`, `# ${name}\n\nThis subject is here to show you around.\n\n- [[Motion]] covers speed and falling objects.\n- [[Forces]] builds on it with Newton's laws.\n`);
    const motion = commands.create_topic({ parent: name, name: "Motion" }) as string;
    files.set(
      `${motion}/Motion.md`,
      "# Motion\n\n**Speed** is distance over time.\n\n```plot\ntitle: Height of a ball thrown upward\ny = v*x - 4.9x^2\nv = 15 from 5 to 30\nx: 0 to 6\ny: -5 to 50\n```\n\n| Time (s) | Distance (m) |\n| --- | --- |\n| 0 | 0 |\n| 1 | 4 |\n| 2 | 15 |\n| 3 | 33 |\n\n```chart\ntype: line\n```\n",
    );
    const forces = commands.create_topic({ parent: name, name: "Forces" }) as string;
    files.set(`${forces}/Forces.md`, "# Forces\n\nNet force equals mass times acceleration: $F = ma$. See [[Motion]].\n");
    commands.set_prerequisites({ topic: forces, prerequisites: [motion] });
    const card = (topic: string, front: string, back: string) => commands.save_card({ input: { topic, front, back } });
    card(motion, "What is speed?", "Distance traveled divided by the time taken.");
    card(motion, "How is velocity different from speed?", "Velocity has a direction as well as a size.");
    card(forces, "State Newton's second law.", "F = ma.");
    const q = (topic: string, fields: Partial<QuestionInput>) =>
      commands.save_question({ input: { path: null, topic, source: null, choices: [], answer: "", explanation: "", variables: [], conditions: [], decimals: null, unit: null, ...fields } });
    q(motion, { kind: "true-false", prompt: "A ball thrown straight up has zero velocity at the top.", answer: "True" });
    q(motion, {
      kind: "multiple-choice",
      prompt: "A car drives round a roundabout at a steady 30 km/h. What changes?",
      choices: [
        { text: "Its speed", correct: false },
        { text: "Its velocity", correct: true },
      ],
    });
    return name;
  },
  list_backups: () => ({ folder: "(in memory)/backups", backups: [...backups].reverse().map((b) => b.info) }),
  backup_now: () => mockBackup("manual"),
  restore_backup: ({ file }: { file: string }) => {
    const b = backups.find((x) => x.info.file === file);
    if (!b) fail("That backup was not found");
    const safety = mockBackup("before-restore");
    files.clear();
    dirs.clear();
    b.files.forEach(([k, v]) => files.set(k, v));
    b.dirs.forEach((x) => dirs.add(x));
    return safety;
  },
  delete_backup: ({ file }: { file: string }) => {
    const i = backups.findIndex((x) => x.info.file === file);
    if (i >= 0) backups.splice(i, 1);
  },
  restore_note_version: ({ path, id }: { path: string; id: string }) => {
    const v = history.get(path)?.find((x) => x.id === id);
    if (!v) fail(`${path} version ${id} was not found`);
    const cur = files.get(path);
    if (typeof cur === "string" && cur !== v.text) snapshot(path, cur);
    files.set(path, v.text);
    return v.text;
  },
  create_topic: ({ parent: p, name }: { parent: string; name: string }) => {
    const path = join(p, name.trim());
    if (!name.trim() || /[\\/:*?"<>|#^[\]]/.test(name)) fail(`invalid name: ${name}`);
    if (dirs.has(path)) fail(`${path} already exists`);
    dirs.add(path);
    files.set(join(path, `${name.trim()}.md`), `# ${name.trim()}\n\n`);
    return path;
  },
  create_note: ({ topic, name }: { topic: string; name: string }) => {
    const path = join(topic, `${name.trim().replace(/\.md$/, "")}.md`);
    if (files.has(path)) fail(`${path} already exists`);
    files.set(path, `# ${name.trim()}\n\n`);
    return path;
  },
  rename_entry: ({ path, newName }: { path: string; newName: string }) => {
    const isDir = dirs.has(path);
    let name = newName.trim();
    if (!isDir && ext(path) && ext(name) !== ext(path)) name = `${name}.${ext(path)}`;
    const to = join(parent(path), name);
    if (dirs.has(to) || files.has(to)) fail(`${to} already exists`);
    moveTree(path, to);
    return to;
  },
  move_entry: ({ path, newParent, before }: { path: string; newParent: string; before: string | null }) => {
    const isDir = dirs.has(path);
    if (newParent === path || newParent.startsWith(`${path}/`)) fail("a topic can't go inside itself");
    if (!isDir && !newParent) fail("files belong inside a subject or topic");
    if (!dirs.has(newParent)) fail(`${newParent} was not found`);
    const name = base(path);
    const to = join(newParent, name);
    if (to !== path) {
      if (dirs.has(to) || files.has(to)) fail(`${to} already exists`);
      moveTree(path, to);
    }
    if (isDir) {
      const names = children(newParent).filter((n) => n.kind === "topic" && n.name !== name).map((n) => n.name);
      const at = before && names.includes(before) ? names.indexOf(before) : names.length;
      names.splice(at, 0, name);
      order.set(newParent, names);
    }
    return to;
  },
  trash_entry: ({ path }: { path: string }) => {
    const t = `.studyaid/trash/${trashCount++}/${path}`;
    const stash = { dirs: [] as string[], files: new Map<string, string | Uint8Array>() };
    for (const d of [...dirs]) if (d === path || d.startsWith(`${path}/`)) {
      dirs.delete(d);
      stash.dirs.push(d);
    }
    for (const [f, c] of [...files]) if (f === path || f.startsWith(`${path}/`)) {
      files.delete(f);
      stash.files.set(f, c);
    }
    trashed.set(t, { path, ...stash });
    return t;
  },
  add_file: ({ topic, name, bytes }: { topic: string; name: string; bytes: Uint8Array }) => {
    if (base(topic) === "Attachments" && dirs.has(parent(topic))) mkdirs(topic);
    if (!topic || !dirs.has(topic)) fail(`${topic} was not found`);
    let path = join(topic, name);
    const dot = name.lastIndexOf(".");
    for (let n = 2; files.has(path); n++) path = join(topic, `${name.slice(0, dot)} (${n})${name.slice(dot)}`);
    put(path, bytes);
    return path;
  },
  replace_file: ({ path, bytes }: { path: string; bytes: Uint8Array }) => {
    const old = files.get(path);
    if (old === undefined) fail(`${path} was not found`);
    const t = `.studyaid/trash/${trashCount++}/${path}`;
    trashed.set(t, { path, dirs: [], files: new Map([[path, old!]]) });
    files.set(path, bytes);
    pdfText.delete(path);
    return t;
  },
  write_file: ({ path, bytes, "keep-copy": keep }: { path: string; bytes: Uint8Array; "keep-copy"?: string }) => {
    const old = files.get(path);
    if (old === undefined || path.endsWith(".md")) fail(`${path} can't be written`);
    let t: string | null = null;
    if (keep === "1") {
      t = `.studyaid/trash/${trashCount++}/${path}`;
      trashed.set(t, { path, dirs: [], files: new Map([[path, old!]]) });
    }
    files.set(path, bytes);
    return t;
  },
  // The browser preview fetches directly, so it works with sites that allow
  // it (the tests use a local server).
  web_fetch: async ({ request }: { request: { url: string; method?: string; headers?: Record<string, string>; body?: string } }) => {
    const res = await fetch(request.url, { method: request.method ?? "GET", headers: request.headers, body: request.body }).catch(() => null);
    if (!res) fail("Couldn't reach the site. Check your internet connection.");
    return { status: res!.status, url: res!.url, contentType: res!.headers.get("content-type") ?? "", text: await res!.text() };
  },
  web_fetch_bytes: async ({ url }: { url: string }) => {
    const res = await fetch(url).catch(() => null);
    if (!res || !res.ok) fail(`Couldn't load ${url}`);
    return new Uint8Array(await res!.arrayBuffer());
  },
  office_available: () => false,
  office_to_pdf: () => null,
  unread_pdfs: () => [...files.keys()].filter((f) => f.endsWith(".pdf") && !pdfText.has(f)),
  save_pdf_text: ({ path, pages }: { path: string; pages: string[] }) => {
    if (!files.has(path)) fail(`${path} was not found`);
    pdfText.set(path, pages);
  },
  restore_trashed: ({ trashed: t, to }: { trashed: string; to: string }) => {
    const item = trashed.get(t);
    if (!item) fail(`${t} was not found`);
    if (dirs.has(to) || files.has(to)) fail(`${to} already exists`);
    const from = item!.path;
    for (const d of item!.dirs) dirs.add(to + d.slice(from.length));
    for (const [f, c] of item!.files) files.set(to + f.slice(from.length), c);
    mkdirs(parent(to));
    trashed.delete(t);
    return to;
  },
  set_order: ({ parent: p, names }: { parent: string; names: string[] }) => {
    if (!dirs.has(p)) fail(`${p} was not found`);
    order.set(p, names.filter((n, i) => dirs.has(join(p, n)) && names.indexOf(n) === i));
  },
  import_files: () => fail("Importing files needs the desktop app."),
  // Browser-preview only: lets tests drop a real file into the sample vault.
  set_topic_circle: ({ topic, on }: { topic: string; on: boolean }) => {
    if (!dirs.has(topic)) fail(`${topic} was not found`);
    if (on) circles.add(topic);
    else circles.delete(topic);
  },
  set_file_kind: ({ path, kind }: { path: string; kind: FileKind | null }) => {
    if (kind) fileKinds.set(path, kind);
    else fileKinds.delete(path);
  },
  mock_put_file: ({ path, base64 }: { path: string; base64: string }) => {
    put(path, Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
  },
  resolve_link: ({ target, from }: { target: string; from: string }) => {
    const t = target.split("|")[0].split("#")[0].trim().toLowerCase();
    if (!t) return null;
    const want = ext(t) ? t : `${t}.md`;
    const hits = [...files.keys()].filter((f) => f.toLowerCase() === want || f.toLowerCase().endsWith(`/${want}`));
    hits.sort((a, b) => Number(parent(b) === parent(from)) - Number(parent(a) === parent(from)) || a.length - b.length);
    if (hits[0]) return hits[0];
    const dir = [...dirs].find((d) => base(d).toLowerCase() === t);
    return dir ?? null;
  },
  open_in_system: () => fail("Opening files in other apps needs the desktop app."),
  search: ({ query }: { query: string }) => {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    const hits: Hit[] = [];
    for (const [path, content] of files) {
      const pages = pdfText.get(path);
      const text = typeof content === "string" ? content.replace(/^---\n[\s\S]*?\n---\n/, "") : (pages ?? []).join("\n\n");
      const hay = `${path}\n${text}`.toLowerCase();
      if (!terms.every((t) => hay.includes(t))) continue;
      const pageAt = pages?.findIndex((p) => terms.some((t) => p.toLowerCase().includes(t)));
      const isCard = base(parent(path)) === "Cards";
      const at = text.toLowerCase().indexOf(terms[0]);
      hits.push({
        path,
        title: isCard ? text.split("\n")[0] : base(path).replace(/\.md$/, ""),
        kind: isCard ? "card" : path.endsWith(".md") ? "note" : "file",
        snippet: at < 0 ? "" : text.replace(/\n---\n/, "  ·  ").slice(Math.max(0, at - 50), at + 70).replace(/\s+/g, " "),
        score: terms.reduce((n, t) => n + hay.split(t).length - 1, 0),
        ...(pageAt !== undefined && pageAt >= 0 ? { page: pageAt + 1 } : {}),
      });
    }
    return hits.sort((a, b) => b.score - a.score);
  },
  list_cards: ({ topic, recursive }: { topic: string; recursive: boolean }) => cardsUnder(topic, recursive),
  save_card: ({ input }: { input: CardInput }) => {
    if (!input.front.trim()) fail("a card needs a front");
    if (input.path) {
      const c = parseCard(input.path);
      writeCard({ ...c, front: input.front.trim(), back: input.back.trim(), source: input.source || null });
      return parseCard(input.path);
    }
    const id = Math.random().toString(16).slice(2, 10);
    const slug = input.front.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 40) || "card";
    const path = `${input.topic}/Cards/${slug}-${id}.md`;
    mkdirs(parent(path));
    writeCard({
      id, path, topic: input.topic, front: input.front.trim(), back: input.back.trim(),
      source: input.source || null, created: today(),
      schedule: { due: null, interval: 0, ease: 2.5, reps: 0, lapses: 0, last_reviewed: null },
    });
    return parseCard(path);
  },
  review_card: ({ path, rating }: { path: string; rating: Rating }) => {
    const c = parseCard(path);
    writeCard({ ...c, schedule: review(c.schedule, rating) });
    logCard(path, rating);
    return parseCard(path);
  },
  log_practice: ({ path, rating }: { path: string; rating: Rating }) => logCard(path, rating),
  list_questions: ({ topic, recursive }: { topic: string; recursive: boolean }) => Q.questionsUnder(qfs, topic, recursive),
  save_question: ({ input }: { input: QuestionInput }) => {
    try {
      return Q.parseQuestion(qfs, Q.writeQuestion(qfs, input));
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    }
  },
  read_question: ({ path }: { path: string }) => {
    if (!files.has(path)) fail(`${path} was not found`);
    return Q.parseQuestion(qfs, path);
  },
  question_instance: ({ path, seed }: { path: string; seed: number }) => Q.instance(Q.parseQuestion(qfs, path), seed),
  preview_question: ({ question, seed }: { question: QuestionFields; seed: number }) => {
    const q = { ...question, id: `preview-${question.prompt}`, path: "", topic: "", decimals: question.decimals ?? 2, source: null, created: null, exam: null, number: null };
    try {
      Q.validate(q);
      return { instance: Q.instance(q, seed), expected: Q.grade(q, seed, { choices: [], text: "", blanks: [] }).expected };
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    }
  },
  grade_answer: ({ path, seed, response }: { path: string; seed: number; response: Response }) =>
    Q.grade(Q.parseQuestion(qfs, path), seed, response),
  log_attempt: ({ attempt }: { attempt: { path: string; correct: boolean; score?: number; exam?: string; quiz?: string; why?: string } }) => {
    const q = Q.parseQuestion(qfs, attempt.path);
    Q.attempts.push({ why: attempt.why || undefined, exam: attempt.exam, quiz: attempt.quiz, score: attempt.score ?? (attempt.correct ? 1 : 0), date: today(), path: q.path, topic: q.topic, correct: attempt.correct, kind: "question", label: q.prompt.split("\n")[0].replace(/\{\{(.*?)\}\}/g, (_m, i: string) => (q.kind === "fill-blank" ? "\\_\\_\\_" : i.trim())) });
  },
  forget_quiz: ({ quiz }: { quiz: string }) => {
    Q.attempts.splice(0, Q.attempts.length, ...Q.attempts.filter((a) => a.quiz !== quiz));
  },
  exam_questions: ({ topics, count }: { topics: string[]; count: number }) => {
    const seen = new Set<string>();
    const all = topics.flatMap((t) => Q.questionsUnder(qfs, t, true)).filter((q) => !seen.has(q.path) && seen.add(q.path));
    return shuffled(all).slice(0, count);
  },
  graph: ({ withNotes }: { withNotes: boolean }) => {
    const g = G.graph(gfs, withNotes, pdfText);
    return { ...g, nodes: g.nodes.map((n) => (n.kind === "topic" && circles.has(n.id) ? { ...n, circle: true } : n)) };
  },
  topic_links: ({ topic }: { topic: string }) => G.topicLinks(gfs, topic),
  set_prerequisites: ({ topic, prerequisites }: { topic: string; prerequisites: string[] }) => G.setPrerequisites(gfs, topic, prerequisites),
  prerequisite_chain: ({ topic, whole }: { topic: string; whole: boolean }) => G.chain(gfs, topic, whole),
  add_related: ({ topic, other }: { topic: string; other: string }) => G.addRelated(gfs, topic, other),
  remove_related: ({ topic, other }: { topic: string; other: string }) => G.removeRelated(gfs, topic, other),
  dismiss_link: ({ a, b }: { a: string; b: string }) => G.dismiss(a, b),
  look: ({ path, pages }: { path: string; pages?: string | null }) => {
    path = path.replace(/^\/+|\/+$/g, "");
    const text = (p: string) => {
      const f = files.get(p);
      return typeof f === "string" ? f : "";
    };
    if (dirs.has(path)) {
      const name = path.split("/").pop()!;
      const inside = [...dirs].filter((d) => d.startsWith(`${path}/`) && !d.slice(path.length + 1).includes("/")).map((d) => `- the topic ${d}`);
      return `The topic ${path}\n\nIts own note (${path}/${name}.md), shown as the topic's overview page:\n${text(`${path}/${name}.md`) || "(empty)"}\n\nInside it:\n${inside.join("\n") || "nothing"}`;
    }
    if (!files.has(path)) throw new Error(`${path} was not found`);
    if (path.endsWith(".pdf") && pages) {
      const all = pdfText.get(path) ?? [];
      return `The PDF ${path} (${all.length} pages), pages ${pages}:\n${all.map((t, i) => `--- Page ${i + 1} ---\n${t}`).join("\n").slice(0, 3000)}`;
    }
    return path.endsWith(".md") ? `The note ${path}:\n${text(path)}` : `The PDF ${path} has many pages, too many to show at once. Ask for pages to read them.`;
  },
  graph_layout: () => G.layout(),
  save_graph_layout: ({ layout }: { layout: unknown }) => G.saveLayout(layout),
  topic_material: ({ topic }: { topic: string }) =>
    [...files]
      .filter(([f, c]) => f.startsWith(`${topic}/`) && typeof c === "string" && !f.endsWith("Key ideas.md"))
      .map(([f, c]) => `--- ${f.slice(topic.length + 1)} ---\n${c}`)
      .join("\n\n"),
  concept_map: ({ topic }: { topic: string }) => {
    const t = files.get(`${topic}/Key ideas.md`);
    return typeof t === "string" ? G.readIdeas(t) : null;
  },
  save_concept_map: ({ topic, map }: { topic: string; map: import("./types").ConceptMap }) => {
    put(`${topic}/Key ideas.md`, G.ideasNote(topic, map));
    return `${topic}/Key ideas.md`;
  },
  weak_areas: ({ topic }: { topic: string | null }) => Q.weakAreas(qfs, topic),
  log_chat_points: ({ note, points }: { note: string; points: { kind: string; topic: string; point: string }[] }) => {
    for (let i = Q.attempts.length - 1; i >= 0; i--) if (Q.attempts[i].path.startsWith(`${note}#`)) Q.attempts.splice(i, 1);
    points.forEach((p, i) => p.topic && Q.attempts.push({ date: today(), path: `${note}#${i + 1}`, topic: p.topic, correct: p.kind === "strength", kind: "chat", label: p.point }));
  },
  list_exams: () => {
    const out: ExamSet[] = [];
    for (const d of dirs) if (Q.examOwner(d) !== null) out.push(readExam(d));
    return out.sort((a, b) => a.topic.localeCompare(b.topic) || Number(a.group === "past") - Number(b.group === "past") || a.name.localeCompare(b.name));
  },
  read_exam: ({ path }: { path: string }) => {
    if (!dirs.has(path) || Q.examOwner(path) === null) fail(`${path} was not found`);
    return readExam(path);
  },
  create_worksheet: ({ topic, name, items }: { topic: string; name: string; items: { path: string; seed: number }[] }) => {
    const n = name.trim();
    if (!n || /[\\/:*?"<>|#^[\]]/.test(n)) fail(`invalid name: ${name}`);
    if (!items.length) fail("A worksheet needs at least one question.");
    const path = `${topic}/Exams/Worksheets/${n}`;
    if (dirs.has(path)) fail(`${path} already exists`);
    mkdirs(path);
    files.set(
      `${path}/${n}.md`,
      `---\ntype: worksheet\ncreated: ${today()}\nquestions:\n${items.map((i) => `  - ${i.path}#${i.seed}`).join("\n")}\n---\n# ${n}\n\nA worksheet of ${items.length} questions from [[${base(topic)}]].\n`,
    );
    return readWorksheet(path);
  },
  list_worksheets: ({ topic }: { topic: string }) =>
    [...dirs]
      .filter((d) => parent(d) === `${topic}/Exams/Worksheets`)
      .map(readWorksheet)
      .sort((a, b) => (b.created ?? "").localeCompare(a.created ?? "") || b.name.localeCompare(a.name)),
  read_worksheet: ({ path }: { path: string }) => {
    if (!dirs.has(path)) fail(`${path} was not found`);
    return readWorksheet(path);
  },
  save_worksheet_results: ({ path, score, total, results }: { path: string; score: number; total: number; results: string }) => {
    const w = readWorksheet(path);
    let text = (files.get(w.note) as string) ?? "";
    text = text.replace(/\ngraded: .*|\nscore: .*/g, "").replace(/\n---\n/, `\ngraded: ${today()}\nscore: ${Math.round(score * 10) / 10} / ${total}\n---\n`);
    const at = text.indexOf("\n## Results");
    if (at >= 0) text = text.slice(0, at);
    files.set(w.note, `${text.trimEnd()}\n\n## Results (${today()})\n\n${results.trim()}\n`);
    return readWorksheet(path);
  },
  export_file: () => undefined,
  create_exam: ({ topic, name, group }: { topic: string; name: string; group: ExamGroup }) => {
    const n = name.trim();
    if (!n || /[\\/:*?"<>|#^[\]]/.test(n)) fail(`invalid name: ${name}`);
    const path = `${topic}/Exams/${group === "past" ? "Past exams" : "My exams"}/${n}`;
    if (dirs.has(path)) fail(`${path} already exists`);
    mkdirs(path);
    files.set(`${path}/${n}.md`, `---\ntype: exam\ncreated: ${today()}\n---\n# ${n}\n\n`);
    return readExam(path);
  },
  set_exam_group: ({ path, group }: { path: string; group: ExamGroup }) => {
    const owner = Q.examOwner(path)!;
    const to = `${owner}/Exams/${group === "past" ? "Past exams" : "My exams"}/${base(path)}`;
    if (to === path) return to;
    if (dirs.has(to)) fail(`${to} already exists`);
    mkdirs(parent(to));
    moveTree(path, to);
    const meta = examFiles.get(path);
    if (meta) examFiles.set(to, meta);
    for (const a of Q.attempts) if (a.exam?.startsWith(`${path}#`)) a.exam = to + a.exam.slice(path.length);
    for (const a of Q.attempts) if (a.path.startsWith(`${path}/`)) a.path = to + a.path.slice(path.length);
    return to;
  },
  set_exam_graded: ({ path, graded }: { path: string; graded: boolean }) => {
    const note = `${path}/${base(path)}.md`;
    const text = ((files.get(note) as string | undefined) ?? `---\ntype: exam\n---\n# ${base(path)}\n`).replace(/^graded: true\n/m, "");
    files.set(note, graded ? text.replace(/^---\n/, "---\ngraded: true\n") : text);
    return readExam(path);
  },
  set_exam_key_exam: ({ path, keyExam }: { path: string; keyExam: string | null }) => {
    if (keyExam === path) fail("An exam can't be its own answer key.");
    if (keyExam && !Q.examOwner(keyExam)) fail(`${keyExam} was not found`);
    const note = `${path}/${base(path)}.md`;
    const text = ((files.get(note) as string | undefined) ?? `---\ntype: exam\n---\n# ${base(path)}\n`).replace(/^key-exam: .*\n/m, "");
    files.set(note, keyExam ? text.replace(/^---\n/, `---\nkey-exam: "${keyExam}"\n`) : text);
    return readExam(path);
  },
  set_exam_files: ({ path, paper, key }: { path: string; paper: string[]; key: string[] }) => {
    examFiles.set(path, { paper: paper.map(base), key: key.map(base) });
    return readExam(path);
  },
  exam_runs: () => examRuns(),
  // Shared topics: kept in memory, keyed by the made-up file path.
  export_pack: ({ topic, dest }: { topic: string; dest: string }) => {
    const name = base(topic);
    const counts = { topics: 0, notes: 0, files: 0, cards: 0, questions: 0, exams: 0 };
    let graded = 0;
    let chats = 0;
    const isGraded = (d: string) => d.split("/").includes("Exams") && /^graded: true$/m.test((files.get(`${d}/${base(d)}.md`) as string | undefined) ?? "");
    const gradedDirs = [...dirs].filter((d) => d.startsWith(`${topic}/`) && isGraded(d));
    graded = gradedDirs.length;
    for (const d of dirs) {
      if (!d.startsWith(`${topic}/`) || gradedDirs.some((g) => d === g || d.startsWith(`${g}/`))) continue;
      const segs = d.slice(topic.length + 1).split("/");
      if (base(parent(parent(d))) === "Exams") counts.exams++;
      else if (!segs.some((x) => ["Cards", "Questions", "Attachments", "Exams", "My exams", "Past exams"].includes(x))) counts.topics++;
    }
    const out: [string, string | Uint8Array][] = [];
    for (const [f, data] of files) {
      if (!f.startsWith(`${topic}/`) || gradedDirs.some((g) => f.startsWith(`${g}/`))) continue;
      const rel = f.slice(topic.length + 1);
      let body = data;
      if (typeof data === "string" && f.endsWith(".md")) {
        const dir = base(parent(f));
        if (dir === "Cards" || dir === "Questions") {
          if (dir === "Cards") counts.cards++;
          else counts.questions++;
          body = data.replace(/^(id|due|interval|ease|reps|lapses|last_reviewed):.*\n/gm, "");
        } else if (/^chat: /m.test(data) && /^imported: /m.test(data)) {
          chats++;
          continue;
        } else counts.notes++;
      } else counts.files++;
      out.push([rel, body]);
    }
    const info = { format: 1, name, exported: today(), counts, order: {} };
    packs.set(dest, { info, files: out });
    lastPack = dest;
    return { info, gradedLeftOut: graded, chatsLeftOut: chats, embedsAdded: 0, bytes: out.reduce((n, [, b]) => n + (typeof b === "string" ? b.length : b.length), 0) };
  },
  read_pack: ({ file }: { file: string }) => {
    const pk = packs.get(file);
    if (!pk) fail(`${base(file)} isn't a StudyAid shared topic, or it's damaged.`);
    return pk!.info;
  },
  install_pack: ({ file, parent: where }: { file: string; parent: string }) => {
    const pk = packs.get(file);
    if (!pk) fail(`${base(file)} isn't a StudyAid shared topic, or it's damaged.`);
    const name = pk!.info.name;
    let target = where ? `${where}/${name}` : name;
    for (let n = 2; dirs.has(target); n++) target = where ? `${where}/${name} ${n}` : `${name} ${n}`;
    const newName = base(target);
    for (const [rel, body] of pk!.files) {
      const r = rel === `${name}.md` ? `${newName}.md` : rel;
      const path = `${target}/${r}`;
      for (let d = parent(path); d && !dirs.has(d); d = parent(d)) dirs.add(d);
      files.set(path, typeof body === "string" && /\/(Cards|Questions)\/[^/]+\.md$/.test(path) ? body.replace(/^---\n/, `---\nid: ${Math.random().toString(36).slice(2)}\n`) : body);
    }
    dirs.add(target);
    return target;
  },
  pending_pack: () => null,
  mock_last_pack: () => lastPack,
  review_preview: ({ path }: { path: string }) => {
    const s = parseCard(path).schedule;
    return {
      again: review(s, "again").interval,
      hard: review(s, "hard").interval,
      good: review(s, "good").interval,
      easy: review(s, "easy").interval,
    };
  },
  study_queue: ({ topic, newLimit }: { topic: string; newLimit: number }) => {
    const all = cardsUnder(topic, true);
    const due = all.filter((c) => c.schedule.due && c.schedule.due <= today());
    return [...due, ...all.filter((c) => !c.schedule.due).slice(0, newLimit)];
  },
  deck_summary: ({ topic }: { topic: string }): DeckSummary => {
    const all = cardsUnder(topic, true);
    return {
      total: all.length,
      new: all.filter((c) => !c.schedule.due).length,
      due: all.filter((c) => c.schedule.due && c.schedule.due <= today()).length,
    };
  },
};


// ---- AI (browser preview) ----------------------------------------------------
// A pretend provider so the AI screens can be tried without a key. Nothing
// leaves the browser, and the "cards" are simple rewrites of the material.

const PROVIDERS: { id: ProviderKind; label: string; needsKey: boolean; free: boolean; url: string; fast?: string; smart?: string }[] = [
  { id: "anthropic", label: "Claude", needsKey: true, free: false, url: "https://api.anthropic.com/v1", fast: "claude-haiku-5-5", smart: "claude-opus-5-5" },
  { id: "openai", label: "OpenAI", needsKey: true, free: false, url: "https://api.openai.com/v1" },
  { id: "gemini", label: "Gemini", needsKey: true, free: false, url: "https://generativelanguage.googleapis.com/v1beta" },
  { id: "openrouter", label: "OpenRouter", needsKey: true, free: false, url: "https://openrouter.ai/api/v1" },
  { id: "ollama", label: "Ollama", needsKey: false, free: true, url: "http://localhost:11434/v1" },
];

const CLAUDE_PRICES: Record<string, { input: number; output: number }> = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-opus-5-5": { input: 4, output: 20 },
};

let aiSettings: AiSettings = { provider: null, baseUrl: "", fastModel: "", smartModel: "", monthlyCap: 5, dailyLimit: null, pauseOnRepeat: false, grading: "understanding", prices: {}, tutor: { ...DEFAULT_TUTOR } };
const aiKeys = new Map<ProviderKind, string>();
let aiSpent = 0;
let aiPaused: string | null = null;

function aiPrice(model: string) {
  if (aiSettings.provider === "ollama") return { input: 0, output: 0 };
  return aiSettings.prices[model] ?? CLAUDE_PRICES[model] ?? null;
}

function aiCharge(dollars: number) {
  if (aiSettings.provider === "ollama") return 0;
  if (!aiPrice(aiSettings.fastModel))
    fail(`StudyAid doesn't know what ${aiSettings.fastModel} costs yet. Enter its price in Settings, so your spending cap can be enforced.`);
  if (aiSpent + dollars > aiSettings.monthlyCap)
    fail(`This could take you past your $${aiSettings.monthlyCap.toFixed(2)} monthly cap, so it wasn't sent. Raise the cap in Settings, or wait until next month.`);
  aiSpent += dollars;
  return dollars;
}

function aiReady() {
  const p = aiSettings.provider;
  if (!p) fail("AI isn't set up yet. Connect a provider in Settings.");
  if (p !== "ollama" && !aiKeys.has(p)) fail("Add your API key in Settings.");
  if (!aiSettings.fastModel) fail("Choose a model in Settings first.");
  if (aiPaused) fail(`AI is paused: ${aiPaused} Resume it in Settings.`);
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sentences(text: string): string[] {
  return text
    .replace(/^---[\s\S]*?---/, "")
    .replace(/[#>*_`$[\]]/g, "")
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.split(" ").length >= 5);
}

const aiCommands: Record<string, (a: any) => unknown> = {
  ai_status: () => {
    const p = aiSettings.provider;
    const fastPrice = p ? aiPrice(aiSettings.fastModel) : null;
    const problem = !p
      ? "Connect an AI provider to use AI features."
      : p !== "ollama" && !aiKeys.has(p)
        ? `Add your ${PROVIDERS.find((x) => x.id === p)!.label} API key.`
        : !aiSettings.fastModel
          ? "Choose a model."
          : !fastPrice
            ? `Enter the price of ${aiSettings.fastModel}.`
            : aiPaused
              ? `AI is paused: ${aiPaused}`
              : null;
    return {
      settings: aiSettings,
      keyStorage: p && aiKeys.has(p) ? "sessionOnly" : null,
      spentMonth: aiSpent,
      spentToday: aiSpent,
      paused: aiPaused,
      ready: !problem,
      problem,
      fastPrice,
      smartPrice: p ? aiPrice(aiSettings.smartModel) : null,
      speech: p === "openai" || p === "gemini",
      providers: PROVIDERS.map((x) => ({
        id: x.id,
        label: x.label,
        needsKey: x.needsKey,
        free: x.free,
        defaultBaseUrl: x.url,
        suggestedFast: x.fast ?? null,
        suggestedSmart: x.smart ?? null,
      })),
    };
  },
  ai_save_settings: ({ ai }: { ai: AiSettings }) => {
    aiSettings = ai;
    if (!ai.pauseOnRepeat) aiPaused = null;
  },
  ai_set_key: ({ provider, key }: { provider: ProviderKind; key: string }) => {
    if (!key.trim()) fail("Paste a key first.");
    aiKeys.set(provider, key.trim());
    return "sessionOnly";
  },
  ai_clear_key: ({ provider }: { provider: ProviderKind }) => {
    aiKeys.delete(provider);
  },
  ai_list_models: async ({ provider }: { provider: ProviderKind }): Promise<ModelInfo[]> => {
    await wait(300);
    if (provider !== "ollama" && provider !== "openrouter" && !aiKeys.has(provider)) fail("Add your API key first.");
    if (provider === "anthropic")
      return Object.entries(CLAUDE_PRICES).map(([id, p]) => ({ id, name: id, vision: true, price: p }));
    if (provider === "openrouter")
      return [
        { id: "demo/fast-model", name: "Demo fast model", vision: false, price: { input: 0.2, output: 0.8 } },
        { id: "demo/smart-model", name: "Demo smart model", vision: true, price: { input: 3, output: 15 } },
      ];
    if (provider === "ollama") return [{ id: "llama-demo", name: "llama-demo", vision: null, price: { input: 0, output: 0 } }];
    return [
      { id: `${provider}-demo-mini`, name: `${provider}-demo-mini`, vision: null, price: null },
      { id: `${provider}-demo-large`, name: `${provider}-demo-large`, vision: null, price: null },
    ];
  },
  ai_test: async () => {
    aiReady();
    await wait(400);
    return { reply: "OK", costUsd: aiCharge(0.0001) };
  },
  ai_resume: () => {
    aiPaused = null;
  },
  ai_estimate_cards: ({ material, count }: { material: string; count: number }) => {
    aiReady();
    const p = aiPrice(aiSettings.fastModel);
    if (!p) fail(`Enter the price of ${aiSettings.fastModel} in Settings first.`);
    const max = ((material.length / 2.5) * p.input + (1500 + 350 * count) * p.output) / 1e6;
    return { maxCostUsd: max, remainingUsd: aiSettings.provider === "ollama" ? null : aiSettings.monthlyCap - aiSpent };
  },
  ai_generate_cards: async ({ material, count }: { material: string; count: number }) => {
    aiReady();
    await wait(700);
    const cost = aiCharge(0.002);
    const cards = sentences(material)
      .slice(0, count)
      .map((s) => {
        const key = s.replace(/[.!?]$/, "").split(" ").slice(0, 3).join(" ");
        return { front: `What does your material say about "${key}…"?`, back: s };
      });
    if (!cards.length) fail("The model's answer didn't have the expected shape: the answer had no usable cards.");
    return { cards, costUsd: cost };
  },
  ai_estimate_questions: ({ material, count }: { material: string; count: number }) => {
    aiReady();
    const p = aiPrice(aiSettings.fastModel);
    if (!p) fail(`Enter the price of ${aiSettings.fastModel} in Settings first.`);
    const max = ((material.length / 2.5 + 2000) * p.input + (2000 + 600 * count) * p.output) / 1e6;
    return { maxCostUsd: max, remainingUsd: aiSettings.provider === "ollama" ? null : aiSettings.monthlyCap - aiSpent };
  },
  ai_generate_questions: async ({ material, count }: { material: string; count: number }) => {
    aiReady();
    await wait(700);
    const cost = aiCharge(0.003);
    const ss = sentences(material).slice(0, count);
    if (!ss.length) fail("The model's answer didn't have the expected shape: the answer had no usable questions.");
    const blank = { choices: [], answer: "", explanation: "", variables: [], conditions: [], decimals: null, unit: null };
    const questions = ss.map((s, i) => {
      const words = s.replace(/[.!?]$/, "").split(" ");
      const long = words.reduce((a, b) => (b.length > a.length ? b : a), "");
      if (i % 3 === 0)
        return { ...blank, kind: "fill-blank", prompt: s.replace(long, `{{${long}}}`), explanation: `Your material says: "${s}"` };
      if (i % 3 === 1) return { ...blank, kind: "true-false", prompt: s, answer: "True", explanation: "This is stated in your material." };
      return { ...blank, kind: "short-answer", prompt: `In your own words, explain: "${words.slice(0, 6).join(" ")}…"`, answer: s };
    });
    return { questions, costUsd: cost };
  },
  ai_grade_written: async ({ answers }: { answers: { question: string; expected: string; given: string; recheck?: boolean }[] }) => {
    aiReady();
    await wait(600);
    const cost = aiCharge(0.002 * answers.length);
    const grades = answers.map((a) => {
      if (a.recheck) {
        // A stand-in for the AI's second look: most letters in place is a typo.
        const w = a.expected.toLowerCase();
        const g = a.given.toLowerCase().replace(/^\(1\) /, "");
        const same = [...g].filter((c, i) => c === w[i]).length / Math.max(w.length, g.length, 1);
        const ok = same >= 0.8;
        return { correct: ok, score: ok ? 1 : 0, expected: "", feedback: ok ? `Right, that's ${a.expected}, just misspelled.` : "That's a different answer." };
      }
      const want = new Set(a.expected.toLowerCase().match(/\w{4,}/g) ?? []);
      const got = a.given.toLowerCase().match(/\w{4,}/g) ?? [];
      const hit = want.size ? got.filter((w) => want.has(w)).length / want.size : 0;
      const score = Math.min(1, Math.round(hit * 10) / 10);
      return {
        correct: score >= 0.7,
        score,
        expected: "",
        feedback: score >= 0.7 ? "Good: you covered the key points." : "Some key points are missing. Compare with the model answer.",
      };
    });
    return { grades, costUsd: cost };
  },
  ai_estimate_exam: ({ paper, key }: { paper: ExamPart; key: ExamPart | null }) => {
    aiReady();
    const p = aiPrice(aiSettings.smartModel || aiSettings.fastModel);
    if (!p) fail(`Enter the price of ${aiSettings.smartModel || aiSettings.fastModel} in Settings first.`);
    const pics = paper.images.length + (key?.images.length ?? 0);
    const max = (((paper.text.length + (key?.text.length ?? 0)) / 2.5 + 2500 + pics * 5000) * p.input + 16000 * p.output) / 1e6;
    return { maxCostUsd: max, remainingUsd: aiSettings.provider === "ollama" ? null : aiSettings.monthlyCap - aiSpent };
  },
  // Pretend reading: "1. Question" lines on the paper, "1. Answer" lines in
  // the key, and "A) choice" lines under a question.
  ai_read_exam: async ({ topics, paper, key, graded, existing }: { topics: string[]; paper: ExamPart; key: ExamPart | null; graded?: boolean; existing?: KeyQuestion[] | null }) => {
    aiReady();
    await wait(900);
    const numbered = (text: string) => {
      const out: { n: string; text: string; choices: string[] }[] = [];
      for (const line of text.split("\n")) {
        const q = /^\s*(?:Q(?:uestion)?\s*)?(\d+[a-z]?)[.):]\s+(.*)$/i.exec(line);
        const c = /^\s*\(?([A-Ea-e])[.)]\s+(.*)$/.exec(line);
        if (q) out.push({ n: q[1], text: q[2].trim(), choices: [] });
        else if (c && out.length) out[out.length - 1].choices.push(c[2].trim());
        else if (line.trim() && out.length) out[out.length - 1].text += `\n${line.trim()}`;
      }
      return out;
    };
    const answers = new Map(numbered(key?.text ?? "").map((a) => [a.n, a.text]));
    const blank = { choices: [], answer: "", explanation: "", variables: [], conditions: [], decimals: null, unit: null };
    const questions = numbered(paper.text).map((q, i) => {
      const a = answers.get(q.n) ?? "";
      const topic = topics.length ? topics[i % topics.length] : "";
      const explanation = a ? "" : "Not in the answer key. (Browser preview: no real model read this.)";
      if (q.choices.length) {
        const letter = a.trim().charAt(0).toUpperCase();
        return { ...blank, number: q.n, topic, kind: "multiple-choice", prompt: q.text, explanation, choices: q.choices.map((t, j) => ({ text: t, correct: "ABCDE"[j] === letter })) };
      }
      if (/^(true|false)$/i.test(a.trim())) return { ...blank, number: q.n, topic, kind: "true-false", prompt: q.text, answer: a.trim(), explanation };
      if (/^-?[\d.]+\s*[a-zA-Z/%]*$/.test(a.trim()) && a.trim()) {
        const [, num, unit] = /^(-?[\d.]+)\s*(.*)$/.exec(a.trim())!;
        return { ...blank, number: q.n, topic, kind: "template", prompt: q.text, answer: num, decimals: (num.split(".")[1] ?? "").length, unit: unit || null, explanation };
      }
      return { ...blank, number: q.n, topic, kind: "short-answer", prompt: q.text, answer: a || "(No answer in the key.)", explanation };
    });
    if (!questions.length) fail("The model's answer didn't have the expected shape: no questions were found in the exam.");
    // Graded work: "[3/5]" in a question gives its marks, "Mine: ..." your answer.
    if (graded)
      return {
        questions: questions.map((q) => {
          const m = /\[(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)\]/.exec(q.prompt);
          const mine = /\nMine: (.*)/.exec(q.prompt);
          const prompt = q.prompt.replace(/\s*\[\d+(?:\.\d+)?\/\d+(?:\.\d+)?\]/, "").replace(/\nMine: .*/, "");
          const lost = !!m && Number(m[1]) < Number(m[2]);
          // With an earlier answer key, a problem whose number it has is that problem.
          const same = existing?.find((k) => k.number === q.number);
          const marks = { myAnswer: mine?.[1] ?? "", earned: m ? Number(m[1]) : null, possible: m ? Number(m[2]) : null, feedback: lost ? "Preview comment: check your working." : "", why: lost ? "Preview: the sign was dropped in the second step." : "" };
          if (same) return { ...blank, number: q.number, topic: q.topic, kind: "short-answer", prompt: "", answer: "", explanation: "", sameAs: same.number, ...marks };
          return { ...q, prompt, ...marks };
        }),
        costUsd: aiCharge(0.02),
      };
    return { questions, costUsd: aiCharge(0.02) };
  },
  ai_estimate_modeled: ({ examples, count }: { examples: { prompt: string }[]; count: number }) => {
    aiReady();
    const p = aiPrice(aiSettings.smartModel || aiSettings.fastModel);
    if (!p) fail(`Enter the price of ${aiSettings.smartModel || aiSettings.fastModel} in Settings first.`);
    const chars = examples.reduce((n, e) => n + e.prompt.length, 0);
    const max = ((chars / 2.5 + 3000) * p!.input + (2000 + 700 * count) * p!.output) / 1e6;
    return { maxCostUsd: max, remainingUsd: aiSettings.provider === "ollama" ? null : aiSettings.monthlyCap - aiSpent };
  },
  // A variation on each example in turn, so modeled exams can be tried.
  ai_modeled_questions: async ({ examples, count }: { examples: { label: string; topic: string; prompt: string; answer: string }[]; count: number }) => {
    aiReady();
    await wait(500);
    const questions = Array.from({ length: Math.min(count, 20) }, (_, i) => {
      const e = examples[i % examples.length];
      return { number: String((i % examples.length) + 1), topic: e.topic, kind: "short-answer", prompt: `(New, like ${e.label}) ${e.prompt.replace(/\d+/g, (d) => String(Number(d) + i + 1))}`, choices: [], answer: e.answer || "Preview answer", explanation: "Preview: modeled on a past exam problem.", variables: [], conditions: [], decimals: null, unit: null };
    });
    return { questions, costUsd: aiCharge(0.01) };
  },
  ai_estimate_worksheet: ({ questions }: { questions: unknown[] }) => {
    aiReady();
    return { maxCostUsd: 0.004 * questions.length + 0.02, remainingUsd: aiSettings.provider === "ollama" ? null : aiSettings.monthlyCap - aiSpent };
  },
  // The preview can't read handwriting: it marks about two in three right.
  ai_grade_worksheet: async ({ questions }: { questions: { number: string; kind: string; choices: string[]; blanks: number; expected: string }[] }) => {
    aiReady();
    await wait(800);
    const answers = questions.map((q, i) => {
      const right = i % 3 !== 1;
      const choice = q.kind === "true-false" ? [right ? q.expected : q.expected === "True" ? "False" : "True"] : [];
      if (q.kind === "multiple-choice") {
        const at = q.choices.findIndex((c) => q.expected.split("; ").includes(c));
        choice.push(String.fromCharCode(65 + (right ? Math.max(0, at) : (at + 1) % Math.max(1, q.choices.length))));
      }
      return {
        number: q.number,
        answer: right ? q.expected : "(preview) a different answer",
        working: "",
        choices: choice,
        blanks: q.kind === "fill-blank" ? (right ? q.expected.split("; ") : ["?"]) : [],
        score: right ? 1 : 0.3,
        correct: right,
        expected: q.expected,
        feedback: right ? "Preview: looks right." : "Preview: in the desktop app your AI reads your handwriting and says where it went wrong.",
      };
    });
    return { answers, costUsd: aiCharge(0.02) };
  },
  ai_estimate_textbook: ({ count }: { count: number }) => {
    aiReady();
    return { maxCostUsd: 0.01 * count + 0.02, remainingUsd: aiSettings.provider === "ollama" ? null : aiSettings.monthlyCap - aiSpent };
  },
  ai_textbook_problems: async ({ topics, count, pages }: { topics: string[]; count: number; pages: { text: string } }) => {
    aiReady();
    await wait(600);
    const pageNos = [...pages.text.matchAll(/page (\d+)/g)].map((m) => Number(m[1]));
    const problems = Array.from({ length: Math.min(count, 4) }, (_, i) => ({
      number: `${pageNos[0] ?? 1}.${i + 1}`,
      page: pageNos[i % Math.max(1, pageNos.length)] ?? 1,
      topic: topics[0] ?? "",
      kind: i % 2 ? "short-answer" : "true-false",
      prompt: i % 2 ? `(Preview: problem ${i + 1} copied from the book) Describe what happens in this stage of the cell cycle.` : `(Preview: problem ${i + 1} copied from the book) Cells grow between divisions.`,
      choices: [],
      answer: i % 2 ? "The cell copies its DNA and grows." : "True",
      explanation: "Preview: in the desktop app this is the book's own problem and answer.",
      variables: [],
      conditions: [],
      decimals: null,
      unit: null,
      language: null,
    }));
    return { problems, costUsd: aiCharge(0.01) };
  },
  ai_grade_photo: async () => {
    aiReady();
    await wait(800);
    return {
      transcription: "(The browser preview can't read photos. In the desktop app your model reads your working here.)",
      correct: false,
      score: 0.5,
      expected: "",
      feedback: "Placeholder grade from the browser preview.",
      costUsd: aiCharge(0.01),
    };
  },
  ai_estimate_assistant: ({ library }: { library: string }) => {
    aiReady();
    const p = aiPrice(aiSettings.smartModel || aiSettings.fastModel);
    if (!p) fail(`Enter the price of ${aiSettings.smartModel} in Settings first.`);
    const max = ((library.length / 2.5 + 3000) * p!.input + 6000 * p!.output) / 1e6;
    return { maxCostUsd: max, remainingUsd: aiSettings.provider === "ollama" ? null : aiSettings.monthlyCap - aiSpent };
  },
  ai_estimate_annotate: ({ pages }: { pages: { text: string }[] }) => {
    aiReady();
    const p = aiPrice(aiSettings.fastModel);
    if (!p) fail(`Enter the price of ${aiSettings.fastModel} in Settings first.`);
    const chars = pages.reduce((n, pg) => n + pg.text.length, 0);
    const max = ((chars / 2.5 + 1500) * p!.input + Math.min(12000, 2000 + chars / 8) * p!.output) / 1e6;
    return { maxCostUsd: max, remainingUsd: aiSettings.provider === "ollama" ? null : aiSettings.monthlyCap - aiSpent };
  },
  // Marks the first full sentence of each page, and any "Term: meaning" line
  // as a definition, so annotating can be tried in the browser.
  ai_annotate: async ({ pages, highlights: hl, summaries: sm }: { pages: { page: number; text: string }[]; highlights: boolean; summaries: boolean }) => {
    aiReady();
    await wait(400);
    const highlights: { page: number; quote: string; kind: string; note: string }[] = [];
    const summaries: { page: number; heading: string; summary: string }[] = [];
    for (const { page, text } of pages) {
      const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
      if (hl) {
        const def = lines.find((l) => /^[A-Z][\w ]{2,30}:/.test(l));
        if (def) highlights.push({ page, quote: def.split(":")[0], kind: "definition", note: "A term to know." });
        const sentence = lines.find((l) => l.split(/\s+/).length >= 4 && l !== def);
        if (sentence) highlights.push({ page, quote: sentence.split(/\s+/).slice(0, 8).join(" "), kind: "key", note: "" });
        highlights.push({ page, quote: "words that aren't on the page", kind: "example", note: "" });
      }
      if (sm && lines.length) summaries.push({ page, heading: lines[0], summary: `Preview summary of page ${page}: ${lines.slice(1, 3).join(" ").slice(0, 120)}` });
    }
    return { highlights, summaries, costUsd: aiCharge(0.002 * pages.length) };
  },
  ai_estimate_concepts: ({ material }: { material: string }) => {
    aiReady();
    const p = aiPrice(aiSettings.fastModel);
    if (!p) fail(`Enter the price of ${aiSettings.fastModel} in Settings first.`);
    const max = ((Math.min(material.length, 40000) / 2.5 + 900) * p!.input + 3000 * p!.output) / 1e6;
    return { maxCostUsd: max, remainingUsd: aiSettings.provider === "ollama" ? null : aiSettings.monthlyCap - aiSpent };
  },
  // The preview "finds" the bold words and headings in the material.
  ai_concepts: async ({ topic, material }: { topic: string; material: string }) => {
    aiReady();
    await wait(400);
    const found = [...new Set([...material.matchAll(/\*\*([^*]{2,40})\*\*|^#{1,3} (.{2,40})$/gm)].map((m) => (m[1] ?? m[2]).trim()))].slice(0, 8);
    const names = found.length >= 3 ? found : [topic.split("/").pop()!, "Prophase", "Metaphase", "Anaphase", "Telophase"];
    const ideas = names.map((name) => ({ name, summary: `Preview summary of ${name}.` }));
    const links = names.slice(1).map((n, i) => ({ from: names[i], to: n, label: i === 0 ? "includes" : "comes before" }));
    return { ideas, links, costUsd: aiCharge(0.002) };
  },
  ai_estimate_sort_notes: ({ files: list, library }: { files: SortFile[]; library: string }) => {
    aiReady();
    if (!list.length) fail("Pick some files to sort first.");
    const p = aiPrice(aiSettings.fastModel || aiSettings.smartModel);
    if (!p) fail(`Enter the price of ${aiSettings.fastModel} in Settings first.`);
    const chars = list.reduce((n, f) => n + Math.min(f.text.length, 2500) + f.name.length + 60, library.length + 3000);
    const pics = list.filter((f) => f.image).length * 1000;
    const max = ((chars / 2.5 + pics) * p!.input + (300 + list.length * 90) * p!.output) / 1e6;
    return { maxCostUsd: max, remainingUsd: aiSettings.provider === "ollama" ? null : aiSettings.monthlyCap - aiSpent };
  },
  // Files go where a topic's name shows up in their name or text; others
  // get a new topic named from the file, so sorting can be tried in the browser.
  ai_sort_notes: async ({ files: list, topics, scopes, allowNew }: { files: SortFile[]; topics: string[]; scopes: string[]; allowNew: boolean }) => {
    aiReady();
    await wait(500);
    const placements: Placement[] = list.map((f) => {
      const hay = `${f.name} ${f.text}`.toLowerCase();
      const hits = topics.filter((t) => hay.includes(t.split("/").pop()!.toLowerCase())).sort((a, b) => b.split("/").length - a.split("/").length);
      let topic = hits[0] ?? "";
      if (!topic && allowNew) {
        const words = f.name
          .replace(/\.[^.]+$/, "")
          .replace(/\b(lecture|notes?|slides?|worksheet|week|hw|chapter|ch)\b|\d+|[-_().]/gi, " ")
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 3);
        const name = words.length ? words.map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") : "Unsorted notes";
        topic = scopes.length ? `${scopes[0]}/${name}` : name;
      }
      if (!topic) topic = scopes[0] ?? "";
      return { id: f.id, topic, kind: kindByName(f.name) ?? (/\.pdf$/i.test(f.name) ? "slides" : "other"), why: `Preview: matched "${f.name}"` };
    });
    return { placements, costUsd: aiCharge(0.002) };
  },
  ai_estimate_review_chat: ({ chat, library }: { chat: string; library: string }) => {
    aiReady();
    const p = aiPrice(aiSettings.smartModel || aiSettings.fastModel);
    if (!p) fail(`Enter the price of ${aiSettings.smartModel} in Settings first.`);
    const max = (((chat.length + library.length) / 2.5 + 1500) * p!.input + 4000 * p!.output) / 1e6;
    return { maxCostUsd: max, remainingUsd: aiSettings.provider === "ollama" ? null : aiSettings.monthlyCap - aiSpent };
  },
  // Reads the student's lines: a question or "I don't get" is a struggle,
  // "I got" is a strength, so importing can be tried in the browser.
  ai_review_chat: async ({ chat, topics, topic }: { chat: string; topics: string[]; topic: string }) => {
    aiReady();
    await wait(400);
    const lines = chat.split("\n").filter((l) => /^Student:/.test(l)).map((l) => l.replace(/^Student:\s*/, ""));
    const guess = topic.replace(/\/$/, "") || (topics.find((t) => chat.toLowerCase().includes(t.split("/").pop()!.toLowerCase())) ?? "");
    const points = lines.flatMap((l) => {
      const short = l.replace(/[?.!]+$/, "").split(/\s+/).slice(0, 8).join(" ");
      if (/\?|don't get|confused|wrong/i.test(l)) return [{ kind: "struggle", topic: guess, point: short, detail: `Preview detail: ${l}` }];
      if (/I got|worked it out|makes sense/i.test(l)) return [{ kind: "strength", topic: guess, point: short, detail: "" }];
      return [];
    });
    return { title: `Preview: ${lines[0]?.slice(0, 40) ?? "study chat"}`, topic: guess, summary: "A preview summary of the chat.", points, costUsd: aiCharge(0.004) };
  },
  ai_cancel: () => null,
  // The browser preview knows a few requests, so the panel can be tried out.
  // "slow" acts like a provider that fails once and then hangs, to try Stop.
  ai_assistant: async ({ turns, open, looked, job }: { turns: { speaker: string; text: string }[]; open: string; looked?: string; job?: number }) => {
    aiReady();
    await wait(500);
    if (/slow/i.test(turns[turns.length - 1].text)) {
      await wait(3000);
      window.dispatchEvent(new CustomEvent("studyaid:ai-progress", { detail: { job, attempt: 2, attempts: 3, error: "The provider is overloaded right now (529). Try again in a minute." } }));
      await wait(600_000);
    }
    const cost = aiCharge(0.004);
    const ask = turns[turns.length - 1].text.toLowerCase();
    const openPath = /^(?:The note|The topic page for|The topic|The PDF|The file) (.+?)[/.]?(?::\n|$)/m.exec(open)?.[1] ?? "";
    const step = (op: string, f: Record<string, unknown> = {}) => ({ op, path: "", parent: "", name: "", before: "", names: [], text: "", answer: "", ...f });
    let reply = "In the browser preview the assistant only knows a few requests: re-organize, quiz me, make flashcards, summarize this note, and delete Calculus. Your connected model handles anything in the desktop app.";
    let steps: ReturnType<typeof step>[] = [];
    if (/chapter/.test(ask)) {
      // Acts like a model that reads an outline, then pages, then only
      // promises the note until the app reminds it.
      const book = "Biology/Biology Textbook.pdf";
      if (!looked) {
        reply = "Looking at the textbook first.";
        steps = [step("look", { path: book })];
      } else if (!/pages 2-3/.test(looked)) {
        reply = "Reading pages 2-3.";
        steps = [step("look", { path: book, name: "2-3" })];
      } else if (!/\[App:/.test(looked)) {
        reply = "I'll write a Chapter 2 note from pages 2-3 in the same style as your notes.";
      } else {
        reply = "Here's a **Chapter 2** note from pages 2-3.";
        steps = [step("create_note", { parent: "Biology", name: "Chapter 2", text: "## Key ideas\n\n- Preview of a note written from the textbook's pages." })];
      }
    } else if (/look at|read|description/.test(ask)) {
      // Asks to look first, then answers from what it saw.
      const seen = /^The (?:topic|note) (.+?):?$/m.exec(looked ?? "")?.[1];
      if (!seen) {
        reply = "Looking at Biology first.";
        steps = [step("look", { path: "Biology" })];
      } else reply = `I looked at ${seen}. (In the desktop app your model answers from its contents.)`;
    } else if (/organi[sz]e/.test(ask)) {
      reply = "I'll put Mitosis in a new **Cell Division** topic and list Math before Biology.";
      steps = [
        step("create_topic", { parent: "Biology/Cell Biology", name: "Cell Division" }),
        step("move", { path: "Biology/Cell Biology/Mitosis", parent: "Biology/Cell Biology/Cell Division" }),
        step("move", { path: "Biology/Genetics", parent: "Biology/Cell Biology/Cell Division" }),
        step("reorder", { names: ["Math", "Biology"] }),
      ];
    } else if (/quiz/.test(ask)) {
      reply = "Starting a quiz.";
      steps = [step("quiz", { path: dirs.has(openPath) ? openPath : "Biology/Cell Biology" })];
    } else if (/add (?:these )?(?:cards|flashcards)|unique/.test(ask)) {
      reply = "I'll add two cards and a question to Cell Biology.";
      steps = [
        step("add_card", { parent: "Biology/Cell Biology", text: "What does ATP stand for?", answer: "Adenosine triphosphate" }),
        step("add_card", { parent: "Biology/Cell Biology", text: "$(c)'$", answer: "$0$" }),
        step("add_question", { parent: "Biology/Cell Biology", text: "Which organelle makes ATP?", names: ["Nucleus", "Mitochondrion"], answer: "Mitochondrion" }),
      ];
    } else if (/flashcard|cards/.test(ask)) {
      reply = "Opening the flashcard writer for this note.";
      steps = [step("make_cards", { path: openPath.endsWith(".md") ? openPath : "Biology/Cell Biology/Mitosis/Mitosis.md" })];
    } else if (/\blink|reword|fix|edit|change/.test(ask) && files.has(openPath.endsWith(".md") ? openPath : `${openPath}/${base(openPath)}.md`)) {
      const note = openPath.endsWith(".md") ? openPath : `${openPath}/${base(openPath)}.md`;
      const body = String(files.get(note)).replace(/^---[\s\S]*?---/, "").replace(/^#.*$/gm, "").replace(/\[\[[^\]]*\]\]/g, "");
      const word = /[A-Za-z]{6,}/.exec(body)?.[0] ?? "cell";
      reply = `I'll link "${word}" where it appears in this note.`;
      steps = [step("edit_note", { path: note, text: word, answer: `[[${word}]]` })];
    } else if (/summar/.test(ask)) {
      reply = "I'll add a short summary to the end of the note.";
      steps = [step("append_note", { path: openPath.endsWith(".md") ? openPath : "Biology/Biology.md", text: "## Summary\n\nA placeholder summary from the browser preview." })];
    } else if (/delete|trash|remove/.test(ask)) {
      reply = "I'll move Calculus 1 to the trash.";
      steps = [step("trash", { path: "Math/Calculus 1" })];
    }
    return { reply, steps, costUsd: cost };
  },
  ai_transcribe: async ({ seconds }: { wav: string; seconds: number }) => {
    aiReady();
    await wait(500);
    return { text: "I think you divide the change in speed by the time it took", costUsd: aiCharge(0.0001 * seconds) };
  },
  ai_diagram: async ({ description, current }: { description: string; current: string; context: string }) => {
    aiReady();
    await wait(600);
    const cost = aiCharge(0.001);
    // The browser preview has no model: a cycle built from the description's words.
    const steps = description
      .split(/,|;|\bthen\b|->|→/i)
      .map((w) => w.trim().replace(/"/g, ""))
      .filter(Boolean)
      .slice(0, 6);
    const names = steps.length > 1 ? steps : ["Evaporation", "Condensation", "Precipitation", "Collection"];
    const ids = names.map((_, i) => String.fromCharCode(65 + i));
    const lines = names.map((n, i) => `  ${ids[i]}["${n}"] --> ${ids[(i + 1) % names.length]}`);
    const text = current.trim() && steps.length <= 1 ? current : `flowchart LR\n${lines.join("\n")}`;
    return { text, costUsd: cost };
  },
  ai_explain: async ({ passage, style }: { passage: string; style: string }) => {
    aiReady();
    await wait(600);
    const cost = aiCharge(0.001);
    const lead =
      style === "example"
        ? "**Example.** Here is how this plays out in practice:"
        : style === "analogy"
          ? "**Analogy.** Think of it like a recipe:"
          : "**In simpler words:**";
    return {
      text: `${lead}\n\n> ${passage.slice(0, 200)}\n\nThis is the browser preview, so this explanation is a placeholder. In the desktop app your connected model writes it.`,
      costUsd: cost,
    };
  },
};

const tutor = tutorCommands(fail, (topic) => dirs.has(topic), (topic) => {
  const out: import("./types").Material[] = [...files.keys()]
    .filter((f) => f.startsWith(`${topic}/`) && !/\/(Cards|Questions|Lessons|Exams|Attachments)\//.test(f.slice(topic.length)))
    .filter((f) => ["md", "pdf", "txt"].includes(ext(f)))
    .sort()
    .map((f) => ({
      path: f,
      kind: ext(f) === "md" ? ("note" as const) : ext(f) === "pdf" ? ("pdf" as const) : ("text" as const),
      pages: ext(f) === "pdf" ? (pdfText.get(f)?.length ?? null) : null,
      overview: f === `${parent(f)}/${base(parent(f))}.md`,
      range: null as string | null,
    }));
  // Pages of PDFs the topic's own note links to.
  const note = files.get(`${topic}/${base(topic)}.md`);
  for (const m of typeof note === "string" ? note.matchAll(/\[\[([^\]|#]+\.pdf)#pages?=([0-9 ,\-–]+)(?:\|[^\]]*)?\]\]/gi) : []) {
    const name = m[1].trim().split("/").pop()!;
    const range = m[2].replace(/–/g, "-").replace(/\s+/g, "").replace(/,/g, ", ");
    const path = [...files.keys()].find((f) => f.split("/").pop() === name);
    if (!path) continue;
    const have = out.find((x) => x.path === path);
    if (have) have.range = have.range ? `${have.range}, ${range}` : range;
    else out.unshift({ path, kind: "pdf", pages: pdfText.get(path)?.length ?? null, overview: false, range });
  }
  out.sort((a, b) => Number(!a.range) - Number(!b.range));
  // The PDFs kept with its (and its subtopics') exams.
  for (const t of [...dirs].filter((d) => d === topic || (d.startsWith(`${topic}/`) && !/\/(Cards|Questions|Lessons|Exams|Attachments)(\/|$)/.test(d.slice(topic.length))))) {
    for (const p of examPdfs(t)) out.push({ path: p, kind: "pdf", pages: pdfText.get(p)?.length ?? null, overview: false, range: null });
  }
  for (const m of out) if (m.kind === "pdf") m.group = mockKind(m.path);
  return out;
}, (path, bytes) => put(path, bytes), {
  step: review,
  dueCards: () =>
    cardsUnder("", true)
      .filter((c) => c.schedule.due && c.schedule.due <= today())
      .map((c) => ({ id: `k-${c.id}`, kind: "card" as const, topic: c.topic, text: c.front, answer: c.back, path: c.path, from: `${c.topic}/Cards`, due: c.schedule.due, after: [] })),
  rateCard: (path, r) => void commands.review_card({ path, rating: r }),
  needs: (topic) => G.chain(gfs, topic, true).map((s) => s.topic),
});

const projects = projectCommands({
  files,
  dirs,
  put,
  mkdirs,
  fail,
  today,
  attempts: Q.attempts,
  aiReady,
  aiCharge,
  remaining: () => (aiSettings.provider === "ollama" ? null : aiSettings.monthlyCap - aiSpent),
});

export async function mockInvoke<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  const fn = commands[cmd] ?? aiCommands[cmd] ?? tutor[cmd] ?? projects[cmd];
  if (!fn) throw `unknown command ${cmd}`;
  return structuredClone(await fn(args)) as T;
}

// Lets browser tests reach the same sample vault the app is using.
(globalThis as { __studyaidMock?: typeof mockInvoke }).__studyaidMock = mockInvoke;
