// Projects in the browser preview: the same files as the desktop app, and
// sample projects and grades in place of the AI's. Nothing here is used by
// the desktop app.

import type { MockAttempt } from "./mockQuestions";
import type { CadMeasure, Project, ProjectAsk, ProjectBrief, ProjectGrade, SpecCheck } from "./types";

interface Env {
  files: Map<string, string | Uint8Array>;
  dirs: Set<string>;
  put: (path: string, content: string | Uint8Array) => void;
  mkdirs: (path: string) => void;
  fail: (msg: string) => never;
  today: () => string;
  attempts: MockAttempt[];
  aiReady: () => void;
  aiCharge: (dollars: number) => number;
  remaining: () => number | null;
}

const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function owner(path: string) {
  const m = /^(.*)\/Exams\/Projects\/[^/]+$/.exec(path);
  return m ? m[1] : null;
}

function num(x: number) {
  return String(Math.round(x * 10) / 10);
}

/** A mounting plate with a boss, drawn in three views. */
export function sampleCad(units: "mm" | "in"): ProjectBrief {
  const k = units === "in" ? 1 / 25.4 : 1;
  const u = (x: number) => Math.round(x * k * 1000) / 1000;
  const s = (kind: string, o: Partial<Record<string, number | number[] | string>>) => ({ kind, x: 0, y: 0, w: 0, h: 0, r: 0, x2: 0, y2: 0, points: [], start: 0, end: 0, style: "visible", ...o });
  const d = (kind: string, o: Partial<Record<string, number | string>>) => ({ kind, x1: 0, y1: 0, x2: 0, y2: 0, offset: 0, label: "", ...o });
  const holes = [
    [8, 8],
    [72, 8],
    [8, 32],
    [72, 32],
  ];
  return {
    title: "Motor mounting plate",
    kind: "cad",
    tool: "SolidWorks",
    difficulty: "beginner",
    hours: 2,
    summary:
      "A small DC motor needs a plate to bolt it to a robot chassis. Model the plate from the drawing: a base with four mounting holes, and a round boss in the middle that the motor's shaft passes through.",
    requirements: [
      `Base plate ${num(u(80))} × ${num(u(40))} × ${num(u(6))} ${units}`,
      `Four Ø${num(u(6.5))} ${units} through holes, ${num(u(8))} ${units} in from each edge`,
      `A Ø${num(u(20))} ${units} boss, ${num(u(10))} ${units} tall, centered on the top face`,
      `A Ø${num(u(10))} ${units} hole through the boss and the plate`,
      `${num(u(1))} ${units} fillet where the boss meets the plate`,
      "Fully defined sketches (no blue lines in SolidWorks)",
    ],
    deliverables: ["motor-plate.SLDPRT", "motor-plate.STEP (File › Save As › STEP AP214)", "A screenshot of the part and one of the feature tree"],
    rubric: [
      { criterion: "Dimensional accuracy", points: 40, description: "Overall size and every hole within ±0.1 mm of the drawing." },
      { criterion: "All features present", points: 30, description: "Four mounting holes, the boss, the through hole and the fillet." },
      { criterion: "Design intent", points: 20, description: "Fully defined sketches, holes made with a pattern or the Hole Wizard, sensible feature order." },
      { criterion: "Deliverables", points: 10, description: "Native file, STEP export and screenshots handed in." },
    ],
    starterFiles: [],
    tests: [],
    units,
    specs: [
      { feature: "Base plate", value: `${num(u(80))} × ${num(u(40))} × ${num(u(6))} ${units}`, tolerance: units === "in" ? "±0.004 in" : "±0.1 mm" },
      { feature: "Mounting holes", value: `Ø${num(u(6.5))} ${units} through, 4×, on a ${num(u(64))} × ${num(u(24))} ${units} pattern`, tolerance: units === "in" ? "±0.004 in" : "±0.1 mm" },
      { feature: "Boss", value: `Ø${num(u(20))} × ${num(u(10))} ${units} tall, centered`, tolerance: "" },
      { feature: "Center hole", value: `Ø${num(u(10))} ${units} through`, tolerance: "" },
      { feature: "Fillet at boss", value: `R${num(u(1))} ${units}`, tolerance: "" },
    ],
    envelope: { length: u(80), width: u(40), height: u(16) },
    holes: [
      { diameter: u(6.5), count: 4 },
      { diameter: u(10), count: 1 },
    ],
    drawing: {
      views: [
        {
          name: "Top",
          shapes: [
            s("rect", { w: u(80), h: u(40) }),
            ...holes.map(([x, y]) => s("circle", { x: u(x), y: u(y), r: u(3.25) })),
            s("circle", { x: u(40), y: u(20), r: u(10) }),
            s("circle", { x: u(40), y: u(20), r: u(5) }),
            s("line", { x: u(26), y: u(20), x2: u(54), y2: u(20), style: "center" }),
            s("line", { x: u(40), y: u(6), x2: u(40), y2: u(34), style: "center" }),
          ],
          dims: [
            d("horizontal", { x1: 0, y1: u(40), x2: u(80), y2: u(40), offset: u(16), label: "" }),
            d("horizontal", { x1: u(8), y1: u(40), x2: u(72), y2: u(40), offset: u(8) }),
            d("vertical", { x1: u(80), y1: 0, x2: u(80), y2: u(40), offset: u(16) }),
            d("vertical", { x1: u(80), y1: u(8), x2: u(80), y2: u(32), offset: u(8) }),
            d("diameter", { x1: u(72), y1: u(32), x2: u(3.25), label: `Ø${num(u(6.5))} THRU ×4` }),
            d("diameter", { x1: u(40), y1: u(20), x2: u(10) }),
          ],
        },
        {
          name: "Front",
          shapes: [
            s("polyline", { points: [0, 0, u(80), 0, u(80), u(6), u(50), u(6), u(50), u(16), u(30), u(16), u(30), u(6), 0, u(6), 0, 0].map((x) => x) }),
            s("line", { x: u(35), y: 0, x2: u(35), y2: u(16), style: "hidden" }),
            s("line", { x: u(45), y: 0, x2: u(45), y2: u(16), style: "hidden" }),
            s("line", { x: u(4.75), y: 0, x2: u(4.75), y2: u(6), style: "hidden" }),
            s("line", { x: u(11.25), y: 0, x2: u(11.25), y2: u(6), style: "hidden" }),
            s("line", { x: u(68.75), y: 0, x2: u(68.75), y2: u(6), style: "hidden" }),
            s("line", { x: u(75.25), y: 0, x2: u(75.25), y2: u(6), style: "hidden" }),
            s("line", { x: u(40), y: u(-3), x2: u(40), y2: u(19), style: "center" }),
          ],
          dims: [
            d("vertical", { x1: 0, y1: 0, x2: 0, y2: u(6), offset: u(-10) }),
            d("vertical", { x1: u(30), y1: 0, x2: u(30), y2: u(16), offset: u(-40) }),
            d("horizontal", { x1: u(30), y1: u(16), x2: u(50), y2: u(16), offset: u(8), label: `Ø${num(u(20))}` }),
          ],
        },
        {
          name: "Right",
          shapes: [
            s("polyline", { points: [0, 0, u(40), 0, u(40), u(6), u(30), u(6), u(30), u(16), u(10), u(16), u(10), u(6), 0, u(6), 0, 0] }),
            s("line", { x: u(15), y: 0, x2: u(15), y2: u(16), style: "hidden" }),
            s("line", { x: u(25), y: 0, x2: u(25), y2: u(16), style: "hidden" }),
            s("line", { x: u(20), y: u(-3), x2: u(20), y2: u(19), style: "center" }),
          ],
          dims: [d("vertical", { x1: u(30), y1: u(6), x2: u(30), y2: u(16), offset: u(18) })],
        },
      ],
    },
    hints: ["Sketch the base on the Top plane and extrude it first.", "Use a linear pattern (or the Hole Wizard with four points) for the mounting holes.", "Add the fillet last, after the boss and the through hole."],
  } as ProjectBrief;
}

