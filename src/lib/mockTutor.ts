// A scripted tutor for the browser preview: it streams its words, asks
// questions, makes a plan and finishes, so the lesson screen can be tried
// (and tested) without a model. Nothing here is used by the desktop app.

import * as Q from "./mockQuestions";
import type { Knowledge, KnowledgeAdded, KnowledgeSource, Lesson, ProblemWork, LessonAnswer, LessonEntry, LessonInfo, LessonQuestion, Material, PlanStep, TutorPrompt, Rating, Reviewed, ReviewChoice, ReviewItem, ReviewPlan, Schedule, TopicReview } from "./types";

type Fail = (msg: string) => never;

interface Mock {
  lesson: Lesson;
  /** A review session's items. */
  review?: ReviewItem[];
  created: string;
  /** Which scripted turn comes next. */
  turn: number;
  timers: number[];
}

const lessons = new Map<string, Mock>();
/** Pages the window was asked to render. */
const renders = new Map<string, (png: string | null) => void>();
let store: (path: string, bytes: Uint8Array) => void = () => {};

/** Saves a base64 picture in a lesson's Media folder; gives its file name. */
function saveMedia(note: string, base64: string, ext: string): string {
  const name = `work${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.${ext}`;
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  store(`${note.slice(0, note.lastIndexOf("/"))}/Media/${name}`, bytes);
  return name;
}

