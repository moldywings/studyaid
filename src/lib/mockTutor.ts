// A scripted tutor for the browser preview: it streams its words, asks
// questions, makes a plan and finishes, so the lesson screen can be tried
// (and tested) without a model. Nothing here is used by the desktop app.

import type { Lesson, LessonAnswer, LessonEntry, LessonInfo, LessonQuestion, Material, PlanStep, TutorPrompt } from "./types";

type Fail = (msg: string) => never;

interface Mock {
  lesson: Lesson;
  created: string;
  /** Which scripted turn comes next. */
  turn: number;
  timers: number[];
}

const lessons = new Map<string, Mock>();
const prompts = new Map<string, string>();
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
  const l = structuredClone(m.lesson);
  for (const e of l.transcript) {
    if (e.type === "question" && !e.answer) {
      e.correct = null;
      e.modelAnswer = "";
      e.why = "";
    }
  }
  return l;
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
        "Acceleration is the change in velocity per second, $a = \\Delta v / \\Delta t$, and it's the slope of a velocity–time graph. Practise next: graphs where the line bends, and negative slopes.";
      m.lesson.summary = summary;
      m.lesson.transcript.push({ type: "divider", text: "Lesson finished" });
      m.lesson.transcript.push({ type: "tutor", text: `**Summary.** ${summary}` });
      m.lesson.phase = "done";
      m.lesson.status = { kind: "done" };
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
  };
}

export function tutorCommands(fail: Fail, exists: (topic: string) => boolean, material: (topic: string) => Material[]): Record<string, (a: any) => unknown> {
  return {
    tutor_material: ({ topic }: { topic: string }) => material(topic),
    tutor_start: ({ topic, goal, sources }: { topic: string; goal: string; sources?: string[] | null }) => {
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
            { type: "learner", text: goal.trim() },
            { type: "divider", text: "Finding out what you know" },
          ],
          plan: [],
          sideQuestions: [],
          steers: [],
          summary: "",
          sources: sources ?? material(topic).map((x) => (x.range ? `${x.path}#page=${x.range}` : x.path)),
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
    tutor_answer: ({ note, answer }: { note: string; answer: LessonAnswer }) => {
      const m = find(note, fail);
      const q = lastAnswer(m);
      if (m.lesson.status.kind !== "question" || !q || q.answer) fail("There's no question waiting for an answer.");
      if (!answer.dontKnow && answer.choice == null && !answer.text?.trim()) fail('Answer the question, or choose "I don\'t know".');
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