function sampleCode(ask: ProjectAsk): ProjectBrief {
  const tool = ask.tool || "C++";
  const py = /python/i.test(tool);
  return {
    title: "Inventory tracker",
    kind: "programming",
    tool,
    difficulty: ask.difficulty || "intermediate",
    hours: ask.size === "small" ? 1.5 : ask.size === "large" ? 10 : 3,
    summary:
      "A small shop keeps its stock in a text file. Write a command-line program that loads it, lets the clerk add, sell and restock items, and saves the changes when they quit.",
    requirements: [
      "Defines an `Item` class with a name, a SKU, a price and a quantity, with getters and validation in the constructor",
      "Loads `inventory.csv` at start-up (one item per line: `sku,name,price,quantity`) and skips malformed lines with a warning",
      "Menu: list items, add an item, sell (lowers quantity), restock, search by name, save and quit",
      "Refuses to sell more than is in stock, with a clear message",
      "Saves back to `inventory.csv` on quit, in the same format",
      "Prices are printed with two decimals",
    ],
    deliverables: [py ? "inventory.py and item.py" : "main.cpp, item.h and item.cpp", "Your inventory.csv after a short session"],
    rubric: [
      { criterion: "Correctness", points: 40, description: "Every requirement works, and the test cases give the expected output." },
      { criterion: "Class design", points: 20, description: "Item keeps its data private, validates it, and has the methods the menu needs." },
      { criterion: "File I/O", points: 20, description: "Reads and writes the CSV correctly, handles a missing file and bad lines." },
      { criterion: "Readability", points: 20, description: "Clear names, small functions, consistent formatting, comments where they help." },
    ],
    starterFiles: [
      py
        ? { name: "item.py", content: 'class Item:\n    """One product on the shelf."""\n\n    def __init__(self, sku: str, name: str, price: float, quantity: int):\n        # TODO: check the values, then keep them\n        ...\n\n    def sell(self, n: int) -> None:\n        ...\n\n    def restock(self, n: int) -> None:\n        ...\n' }
        : { name: "item.h", content: '#pragma once\n#include <string>\n\nclass Item {\npublic:\n    Item(std::string sku, std::string name, double price, int quantity);\n    // TODO: getters, sell(int), restock(int)\nprivate:\n    std::string sku_;\n    std::string name_;\n    double price_;\n    int quantity_;\n};\n' },
      { name: "inventory.csv", content: "A100,Pencil,0.50,120\nA101,Eraser,0.75,60\nB200,Notebook,2.99,35\n" },
    ],
    tests: [
      { name: "List after loading", input: "1\n7\n", expected: "A100  Pencil    $0.50  120\nA101  Eraser    $0.75   60\nB200  Notebook  $2.99   35" },
      { name: "Selling too many", input: "3\nB200\n50\n7\n", expected: "Only 35 Notebook in stock." },
      { name: "Restock then list", input: "4\nA101\n40\n1\n7\n", expected: "A101  Eraser    $0.75  100 (in the list)" },
    ],
    units: "mm",
    specs: [],
    envelope: null,
    holes: [],
    drawing: null,
    hints: ["Read the file with std::getline, then split each line on commas with a std::stringstream.", "Keep the items in a std::vector<Item> and search it with a loop or std::find_if."],
  };
}

