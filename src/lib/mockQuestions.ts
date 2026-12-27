// Questions for the in-memory browser preview. It follows the rules in
// crates/studyaid-core/src/questions.rs closely enough to click through the
// quiz and exam screens; the desktop app uses the Rust code.

import type { Choice, Grade, Instance, Question, QuestionFields, QuestionInput, QuestionKind, Response, WeakAreas, PaperStat } from "./types";

export interface MockFs {
  files: Map<string, string | Uint8Array>;
  put(path: string, content: string): void;
  parent(p: string): string;
  base(p: string): string;
  today(): string;
  fail(msg: string): never;
}

const SECTIONS = ["choices", "answer", "explanation", "variables", "conditions"];

function hash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: T[], r: () => number) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

const FUNCS: Record<string, (...a: number[]) => number> = {
  sqrt: Math.sqrt, abs: Math.abs, sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos,
  atan: Math.atan, ln: Math.log, log10: Math.log10, exp: Math.exp, floor: Math.floor, ceil: Math.ceil,
  min: Math.min, max: Math.max,
  sind: (x) => Math.sin((x * Math.PI) / 180), cosd: (x) => Math.cos((x * Math.PI) / 180), tand: (x) => Math.tan((x * Math.PI) / 180),
  log: (x, b) => (b === undefined ? Math.log10(x) : Math.log(x) / Math.log(b)),
  round: (x, d = 0) => Math.round(x * 10 ** d) / 10 ** d,
};

/** A rough stand-in for the Rust calculator (preview only). */
function evaluate(src: string, vars: Record<string, number>): number {
  if (!/^[\w\s+\-*/^%().,<>=!&|]*$/.test(src)) throw new Error(`unexpected character in "${src}"`);
  const js = src
    .replace(/\^/g, "**")
    .replace(/\band\b/g, "&&")
    .replace(/\bor\b/g, "||")
    .replace(/(^|[^<>!=])=([^=])/g, "$1==$2");
  const names = { ...FUNCS, pi: Math.PI, e: Math.E, ...vars };
  for (const id of src.match(/[A-Za-z_]\w*/g) ?? []) {
    if (!(id in names) && !["and", "or"].includes(id)) throw new Error(`unknown name "${id}"`);
  }
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const f = new Function(...Object.keys(names), `return (${js});`);
  const v = f(...Object.values(names));
  return typeof v === "boolean" ? (v ? 1 : 0) : Number(v);
}

function fmt(v: number, decimals: number) {
  const r = Math.round(v * 10 ** decimals) / 10 ** decimals;
  return String(Object.is(r, -0) ? 0 : r);
}

function blanks(prompt: string): string[][] {
  return [...prompt.matchAll(/\{\{(.*?)\}\}/g)].map((m) => m[1].split("|").map((s) => s.trim()).filter(Boolean));
}

function parseVar(line: string): [string, (vals: Record<string, number>, r: () => number) => number] {
  const eq = line.indexOf("=");
  const colon = line.indexOf(":");
  if (eq >= 0 && (colon < 0 || eq < colon)) {
    const name = line.slice(0, eq).trim();
    const f = line.slice(eq + 1);
    return [name, (vals) => evaluate(f, vals)];
  }
  if (colon < 0) throw new Error(`Write "${line}" as name: 1 to 10, or name = formula`);
  const name = line.slice(0, colon).trim();
  const spec = line.slice(colon + 1).trim().toLowerCase();
  const range = /^(.+?)\s+to\s+(.+?)(?:\s+step\s+(.+))?$/.exec(spec);
  if (range) {
    const [min, max] = [Number(range[1]), Number(range[2])];
    const dec = Math.max(...[range[1], range[2]].map((s) => (s.split(".")[1] ?? "").length));
    const step = range[3] ? Number(range[3]) : 10 ** -dec;
    return [name, (_v, r) => Math.round((min + Math.floor(r() * (Math.floor((max - min) / step + 1e-9) + 1)) * step) * 1e9) / 1e9];
  }
  const list = spec.replace(/^one of/, "").split(",").map((s) => Number(s.trim()));
  return [name, (_v, r) => list[Math.floor(r() * list.length)]];
}

function sample(q: Question, r: () => number): Record<string, number> {
  const vars = q.variables.map(parseVar);
  for (let i = 0; i < 500; i++) {
    const vals: Record<string, number> = {};
    for (const [name, f] of vars) vals[name] = f(vals, r);
    if (q.conditions.every((c) => evaluate(c, vals) !== 0) && Number.isFinite(evaluate(q.answer, vals))) return vals;
  }
  throw new Error("No values met the conditions. Widen the ranges or relax a condition.");
}

