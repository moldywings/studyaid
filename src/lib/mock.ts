// An in-memory sample vault used when the UI runs in an ordinary browser
// (`npm run dev` without Tauri). It mimics the Rust commands closely enough to
// click through every screen. Nothing here is used by the desktop app.

import type { Card, CardInput, DeckSummary, Hit, Rating, Schedule, Settings, TreeNode } from "./types";
import { DEFAULT_SETTINGS } from "./types";

const files = new Map<string, string | Uint8Array>();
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
    ].join("\n"),
  );
  put("Biology/Cell Biology/Lecture 3 - The Cell Cycle.pdf", samplePdf());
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
  card("Math/Calculus 1", "power-rule", "What is $\\frac{d}{dx} x^n$?", "$n x^{n-1}$");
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
    if (name === "Cards" || name === "Questions") continue;
    const note = files.has(join(d, `${name}.md`)) ? join(d, `${name}.md`) : undefined;
    const cardCount = [...files.keys()].filter((f) => parent(f) === join(d, "Cards")).length;
    topics.push({ name, path: d, kind: "topic", note, cardCount, children: children(d) });
  }
  for (const f of files.keys()) {
    if (parent(f) !== dir) continue;
    if (dir && base(f) === `${base(dir)}.md`) continue;
    out.push({ name: base(f), path: f, kind: kindOf(f), cardCount: 0, children: [] });
  }
  const byName = (a: TreeNode, b: TreeNode) => a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  return [...topics.sort(byName), ...out.sort(byName)];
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
    files.set(path, content);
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
    if (isDir) {
      for (const d of [...dirs]) if (d === path || d.startsWith(`${path}/`)) {
        dirs.delete(d);
        dirs.add(to + d.slice(path.length));
      }
      for (const [f, c] of [...files]) if (f.startsWith(`${path}/`)) {
        files.delete(f);
        let nf = to + f.slice(path.length);
        if (nf === join(to, `${base(path)}.md`)) nf = join(to, `${name}.md`);
        files.set(nf, c);
      }
    } else {
      const c = files.get(path)!;
      files.delete(path);
      files.set(to, c);
    }
    return to;
  },
  trash_entry: ({ path }: { path: string }) => {
    for (const d of [...dirs]) if (d === path || d.startsWith(`${path}/`)) dirs.delete(d);
    for (const f of [...files.keys()]) if (f === path || f.startsWith(`${path}/`)) files.delete(f);
    return `.studyaid/trash/${path}`;
  },
  import_files: () => fail("Importing files needs the desktop app."),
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
      const text = typeof content === "string" ? content.replace(/^---\n[\s\S]*?\n---\n/, "") : "";
      const hay = `${path}\n${text}`.toLowerCase();
      if (!terms.every((t) => hay.includes(t))) continue;
      const isCard = base(parent(path)) === "Cards";
      const at = text.toLowerCase().indexOf(terms[0]);
      hits.push({
        path,
        title: isCard ? text.split("\n")[0] : base(path).replace(/\.md$/, ""),
        kind: isCard ? "card" : path.endsWith(".md") ? "note" : "file",
        snippet: at < 0 ? "" : text.replace(/\n---\n/, "  ·  ").slice(Math.max(0, at - 50), at + 70).replace(/\s+/g, " "),
        score: terms.reduce((n, t) => n + hay.split(t).length - 1, 0),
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
    return parseCard(path);
  },
  log_practice: () => undefined,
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

export async function mockInvoke<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  const fn = commands[cmd];
  if (!fn) throw `unknown command ${cmd}`;
  return structuredClone(fn(args)) as T;
}