const VT_FIGURE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 260" width="420" height="260" font-family="Arial, sans-serif" font-size="14">
<line x1="50" y1="220" x2="400" y2="220" stroke="#222" stroke-width="2"/><line x1="50" y1="220" x2="50" y2="20" stroke="#222" stroke-width="2"/>
<text x="390" y="245" text-anchor="end">t (s)</text><text x="20" y="30">v</text>
<line x1="50" y1="190" x2="350" y2="50" stroke="#2563eb" stroke-width="3"/>
<line x1="150" y1="143" x2="300" y2="143" stroke="#e5484d" stroke-dasharray="5 4" stroke-width="2"/><line x1="300" y1="143" x2="300" y2="73" stroke="#e5484d" stroke-dasharray="5 4" stroke-width="2"/>
<text x="225" y="162" text-anchor="middle" fill="#e5484d">Δt (run)</text><text x="308" y="112" fill="#e5484d">Δv (rise)</text>
<text x="120" y="110" fill="#2563eb">slope = a</text></svg>`;

const DEMO_HTML = `<div style="padding:14px 18px">
<label>Acceleration: <input id="a" type="range" min="-3" max="3" step="0.5" value="2"> <b id="av">2</b> m/s²</label>
<canvas id="c" width="560" height="260" style="display:block;margin-top:10px;border:1px solid #ddd"></canvas>
<p id="out" style="margin:8px 0 0;color:#444"></p></div>
<script>
const a=document.getElementById("a"),c=document.getElementById("c"),x=c.getContext("2d");
function draw(){const v=+a.value;document.getElementById("av").textContent=v;x.clearRect(0,0,560,260);
x.strokeStyle="#888";x.beginPath();x.moveTo(40,130);x.lineTo(540,130);x.moveTo(40,10);x.lineTo(40,250);x.stroke();
x.strokeStyle="#2563eb";x.lineWidth=3;x.beginPath();for(let t=0;t<=10;t+=0.1){const vel=2+v*t;const px=40+t*50,py=130-vel*5;t?x.lineTo(px,py):x.moveTo(px,py)}x.stroke();x.lineWidth=1;
document.getElementById("out").textContent="Starting at 2 m/s, after 10 s the velocity is "+(2+v*10)+" m/s.";}
a.oninput=draw;draw();
</script>`;
const prompts = new Map<string, string>();
const keys = new Set<string>();
const known: Knowledge = { propositions: [], chains: [] };
let nextIdea = 1;

/** What the preview "extracts": fixed ideas, merged by their wording. */
function addIdeas(topic: string, path: string, kind: KnowledgeSource["kind"], texts: string[], chain?: string): KnowledgeAdded {
  const ids: string[] = [];
  let added = 0;
  let merged = 0;
  for (const text of texts) {
    const same = known.propositions.find((p) => p.text.toLowerCase() === text.toLowerCase());
    const source = { path, kind, quote: text };
    if (same) {
      if (!same.sources.some((s) => s.path === path)) same.sources.push(source);
      merged++;
      ids.push(same.id);
    } else {
      const id = `p${nextIdea++}`;
      known.propositions.push({ id, text, topic, sources: [source], created: new Date().toISOString() });
      added++;
      ids.push(id);
    }
  }
  let chains = 0;
  if (chain && !known.chains.some((c) => c.label === chain && c.topic === topic)) {
    known.chains.push({ id: `c${nextIdea++}`, label: chain, steps: ids, topic, sources: [{ path, kind, quote: "" }] });
    chains = 1;
  }
  emit("knowledge-updated", "");
  return { propositions: added, merged, chains };
}

// ---- Spaced review in the preview ----

/** What the review needs from the rest of the preview. */
export interface ReviewHooks {
  step: (s: Schedule, r: Rating) => Schedule;
  dueCards: () => ReviewItem[];
  rateCard: (path: string, r: Rating) => void;
  /** The topics a topic needs, near and far. */
  needs: (topic: string) => string[];
}
let hooks: ReviewHooks;
const NEW: Schedule = { due: null, interval: 0, ease: 2.5, reps: 0, lapses: 0, last_reviewed: null };
const schedules = new Map<string, Schedule>();
const dayFrom = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

function seedReviews() {
  const add = (topic: string, lesson: string, due: number, texts: string[]) =>
    texts.forEach((text) => {
      const id = `p${nextIdea++}`;
      known.propositions.push({ id, text, topic, sources: [{ path: `${topic}/Lessons/${lesson}.md`, kind: "lesson", quote: "" }], created: new Date().toISOString() });
      schedules.set(id, { ...NEW, due: dayFrom(due), interval: 3, reps: 2, last_reviewed: dayFrom(due - 3) });
    });
  add("Math/Calculus 2", "Integrals", -6, ["An integral adds up a rate of change over an interval.", "The fundamental theorem says integration undoes differentiation.", "Substitution reverses the chain rule."]);
  add("Math/Calculus 1", "Derivatives", -2, ["A derivative is the slope of the tangent line at a point.", "The chain rule multiplies the outer derivative by the inner one."]);
  add("Biology/Cell Biology", "Mitosis", -4, ["In metaphase, chromosomes line up at the cell's equator.", "In anaphase, sister chromatids are pulled apart.", "Cytokinesis splits the cytoplasm into two cells."]);
  add("Biology/Cell Biology", "Organelles", -1, ["Mitochondria turn glucose into ATP.", "Ribosomes build proteins from messenger RNA."]);
}

function pool(cards: boolean): ReviewItem[] {
  return [
    ...known.propositions.map((p): ReviewItem => ({ id: p.id, kind: "idea", topic: p.topic, text: p.text, answer: "", path: "", from: p.sources[0]?.path ?? "", due: schedules.get(p.id)?.due ?? null, after: [] })),
    ...(cards ? hooks.dueCards() : []),
  ];
}

function inOrder(items: ReviewItem[]): ReviewItem[] {
  const first = (a: string, b: string) => hooks.needs(b).some((n) => within(a, n));
  const topics = [...new Set(items.map((i) => i.topic))];
  const level = (t: string): number => Math.max(0, ...topics.filter((o) => o !== t && first(o, t)).map((o) => 1 + level(o)));
  const sorted = [...items].sort((a, b) => level(a.topic) - level(b.topic));
  return sorted.map((i, n) => ({ ...i, after: sorted.slice(0, n).filter((o) => first(o.topic, i.topic)).map((o) => o.id) }));
}

function takeTurns(items: ReviewItem[], size: number): ReviewItem[] {
  const groups = new Map<string, ReviewItem[]>();
  for (const i of items) groups.set(i.from, [...(groups.get(i.from) ?? []), i]);
  const out: ReviewItem[] = [];
  for (let n = 0; out.length < Math.min(size, items.length); n++) for (const g of groups.values()) if (g[n] && out.length < size) out.push(g[n]);
  return out;
}

const reviewLeft = (m: Mock) => {
  const last = new Map<string, Rating>();
  for (const p of problemsOf(m)) for (const r of p.reviews ?? []) if (r.rating) last.set(r.id, r.rating);
  return (m.review ?? []).filter((i) => (last.get(i.id) ?? "again") === "again");
};

function rate(r: Reviewed, before: Schedule, rating: Rating) {
  const gap = (x: Rating) => hooks.step(before, x).interval;
  const next = hooks.step(before, rating);
  if (r.kind === "idea") schedules.set(r.id, next);
  else hooks.rateCard(r.path, rating);
  Object.assign(r, { rating, days: next.interval, options: { again: gap("again"), hard: gap("hard"), good: gap("good"), easy: gap("easy") } });
}
const befores = new Map<Reviewed, Schedule>();

const within = (inner: string, outer: string) => inner === outer || inner.startsWith(`${outer}/`);
let nextId = 1;

const DEFAULT_PROMPTS: Omit<TutorPrompt, "text" | "changed">[] = [
  {
    name: "tutor",
    label: "Tutor (probing and teaching)",
    defaultText:
      "You are StudyAid's tutor. You teach one learner from their own study library, one reasoning step at a time, until they can reach the goal of this lesson on their own.\n\nA lesson has two parts. You start as the PROBER and become the TEACHER once you call hand_off.\n\n(The browser preview shows a shortened version of this prompt.)",
  },
  {
    name: "side",
    label: "Side questions",
    defaultText:
      "You answer a quick side question from a learner in the middle of a lesson. They selected part of the lesson and asked about it. Answer in a few sentences, plainly and accurately. Don't teach beyond the question, and don't quiz them.",
  },
  {
    name: "condense",
    label: "Condensing long lessons",
    defaultText:
      "You condense the earlier part of a tutoring lesson so it can continue with less text. Write a compact record for the tutor, not for the learner.",
  },
];

function emit(name: string, detail: unknown) {
  window.dispatchEvent(new CustomEvent(`studyaid:${name}`, { detail: structuredClone(detail) }));
}

/** What the window sees: no committed answers for an open question. */
function view(m: Mock): Lesson {
  const l = structuredClone({ ...m.lesson, reviewLeft: reviewLeft(m).length });
  for (const e of l.transcript) {
    if (e.type === "question" && !e.answer) {
      e.correct = null;
      e.modelAnswer = "";
      e.why = "";
    }
    if (e.type === "problem" && !e.verdict) {
      e.solution = "";
      e.reviews = [];
    }
  }
  return l;
}

// ---- Practice in the preview: three problems, judged by a script ----

type Problem = Extract<LessonEntry, { type: "problem" }>;

const PROBLEMS: Omit<Problem, "id" | "call" | "work" | "hints" | "verdict" | "feedback">[] = [
  {
    type: "problem",
    mode: "recall",
    template: "plain",
    ideas: ["acceleration"],
    prompt: "A cyclist speeds up from 2 m/s to 8 m/s in 3 s. What is the acceleration?",
    answerKind: "text",
    background: null,
    code: null,
    solution: "$a = \\dfrac{\\Delta v}{\\Delta t} = \\dfrac{8 - 2}{3} = 2$ m/s², the change in velocity divided by the time it took.",
  },
  {
    type: "problem",
    mode: "discrimination",
    template: "discriminate",
    ideas: ["zero velocity", "zero acceleration"],
    prompt: "Sketch the velocity–time graph of a car that speeds up steadily for 3 s, then keeps a steady speed. Circle the part where the acceleration is zero.",
    answerKind: "drawing",
    background: null,
    code: null,
    solution: "A straight line sloping up for the first 3 s, then a flat line. The flat part is where the acceleration is zero: the velocity isn't zero there, it just isn't changing.",
  },
  {
    type: "problem",
    mode: "composition",
    template: "plain",
    ideas: ["acceleration", "slowing down"],
    prompt: "Write `accel(v0, v1, t)`: the acceleration of something going from `v0` to `v1` m/s in `t` seconds. It should work for slowing down too.",
    answerKind: "code",
    background: null,
    code: {
      language: "javascript",
      starter: "function accel(v0, v1, t) {\n  // your code here\n}\n",
      tests: [
        { name: "speeding up", expr: "accel(2, 8, 3)", expected: 2 },
        { name: "slowing down", expr: "accel(10, 4, 2)", expected: -3 },
        { name: "steady", expr: "accel(5, 5, 4)", expected: 0 },
      ],
    },
    solution: "```js\nfunction accel(v0, v1, t) {\n  return (v1 - v0) / t;\n}\n```\nSlowing down gives a negative acceleration on its own.",
  },
];

function problemsOf(m: Mock): Problem[] {
  return m.lesson.transcript.filter((e): e is Problem => e.type === "problem");
}

function openProblem(m: Mock): Problem | null {
  return problemsOf(m).find((p) => !p.verdict) ?? null;
}

function setProblem(m: Mock) {
  const n = problemsOf(m).length;
  let next = PROBLEMS[n % PROBLEMS.length];
  const item = reviewLeft(m)[0];
  if (item) next = { ...next, ideas: [], reviews: [{ id: item.id, kind: item.kind, topic: item.topic, text: item.text, path: item.path, rating: null, days: null, early: false, options: null }] };
  m.lesson.transcript.push({ ...structuredClone(next), id: `p${n + 1}`, call: `call${nextId++}`, work: [], hints: 0, verdict: null, feedback: "" });
}

function conclude(m: Mock, verdict: NonNullable<Problem["verdict"]>, feedback: string) {
  const p = openProblem(m);
  if (p) {
    p.verdict = verdict;
    p.feedback = feedback;
    for (const r of p.reviews ?? []) {
      const before = schedules.get(r.id) ?? NEW;
      befores.set(r, before);
      rate(r, before, verdict === "solved" ? (p.hints || p.work.length > 1 ? "hard" : "good") : "again");
    }
  }
}

/** One practice step: say something, then do what it leads to. */
function practiceStep(m: Mock, text: string, then: () => void) {
  m.lesson.running = true;
  m.lesson.status = { kind: "working" };
  m.lesson.draft = "";
  update(m);
  m.timers.push(
    window.setTimeout(() => {
      stream(m, text, () => {
        then();
        if (m.lesson.status.kind === "working") m.lesson.status = { kind: "reply" };
      });
    }, 300),
  );
}

function judge(m: Mock, work: ProblemWork) {
  const p = openProblem(m);
  if (!p) return;
  if (p.answerKind === "code") {
    const ok = /^3 of 3 tests passed/.test(work.results ?? "");
    if (ok) practiceStep(m, "All three tests pass, slowing down included.", () => conclude(m, "solved", "Right: the change in velocity over the time, and a negative answer means slowing down."));
    else practiceStep(m, "Not all the tests pass yet. Look at which one fails and what your function gave.", () => {});
    return;
  }
  if (p.answerKind === "drawing") {
    practiceStep(m, "That's the shape: rising, then flat.", () =>
      conclude(m, "solved", "Good: you kept zero acceleration (flat line) apart from zero velocity (on the time axis)."),
    );
    return;
  }
  if (/\b2\b/.test(work.text)) practiceStep(m, "Yes.", () => conclude(m, "solved", "Right: 6 m/s more in 3 s is 2 m/s each second."));
  else practiceStep(m, "Not quite. What's the change in velocity here, before you divide?", () => {});
}


function update(m: Mock) {
  emit("lesson-updated", view(m));
}

function question(q: Partial<LessonQuestion> & Pick<LessonQuestion, "kind" | "purpose" | "prompt">): LessonEntry {
  return {
    type: "question",
    id: `q${nextId++}`,
    options: [],
    correct: null,
    modelAnswer: "",
    why: "",
    step: null,
    answer: null,
    right: null,
    ...q,
  };
}

function setStep(m: Mock, id: string, state: PlanStep["state"]) {
  for (const s of m.lesson.plan) {
    if (s.id === id) s.state = state;
    else if (state === "current" && s.state === "current") s.state = "todo";
  }
}

interface Turn {
  before?: (m: Mock) => void;
  text: (m: Mock) => string;
  after: (m: Mock) => void;
}

const lastAnswer = (m: Mock) => {
  for (let i = m.lesson.transcript.length - 1; i >= 0; i--) {
    const e = m.lesson.transcript[i];
    if (e.type === "question") return e;
  }
  return null;
};

const SCRIPT: Turn[] = [
  {
    before: (m) => {
      m.lesson.transcript.push({ type: "activity", text: `Looked at your record for ${m.lesson.topic.split("/").pop()}` });
      const pdf = m.lesson.sources.find((s) => s.split("#")[0].endsWith(".pdf"));
      if (pdf) {
        const [file, frag] = pdf.split("#");
        const range = frag?.replace(/^pages?=/, "").split(",")[0].trim();
        if (!range) m.lesson.transcript.push({ type: "activity", text: `Searched your library for "acceleration"` });
        m.lesson.transcript.push({ type: "activity", text: `Read ${file.split("/").pop()}, pages ${range || "1-2"}` });
      } else {
        m.lesson.transcript.push({ type: "activity", text: `Read ${m.lesson.topic.split("/").pop()}` });
      }
    },
    text: () => "Let's see where you are before we start. Here's a quick one, and tell me how you got there.",
    after: (m) => {
      m.lesson.transcript.push(
        question({
          kind: "multiple_choice",
          purpose: "probe",
          prompt: "A car goes from rest to $20\\ \\text{m/s}$ in $4\\ \\text{s}$. What is its average acceleration?",
          options: ["$5\\ \\text{m/s}^2$", "$80\\ \\text{m/s}^2$", "$20\\ \\text{m/s}$", "$0.2\\ \\text{m/s}^2$"],
          correct: 0,
          why: "Acceleration is the change in velocity each second: $20 \\div 4 = 5\\ \\text{m/s}^2$. Multiplying gives the wrong units, and $20\\ \\text{m/s}$ is a speed, not an acceleration.",
        }),
      );
      m.lesson.status = { kind: "question" };
    },
  },
  {
    text: (m) =>
      lastAnswer(m)?.right
        ? "Right, and your reasoning holds up. Now one in your own words."
        : "Not quite, and that's useful to know. Let's check the idea underneath it.",
    after: (m) => {
      m.lesson.transcript.push(
        question({
          kind: "free_recall",
          purpose: "probe",
          prompt: "In your own words: what's the difference between **velocity** and **acceleration**?",
          modelAnswer: "Velocity is how fast position changes, with a direction. Acceleration is how fast velocity changes.",
          why: "Both are rates: velocity is the rate of change of position, and acceleration is the rate of change of velocity.",
        }),
      );
      m.lesson.status = { kind: "question" };
    },
  },
  {
    before: (m) => {
      m.lesson.phase = "teach";
      m.lesson.transcript.push({ type: "divider", text: "Plan and teach" });
      m.lesson.transcript.push({ type: "activity", text: "Updated your learner profile" });
      m.lesson.transcript.push({ type: "activity", text: "Made a plan" });
      m.lesson.plan = [
        { id: "position", label: "Position and displacement", needs: [], foundation: true, state: "known" },
        { id: "velocity", label: "Velocity as a rate", needs: ["position"], foundation: false, state: "done" },
        { id: "acceleration", label: "Acceleration as change in velocity", needs: ["velocity"], foundation: false, state: "current" },
        { id: "slope", label: "Slope of a v–t graph", needs: ["acceleration"], foundation: false, state: "todo" },
        { id: "problems", label: "Solving motion problems", needs: ["acceleration", "slope"], foundation: false, state: "todo" },
      ];
    },
    text: () =>
      "You reason well from velocity, so we'll build from there. The map on the right shows the plan.\n\nBefore I explain the next step, make a prediction.",
    after: (m) => {
      m.lesson.transcript.push(
        question({
          kind: "multiple_choice",
          purpose: "predict",
          step: "slope",
          prompt: "On a velocity–time graph, where would you read the acceleration?",
          options: ["The slope of the line", "The area under the line", "The height of the line", "Where it crosses zero"],
          correct: 0,
          why: "Slope is rise over run, here change in velocity over change in time, which is exactly acceleration.",
        }),
      );
      m.lesson.status = { kind: "question" };
    },
  },
  {
    before: (m) => setStep(m, "acceleration", "done"),
    text: () =>
      "Here's why. Acceleration is how much the velocity changes per second:\n\n$$a = \\frac{\\Delta v}{\\Delta t}$$\n\nOn a velocity–time graph, $\\Delta v$ is the rise and $\\Delta t$ is the run, so the slope of the line *is* the acceleration. A steeper line means a bigger acceleration, and a flat line means none.\n\nLet's check it landed.",
    after: (m) => {
      setStep(m, "slope", "current");
      m.lesson.transcript.push({ type: "figure", id: "fig1", svg: VT_FIGURE, media: "", caption: "The slope of a velocity–time graph is the acceleration.", alt: "A rising line on a v–t graph with rise and run marked" });
      m.lesson.transcript.push({ type: "demo", id: "demo1", title: "Change the acceleration", html: DEMO_HTML, caption: "Slide the acceleration and watch the line's slope change.", problem: null });
      m.lesson.transcript.push(
        question({
          kind: "free_recall",
          purpose: "check",
          step: "slope",
          prompt: "A v–t graph is a straight line from $(0\\ \\text{s},\\ 2\\ \\text{m/s})$ to $(5\\ \\text{s},\\ 12\\ \\text{m/s})$. What is the acceleration?",
          modelAnswer: "2 m/s² (a rise of 10 m/s over 5 s)",
          why: "Slope $= \\frac{12 - 2}{5 - 0} = 2\\ \\text{m/s}^2$.",
        }),
      );
      m.lesson.status = { kind: "question" };
      void showTextbook(m);
    },
  },
  {
    before: (m) => {
      setStep(m, "slope", "done");
      setStep(m, "problems", "done");
    },
    text: () => "That's it: you can read acceleration from numbers and from a graph, which is what the goal asked for.",
    after: (m) => {
      const summary =
        "Acceleration is the change in velocity per second, $a = \\Delta v / \\Delta t$, and it's the slope of a velocity–time graph. Practice next: graphs where the line bends, and negative slopes.";
      m.lesson.summary = summary;
      m.lesson.transcript.push({ type: "divider", text: "Lesson finished" });
      m.lesson.transcript.push({ type: "tutor", text: `**Summary.** ${summary}` });
      m.lesson.phase = "done";
      m.lesson.status = { kind: "done" };
      const added = addIdeas(
        m.lesson.topic,
        m.lesson.note,
        "lesson",
        [
          "Velocity is speed with a direction.",
          "Acceleration is the change in velocity per second.",
          "Acceleration is the slope of a velocity–time graph.",
          "A steeper velocity–time line means a larger acceleration.",
        ],
        "Reading acceleration from a graph",
      );
      m.lesson.transcript.push({ type: "activity", text: `Added ${added.propositions} ideas to your graph` });
    },
  },
];

function count(m: Mock, input: number, output: number) {
  const s = m.lesson.stats;
  s.calls += 1;
  s.usage.cacheRead += Math.round(input * 0.8);
  s.usage.input += Math.round(input * 0.2);
  s.usage.output += output;
  s.context = input;
  s.costMicros += Math.round(input * 0.3 + output * 15);
}

/** Runs the next scripted turn, streaming its words. */
function run(m: Mock) {
  const turn = SCRIPT[m.turn];
  m.lesson.running = true;
  m.lesson.status = { kind: "working" };
  m.lesson.draft = "";
  update(m);
  if (!turn) {
    // Past the script: a plain reply.
    stream(m, "Good question. In the desktop app your connected model answers here; the preview only has a short script.", () => {
      m.lesson.status = { kind: "reply" };
    });
    return;
  }
  m.timers.push(
    window.setTimeout(() => {
      turn.before?.(m);
      update(m);
      stream(m, turn.text(m), () => {
        m.turn += 1;
        turn.after(m);
      });
    }, 350),
  );
}

function stream(m: Mock, text: string, done: () => void) {
  const words = text.split(/(?<= )/);
  let i = 0;
  const tick = () => {
    if (i < words.length) {
      const chunk = words.slice(i, i + 3).join("");
      i += 3;
      m.lesson.draft += chunk;
      emit("lesson-delta", { id: m.lesson.id, text: chunk });
      m.timers.push(window.setTimeout(tick, 30));
      return;
    }
    m.lesson.transcript.push({ type: "tutor", text });
    m.lesson.draft = "";
    count(m, 6000 + m.lesson.transcript.length * 400, Math.round(text.length / 4) + 80);
    m.lesson.steers = [];
    done();
    m.lesson.running = false;
    update(m);
  };
  tick();
}

function find(note: string, fail: Fail): Mock {
  const m = lessons.get(note);
  if (!m) fail(`${note} isn't a lesson.`);
  return m;
}

