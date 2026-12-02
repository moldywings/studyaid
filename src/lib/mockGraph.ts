// The topic graph and prerequisites for the in-memory browser preview. It
// follows crates/studyaid-core/src/{links,graph}.rs closely enough to try
// the screens; the desktop app uses the Rust code.

import type { ChainStep, ConceptMap, EdgeKind, Graph, GraphEdge, GraphNode, LinkRef, TopicLinks } from "./types";
import type { MockFs } from "./mockQuestions";

export interface GraphFs extends MockFs {
  topics(): string[];
}

const within = (inner: string, outer: string) => inner === outer || inner.startsWith(`${outer}/`);
const baseOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const noteOf = (t: string) => `${t}/${baseOf(t)}.md`;
const strip = (s: string) => s.trim().replace(/^\[\[/, "").replace(/\]\]$/, "").trim();
const dismissed: [string, string][] = [];

function ancestors(t: string): string[] {
  const out = [];
  for (let p = parentOf(t); p; p = parentOf(p)) out.push(p);
  return out;
}

function splitFm(text: string): { yaml: string[]; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  return m ? { yaml: m[1].split("\n"), body: text.slice(m[0].length) } : { yaml: [], body: text };
}

function readList(text: string, key: string): string[] {
  const { yaml } = splitFm(text);
  const i = yaml.findIndex((l) => l.startsWith(`${key}:`));
  if (i < 0) return [];
  const inline = yaml[i].slice(key.length + 1).trim();
  const unq = (s: string) => s.trim().replace(/^["']|["']$/g, "");
  if (inline.startsWith("[")) return inline.slice(1, -1).split(",").map(unq).filter(Boolean);
  if (inline) return [unq(inline)];
  const out = [];
  for (const l of yaml.slice(i + 1)) {
    const m = /^\s*-\s+(.*)$/.exec(l);
    if (!m) break;
    out.push(unq(m[1]));
  }
  return out;
}

function writeList(text: string, key: string, items: string[]): string {
  const { yaml, body } = splitFm(text);
  const out: string[] = [];
  for (let i = 0; i < yaml.length; i++) {
    if (yaml[i].startsWith(`${key}:`)) {
      while (i + 1 < yaml.length && /^\s*-\s/.test(yaml[i + 1])) i++;
      continue;
    }
    out.push(yaml[i]);
  }
  if (items.length) out.push(`${key}:`, ...items.map((x) => `- '${x}'`));
  const props = out.filter((l) => l.trim());
  return props.length ? `---\n${props.join("\n")}\n---\n${body}` : body;
}

function resolve(fs: GraphFs, link: string, from: string): string | null {
  const target = strip(link).split("|")[0].split("#")[0].trim().replace(/\.md$/, "");
  const topics = fs.topics();
  if (topics.includes(target)) return target;
  const dir = parentOf(target);
  if (dir && baseOf(dir) === baseOf(target) && topics.includes(dir)) return dir;
  const hits = topics.filter((t) => baseOf(t).toLowerCase() === baseOf(target).toLowerCase());
  hits.sort((a, b) => Number(b.startsWith(parentOf(from))) - Number(a.startsWith(parentOf(from))) || a.length - b.length);
  return hits[0] ?? null;
}

function linkText(fs: GraphFs, t: string) {
  const same = fs.topics().filter((x) => baseOf(x).toLowerCase() === baseOf(t).toLowerCase());
  return same.length === 1 ? baseOf(t) : `${t}/${baseOf(t)}|${baseOf(t)}`;
}

function list(fs: GraphFs, topic: string, key: string): LinkRef[] {
  const text = fs.files.get(noteOf(topic));
  if (typeof text !== "string") return [];
  return readList(text, key).map((raw) => {
    const text = strip(raw);
    return { text, topic: resolve(fs, text, topic) };
  });
}

function own(fs: GraphFs): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const t of fs.topics()) {
    const ps = list(fs, t, "prerequisites")
      .map((l) => l.topic)
      .filter((p): p is string => !!p && p !== t);
    if (ps.length) m.set(t, ps);
  }
  return m;
}

function effective(map: Map<string, string[]>, t: string, withInside: boolean): string[] {
  const out: string[] = [];
  const add = (p: string) => !within(p, t) && !within(t, p) && !out.includes(p) && out.push(p);
  for (const x of [t, ...ancestors(t)]) (map.get(x) ?? []).forEach(add);
  if (withInside) for (const [x, ps] of map) if (x.startsWith(`${t}/`)) ps.forEach(add);
  return out;
}