function fill(text: string, vals: Record<string, number>) {
  return text.replace(/\{\{(.*?)\}\}/g, (_m, e) => fmt(evaluate(e, vals), 6));
}

function order(q: Question, r: () => number) {
  const idx = q.choices.map((_c, i) => i);
  if (q.exam) return idx;
  return q.choices.some((c) => /of the above/i.test(c.text)) ? idx : shuffle(idx, r);
}

function parseBool(s: string): boolean | null {
  const t = s.trim().toLowerCase().replace(/\.$/, "");
  return ["true", "yes", "t"].includes(t) ? true : ["false", "no", "f"].includes(t) ? false : null;
}

export function instance(q: Question, seed: number): Instance {
  const r = rng(seed ^ hash(q.id));
  const inst: Instance = { seed, prompt: q.prompt, choices: [], multiple: false, blanks: 0, explanation: q.explanation, unit: q.unit };
  if (q.kind === "multiple-choice") {
    inst.choices = order(q, r).map((i) => q.choices[i].text);
    inst.multiple = q.choices.filter((c) => c.correct).length > 1;
  } else if (q.kind === "true-false") {
    inst.choices = ["True", "False"];
  } else if (q.kind === "fill-blank") {
    let n = 0;
    inst.prompt = q.prompt.replace(/\{\{.*?\}\}/g, () => `**(${++n})** \\_\\_\\_\\_\\_`);
    inst.blanks = n;
  } else if (q.kind === "template") {
    const vals = sample(q, r);
    inst.prompt = fill(q.prompt, vals);
    inst.explanation = fill(q.explanation, vals);
  }
  return inst;
}

function expected(q: Question, seed: number): string {
  switch (q.kind) {
    case "multiple-choice":
      return q.choices.filter((c) => c.correct).map((c) => c.text).join("; ");
    case "true-false":
      return parseBool(q.answer) ? "True" : "False";
    case "fill-blank":
      return blanks(q.prompt).map((a) => a[0]).join("; ");
    case "template": {
      const vals = sample(q, rng(seed ^ hash(q.id)));
      return fmt(evaluate(q.answer, vals), q.decimals) + (q.unit ? ` ${q.unit}` : "");
    }
    default:
      return q.answer;
  }
}

const norm = (s: string) => s.trim().toLowerCase().replace(/^[^\w]+|[^\w]+$/g, "").replace(/^(the|a|an)\s+/, "").replace(/\s+/g, " ");

export function grade(q: Question, seed: number, resp: Response): Grade {
  let correct: boolean | null = null;
  if (q.kind === "multiple-choice") {
    const o = order(q, rng(seed ^ hash(q.id)));
    const picked = [...new Set(resp.choices.map((i) => o[i]))].sort();
    const right = q.choices.map((c, i) => (c.correct ? i : -1)).filter((i) => i >= 0);
    correct = picked.length > 0 && picked.join() === right.join();
  } else if (q.kind === "true-false") {
    correct = resp.choices.length > 0 && (resp.choices[0] === 0) === parseBool(q.answer);
  } else if (q.kind === "fill-blank") {
    const want = blanks(q.prompt);
    correct = want.length === resp.blanks.length && want.every((alts, i) => alts.some((a) => norm(a) === norm(resp.blanks[i] ?? "")));
  } else if (q.kind === "template") {
    const vals = sample(q, rng(seed ^ hash(q.id)));
    const want = evaluate(q.answer, vals);
    let text = resp.text.trim();
    if (q.unit && text.endsWith(q.unit)) text = text.slice(0, -q.unit.length);
    let given = NaN;
    try {
      given = evaluate(text.replace(/,(\d{3})\b/g, "$1") || "x", {});
    } catch {
      given = NaN;
    }
    correct = Math.abs(given - want) <= 0.5 * 10 ** -q.decimals + 1e-9;
  }
  return { correct, score: correct ? 1 : 0, expected: expected(q, seed), feedback: "" };
}