function readProject(env: Env, path: string): Project {
  const name = base(path);
  const note = `${path}/${name}.md`;
  const text = (env.files.get(note) as string | undefined) ?? "";
  const prop = (k: string) => new RegExp(`\\n${k}: (.*)`).exec(text)?.[1]?.trim().replace(/^'|'$/g, "") ?? null;
  const brief = JSON.parse((env.files.get(`${path}/.brief.json`) as string | undefined) ?? "{}") as ProjectBrief;
  const inside = (dir: string) => [...env.files.keys()].filter((f) => f.startsWith(`${path}/${dir}/`)).sort();
  const grades = [...text.matchAll(/^ {2}- (\d{4}-\d{2}-\d{2} .+)$/gm)].map((m) => m[1].replace(/^'|'$/g, ""));
  return {
    path,
    name,
    topic: owner(path) ?? "",
    note,
    created: prop("created"),
    brief,
    drawing: env.files.has(`${path}/${name} drawing.svg`) ? `${path}/${name} drawing.svg` : null,
    starter: inside("Starter"),
    submitted: inside("Submission"),
    grades,
    graded: prop("graded"),
    score: prop("score"),
    best: prop("best"),
  };
}

function briefNote(name: string, topic: string, b: ProjectBrief, created: string) {
  const list = (t: string, xs: string[], task = false) => (xs.length ? `## ${t}\n\n${xs.map((x) => `${task ? "- [ ] " : "- "}${x}`).join("\n")}\n\n` : "");
  let body = `# ${name}\n\n> [!info] ${b.kind === "cad" ? "CAD" : b.kind === "programming" ? "Programming" : "Project"} · ${b.tool} · about ${b.hours} hours · ${b.difficulty}\n> A project for [[${base(topic)}]]. Do it in your own tools, put your files in the Submission folder (or upload them in StudyAid), and have it graded against the rubric below.\n\n${b.summary}\n\n`;
  body += list("Requirements", b.requirements, true);
  if (b.kind === "cad" && b.specs.length) {
    body += `## Specifications\n\nUnits: ${b.units === "in" ? "inches" : "millimeters"}\n\n| Feature | Value | Tolerance |\n|---|---|---|\n${b.specs.map((s) => `| ${s.feature} | ${s.value} | ${s.tolerance} |`).join("\n")}\n\n`;
    if (b.envelope) body += `Overall size: ${b.envelope.length} × ${b.envelope.width} × ${b.envelope.height} ${b.units}\n\n`;
  }
  if (b.drawing?.views.length) body += `## Drawing\n\n![[${name} drawing.svg]]\n\n`;
  body += list("Deliverables", b.deliverables);
  if (b.tests.length)
    body += `## Test cases\n\nRun your program with each input and compare what it prints.\n\n${b.tests.map((t, i) => `### ${i + 1}. ${t.name}\n\n${t.input ? `Input:\n\n\`\`\`\n${t.input}\n\`\`\`\n\n` : ""}Expected output:\n\n\`\`\`\n${t.expected}\n\`\`\`\n`).join("\n")}\n`;
  if (b.starterFiles.length) body += `## Starter files\n\nThese are in the Starter folder. Copy them to start from.\n\n${b.starterFiles.map((f) => `- [[Starter/${f.name}]]`).join("\n")}\n\n`;
  const total = b.rubric.reduce((s, r) => s + r.points, 0);
  body += `## Rubric\n\n| Criterion | Points | What earns them |\n|---|---|---|\n${b.rubric.map((r) => `| ${r.criterion} | ${r.points} | ${r.description} |`).join("\n")}\n| **Total** | **${total}** | |\n\n`;
  if (b.hints.length) body += `> [!tip]- Hints\n${b.hints.map((h) => `> - ${h}`).join("\n")}\n\n`;
  return `---\ntype: project\nkind: ${b.kind}\ntool: ${b.tool}\ndifficulty: ${b.difficulty}\nhours: ${b.hours}\ncreated: ${created}\n---\n${body}`;
}