function loops(map: Map<string, string[]>, topics: string[]): Set<string> {
  const out = new Set<string>();
  for (const t of topics) {
    const seen = new Set<string>();
    const stack = effective(map, t, false);
    while (stack.length) {
      const p = stack.pop()!;
      if (within(p, t) || within(t, p)) {
        out.add(t);
        break;
      }
      if (!seen.has(p)) {
        seen.add(p);
        stack.push(...effective(map, p, false));
      }
    }
  }
  return out;
}

export function topicLinks(fs: GraphFs, topic: string): TopicLinks {
  if (!fs.topics().includes(topic)) fs.fail(`${topic} was not found`);
  const map = own(fs);
  const prerequisites = list(fs, topic, "prerequisites");
  const mine = prerequisites.map((l) => l.topic);
  const inherited: { topic: string; from: string }[] = [];
  for (const a of ancestors(topic))
    for (const p of map.get(a) ?? [])
      if (!mine.includes(p) && !within(p, topic) && !within(topic, p) && !inherited.some((i) => i.topic === p)) inherited.push({ topic: p, from: a });
  const neededBy = [...map].filter(([t, ps]) => !within(t, topic) && ps.some((p) => within(topic, p))).map(([t]) => t).sort();
  const related = list(fs, topic, "related");
  for (const t of fs.topics())
    if (t !== topic && !related.some((l) => l.topic === t) && list(fs, t, "related").some((l) => l.topic === topic))
      related.push({ text: linkText(fs, t), topic: t });
  return { topic, prerequisites, inherited, related, neededBy };
}

export function chain(fs: GraphFs, topic: string, whole: boolean): ChainStep[] {
  const map = own(fs);
  const steps: ChainStep[] = [];
  const queue: [string, number][] = [[topic, 0]];
  const seen = new Set([topic]);
  while (queue.length) {
    const [t, depth] = queue.shift()!;
    if (depth >= 1 && !whole) continue;
    for (const p of effective(map, t, true)) {
      if (within(p, topic) || within(topic, p)) continue;
      const s = steps.find((x) => x.topic === p);
      if (s) {
        if (!s.neededBy.includes(t)) s.neededBy.push(t);
      } else steps.push({ topic: p, depth: depth + 1, neededBy: [t] });
      if (!seen.has(p)) {
        seen.add(p);
        queue.push([p, depth + 1]);
      }
    }
  }
  return steps;
}

export function setPrerequisites(fs: GraphFs, topic: string, items: string[]): TopicLinks {
  const topics = fs.topics();
  if (!topics.includes(topic)) fs.fail(`${topic} was not found`);
  const entries: string[] = [];
  const resolved: string[] = [];
  for (const item of items.map((x) => x.trim()).filter(Boolean)) {
    const p = topics.includes(item) ? item : resolve(fs, item, topic);
    if (p) {
      if (within(topic, p)) fs.fail(`${baseOf(topic)} can't need ${baseOf(p)}, because it's inside it.`);
      if (within(p, topic)) fs.fail(`${baseOf(topic)} can't need ${baseOf(p)}, because ${baseOf(p)} is part of it.`);
      if (resolved.includes(p)) continue;
      resolved.push(p);
    }
    entries.push(`[[${topics.includes(item) ? linkText(fs, item) : strip(item)}]]`);
  }
  const map = own(fs);
  const before = loops(map, topics);
  const kept: string[] = [];
  for (const p of resolved) {
    kept.push(p);
    map.set(topic, [...kept]);
    if ([...loops(map, topics)].some((t) => !before.has(t)))
      fs.fail(`${baseOf(topic)} can't need ${baseOf(p)}: ${baseOf(p)} already needs ${baseOf(topic)}, so they would go round in a loop.`);
  }
  writeTopicList(fs, topic, "prerequisites", entries);
  return topicLinks(fs, topic);
}

function writeTopicList(fs: GraphFs, topic: string, key: string, entries: string[]) {
  const path = noteOf(topic);
  const cur = fs.files.get(path);
  if (typeof cur !== "string" && !entries.length) return;
  fs.put(path, writeList(typeof cur === "string" ? cur : `# ${baseOf(topic)}\n`, key, entries));
}

export function addRelated(fs: GraphFs, topic: string, other: string): TopicLinks {
  const cur = list(fs, topic, "related");
  if (!cur.some((l) => l.topic === other)) writeTopicList(fs, topic, "related", [...cur.map((l) => `[[${l.text}]]`), `[[${linkText(fs, other)}]]`]);
  return topicLinks(fs, topic);
}