export function validate(q: Question) {
  if (!q.prompt.trim()) throw new Error("Write the question first.");
  if (q.kind === "multiple-choice") {
    if (q.choices.filter((c) => c.text.trim()).length < 2) throw new Error("A multiple choice question needs at least two choices.");
    if (!q.choices.some((c) => c.correct)) throw new Error("Tick the right choice.");
  } else if (q.kind === "true-false" && parseBool(q.answer) === null) {
    throw new Error("Choose whether the statement is true or false.");
  } else if (q.kind === "fill-blank" && !blanks(q.prompt).length) {
    throw new Error("Mark each blank with double braces, like {{answer}}.");
  } else if (q.kind === "template") {
    if (!q.answer.trim()) throw new Error("Write the answer formula.");
    for (let s = 0; s < 10; s++) instance(q, s);
  }
}

export function parseQuestion(fs: MockFs, path: string): Question {
  const text = fs.files.get(path) as string;
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  const props: Record<string, string> = {};
  if (m)
    for (const l of m[1].split("\n")) {
      const kv = /^(\w+):\s*(.*)$/.exec(l);
      if (kv) props[kv[1]] = kv[2].replace(/^"(.*)"$/, "$1");
    }
  const body = m ? text.slice(m[0].length) : text;
  const prompt: string[] = [];
  const sec: Record<string, string[]> = {};
  let cur: string | null = null;
  for (const line of body.split("\n")) {
    const h = /^##\s+(.*?):?\s*$/.exec(line.trim());
    if (h && SECTIONS.includes(h[1].toLowerCase())) {
      cur = h[1].toLowerCase();
      sec[cur] = [];
      continue;
    }
    (cur ? sec[cur] : prompt).push(line);
  }
  const get = (k: string) => (sec[k] ?? []).join("\n").trim();
  const items = (k: string) => get(k).split("\n").map((l) => l.trim().replace(/^[-*+]\s+/, "")).filter(Boolean);
  const choices: Choice[] = items("choices").map((l) => {
    const x = /^\[([ xX])\]\s*(.*)$/.exec(l);
    return x ? { text: x[2], correct: x[1] !== " " } : { text: l, correct: false };
  });
  const location = fs.parent(fs.parent(path));
  const owner = examOwner(location);
  return {
    id: props.id ?? path,
    path,
    topic: owner === null ? location : props.covers || owner,
    exam: owner === null ? null : location,
    number: props.number || null,
    kind: (props.kind as QuestionKind) ?? "short-answer",
    prompt: prompt.join("\n").trim(),
    choices,
    answer: props.kind === "code" ? unfence(get("answer")) : get("answer"),
    explanation: get("explanation"),
    variables: items("variables"),
    conditions: items("conditions"),
    decimals: props.decimals ? Number(props.decimals) : 2,
    unit: props.unit || null,
    source: props.source || null,
    created: props.created || null,
    language: props.kind === "code" ? props.language || null : null,
  };
}

/** Code without the fence around it, if the whole text is one fenced block. */
export function unfence(text: string) {
  const m = /^(```+|~~~+)[^\n]*\n([\s\S]*?)\n?\1\s*$/.exec(text.trim());
  return m ? m[2] : text.trim();
}

function body(q: QuestionFields) {
  let s = `${q.prompt.trim()}\n`;
  const section = (name: string, text: string) => {
    if (text.trim()) s += `\n## ${name}\n${text.trim()}\n`;
  };
  if (q.kind === "multiple-choice") section("Choices", q.choices.filter((c) => c.text.trim()).map((c) => `- [${c.correct ? "x" : " "}] ${c.text.trim()}`).join("\n"));
  if (q.kind === "true-false") section("Answer", parseBool(q.answer) ? "True" : parseBool(q.answer) === false ? "False" : "");
  if (q.kind === "short-answer") section("Answer", q.answer);
  if (q.kind === "code" && q.answer.trim()) section("Answer", `\`\`\`${q.language ?? ""}\n${unfence(q.answer)}\n\`\`\``);
  if (q.kind === "template") {
    section("Variables", q.variables.filter((v) => v.trim()).map((v) => `- ${v.trim()}`).join("\n"));
    section("Conditions", q.conditions.filter((v) => v.trim()).map((v) => `- ${v.trim()}`).join("\n"));
    section("Answer", q.answer.split("\n")[0]);
  }
  section("Explanation", q.explanation);
  return s;
}

