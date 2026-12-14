// A flowchart as boxes and arrows, for drawing it by hand. Notes keep the
// Mermaid text; this reads the common flowchart subset into boxes, lays
// them out, and writes them back. Anything it can't show (subgraphs,
// styles, clicks) makes parseFlow return null, so that diagram is edited as
// text instead and nothing is lost.

export type Shape = "box" | "round" | "diamond" | "circle";
export type Direction = "TD" | "LR";

export interface FlowNode {
  id: string;
  label: string;
  shape: Shape;
  x: number;
  y: number;
}

export interface FlowEdge {
  from: string;
  to: string;
  label: string;
}

export interface Flow {
  dir: Direction;
  nodes: FlowNode[];
  edges: FlowEdge[];
}

const SHAPES: { open: string; close: string; shape: Shape }[] = [
  { open: "((", close: "))", shape: "circle" },
  { open: "([", close: "])", shape: "round" },
  { open: "[[", close: "]]", shape: "box" },
  { open: "[(", close: ")]", shape: "round" },
  { open: "{{", close: "}}", shape: "diamond" },
  { open: "[", close: "]", shape: "box" },
  { open: "(", close: ")", shape: "round" },
  { open: "{", close: "}", shape: "diamond" },
];

const WRITE: Record<Shape, [string, string]> = {
  box: ["[", "]"],
  round: ["(", ")"],
  diamond: ["{", "}"],
  circle: ["((", "))"],
};