export function projectCommands(env: Env): Record<string, (a: any) => unknown> {
  const list = (topic: string) =>
    [...env.dirs]
      .filter((d) => owner(d) !== null && (!topic || d.startsWith(`${topic}/`)))
      .map((d) => readProject(env, d))
      .sort((a, b) => (b.created ?? "").localeCompare(a.created ?? "") || a.name.localeCompare(b.name));
  return {
    create_project: ({ topic, name, brief }: { topic: string; name: string; brief: ProjectBrief }) => {
      const n = name.trim();
      if (!n || /[\\/:*?"<>|#^[\]]/.test(n)) env.fail(`invalid name: ${name}`);
      if (!env.dirs.has(topic)) env.fail(`${topic} was not found`);
      const path = `${topic}/Exams/Projects/${n}`;
      if (env.dirs.has(path)) env.fail(`${path} already exists`);
      env.mkdirs(`${path}/Submission`);
      for (const f of brief.starterFiles) env.put(`${path}/Starter/${f.name}`, f.content);
      env.put(`${path}/.brief.json`, JSON.stringify(brief));
      env.put(`${path}/${n}.md`, briefNote(n, topic, brief, env.today()));
      return readProject(env, path);
    },
    list_projects: ({ topic }: { topic: string }) => list(topic),
    read_project: ({ path }: { path: string }) => {
      if (!env.dirs.has(path) || owner(path) === null) env.fail(`${path} was not found`);
      return readProject(env, path);
    },
    save_project_grade: ({ path, grade }: { path: string; grade: ProjectGrade }) => {
      const p = readProject(env, path);
      const earned = grade.criteria.reduce((s, c) => s + c.earned, 0);
      const possible = grade.criteria.reduce((s, c) => s + c.possible, 0);
      const score = `${num(earned)} / ${num(possible)}`;
      const grades = [...p.grades, `${env.today()} ${score}`];
      const pct = (g: string) => {
        const m = /([\d.]+) \/ ([\d.]+)$/.exec(g);
        return m ? Number(m[1]) / Number(m[2]) : 0;
      };
      const best = grades.reduce((a, b) => (pct(b) > pct(a) ? b : a)).split(" ").slice(1).join(" ");
      let text = (env.files.get(p.note) as string) ?? "";
      text = text.replace(/\ngraded: .*|\nscore: .*|\nbest: .*|\ngrades:\n(?: {2}- .*\n?)*/g, "\n").replace(/\n+---\n/, `\ngraded: ${env.today()}\nscore: ${score}\nbest: ${best}\ngrades:\n${grades.map((g) => `  - ${g}`).join("\n")}\n---\n`);
      const at = text.indexOf("\n## Grades");
      if (at >= 0) text = text.slice(0, at);
      text = `${text.trimEnd()}\n\n## Grades\n\n${grades.map((g, i) => `${i + 1}. ${g.replace(" ", ": ")}`).join("\n")}\n\n## Results (${env.today()})\n\n**${score}**. ${grade.summary}\n\n| Criterion | Score | Feedback |\n|---|---|---|\n${grade.criteria.map((c) => `| ${c.criterion} | ${num(c.earned)} / ${num(c.possible)} | ${c.feedback} |`).join("\n")}\n`;
      env.files.set(p.note, text);
      for (let i = env.attempts.length - 1; i >= 0; i--) if (env.attempts[i].path.startsWith(`${path}#`)) env.attempts.splice(i, 1);
      grade.criteria.forEach((c, i) =>
        env.attempts.push({ date: env.today(), path: `${path}#${i + 1}`, topic: p.topic, correct: c.possible > 0 && c.earned / c.possible >= 0.7, kind: "project", label: `${p.name}: ${c.criterion}`, why: c.feedback }),
      );
      return readProject(env, path);
    },
    measure_cad: ({ project, path }: { project: string; path: string }) => {
      const p = readProject(env, project);
      if (!env.files.has(path)) env.fail(`${path} was not found`);
      // The preview can't read the file: it pretends the part is a little short.
      const e = p.brief.envelope ?? { length: 80, width: 40, height: 16 };
      const size = [e.length - 0.4, e.width, e.height].sort((a, b) => b - a) as [number, number, number];
      const step = /\.(step|stp)$/i.test(path);
      const measure: CadMeasure = {
        format: step ? "step" : "stl",
        units: step ? p.brief.units : "",
        size,
        volume: step ? null : 17_600,
        area: step ? null : 9_210,
        triangles: step ? null : 1_284,
        faces: step ? 24 : null,
        diameters: step ? p.brief.holes.map((h) => ({ diameter: h.diameter, faces: h.count * 2 })) : [],
        solids: step ? 1 : null,
      };
      const u = p.brief.units;
      const want = [e.length, e.width, e.height].sort((a, b) => b - a);
      const checks: SpecCheck[] = [
        { feature: "Overall size", expected: `${want.join(" × ")} ${u}`, found: `${size.map(num).join(" × ")} ${u}`, ok: false, source: `measured from ${base(path)}`, note: "" },
        ...(step
          ? p.brief.holes.map((h) => ({ feature: `Ø${h.diameter} hole${h.count > 1 ? ` ×${h.count}` : ""}`, expected: `Ø${h.diameter} ${u}`, found: `Ø${h.diameter} ${u} (${h.count * 2} cylindrical faces)`, ok: true, source: `measured from ${base(path)}`, note: "the diameter is there; count the holes in the screenshots" }))
          : []),
      ];
      return { measure, checks };
    },
    ai_estimate_project: () => {
      env.aiReady();
      return { maxCostUsd: 0.12, remainingUsd: env.remaining() };
    },
    ai_write_project: async ({ ask }: { ask: ProjectAsk }) => {
      env.aiReady();
      await wait(700);
      const cad = ask.kind === "cad" || (ask.kind === "auto" && /cad|solidworks|fusion|\bnx\b|design/i.test(`${ask.topic} ${ask.request} ${ask.tool}`));
      const brief = cad ? { ...sampleCad(ask.units), tool: ask.tool || "SolidWorks" } : sampleCode(ask);
      if (ask.extras.length) {
        if (!ask.extras.includes("starter")) brief.starterFiles = [];
        if (!ask.extras.includes("tests")) brief.tests = [];
        if (!ask.extras.includes("drawing")) brief.drawing = null;
        if (!ask.extras.includes("specs")) brief.specs = [];
      }
      return { brief, costUsd: env.aiCharge(0.06) };
    },
    ai_estimate_project_grade: () => {
      env.aiReady();
      return { maxCostUsd: 0.09, remainingUsd: env.remaining() };
    },
    // The preview can't read your work: it gives a believable grade.
    ai_grade_project: async ({ brief, measured, unread }: { brief: ProjectBrief; measured: SpecCheck[]; unread: string[] }) => {
      env.aiReady();
      await wait(900);
      const cad = brief.kind === "cad";
      const marks = [0.85, 0.7, 0.55, 1];
      const grade: ProjectGrade = {
        criteria: brief.rubric.map((r, i) => ({
          criterion: r.criterion,
          possible: r.points,
          earned: Math.round(r.points * marks[i % marks.length] * 10) / 10,
          feedback:
            i === 0
              ? cad
                ? "The base plate measures 79.6 mm long in your STEP file, 0.4 mm short of the drawing, so it's outside the ±0.1 mm tolerance. The other sizes are right."
                : "Tests 1 and 3 would pass. Test 2 prints \"Not enough stock\" instead of \"Only 35 Notebook in stock.\", so the message doesn't say how many are left."
              : i === 1
                ? cad
                  ? "All four mounting holes and the boss are there. The fillet where the boss meets the plate is missing in the screenshot."
                  : "Item keeps its data private and validates the price, but quantity can be set negative through restock(-5)."
                : i === 2
                  ? cad
                    ? "The feature tree shows the holes as four separate cuts; a pattern or the Hole Wizard would keep them in step if the plate changes."
                    : "Loading skips bad lines, but a missing inventory.csv crashes the program instead of starting with an empty list."
                  : "Preview: in the desktop app your AI reads your files and explains each mark.",
        })),
        specChecks: [
          ...measured,
          ...(cad ? [{ feature: "Fillet at boss", expected: "R1 mm", found: "not visible in the screenshot", ok: false, source: "screenshot", note: "" }] : []),
        ],
        summary: cad ? "A clean model that's nearly there: fix the plate length and add the fillet." : "A working program with a sensible class. Tighten the error messages and the missing-file case.",
        strengths: cad ? ["Sketches are fully defined", "STEP export and screenshots made checking easy"] : ["Clear menu loop", "Good use of a class for items"],
        improvements: cad
          ? ["Make the base 80 mm long", "Add the R1 fillet at the boss", "Pattern the mounting holes", ...(unread.length ? [] : [])]
          : ["Match the out-of-stock message to the spec", "Start with an empty list when inventory.csv is missing", "Reject negative restock amounts"],
        files: [],
      };
      return { grade, costUsd: env.aiCharge(0.05) };
    },
  };
}