export function writeQuestion(fs: MockFs, input: QuestionInput & { id?: string; created?: string }): string {
  let path = input.path;
  let id = input.id ?? crypto.randomUUID();
  let created = input.created ?? fs.today();
  if (path) {
    const old = parseQuestion(fs, path);
    id = old.id;
    created = old.created ?? created;
  } else {
    const slug = input.prompt.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 40) || "question";
    path = `${input.topic}/Questions/${slug}-${id.slice(0, 8)}.md`;
  }
  const props = [
    `id: ${id}`,
    "type: question",
    `kind: ${input.kind}`,
    `created: ${created}`,
    input.source ? `source: "${input.source}"` : "",
    examOwner(input.topic) !== null && input.covers && input.covers !== examOwner(input.topic) ? `covers: ${input.covers}` : "",
    examOwner(input.topic) !== null && input.number ? `number: "${input.number}"` : "",
    input.kind === "template" ? `decimals: ${input.decimals ?? 2}` : "",
    input.kind === "template" && input.unit ? `unit: ${input.unit}` : "",
    input.kind === "code" && input.language ? `language: ${input.language.trim().toLowerCase()}` : "",
  ].filter(Boolean);
  const text = `---\n${props.join("\n")}\n---\n${body(input)}`;
  const prev = fs.files.get(path);
  fs.put(path, text);
  try {
    validate(parseQuestion(fs, path));
  } catch (e) {
    if (prev === undefined) fs.files.delete(path);
    else fs.files.set(path, prev);
    throw e;
  }
  return path;
}

/** When `location` is an uploaded exam's folder, the topic it belongs to. */
export function examOwner(location: string): string | null {
  const m = /^(.+)\/Exams\/(My exams|Past exams)\/[^/]+$/.exec(location);
  return m ? m[1] : null;
}

const naturalKey = (s: string) => s.replace(/\d+/g, (d) => d.padStart(8, "0")).toLowerCase();

export function questionsUnder(fs: MockFs, topic: string, recursive: boolean): Question[] {
  return [...fs.files.keys()]
    .filter((f) => f.endsWith(".md") && fs.base(fs.parent(f)) === "Questions")
    .filter((f) => {
      const t = fs.parent(fs.parent(f));
      // Uploaded exams are kept apart from a topic's own questions.
      if (t !== topic && examOwner(t) !== null) return false;
      return recursive ? t === topic || t.startsWith(`${topic}/`) || topic === "" : t === topic;
    })
    .map((f) => parseQuestion(fs, f))
    .sort((a, b) => naturalKey(a.number ?? "~").localeCompare(naturalKey(b.number ?? "~")));
}

export function seedQuestions(fs: MockFs) {
  const add = (topic: string, q: Partial<QuestionFields> & { kind: QuestionKind; prompt: string }) =>
    writeQuestion(fs, {
      path: null,
      topic,
      source: null,
      choices: [],
      answer: "",
      explanation: "",
      variables: [],
      conditions: [],
      decimals: null,
      unit: null,
      ...q,
    });
  add("Biology/Cell Biology", {
    kind: "multiple-choice",
    prompt: "Which organelle makes most of the cell's ATP?",
    choices: [
      { text: "Ribosome", correct: false },
      { text: "Mitochondrion", correct: true },
      { text: "Golgi apparatus", correct: false },
      { text: "Lysosome", correct: false },
    ],
    explanation: "Mitochondria run cellular respiration, which produces most of the cell's ATP. Ribosomes build proteins.",
  });
  add("Biology/Cell Biology", {
    kind: "true-false",
    prompt: "Ribosomes are only found attached to the endoplasmic reticulum.",
    answer: "False",
    explanation: "Many ribosomes float free in the cytoplasm.",
  });
  add("Biology/Cell Biology", {
    kind: "fill-blank",
    prompt: "Cells copy their chromosomes and divide in two by {{mitosis}}.",
    explanation: "Mitosis gives two identical daughter cells.",
  });
  add("Biology/Cell Biology", {
    kind: "short-answer",
    prompt: "Why does a muscle cell have more mitochondria than a skin cell?",
    answer: "Muscle cells use much more energy, so they need more mitochondria to make ATP.",
  });
  add("Programming/Python", {
    kind: "code",
    language: "python",
    prompt: "Write a function `count_vowels(s)` that returns how many vowels (a, e, i, o, u, upper or lower case) are in the string `s`.\n\n```python\ncount_vowels(\"Hello World\")  # 3\n```",
    answer: "def count_vowels(s):\n    return sum(1 for ch in s.lower() if ch in \"aeiou\")",
    explanation: "Lower-case the string once, then count the characters that are vowels.",
  });
  add("Programming/Python", {
    kind: "short-answer",
    prompt: "What does this code print?\n\n```python\nnums = [3, 1, 4, 1, 5]\nprint(sorted(set(nums))[:3])\n```",
    answer: "[1, 3, 4]",
    explanation: "`set` removes the repeated 1, `sorted` gives [1, 3, 4, 5], and `[:3]` keeps the first three.",
  });
  add("Programming/Python", {
    kind: "multiple-choice",
    prompt: "What is the value of `x` after this runs?\n\n```python\nx = 10\nfor i in range(3):\n    x -= i\n```",
    choices: [
      { text: "7", correct: true },
      { text: "4", correct: false },
      { text: "10", correct: false },
      { text: "1", correct: false },
    ],
    explanation: "`range(3)` is 0, 1, 2, so x becomes 10 − 0 − 1 − 2 = 7.",
  });
  add("Math/Calculus 1", {
    kind: "template",
    prompt: "Let $f(x) = {{a}}x^{ {{n}} }$. What is $f'({{x0}})$?",
    variables: ["a: 2 to 9", "n: 2 to 4", "x0: 1 to 3"],
    answer: "a * n * x0^(n - 1)",
    decimals: 0,
    explanation: "By the power rule, $f'(x) = {{a*n}}x^{ {{n-1}} }$, so $f'({{x0}}) = {{a*n*x0^(n-1)}}$.",
  });
  add("Math/Calculus 1", {
    kind: "multiple-choice",
    prompt: "What is $\\frac{d}{dx} \\sin x$?",
    choices: [
      { text: "$\\cos x$", correct: true },
      { text: "$-\\cos x$", correct: false },
      { text: "$-\\sin x$", correct: false },
    ],
  });
}