function unquote(s: string): string {
  const t = s.trim();
  const q = /^"([\s\S]*)"$/.exec(t);
  return (q ? q[1] : t).replace(/#quot;/g, '"').replace(/<br\s*\/?>/gi, " ");
}

/** Reads a node reference at `i`: an id with an optional shape and label. */
function readNode(line: string, i: number): { id: string; label?: string; shape?: Shape; end: number } | null {
  const m = /^[A-Za-z0-9_À-￿][\wÀ-￿-]*/.exec(line.slice(i));
  if (!m) return null;
  // An id can't swallow the dashes of an arrow (A-->B).
  let id = m[0];
  const arrowAt = id.search(/-[-.=]|=/);
  if (arrowAt > 0) id = id.slice(0, arrowAt);
  let j = i + id.length;
  const sh = SHAPES.find((s) => line.startsWith(s.open, j));
  if (!sh) return { id, end: j };
  j += sh.open.length;
  let depth = 0;
  let inQuote = false;
  for (let k = j; k < line.length; k++) {
    const ch = line[k];
    if (ch === '"') inQuote = !inQuote;
    if (inQuote) continue;
    if (depth === 0 && line.startsWith(sh.close, k)) return { id, label: unquote(line.slice(j, k)), shape: sh.shape, end: k + sh.close.length };
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth = Math.max(0, depth - 1);
  }
  return null;
}

/** Reads an arrow at `i` (with its label), or null. */
function readArrow(line: string, i: number): { label: string; end: number } | null {
  const rest = line.slice(i);
  // A -- text --> B
  let m = /^\s*(--|==|-\.)\s*([^->|=][^>]*?)\s*(-->|==>|\.->|---)\s*/.exec(rest);
  if (m) return { label: unquote(m[2]), end: i + m[0].length };
  m = /^\s*(-{2,}>|={2,}>|-\.+->|-{3,}|<-->|--[ox])\s*/.exec(rest);
  if (!m) return null;
  let end = i + m[0].length;
  let label = "";
  if (line[end] === "|") {
    const close = line.indexOf("|", end + 1);
    if (close < 0) return null;
    label = unquote(line.slice(end + 1, close));
    end = close + 1;
    while (line[end] === " ") end++;
  }
  return { label, end };
}

/** The flowchart in `src`, or null when it isn't a flowchart this can show. */
export function parseFlow(src: string): Flow | null {
  const lines = src.split(/\r?\n/);
  let at = 0;
  while (at < lines.length && (!lines[at].trim() || lines[at].trim().startsWith("%%"))) at++;
  const head = /^\s*(flowchart|graph)(?:\s+(TD|TB|LR|RL|BT))?\s*;?\s*$/i.exec(lines[at] ?? "");
  if (!head) return null;
  const d = (head[2] ?? "TD").toUpperCase();
  const flow: Flow = { dir: d === "LR" || d === "RL" ? "LR" : "TD", nodes: [], edges: [] };
  const byId = new Map<string, FlowNode>();
  const note = (r: { id: string; label?: string; shape?: Shape }) => {
    let n = byId.get(r.id);
    if (!n) {
      n = { id: r.id, label: r.id, shape: "box", x: NaN, y: NaN };
      byId.set(r.id, n);
      flow.nodes.push(n);
    }
    if (r.label !== undefined) {
      n.label = r.label;
      n.shape = r.shape ?? "box";
    }
    return n;
  };
  for (const raw of lines.slice(at + 1)) {
    const line = raw.replace(/;\s*$/, "");
    const t = line.trim();
    if (!t || t.startsWith("%%")) continue;
    if (/^(subgraph|end|style|classDef|class|click|linkStyle|direction)\b/.test(t)) return null;
    let i = line.length - line.trimStart().length;
    let prev: string[] = [];
    let pending: string | null = null;
    let needTarget = false;
    while (i < line.length) {
      // A group: A & B
      const group: string[] = [];
      for (;;) {
        const r = readNode(line, i);
        if (!r || r.id === "end") return null;
        group.push(note(r).id);
        i = r.end;
        const amp = /^\s*&\s*/.exec(line.slice(i));
        if (!amp) break;
        i += amp[0].length;
      }
      if (pending !== null) for (const f of prev) for (const to of group) flow.edges.push({ from: f, to, label: pending });
      prev = group;
      needTarget = false;
      while (line[i] === " ") i++;
      if (i >= line.length) break;
      const a = readArrow(line, i);
      if (!a) return null;
      pending = a.label;
      needTarget = true;
      i = a.end;
    }
    if (needTarget) return null;
  }
  return layout(flow);
}

const charWidth = (c: string) => (c.charCodeAt(0) > 0x2e80 ? 14 : 7.4);

/** A label broken into lines that fit a box (at most 3; the last is cut short with "…"). */
export function wrapLabel(label: string, max = 200): string[] {
  const lines: string[] = [];
  let line = "";
  let width = 0;
  const push = () => {
    lines.push(line.trim());
    line = "";
    width = 0;
  };
  // Words where there are spaces; any character where there aren't (Japanese).
  for (const part of label.trim().split(/(\s+)/).flatMap((w) => ([...w].some((c) => c.charCodeAt(0) > 0x2e80) ? [...w] : [w]))) {
    const w = [...part].reduce((s, c) => s + charWidth(c), 0);
    if (width + w > max && line.trim()) push();
    if (/^\s+$/.test(part) && !line) continue;
    line += part;
    width += w;
  }
  if (line.trim() || !lines.length) push();
  if (lines.length > 3) {
    lines.length = 3;
    lines[2] = lines[2].replace(/.$/, "") + "…";
  }
  return lines;
}

/** Box size for a label, in canvas units. */
export function nodeSize(n: Pick<FlowNode, "label" | "shape">): { w: number; h: number } {
  const lines = wrapLabel(n.label);
  const text = Math.max(56, ...lines.map((l) => [...l].reduce((s, c) => s + charWidth(c), 0)));
  const h = 26 + lines.length * 18;
  if (n.shape === "diamond") return { w: text * 1.4 + 40, h: h + 34 };
  if (n.shape === "circle") {
    const s = Math.max(84, Math.hypot(text, h) + 12);
    return { w: s, h: s };
  }
  return { w: text + 32, h };
}

const GAP_MAIN = 110;
const GAP_CROSS = 50;
const MARGIN = 40;

/**
 * Places boxes that have no position yet: in layers along the arrows (back
 * arrows of cycles ignored), each layer centred. Boxes already placed stay.
 */
export function layout(flow: Flow, all = false): Flow {
  const nodes = flow.nodes;
  if (!all && nodes.every((n) => Number.isFinite(n.x))) return flow;
  const ids = nodes.map((n) => n.id);
  const out = new Map(ids.map((id) => [id, [] as string[]]));
  const indeg = new Map(ids.map((id) => [id, 0]));
  // Drop arrows that close a cycle, found by a walk in the order written.
  const state = new Map<string, number>();
  const forward: FlowEdge[] = [];
  const adj = new Map(ids.map((id) => [id, flow.edges.filter((e) => e.from === id)]));
  const walk = (id: string) => {
    state.set(id, 1);
    for (const e of adj.get(id) ?? []) {
      const s = state.get(e.to) ?? 0;
      if (s === 1 || e.to === e.from) continue;
      forward.push(e);
      if (s === 0) walk(e.to);
    }
    state.set(id, 2);
  };
  for (const id of ids) if (!state.get(id)) walk(id);
  for (const e of forward) {
    out.get(e.from)?.push(e.to);
    indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
  }
  // Longest path from a start gives each box its layer.
  const layer = new Map(ids.map((id) => [id, 0]));
  const queue = ids.filter((id) => !indeg.get(id));
  const left = new Map(indeg);
  while (queue.length) {
    const id = queue.shift()!;
    for (const to of out.get(id) ?? []) {
      layer.set(to, Math.max(layer.get(to)!, layer.get(id)! + 1));
      left.set(to, left.get(to)! - 1);
      if (!left.get(to)) queue.push(to);
    }
  }
  const layers: string[][] = [];
  for (const id of ids) (layers[layer.get(id)!] ??= []).push(id);
  // Order each layer by where its parents are, to keep arrows from crossing.
  const pos = new Map<string, number>();
  layers.forEach((l, li) => {
    if (li > 0) {
      const key = (id: string) => {
        const ps = forward.filter((e) => e.to === id).map((e) => pos.get(e.from) ?? 0);
        return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : 0;
      };
      l.sort((a, b) => key(a) - key(b));
    }
    l.forEach((id, i) => pos.set(id, i));
  });
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const sizes = new Map(nodes.map((n) => [n.id, nodeSize(n)]));
  const td = flow.dir === "TD";
  const crossOf = (id: string) => (td ? sizes.get(id)!.w : sizes.get(id)!.h);
  const mainOf = (id: string) => (td ? sizes.get(id)!.h : sizes.get(id)!.w);
  const widest = Math.max(0, ...layers.map((l) => l.reduce((s, id) => s + crossOf(id) + GAP_CROSS, -GAP_CROSS)));
  let main = MARGIN;
  for (const l of layers) {
    const span = l.reduce((s, id) => s + crossOf(id) + GAP_CROSS, -GAP_CROSS);
    const depth = Math.max(...l.map(mainOf));
    let cross = MARGIN + (widest - span) / 2;
    for (const id of l) {
      const n = byId.get(id)!;
      if (all || !Number.isFinite(n.x)) {
        const c = cross + crossOf(id) / 2;
        const m = main + depth / 2;
        n.x = Math.round(td ? c : m);
        n.y = Math.round(td ? m : c);
      }
      cross += crossOf(id) + GAP_CROSS;
    }
    main += depth + (td ? GAP_MAIN * 0.7 : GAP_MAIN);
  }
  return flow;
}

function q(label: string): string {
  return `"${label.replace(/"/g, "#quot;").replace(/\r?\n/g, " ")}"`;
}

/** The flowchart as Mermaid text: one arrow per line, each box's label where it first appears. */
export function toMermaid(flow: Flow): string {
  const byId = new Map(flow.nodes.map((n) => [n.id, n]));
  const shown = new Set<string>();
  const ref = (id: string) => {
    const n = byId.get(id);
    if (!n || shown.has(id)) return id;
    shown.add(id);
    const [o, c] = WRITE[n.shape];
    return `${id}${o}${q(n.label)}${c}`;
  };
  const lines = [`flowchart ${flow.dir}`];
  for (const e of flow.edges) {
    if (!byId.has(e.from) || !byId.has(e.to)) continue;
    const from = ref(e.from);
    const arrow = e.label.trim() ? `-->|${q(e.label.trim())}|` : "-->";
    lines.push(`  ${from} ${arrow} ${ref(e.to)}`);
  }
  for (const n of flow.nodes) if (!shown.has(n.id)) lines.push(`  ${ref(n.id)}`);
  return lines.join("\n");
}

/** An id not used yet: A to Z, then N1, N2... */
export function freshId(flow: Flow): string {
  const used = new Set(flow.nodes.map((n) => n.id));
  for (let c = 65; c <= 90; c++) if (!used.has(String.fromCharCode(c))) return String.fromCharCode(c);
  for (let i = 1; ; i++) if (!used.has(`N${i}`)) return `N${i}`;
}