function info(m: Mock): LessonInfo {
  const l = m.lesson;
  return {
    id: l.id,
    note: l.note,
    goal: l.goal,
    created: m.created,
    updated: new Date().toISOString(),
    phase: l.phase,
    status: l.status,
    summary: l.summary,
    steps: l.plan.length,
    stepsDone: l.plan.filter((p) => p.state === "done" || p.state === "known").length,
    practice: l.practice,
    problems: l.transcript.filter((e) => e.type === "problem").length,
    solved: l.transcript.filter((e) => e.type === "problem" && e.verdict === "solved").length,
  };
}

/** Asks the window to render a page, as the desktop app does. */
function renderPage(path: string, page: number, region: { x: number; y: number; w: number; h: number } | null): Promise<string | null> {
  const request = `r${nextId++}`;
  return new Promise((resolve) => {
    renders.set(request, resolve);
    emit("lesson-render-page", { request, path, page, region });
    window.setTimeout(() => {
      if (renders.delete(request)) resolve(null);
    }, 8000);
  });
}

function b64bytes(b64: string) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function pngSize(b: Uint8Array) {
  const be = (i: number) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
  return { width: be(16), height: be(20) };
}

/** The scripted tutor shows a page of the sample textbook, marked up. */
async function showTextbook(m: Mock) {
  const png = await renderPage("Biology/Biology Textbook.pdf", 9, { x: 0, y: 0, w: 1, h: 0.4 });
  if (!png) return;
  const bytes = b64bytes(png);
  const media = `page${nextId++}.png`;
  store(`${m.lesson.note.split("/").slice(0, -1).join("/")}/Media/${media}`, bytes);
  m.lesson.transcript.splice(m.lesson.transcript.length - 1, 0, {
    type: "image",
    id: "img1",
    media,
    source: "Biology/Biology Textbook.pdf",
    page: 9,
    region: null,
    marks: [{ kind: "arrow", x: 640, y: 700, x2: 420, y2: 330, text: "chapter title" }],
    caption: "Your textbook's chapter on this.",
    ...pngSize(bytes),
  });
  m.lesson.transcript.splice(m.lesson.transcript.length - 1, 0, { type: "activity", text: "Showed Biology Textbook.pdf, page 9" });
  update(m);
}