// ---- Attempts and weak areas -------------------------------------------------

export interface MockAttempt {
  quiz?: string;
  exam?: string;
  score?: number;
  date: string;
  path: string;
  topic: string;
  correct: boolean;
  kind: "card" | "question" | "chat" | "lesson" | "project";
  label: string;
  why?: string;
}

export const attempts: MockAttempt[] = [];

export function weakAreas(fs: MockFs, topic: string | null): WeakAreas {
  const list = attempts.filter((a) => !topic || a.topic === topic || a.topic.startsWith(`${topic}/`));
  const by = new Map<string, MockAttempt[]>();
  const items = new Map<string, MockAttempt[]>();
  for (const a of list) {
    by.set(a.topic, [...(by.get(a.topic) ?? []), a]);
    items.set(a.path, [...(items.get(a.path) ?? []), a]);
  }
  const topics = [...by.entries()]
    .map(([t, as]) => ({
      topic: t,
      answers: as.length,
      misses: as.filter((a) => !a.correct).length,
      accuracy: as.filter((a) => a.correct).length / as.length,
      last: as[as.length - 1].date,
    }))
    .sort((a, b) => Number(b.answers >= 3) - Number(a.answers >= 3) || a.accuracy - b.accuracy || b.misses - a.misses);
  const its = [...items.entries()]
    .map(([path, as]) => {
      const miss = [...as].reverse().find((a) => !a.correct);
      return {
      path,
      ...(miss?.why ? { why: miss.why } : {}),
      ...(miss?.exam?.includes("#graded-") ? { paper: miss.exam.split("#graded-")[0] } : {}),
      kind: as[0].kind,
      topic: as[0].topic,
      label: as[0].label,
      answers: as.length,
      misses: as.filter((a) => !a.correct).length,
      lastCorrect: as[as.length - 1].correct,
      last: as[as.length - 1].date,
    };
    })
    .filter((i) => i.misses > 0 && (fs.files.has(i.path.replace(/#\d+$/, "")) || [...fs.files.keys()].some((f) => f.startsWith(`${i.path.replace(/#\d+$/, "")}/`))))
    .sort((a, b) => b.misses - a.misses)
    .slice(0, 300);
  const since = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
  const runs = new Map<string, PaperStat>();
  for (const a of list) {
    if (!a.exam?.includes("#graded-")) continue;
    const exam = a.exam.split("#graded-")[0];
    if (![...fs.files.keys()].some((f) => f.startsWith(`${exam}/`))) continue;
    let p = runs.get(a.exam);
    if (!p) runs.set(a.exam, (p = { exam, topic: examOwner(exam) ?? "", date: a.date, problems: 0, missed: 0, score: 0 }));
    p.problems++;
    p.score += a.score ?? (a.correct ? 1 : 0);
    if (!a.correct) p.missed++;
  }
  const papers = [...runs.values()].map((p) => ({ ...p, score: p.score / Math.max(1, p.problems) })).reverse();
  return { since, topics, items: its, papers };
}