export function removeRelated(fs: GraphFs, topic: string, other: string) {
  for (const [a, b] of [
    [topic, other],
    [other, topic],
  ]) {
    if (!fs.topics().includes(a)) continue;
    const cur = list(fs, a, "related");
    if (cur.some((l) => l.topic === b))
      writeTopicList(
        fs,
        a,
        "related",
        cur.filter((l) => l.topic !== b).map((l) => `[[${l.text}]]`),
      );
  }
}

const pair = (a: string, b: string) => (a <= b ? `${a}\n${b}` : `${b}\n${a}`);

let savedLayout: unknown = null;
export const layout = () => (savedLayout === null ? null : JSON.parse(JSON.stringify(savedLayout)));
export function saveLayout(l: unknown) {
  savedLayout = JSON.parse(JSON.stringify(l));
}

export function dismiss(a: string, b: string) {
  dismissed.push(a <= b ? [a, b] : [b, a]);
}

const STOP = new Set(
  "the and for are but not you all any can has have its may see use that with this from they will would there their what about which when make like into your some could them than then also each where more other such very been were does here many much same both should used using between through while being those under within without thus however example note notes page question questions answer card topic source created interval ease reps lapses type flashcard lecture chapter explanation choices variables conditions kind correct".split(
    " ",
  ),
);
const words = (t: string) =>
  t
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !STOP.has(w));

export function graph(fs: GraphFs, withNotes: boolean, pdfText: Map<string, string[]>): Graph {
  const topics = fs.topics();
  const topicOf = (f: string) => {
    for (let d = parentOf(f); d; d = parentOf(d)) if (topics.includes(d)) return d;
    return null;
  };
  const nodes: GraphNode[] = topics.map((t) => ({ id: t, name: baseOf(t), kind: "topic", subject: t.split("/")[0], parent: parentOf(t) || null, size: 0 }));
  const texts = new Map<string, string>();
  const links: [string, string][] = [];
  const related: [string, string][] = [];
  const fileDots = new Set<string>();
  for (const [f, content] of fs.files) {
    if (f.startsWith(".")) continue;
    const t = topicOf(f);
    const rest = t ? f.slice(t.length + 1) : f;
    const first = rest.split("/")[0];
    const isTopicNote = !!t && rest === `${baseOf(t)}.md`;
    if (t && !isTopicNote && first !== "Attachments") nodes.find((n) => n.id === t)!.size++;
    const loose = !rest.includes("/") || !["Cards", "Questions", "Exams", "Attachments"].includes(first);
    if (withNotes && loose && !isTopicNote && /\.(md|pdf)$/i.test(f)) {
      fileDots.add(f);
      nodes.push({ id: f, name: f.endsWith(".md") ? baseOf(f).slice(0, -3) : baseOf(f), kind: f.endsWith(".md") ? "note" : "file", subject: f.split("/")[0], parent: t, size: 1 });
    }
    if (typeof content === "string" && f.endsWith(".md")) {
      const { yaml, body } = splitFm(content);
      const relatedKeys = isTopicNote ? ["prerequisites:", "related:"] : [];
      let skipping = false;
      for (const l of yaml) {
        if (/^[\w-]+:/.test(l)) skipping = relatedKeys.some((k) => l.startsWith(k));
        if (!skipping) for (const m of l.matchAll(/\[\[([^\]\n]+)\]\]/g)) links.push([f, m[1]]);
      }
      for (const m of body.replace(/```[\s\S]*?```/g, "").matchAll(/\[\[([^\]\n]+)\]\]/g)) links.push([f, m[1]]);
      if (isTopicNote) for (const l of readList(content, "related")) {
        const o = resolve(fs, l, t);
        if (o) related.push([t, o]);
      }
      if (t) texts.set(t, `${texts.get(t) ?? ""}\n${body}`);
    } else if (t && f.endsWith(".pdf") && pdfText.has(f)) texts.set(t, `${texts.get(t) ?? ""}\n${pdfText.get(f)!.join("\n")}`);
  }
  const dotFor = (f: string) => (fileDots.has(f) ? f : topicOf(f));
  const edges = new Map<string, GraphEdge>();
  const add = (a: string, b: string, kind: EdgeKind) => {
    if (a === b) return;
    const [s, t] = kind === "prerequisite" || a < b ? [a, b] : [b, a];
    const key = `${s}\n${t}\n${kind}`;
    const e = edges.get(key);
    if (e) e.weight++;
    else edges.set(key, { source: s, target: t, kind, weight: 1 });
  };
  for (const n of nodes) if (n.parent) add(n.parent, n.id, "parent");
  for (const [from, raw] of links) {
    const target = raw.split("|")[0].split("#")[0].trim();
    if (!target) continue;
    const want = (/\.\w+$/.test(target) ? target : `${target}.md`).toLowerCase();
    const file = [...fs.files.keys()].find((f) => f.toLowerCase() === want || f.toLowerCase().endsWith(`/${want}`));
    const to = file ? dotFor(file) : resolve(fs, target, from);
    const src = dotFor(from);
    if (!src || !to) continue;
    if ((parentOf(to) === src || parentOf(src) === to) && topics.includes(src) && topics.includes(to)) continue;
    add(src, to, "link");
  }
  for (const [a, b] of related) add(a, b, "related");
  for (const [t, ps] of own(fs)) for (const p of ps) add(p, t, "prerequisite");

  // Suggestions: alike words, not linked yet.
  const connected = new Set([...edges.values()].map((e) => pair(topicOf(e.source + "/x") ?? e.source, topicOf(e.target + "/x") ?? e.target)));
  const vecs = new Map<string, Map<string, number>>();
  const df = new Map<string, number>();
  for (const t of topics) {
    const ws = words(texts.get(t) ?? "");
    if (ws.length < 15) continue;
    const c = new Map<string, number>();
    for (const w of [...ws, ...words(baseOf(t)), ...words(baseOf(t)), ...words(baseOf(t))]) c.set(w, (c.get(w) ?? 0) + 1);
    vecs.set(t, c);
    for (const w of c.keys()) df.set(w, (df.get(w) ?? 0) + 1);
  }
  const n = vecs.size;
  for (const [, c] of vecs) {
    let norm = 0;
    for (const [w, tf] of c) {
      const x = df.get(w)! > 1 ? (1 + Math.log(tf)) * Math.log((n + 1) / df.get(w)!) : 0;
      c.set(w, x);
      norm += x * x;
    }
    for (const [w, x] of c) c.set(w, x / Math.sqrt(norm || 1));
  }
  const found: GraphEdge[] = [];
  const ts = [...vecs.keys()];
  for (let i = 0; i < ts.length; i++)
    for (let j = i + 1; j < ts.length; j++) {
      const [a, b] = [ts[i], ts[j]];
      if (within(a, b) || within(b, a) || connected.has(pair(a, b)) || dismissed.some(([x, y]) => pair(x, y) === pair(a, b))) continue;
      let score = 0;
      const shared: [number, string][] = [];
      for (const [w, x] of vecs.get(a)!) {
        const y = vecs.get(b)!.get(w);
        if (y && x > 0) {
          score += x * y;
          shared.push([Math.min(x, y), w]);
        }
      }
      if (score < 0.1 || shared.length < 2) continue;
      shared.sort((p, q) => q[0] - p[0]);
      found.push({ source: a, target: b, kind: "suggested", weight: 1, score: Math.round(score * 100) / 100, shared: shared.slice(0, 4).map((s) => s[1]) });
    }
  found.sort((p, q) => q.score! - p.score!);
  return { nodes, edges: [...edges.values(), ...found.slice(0, 80)] };
}

