// The graph's physics: a d3-force simulation whose forces come from the
// graph settings, plus the "levels" used to orient the graph.
//
// A dot's level is the longest chain of directed lines leading to it:
// prerequisites point from what's needed first to what needs it, and
// "inside" lines from a topic to what's in it. Foundations are level 0.
// Loops are allowed (they shouldn't happen with prerequisites, but key
// ideas can form one): every dot in a loop shares the loop's level.

import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceRadial,
  forceSimulation,
  forceX,
  forceY,
  type Simulation,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from "d3-force";
import type { EdgeKind, GraphNodeKind } from "../lib/types";
import type { GraphSettings, LevelsFrom } from "./settings";

export interface LayoutNode extends SimulationNodeDatum {
  id: string;
  kind: GraphNodeKind;
  /** World radius, before the dot-size setting. */
  r: number;
  group: string | null;
  level: number;
  /** A topic drawn as a circle around what's inside it. */
  circle?: boolean;
  /** The circle this dot is in, if any. */
  within?: string | null;
}

export interface LayoutLink extends SimulationLinkDatum<LayoutNode> {
  kind: EdgeKind;
  weight: number;
}

/** Whether a line of this kind points from a lower level to a higher one. */
export function isLevelLine(kind: EdgeKind, from: LevelsFrom): boolean {
  if (kind === "prerequisite" || kind === "idea" || kind === "chain") return from !== "inside";
  if (kind === "parent") return from !== "prerequisites";
  return false;
}

/** Each dot's level: the longest directed path from a dot with nothing before it. */
export function levels(ids: readonly string[], lines: readonly { source: string; target: string }[]): Map<string, number> {
  const index = new Map(ids.map((id, i) => [id, i]));
  const n = ids.length;
  const out: number[][] = Array.from({ length: n }, () => []);
  for (const l of lines) {
    const a = index.get(l.source);
    const b = index.get(l.target);
    if (a !== undefined && b !== undefined && a !== b) out[a].push(b);
  }
  // Strongly connected components (Tarjan, without recursion).
  const comp = new Array<number>(n).fill(-1);
  const low = new Array<number>(n).fill(0);
  const order = new Array<number>(n).fill(-1);
  const onStack = new Array<boolean>(n).fill(false);
  const stack: number[] = [];
  let counter = 0;
  let comps = 0;
  for (let root = 0; root < n; root++) {
    if (order[root] !== -1) continue;
    const work: [number, number][] = [[root, 0]];
    order[root] = low[root] = counter++;
    stack.push(root);
    onStack[root] = true;
    while (work.length) {
      const top = work[work.length - 1];
      const [v, i] = top;
      if (i < out[v].length) {
        top[1]++;
        const w = out[v][i];
        if (order[w] === -1) {
          order[w] = low[w] = counter++;
          stack.push(w);
          onStack[w] = true;
          work.push([w, 0]);
        } else if (onStack[w]) low[v] = Math.min(low[v], order[w]);
        continue;
      }
      work.pop();
      if (work.length) {
        const parent = work[work.length - 1][0];
        low[parent] = Math.min(low[parent], low[v]);
      }
      if (low[v] === order[v]) {
        let w: number;
        do {
          w = stack.pop()!;
          onStack[w] = false;
          comp[w] = comps;
        } while (w !== v);
        comps++;
      }
    }
  }
  // Longest path over the components, which form no loops.
  const cOut: Set<number>[] = Array.from({ length: comps }, () => new Set());
  const indeg = new Array<number>(comps).fill(0);
  for (let v = 0; v < n; v++)
    for (const w of out[v])
      if (comp[v] !== comp[w] && !cOut[comp[v]].has(comp[w])) {
        cOut[comp[v]].add(comp[w]);
        indeg[comp[w]]++;
      }
  const depth = new Array<number>(comps).fill(0);
  const queue: number[] = [];
  for (let c = 0; c < comps; c++) if (!indeg[c]) queue.push(c);
  for (let q = 0; q < queue.length; q++) {
    const c = queue[q];
    for (const d of cOut[c]) {
      depth[d] = Math.max(depth[d], depth[c] + 1);
      if (!--indeg[d]) queue.push(d);
    }
  }
  return new Map(ids.map((id, i) => [id, depth[comp[i]]]));
}