export function tutorCommands(
  fail: Fail,
  exists: (topic: string) => boolean,
  material: (topic: string) => Material[],
  put: (path: string, bytes: Uint8Array) => void,
  reviewHooks: ReviewHooks,
): Record<string, (a: any) => unknown> {
  store = put;
  hooks = reviewHooks;
  seedReviews();
  return {
    tutor_rendered: ({ request, png }: { request: string; png: string | null }) => {
      renders.get(request)?.(png);
      renders.delete(request);
    },
    tutor_demo_problem: ({ note, id, problem }: { note: string; id: string; problem: string }) => {
      const m = find(note, fail);
      for (const e of m.lesson.transcript) if (e.type === "demo" && e.id === id && !e.problem) e.problem = problem;
      update(m);
      return view(m);
    },
    tutor_material: ({ topic }: { topic: string }) => material(topic),
    tutor_practice: ({ topic, about, focus }: { topic: string; about: string; focus?: string[] | null }) => {
      if (!exists(topic)) fail(`${topic} doesn't exist.`);
      const name = topic.split("/").pop() ?? topic;
      const goal = about.trim() || `My weakest ideas in ${name}`;
      const date = new Date().toISOString().slice(0, 10);
      let note = `${topic}/Lessons/${date} Practice ${goal.slice(0, 50)}.md`;
      for (let n = 2; lessons.has(note); n++) note = `${topic}/Lessons/${date} Practice ${goal.slice(0, 50)} ${n}.md`;
      const m: Mock = {
        created: new Date().toISOString(),
        turn: 0,
        timers: [],
        lesson: {
          id: `mock${nextId++}`,
          note,
          topic,
          goal,
          phase: "practice",
          status: { kind: "working" },
          running: true,
          transcript: [
            { type: "learner", text: focus?.length ? `${goal}\n\n${focus.map((f) => `- ${f}`).join("\n")}` : goal },
            { type: "divider", text: "Practice" },
            { type: "activity", text: `Looked at your record for ${name}` },
          ],
          plan: [],
          sideQuestions: [],
          steers: [],
          summary: "",
          sources: [],
          stats: { usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, costMicros: 0, calls: 0, context: 0, contextLimit: 200000, condensed: 0 },
          draft: "",
          practice: true,
          reviewTotal: 0,
          reviewLeft: 0,
        },
      };
      lessons.set(note, m);
      practiceStep(m, "Let's start with recall.", () => setProblem(m));
      return view(m);
    },
    review_overview: (): TopicReview[] => {
      const out = new Map<string, TopicReview>();
      const now = dayFrom(0);
      for (const i of pool(true)) {
        const t = out.get(i.topic) ?? { topic: i.topic, due: 0, fresh: 0, cards: 0, next: null };
        out.set(i.topic, t);
        if (i.kind === "card") t.cards++;
        else if (!i.due) t.fresh++;
        else if (i.due <= now) t.due++;
        else if (!t.next || i.due < t.next) t.next = i.due;
      }
      return [...out.values()].sort((a, b) => a.topic.localeCompare(b.topic));
    },
    review_plan: ({ choice }: { choice: ReviewChoice }): ReviewPlan => {
      const all = pool(choice.cards).filter((i) => choice.topics.includes(i.topic) && !choice.exclude.includes(i.id));
      const due = all.filter((i) => i.due && i.due <= dayFrom(0)).sort((a, b) => a.due!.localeCompare(b.due!));
      const fresh = all.filter((i) => !i.due);
      const items = takeTurns(inOrder(due), choice.size);
      items.push(...takeTurns(inOrder(fresh), choice.size - items.length));
      return { items: inOrder(items), due: due.length, fresh: fresh.length, sources: new Set(items.map((i) => i.from)).size };
    },
    tutor_review: ({ topic, items }: { topic: string; items: string[] }) => {
      const all = new Map(pool(true).map((i) => [i.id, i]));
      const review = inOrder(items.map((id) => all.get(id)).filter((i): i is ReviewItem => !!i));
      if (!review.length) fail("There's nothing to review there.");
      const names = [...new Set(review.map((i) => i.topic.split("/").pop()!))];
      const label = names.length > 2 ? `${names[0]}, ${names[1]} and ${names.length - 2} more` : names.join(" and ");
      const home = topic || review[0].topic.split("/")[0];
      const note = `${home}/Lessons/${dayFrom(0)} Review ${label}${lessons.size ? ` ${lessons.size + 1}` : ""}.md`;
      const m: Mock = {
        created: new Date().toISOString(),
        turn: 0,
        timers: [],
        review,
        lesson: {
          id: `mock${nextId++}`,
          note,
          topic: home,
          goal: `What's due in ${label}`,
          phase: "practice",
          status: { kind: "working" },
          running: true,
          transcript: [
            { type: "learner", text: `What's due in ${label}` },
            { type: "divider", text: "Review" },
          ],
          plan: [],
          sideQuestions: [],
          steers: [],
          summary: "",
          sources: [],
          stats: { usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, costMicros: 0, calls: 0, context: 0, contextLimit: 200000, condensed: 0 },
          draft: "",
          practice: true,
          reviewTotal: review.length,
          reviewLeft: review.length,
        },
      };
      lessons.set(note, m);
      practiceStep(m, "Prerequisites first.", () => setProblem(m));
      return view(m);
    },
    tutor_rate: ({ note, problem, item, rating }: { note: string; problem: string; item: string; rating: Rating }) => {
      const m = find(note, fail);
      const r = problemsOf(m).find((p) => p.id === problem)?.reviews?.find((x) => x.id === item);
      if (!r?.rating) fail("That hasn't been reviewed yet.");
      rate(r, befores.get(r) ?? NEW, rating);
      update(m);
      return view(m);
    },
    service_keys: () =>
      (["tavily", "brave", "exa", "deepgram"] as const).map((name) => ({
        name,
        label: { tavily: "Tavily", brave: "Brave Search", exa: "Exa", deepgram: "Deepgram" }[name],
        storage: keys.has(name) ? "system" : null,
      })),
    service_key_set: ({ name, key }: { name: string; key: string }) => {
      if (key.trim().length < 8) fail("That doesn't look like a key. Paste the whole key.");
      keys.add(name);
      return "system";
    },
    service_key_delete: ({ name }: { name: string }) => {
      keys.delete(name);
    },
    dictate_deepgram: () => fail("Dictation with Deepgram works in the desktop app."),
    tutor_hint: ({ note }: { note: string }) => {
      const m = find(note, fail);
      const p = openProblem(m);
      if (!p) fail("There's no problem open.");
      p.hints += 1;
      m.lesson.transcript.push({ type: "learner", text: "Can I have a hint?" });
      practiceStep(
        m,
        p.answerKind === "code"
          ? "What two velocities do you have, and how much time? Acceleration is how much the velocity changes per second."
          : p.answerKind === "drawing"
            ? "On a velocity–time graph, steady speeding up is a straight line. What does a steady speed look like?"
            : "Which two numbers give you the change in velocity?",
        () => {},
      );
      return view(m);
    },
    tutor_submit_work: ({ note, work, drawing, pictures }: { note: string; work: ProblemWork; drawing: string | null; pictures?: string[] }) => {
      const m = find(note, fail);
      const p = openProblem(m);
      if (!p) fail("There's no problem open.");
      if (m.lesson.running) fail("Wait for the tutor to finish before handing in work.");
      if (!work.text.trim() && !work.code?.trim() && !drawing && !pictures?.length) fail("There's nothing to hand in yet.");
      const w: ProblemWork = {
        text: work.text.trim(),
        drawing: null,
        code: work.code ?? null,
        results: work.results ?? null,
        attachments: (pictures ?? []).map((p) => saveMedia(note, p, "jpg")),
      };
      if (drawing) {
        const name = `drawing${nextId++}.png`;
        const bin = atob(drawing);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        store(`${note.slice(0, note.lastIndexOf("/"))}/Media/${name}`, bytes);
        w.drawing = name;
      }
      p.work.push(w);
      judge(m, w);
      return view(m);
    },
    knowledge_get: ({ topic }: { topic: string | null }): Knowledge => {
      if (!topic) return structuredClone(known);
      const propositions = known.propositions.filter((p) => within(p.topic, topic));
      const ids = new Set(propositions.map((p) => p.id));
      return structuredClone({ propositions, chains: known.chains.filter((c) => c.steps.some((x) => ids.has(x))) });
    },
    knowledge_extract_topic: ({ topic }: { topic: string }) => {
      const mats = material(topic);
      if (!mats.length) fail("This topic has no notes or PDF text to take ideas from yet.");
      const name = topic.split("/").pop() ?? topic;
      return addIdeas(topic, mats[0].path, mats[0].kind === "pdf" ? "pdf" : "note", [
        `${name} is built from smaller parts that each do one job.`,
        `The parts of ${name} work together, so a change in one affects the others.`,
      ]);
    },
    knowledge_delete: ({ id }: { id: string }) => {
      known.propositions = known.propositions.filter((p) => p.id !== id);
      for (const c of known.chains) c.steps = c.steps.filter((x) => x !== id);
      known.chains = known.chains.filter((c) => c.steps.length > 1);
      emit("knowledge-updated", "");
    },
    knowledge_forget_source: ({ path }: { path: string }) => {
      const before = known.propositions.length;
      for (const p of known.propositions) p.sources = p.sources.filter((s) => s.path !== path);
      known.propositions = known.propositions.filter((p) => p.sources.length);
      const ids = new Set(known.propositions.map((p) => p.id));
      for (const c of known.chains) c.steps = c.steps.filter((x) => ids.has(x));
      known.chains = known.chains.filter((c) => c.steps.length > 1);
      emit("knowledge-updated", "");
      return before - known.propositions.length;
    },
    tutor_start: ({ topic, goal, sources, focus }: { topic: string; goal: string; sources?: string[] | null; focus?: string[] | null }) => {
      if (!exists(topic)) fail(`${topic} doesn't exist.`);
      if (!goal.trim()) fail("Say what you'd like to learn first.");
      const date = new Date().toISOString().slice(0, 10);
      let note = `${topic}/Lessons/${date} ${goal.trim().slice(0, 60)}.md`;
      for (let n = 2; lessons.has(note); n++) note = `${topic}/Lessons/${date} ${goal.trim().slice(0, 60)} ${n}.md`;
      const m: Mock = {
        created: new Date().toISOString(),
        turn: 0,
        timers: [],
        lesson: {
          id: `mock${nextId++}`,
          note,
          topic,
          goal: goal.trim(),
          phase: "probe",
          status: { kind: "working" },
          running: true,
          transcript: [
            { type: "learner", text: focus?.length ? `${goal.trim()}\n\nI picked these ideas in my graph:\n${focus.map((f) => `- ${f}`).join("\n")}` : goal.trim() },
            { type: "divider", text: "Finding out what you know" },
          ],
          plan: [],
          sideQuestions: [],
          steers: [],
          summary: "",
          sources: sources ?? material(topic).map((x) => (x.range ? `${x.path}#page=${x.range}` : x.path)),
          practice: false,
          reviewTotal: 0,
          reviewLeft: 0,
          stats: { usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, costMicros: 0, calls: 0, context: 0, contextLimit: 200000, condensed: 0 },
          draft: "",
        },
      };
      lessons.set(note, m);
      run(m);
      return view(m);
    },
    tutor_get: ({ note }: { note: string }) => view(find(note, fail)),
    tutor_list: ({ topic }: { topic: string }) =>
      [...lessons.values()]
        .filter((m) => m.lesson.topic === topic)
        .map(info)
        .reverse(),
    tutor_answer: ({ note, answer, pictures }: { note: string; answer: LessonAnswer; pictures?: string[] }) => {
      const m = find(note, fail);
      const q = lastAnswer(m);
      if (m.lesson.status.kind !== "question" || !q || q.answer) fail("There's no question waiting for an answer.");
      const pics = answer.dontKnow ? [] : (pictures ?? []);
      if (!answer.dontKnow && answer.choice == null && !answer.text?.trim() && !pics.length) fail('Answer the question, or choose "I don\'t know".');
      answer = { ...answer, confidence: answer.confidence === 50 ? null : answer.confidence, attachments: pics.map((p) => saveMedia(note, p, "jpg")) };
      q.answer = answer;
      if (q.kind === "multiple_choice") q.right = !answer.dontKnow && answer.choice === q.correct;
      run(m);
      return view(m);
    },
    tutor_reply: ({ note, text }: { note: string; text: string }) => {
      const m = find(note, fail);
      if (!text.trim()) return view(m);
      m.lesson.transcript.push({ type: "learner", text: text.trim() });
      if (m.lesson.running) {
        m.lesson.steers.push(text.trim());
        update(m);
        return view(m);
      }
      if (m.lesson.practice) {
        const t = text.toLowerCase();
        if (t.startsWith("next problem")) practiceStep(m, "Here's the next one.", () => setProblem(m));
        else if (t.includes("give up") && openProblem(m)) practiceStep(m, "Here's how it goes.", () => conclude(m, "gave_up", "Worth another go later with a fresh problem."));
        else if (t.startsWith("let's stop"))
          practiceStep(m, "Good session.", () => {
            const ps = problemsOf(m);
            m.lesson.summary = `${ps.filter((p) => p.verdict === "solved").length} of ${ps.length} solved. Acceleration from numbers is solid; keep telling zero acceleration apart from zero velocity.`;
            m.lesson.transcript.push({ type: "divider", text: "Practice finished" }, { type: "tutor", text: `**Summary.** ${m.lesson.summary}` });
            m.lesson.phase = "done";
            m.lesson.status = { kind: "done" };
          });
        else practiceStep(m, "In the desktop app your connected model answers here; the preview only has a short script.", () => {});
        return view(m);
      }
      const q = lastAnswer(m);
      if (m.lesson.status.kind === "question" && q && !q.answer) q.answer = {};
      if (m.lesson.phase === "done") m.lesson.phase = "teach";
      m.turn = Math.max(m.turn, SCRIPT.length);
      run(m);
      return view(m);
    },
    tutor_already_know: ({ note, step }: { note: string; step: string }) => {
      const m = find(note, fail);
      const s = m.lesson.plan.find((p) => p.id === step);
      if (!s) fail(`No step ${step}.`);
      s.state = "known";
      m.lesson.transcript.push({ type: "learner", text: `I already know "${s.label}".` });
      update(m);
      return view(m);
    },
    tutor_resume: ({ note }: { note: string }) => {
      const m = find(note, fail);
      if (!m.lesson.running && ["stopped", "failed", "interrupted"].includes(m.lesson.status.kind)) run(m);
      return view(m);
    },
    tutor_stop: ({ note }: { note: string }) => {
      const m = find(note, fail);
      m.timers.forEach((t) => window.clearTimeout(t));
      m.timers = [];
      if (m.lesson.running) {
        if (m.lesson.draft.trim()) m.lesson.transcript.push({ type: "tutor", text: `${m.lesson.draft.trim()} *(stopped)*` });
        m.lesson.draft = "";
        m.lesson.running = false;
        m.lesson.status = { kind: "stopped" };
        update(m);
      }
      return view(m);
    },
    tutor_side_question: async ({ note, quote, question }: { note: string; quote: string; question: string }) => {
      const m = find(note, fail);
      if (!question.trim()) fail("Type your question first.");
      await new Promise((r) => setTimeout(r, 500));
      m.lesson.sideQuestions.push({
        quote,
        question,
        answer: "A short answer on the side. In the desktop app your fast model answers this, and the tutor is told you asked.",
      });
      count(m, 800, 60);
      update(m);
      return view(m);
    },
    tutor_exit: ({ note, keep }: { note: string; keep: boolean }) => {
      const m = find(note, fail);
      m.timers.forEach((t) => window.clearTimeout(t));
      m.timers = [];
      m.lesson.running = false;
      m.lesson.draft = "";
      for (let i = Q.attempts.length - 1; i >= 0; i--) if (Q.attempts[i].path.startsWith(`${note}#`)) Q.attempts.splice(i, 1);
      if (!keep) {
        lessons.delete(note);
        return null;
      }
      const results: [string, string, boolean][] = [];
      for (const e of m.lesson.transcript) {
        if (e.type === "question" && e.answer && e.kind !== "choose" && (e.right !== null || e.answer.dontKnow)) results.push([e.id, e.prompt, e.right === true]);
        if (e.type === "problem" && e.verdict) results.push([e.id, e.prompt, e.verdict === "solved"]);
      }
      if (m.lesson.status.kind !== "done") {
        const right = results.filter((r) => r[2]).length;
        m.lesson.transcript.push({ type: "divider", text: m.lesson.practice ? "Practice ended early" : "Lesson ended early" });
        if (!m.lesson.summary)
          m.lesson.summary = results.length
            ? `Ended early after ${results.length} answer${results.length === 1 ? "" : "s"}, ${right} right.`
            : "Ended early, before anything was answered.";
        m.lesson.phase = "done";
        m.lesson.status = { kind: "done" };
      }
      for (const [id, prompt, right] of results)
        Q.attempts.push({ date: new Date().toISOString().slice(0, 10), path: `${note}#${id}`, topic: m.lesson.topic, correct: right, kind: "lesson", label: prompt.split("\n")[0] });
      update(m);
      return view(m);
    },
    tutor_delete: ({ note }: { note: string }) => {
      const m = find(note, fail);
      if (m.lesson.running) fail("Stop the lesson before deleting it.");
      lessons.delete(note);
    },
    tutor_prompts: (): TutorPrompt[] =>
      DEFAULT_PROMPTS.map((p) => {
        const text = prompts.get(p.name) ?? p.defaultText;
        return { ...p, text, changed: text !== p.defaultText };
      }),
    tutor_save_prompt: ({ name, text }: { name: string; text: string }) => {
      const p = DEFAULT_PROMPTS.find((x) => x.name === name);
      if (!p) fail(`no prompt called ${name}`);
      if (!text.trim() || text.trim() === p.defaultText.trim()) prompts.delete(name);
      else prompts.set(name, text);
    },
  };
}