// ---- Key ideas -----------------------------------------------------------------

export function ideasNote(topic: string, map: ConceptMap): string {
  let out = `---\ntype: key-ideas\n---\n# Key ideas in ${baseOf(topic)}\n\n`;
  for (const i of map.ideas) out += i.summary ? `- **${i.name}**: ${i.summary}\n` : `- **${i.name}**\n`;
  if (map.links.length) {
    out += "\n## How they connect\n\n";
    for (const l of map.links) out += `- **${l.from}** → **${l.to}**${l.label ? `: ${l.label}` : ""}\n`;
  }
  return out;
}

export function readIdeas(text: string): ConceptMap {
  const map: ConceptMap = { ideas: [], links: [] };
  let connecting = false;
  for (const line of splitFm(text).body.split("\n")) {
    const t = line.trim();
    if (t.startsWith("## ")) {
      connecting = /^## how they connect$/i.test(t);
      continue;
    }
    const link = /^[-*] \*\*(.+?)\*\*\s*(?:→|->)\s*\*\*(.+?)\*\*:?\s*(.*)$/.exec(t);
    const idea = /^[-*] \*\*(.+?)\*\*:?\s*(.*)$/.exec(t);
    if (connecting && link) map.links.push({ from: link[1], to: link[2], label: link[3] });
    else if (!connecting && idea) map.ideas.push({ name: idea[1], summary: idea[2] });
  }
  return map;
}