/** How hard each kind of dot pushes others away, relative to a topic. */
const PUSH: Record<GraphNodeKind, number> = { topic: 1, idea: 0.55, prop: 0.4, note: 0.3, file: 0.3 };

/** How much harder dots inside a circle push, and the room kept around them. */
const INSIDE_PUSH = 1.8;
const INSIDE_ROOM = 12;

/** A pull toward the middle of each dot's group. */
function groupForce(strength: number) {
  let nodes: LayoutNode[] = [];
  const force = (alpha: number) => {
    if (!strength) return;
    const sums = new Map<string, { x: number; y: number; n: number }>();
    for (const n of nodes) {
      if (!n.group) continue;
      const s = sums.get(n.group) ?? { x: 0, y: 0, n: 0 };
      s.x += n.x!;
      s.y += n.y!;
      s.n++;
      sums.set(n.group, s);
    }
    const k = strength * alpha;
    for (const n of nodes) {
      const s = n.group ? sums.get(n.group) : undefined;
      if (!s || s.n < 2) continue;
      n.vx! += (s.x / s.n - n.x!) * k;
      n.vy! += (s.y / s.n - n.y!) * k;
    }
  };
  force.initialize = (ns: LayoutNode[]) => {
    nodes = ns;
  };
  return force;
}

/** Sets (or resets) every force of the simulation from the settings. */
export function applyForces(sim: Simulation<LayoutNode, LayoutLink>, links: LayoutLink[], s: GraphSettings, dotSize: number) {
  const p = s.physics;
  const o = s.orientation;
  const lengthOf = (k: EdgeKind) => (k === "parent" ? 0.75 : k === "idea" ? 1 : 1.25) * p.linkLength;
  const pullOf = (k: EdgeKind) => Math.min(1.5, (k === "parent" ? 0.6 : 0.25) * p.linkPull);
  sim
    .velocityDecay(p.friction)
    .force(
      "link",
      forceLink<LayoutNode, LayoutLink>(links.filter((l) => l.kind !== "suggested"))
        .id((n) => n.id)
        .distance((l) => lengthOf(l.kind))
        .strength((l) => pullOf(l.kind)),
    )
    // A topic drawn as a circle sits in the middle of what's inside it, so
    // it doesn't push. Dots inside a circle push harder and keep more space
    // around them, so the circle grows rather than packing them in.
    .force("charge", forceManyBody<LayoutNode>().strength((n) => (n.circle ? 0 : -p.repulsion * PUSH[n.kind] * (n.within ? INSIDE_PUSH : 1))).distanceMax(900))
    .force("collide", forceCollide<LayoutNode>((n) => n.r * dotSize + (n.within ? INSIDE_ROOM : 3)))
    .force("group", groupForce(p.groupPull));
  const maxLevel = Math.max(0, ...sim.nodes().map((n) => n.level));
  const pull = o.strength * 0.25;
  if (o.mode === "vertical") {
    // Foundations along the bottom, what builds on them rising above.
    sim
      .force("x", forceX<LayoutNode>(0).strength(p.centerPull))
      .force("y", forceY<LayoutNode>((n) => (maxLevel / 2 - n.level) * o.spacing).strength(pull))
      .force("radial", null);
  } else if (o.mode === "radial") {
    // Foundations in the middle (on the inner ring, or right in the
    // middle if there's only one), rings going out.
    const alone = sim.nodes().filter((n) => n.level === 0).length === 1;
    const radius = (n: LayoutNode) => (alone ? (n.level ? o.innerRadius + (n.level - 1) * o.spacing : 0) : o.innerRadius + n.level * o.spacing);
    sim
      .force("x", forceX<LayoutNode>(0).strength(p.centerPull * 0.25))
      .force("y", forceY<LayoutNode>(0).strength(p.centerPull * 0.25))
      .force("radial", forceRadial<LayoutNode>(radius).strength(pull));
  } else {
    sim
      .force("x", forceX<LayoutNode>(0).strength(p.centerPull))
      .force("y", forceY<LayoutNode>(0).strength(p.centerPull))
      .force("radial", null);
  }
}

export function makeSimulation(nodes: LayoutNode[], links: LayoutLink[], s: GraphSettings): Simulation<LayoutNode, LayoutLink> {
  const sim = forceSimulation<LayoutNode, LayoutLink>(nodes).stop().alphaDecay(0.03);
  applyForces(sim, links, s, s.display.dotSize);
  return sim;
}
