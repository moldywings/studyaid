// The graph: every topic as a dot, with lines for links, topics inside
// topics, related topics and prerequisites (arrows), and dotted lines for
// suggested links. It works like Obsidian's graph: the dots float and
// settle, and you can drag them, pan, zoom and hover to see what's connected.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type Simulation,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from "d3-force";
import { ai, api, inTauri } from "../lib/api";
import { baseName } from "../lib/paths";
import type { ConceptMap, EdgeKind, Graph, GraphEdge, GraphNode, WeakAreas } from "../lib/types";
import { money } from "./Ai";
import { ContextMenu, type MenuEntry } from "./ContextMenu";
import { useDialogs } from "./Dialogs";
import type { WorkspaceActions } from "./Workspace";

type SimNode = SimulationNodeDatum & GraphNode & { r: number };
type SimLink = SimulationLinkDatum<SimNode> & { edge: GraphEdge };

/** Colors for subjects, readable on dark and light backgrounds. */
const PALETTE = ["#7f9cf5", "#4fc1a6", "#e6a756", "#e07aa0", "#a58bf0", "#58b4d8", "#c4c25a", "#ec8a68", "#8fc16b", "#d58ad8"];

const PREFS_KEY = "studyaid.graph";

interface Prefs {
  notes: boolean;
  inside: boolean;
  suggested: boolean;
  orphans: boolean;
  color: "subject" | "known";
  hidden: string[];
  depth: number;
  panel: boolean;
}

const DEFAULT_PREFS: Prefs = { notes: false, inside: true, suggested: true, orphans: true, color: "subject", hidden: [], depth: 1, panel: true };

function loadPrefs(): Prefs {
  try {
    return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") };
  } catch {
    return DEFAULT_PREFS;
  }
}

const within = (inner: string, outer: string) => inner === outer || inner.startsWith(`${outer}/`);

/** How well each topic is known (its subtopics count too), from the weak-areas data. */
export function knownness(weak: WeakAreas | null, topic: string): { accuracy: number; answers: number } | null {
  if (!weak) return null;
  let answers = 0;
  let right = 0;
  for (const t of weak.topics)
    if (within(t.topic, topic)) {
      answers += t.answers;
      right += t.accuracy * t.answers;
    }
  return answers ? { accuracy: right / answers, answers } : null;
}

export function knownColor(k: { accuracy: number; answers: number } | null, css: (v: string) => string): string {
  if (!k || k.answers < 3) return css("--text-faint");
  if (k.accuracy >= 0.85) return css("--success");
  if (k.accuracy >= 0.7) return css("--warning");
  return css("--danger");
}

export default function GraphView({ actions, focus }: { actions: WorkspaceActions; focus: string }) {
  const d = useDialogs();
  const [prefs, setPrefsState] = useState<Prefs>(loadPrefs);
  const setPrefs = (p: Partial<Prefs>) =>
    setPrefsState((cur) => {
      const next = { ...cur, ...p };
      try {
        localStorage.setItem(PREFS_KEY, JSON.stringify(next));
      } catch {
        // Not saved; fine.
      }
      return next;
    });
  const [graph, setGraph] = useState<Graph | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [weak, setWeak] = useState<WeakAreas | null>(null);
  const [query, setQuery] = useState("");
  const [local, setLocal] = useState<string>(focus);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuEntry[] } | null>(null);
  const [hoverEdge, setHoverEdge] = useState<GraphEdge | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [ideas, setIdeas] = useState<ConceptMap | null>(null);
  const [showIdeas, setShowIdeas] = useState(false);
  const [mapping, setMapping] = useState(false);
  const [ideasCost, setIdeasCost] = useState("");

  useEffect(() => setLocal(focus), [focus]);

  // A topic's key ideas, when looking at what's connected to it.
  useEffect(() => {
    setIdeas(null);
    setIdeasCost("");
    if (!local) return;
    let cancelled = false;
    api
      .conceptMap(local)
      .then((m) => !cancelled && setIdeas(m && m.ideas.length ? m : null))
      .catch(() => !cancelled && setIdeas(null));
    return () => {
      cancelled = true;
    };
  }, [local, actions.version]);

  const isTopicId = (id: string) => !!graph?.nodes.some((n) => n.id === id && n.kind === "topic");

  // What mapping the key ideas would cost.
  useEffect(() => {
    let cancelled = false;
    setIdeasCost("");
    if (!local || ideas || !actions.ai.ready || !isTopicId(local)) return;
    api
      .topicMaterial(local)
      .then(async (material) => {
        if (!material.trim()) return !cancelled && setIdeasCost("There's no material in this topic to read yet.");
        const e = await ai.estimateConcepts(baseName(local), material);
        if (cancelled) return;
        const over = e.remainingUsd !== null && e.maxCostUsd > e.remainingUsd;
        setIdeasCost(
          over
            ? `Could cost up to ${money(e.maxCostUsd)}, more than the ${money(Math.max(0, e.remainingUsd ?? 0))} left in your spending limit.`
            : money(e.maxCostUsd).startsWith("under")
              ? `Costs ${money(e.maxCostUsd)}.`
              : `Could cost up to ${money(e.maxCostUsd)}.`,
        );
      })
      .catch((e) => !cancelled && setIdeasCost(String(e?.message ?? e)));
    return () => {
      cancelled = true;
    };
  }, [local, ideas, actions.ai.ready, graph]); // eslint-disable-line react-hooks/exhaustive-deps

  const mapIdeas = async () => {
    if (!local) return;
    setMapping(true);
    try {
      const material = await api.topicMaterial(local);
      if (!material.trim()) throw new Error("There's no material in this topic to read yet.");
      const e = await ai.estimateConcepts(baseName(local), material);
      if (e.remainingUsd !== null && e.maxCostUsd > e.remainingUsd)
        throw new Error(`That could take you past your spending limit (${money(Math.max(0, e.remainingUsd))} left), so it wasn't sent.`);
      const r = await ai.concepts(baseName(local), material);
      const map = { ideas: r.ideas, links: r.links };
      await api.saveConceptMap(local, map);
      setIdeas(map);
      setShowIdeas(true);
      actions.refresh();
      d.toast(`Saved ${map.ideas.length} key ideas as a note in ${baseName(local)}`);
    } catch (e) {
      d.toast(String((e as Error)?.message ?? e), true);
    } finally {
      actions.aiSpent();
      setMapping(false);
    }
  };

  const load = useCallback(() => {
    api
      .graph(prefs.notes)
      .then((g) => {
        setGraph(g);
        setError(null);
      })
      .catch((e) => setError(String(e?.message ?? e)));
  }, [prefs.notes]);
  useEffect(load, [load, actions.version]);
  useEffect(() => {
    api.weakAreas(90, null).then(setWeak).catch(() => setWeak(null));
  }, [actions.version]);

  const subjects = useMemo(() => [...new Set((graph?.nodes ?? []).filter((n) => !n.parent && n.kind === "topic").map((n) => n.subject))], [graph]);
  const subjectColor = useCallback(
    (s: string) => {
      const i = subjects.indexOf(s);
      return PALETTE[(i < 0 ? subjects.length : i) % PALETTE.length];
    },
    [subjects],
  );

  // What's shown, after the filters and the local view.
  const shown = useMemo(() => {
    if (!graph) return null;
    let nodes = graph.nodes.filter((n) => !prefs.hidden.includes(n.subject));
    const q = query.trim().toLowerCase();
    if (q) nodes = nodes.filter((n) => n.name.toLowerCase().includes(q) || n.id.toLowerCase().includes(q));
    let ids = new Set(nodes.map((n) => n.id));
    const topicIds = new Set(graph.nodes.filter((n) => n.kind === "topic").map((n) => n.id));
    // Turning off lines to the topics inside keeps the lines from notes to their topic.
    const lines = graph.edges.filter(
      (e) => ids.has(e.source) && ids.has(e.target) && (e.kind !== "parent" || prefs.inside || !topicIds.has(e.target)),
    );
    const solid = lines.filter((e) => e.kind !== "suggested");
    if (local && ids.has(local)) {
      const near = new Set([local]);
      let frontier = [local];
      for (let i = 0; i < prefs.depth; i++) {
        const next: string[] = [];
        for (const e of solid) {
          for (const [a, b] of [
            [e.source, e.target],
            [e.target, e.source],
          ])
            if (frontier.includes(a) && !near.has(b)) {
              near.add(b);
              next.push(b);
            }
        }
        frontier = next;
      }
      for (const e of lines) if (e.kind === "suggested" && (e.source === local || e.target === local)) near.add(e.source === local ? e.target : e.source);
      nodes = nodes.filter((n) => near.has(n.id));
      ids = near;
    }
    if (!prefs.orphans) {
      const linked = new Set(solid.flatMap((e) => [e.source, e.target]));
      nodes = nodes.filter((n) => linked.has(n.id) || n.id === local);
      ids = new Set(nodes.map((n) => n.id));
    }
    const edges = lines.filter((e) => ids.has(e.source) && ids.has(e.target) && (e.kind !== "suggested" || prefs.suggested));
    // Zoomed into a topic: its key ideas as small dots around it.
    if (local && showIdeas && ideas && ids.has(local)) {
      const home = graph.nodes.find((n) => n.id === local)!;
      const idOf = (name: string) => `${local}#idea:${name}`;
      const linked = new Set(ideas.links.flatMap((l) => [l.from, l.to]));
      for (const i of ideas.ideas) {
        nodes = [...nodes, { id: idOf(i.name), name: i.name, kind: "idea", subject: home.subject, parent: local, size: 0 }];
        if (!linked.has(i.name) || ideas.links.every((l) => l.to !== i.name))
          edges.push({ source: local, target: idOf(i.name), kind: "parent", weight: 1 });
      }
      for (const l of ideas.links) edges.push({ source: idOf(l.from), target: idOf(l.to), kind: "idea", weight: 1, label: l.label });
    }
    return { nodes, edges };
  }, [graph, prefs, query, local, showIdeas, ideas]);

  const suggestions = useMemo(() => {
    const all = (shown?.edges ?? []).filter((e) => e.kind === "suggested");
    const pick = (selected && !selected.includes("#idea:") ? selected : null) ?? (local || null);
    return (pick ? all.filter((e) => e.source === pick || e.target === pick) : all).slice(0, 12);
  }, [shown, selected, local]);

  // ---- Drawing -------------------------------------------------------------

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const simRef = useRef<Simulation<SimNode, SimLink> | null>(null);
  const nodesRef = useRef<SimNode[]>([]);
  const linksRef = useRef<SimLink[]>([]);
  const positions = useRef(new Map<string, { x: number; y: number }>());
  const view = useRef({ x: 0, y: 0, k: 1 });
  const hoverRef = useRef<SimNode | null>(null);
  const fitted = useRef(false);
  const frame = useRef(0);
  const extra = useRef({ hoverEdge: null as GraphEdge | null, selected: null as string | null, color: prefs.color, weak, subjectColor, query });
  extra.current = { hoverEdge, selected, color: prefs.color, weak, subjectColor, query };

  const draw = useCallback(() => {
    frame.current = 0;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const style = getComputedStyle(canvas);
    const css = (v: string) => style.getPropertyValue(v).trim() || "#888";
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.width / dpr;
    const h = canvas.height / dpr;
    const { x: tx, y: ty, k } = view.current;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.translate(w / 2 + tx, h / 2 + ty);
    ctx.scale(k, k);

    const hover = hoverRef.current;
    const { hoverEdge, selected, color, weak, subjectColor } = extra.current;
    const focusId = hover?.id ?? selected;
    const near = new Set<string>();
    if (focusId) {
      near.add(focusId);
      for (const l of linksRef.current) {
        const s = (l.source as SimNode).id;
        const t = (l.target as SimNode).id;
        if (s === focusId) near.add(t);
        if (t === focusId) near.add(s);
      }
    }
    if (hoverEdge) {
      near.add(hoverEdge.source);
      near.add(hoverEdge.target);
    }
    const dim = (id: string) => (near.size ? !near.has(id) : false);
    const accent = css("--accent");
    const lineColor = css("--text-faint");
    const prereqColor = css("--warning");

    for (const l of linksRef.current) {
      const s = l.source as SimNode;
      const t = l.target as SimNode;
      if (s.x === undefined || t.x === undefined) continue;
      const kind: EdgeKind = l.edge.kind;
      const lit =
        (focusId && (s.id === focusId || t.id === focusId)) ||
        (hoverEdge && hoverEdge.source === s.id && hoverEdge.target === t.id && hoverEdge.kind === kind);
      ctx.globalAlpha = near.size && !lit ? 0.12 : kind === "parent" ? 0.45 : 0.8;
      ctx.strokeStyle = lit ? accent : kind === "prerequisite" ? prereqColor : kind === "idea" ? css("--text-muted") : lineColor;
      ctx.lineWidth = (kind === "prerequisite" ? 1.6 : kind === "parent" ? 0.8 : Math.min(3, 0.9 + l.edge.weight * 0.25)) / Math.sqrt(k);
      ctx.setLineDash(kind === "suggested" ? [4 / k, 4 / k] : kind === "related" ? [1.5 / k, 2.5 / k] : []);
      ctx.beginPath();
      ctx.moveTo(s.x!, s.y!);
      ctx.lineTo(t.x!, t.y!);
      ctx.stroke();
      if (kind === "idea" && l.edge.label && (k > 0.9 || lit)) {
        ctx.setLineDash([]);
        ctx.globalAlpha = near.size && !lit ? 0.15 : 0.85;
        ctx.fillStyle = css("--text-muted");
        ctx.font = `${10.5 / Math.max(0.75, Math.sqrt(k))}px ${css("--font-ui")}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(l.edge.label, (s.x! + t.x!) / 2, (s.y! + t.y!) / 2 - 6 / k);
      }
      if (kind === "prerequisite" || kind === "idea") {
        const dx = t.x! - s.x!;
        const dy = t.y! - s.y!;
        const len = Math.hypot(dx, dy) || 1;
        const ux = dx / len;
        const uy = dy / len;
        const tipX = t.x! - ux * (t.r + 2);
        const tipY = t.y! - uy * (t.r + 2);
        const size = (kind === "idea" ? 5 : 7) / Math.sqrt(k);
        ctx.setLineDash([]);
        ctx.fillStyle = ctx.strokeStyle;
        ctx.beginPath();
        ctx.moveTo(tipX, tipY);
        ctx.lineTo(tipX - ux * size - uy * size * 0.55, tipY - uy * size + ux * size * 0.55);
        ctx.lineTo(tipX - ux * size + uy * size * 0.55, tipY - uy * size - ux * size * 0.55);
        ctx.closePath();
        ctx.fill();
      }
    }
    ctx.setLineDash([]);

    const labelAlpha = Math.max(0, Math.min(1, (k - 0.55) / 0.45));
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (const n of nodesRef.current) {
      if (n.x === undefined) continue;
      const faded = dim(n.id);
      ctx.globalAlpha = faded ? 0.15 : 1;
      ctx.fillStyle =
        n.id === focusId
          ? accent
          : color === "known" && n.kind === "topic"
            ? knownColor(knownness(weak, n.id), css)
            : n.kind === "topic" || n.kind === "idea"
              ? subjectColor(n.subject)
              : css("--text-muted");
      ctx.beginPath();
      ctx.arc(n.x, n.y!, n.r, 0, Math.PI * 2);
      ctx.fill();
      if (n.kind === "idea") {
        ctx.strokeStyle = css("--bg");
        ctx.lineWidth = 1.5 / k;
        ctx.stroke();
      }
      if (n.id === selected) {
        ctx.strokeStyle = accent;
        ctx.lineWidth = 2 / k;
        ctx.beginPath();
        ctx.arc(n.x, n.y!, n.r + 3 / k, 0, Math.PI * 2);
        ctx.stroke();
      }
      const always = !n.parent || near.has(n.id) || n.kind === "idea";
      const a = faded ? 0.15 : always ? 1 : labelAlpha;
      if (a > 0.02) {
        ctx.globalAlpha = a;
        ctx.fillStyle = css("--text");
        const size = (n.id === focusId ? 14 : 12) / Math.max(0.75, Math.sqrt(k));
        ctx.font = `${n.id === focusId ? "600 " : ""}${size}px ${css("--font-ui")}`;
        ctx.fillText(n.name, n.x, n.y! + n.r + 3);
      }
    }
    ctx.globalAlpha = 1;
  }, []);

  const redraw = useCallback(() => {
    if (!frame.current) frame.current = requestAnimationFrame(draw);
  }, [draw]);
  useEffect(redraw, [hoverEdge, selected, prefs.color, weak, subjectColor, redraw]);

  const fit = useCallback(() => {
    const canvas = canvasRef.current;
    const ns = nodesRef.current.filter((n) => n.x !== undefined);
    if (!canvas || !ns.length) return;
    const xs = ns.map((n) => n.x!);
    const ys = ns.map((n) => n.y!);
    const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const k = Math.max(0.2, Math.min(2.2, Math.min(w / (maxX - minX + 140), h / (maxY - minY + 140))));
    view.current = { k, x: -((minX + maxX) / 2) * k, y: -((minY + maxY) / 2) * k };
    redraw();
  }, [redraw]);

  // Rebuild the simulation when what's shown changes, keeping positions.
  useEffect(() => {
    if (!shown) return;
    for (const n of nodesRef.current) if (n.x !== undefined) positions.current.set(n.id, { x: n.x, y: n.y! });
    const nodes: SimNode[] = shown.nodes.map((n) => {
      const p = positions.current.get(n.id) ?? (n.parent && positions.current.get(n.parent));
      const jitter = () => (Math.random() - 0.5) * 40;
      return {
        ...n,
        r: n.kind === "topic" ? 5 + Math.min(18, Math.sqrt(n.size) * 2.2) + (n.parent ? 0 : 3) : n.kind === "idea" ? 5 : 3.5,
        x: p ? p.x + (positions.current.has(n.id) ? 0 : jitter()) : jitter() * 6,
        y: p ? p.y + (positions.current.has(n.id) ? 0 : jitter()) : jitter() * 6,
      };
    });
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const links: SimLink[] = shown.edges.map((e) => ({ source: byId.get(e.source)!, target: byId.get(e.target)!, edge: e }));
    nodesRef.current = nodes;
    linksRef.current = links;
    simRef.current?.stop();
    const sim = forceSimulation<SimNode, SimLink>(nodes)
      .force(
        "link",
        forceLink<SimNode, SimLink>(links.filter((l) => l.edge.kind !== "suggested"))
          .id((n) => n.id)
          .distance((l) => (l.edge.kind === "parent" ? 45 : l.edge.kind === "idea" ? 60 : 75))
          .strength((l) => (l.edge.kind === "parent" ? 0.6 : 0.25)),
      )
      .force("charge", forceManyBody<SimNode>().strength((n) => (n.kind === "topic" ? -160 : n.kind === "idea" ? -90 : -50)).distanceMax(500))
      .force("x", forceX<SimNode>(0).strength(0.05))
      .force("y", forceY<SimNode>(0).strength(0.05))
      .force("collide", forceCollide<SimNode>((n) => n.r + 3))
      .alphaDecay(0.03)
      .on("tick", () => {
        if (!fitted.current && sim.alpha() < 0.3) {
          fitted.current = true;
          fit();
        }
        redraw();
      });
    simRef.current = sim;
    if (positions.current.size) sim.alpha(0.4);
    return () => {
      sim.stop();
    };
  }, [shown, fit, redraw]);

  // Re-fit when the local view changes.
  useEffect(() => {
    fitted.current = false;
  }, [local, prefs.depth, showIdeas, ideas]);

  // Keep the canvas the size of its box.
  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const ro = new ResizeObserver(() => {
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, wrap.clientWidth * dpr);
      canvas.height = Math.max(1, wrap.clientHeight * dpr);
      redraw();
    });
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [redraw]);

  // For the browser preview's tests: where each dot is on screen.
  useEffect(() => {
    if (inTauri) return;
    (window as unknown as Record<string, unknown>).__studyaidGraph = {
      dots: () =>
        nodesRef.current.map((n) => {
          const p = toScreen(n.x ?? 0, n.y ?? 0);
          return { id: n.id, x: p.x, y: p.y, r: n.r * view.current.k };
        }),
      edges: () => linksRef.current.map((l) => ({ ...l.edge })),
      settle: () => simRef.current?.tick(300),
      fit,
    };
  });

  // ---- Pointer -------------------------------------------------------------

  const toWorld = (sx: number, sy: number) => {
    const canvas = canvasRef.current!;
    const r = canvas.getBoundingClientRect();
    const { x, y, k } = view.current;
    return { x: (sx - r.left - r.width / 2 - x) / k, y: (sy - r.top - r.height / 2 - y) / k };
  };
  const toScreen = (wx: number, wy: number) => {
    const canvas = canvasRef.current;
    const r = canvas?.getBoundingClientRect() ?? { left: 0, top: 0, width: 0, height: 0 };
    const { x, y, k } = view.current;
    return { x: r.left + r.width / 2 + x + wx * k, y: r.top + r.height / 2 + y + wy * k };
  };
  const nodeAt = (sx: number, sy: number): SimNode | null => {
    const p = toWorld(sx, sy);
    let best: SimNode | null = null;
    let bestD = Infinity;
    for (const n of nodesRef.current) {
      if (n.x === undefined) continue;
      const dd = Math.hypot(n.x - p.x, n.y! - p.y);
      if (dd < Math.max(n.r + 4 / view.current.k, 8 / view.current.k) && dd < bestD) {
        best = n;
        bestD = dd;
      }
    }
    return best;
  };

  const drag = useRef<{ node: SimNode | null; sx: number; sy: number; vx: number; vy: number; moved: boolean } | null>(null);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    (e.target as Element).setPointerCapture(e.pointerId);
    const node = nodeAt(e.clientX, e.clientY);
    drag.current = { node, sx: e.clientX, sy: e.clientY, vx: view.current.x, vy: view.current.y, moved: false };
    if (node) {
      node.fx = node.x;
      node.fy = node.y;
      simRef.current?.alphaTarget(0.3).restart();
    }
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const dr = drag.current;
    if (dr) {
      if (Math.hypot(e.clientX - dr.sx, e.clientY - dr.sy) > 3) dr.moved = true;
      if (dr.node) {
        const p = toWorld(e.clientX, e.clientY);
        dr.node.fx = p.x;
        dr.node.fy = p.y;
      } else {
        view.current = { ...view.current, x: dr.vx + e.clientX - dr.sx, y: dr.vy + e.clientY - dr.sy };
      }
      redraw();
      return;
    }
    const n = nodeAt(e.clientX, e.clientY);
    if (n !== hoverRef.current) {
      hoverRef.current = n;
      if (canvasRef.current) canvasRef.current.style.cursor = n ? "pointer" : "grab";
      redraw();
    }
  };
  const onPointerUp = () => {
    const dr = drag.current;
    drag.current = null;
    if (!dr) return;
    if (dr.node) {
      dr.node.fx = null;
      dr.node.fy = null;
      simRef.current?.alphaTarget(0);
    }
    if (!dr.moved) {
      if (dr.node) {
        setSelected(dr.node.id);
        openNode(dr.node);
      } else setSelected(null);
    }
  };
  const onWheel = (e: React.WheelEvent) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const r = canvas.getBoundingClientRect();
    const { x, y, k } = view.current;
    const nk = Math.max(0.1, Math.min(6, k * Math.exp(-e.deltaY * 0.0015)));
    const mx = e.clientX - r.left - r.width / 2;
    const my = e.clientY - r.top - r.height / 2;
    view.current = { k: nk, x: mx - ((mx - x) / k) * nk, y: my - ((my - y) / k) * nk };
    redraw();
  };
  const zoomBy = (f: number) => {
    const { x, y, k } = view.current;
    const nk = Math.max(0.1, Math.min(6, k * f));
    view.current = { k: nk, x: (x / k) * nk, y: (y / k) * nk };
    redraw();
  };

  const isTopic = (n: { kind: string }) => n.kind === "topic";
  const openNode = (n: GraphNode) => {
    if (n.kind === "idea") return; // Its summary shows in the panel.
    if (isTopic(n)) actions.open(n.id, { kind: "topic", newTab: true });
    else actions.open(n.id, { newTab: true });
  };
  const nodeMenu = (n: GraphNode, x: number, y: number) => {
    const items: MenuEntry[] = [{ label: "Open", onClick: () => openNode(n) }];
    if (isTopic(n)) {
      items.push(
        { label: "Show only what's connected to it", onClick: () => setLocal(n.id) },
        {
          label: "Zoom into its key ideas",
          onClick: () => {
            setLocal(n.id);
            setShowIdeas(true);
          },
        },
        { label: "Prerequisite view", onClick: () => actions.prereqView(n.id) },
        "separator",
        { label: "Review prerequisites…", onClick: () => actions.reviewPrereqs(n.id) },
      );
    }
    setMenu({ x, y, items });
  };

  const accept = async (e: GraphEdge) => {
    try {
      await api.addRelated(e.source, e.target);
      d.toast(`Linked ${baseName(e.source)} and ${baseName(e.target)}`);
      setHoverEdge(null);
      actions.refresh();
    } catch (err) {
      d.toast(String((err as Error)?.message ?? err), true);
    }
  };
  const dismiss = async (e: GraphEdge) => {
    try {
      await api.dismissLink(e.source, e.target);
      setHoverEdge(null);
      setGraph((g) => g && { ...g, edges: g.edges.filter((x) => x !== e) });
    } catch (err) {
      d.toast(String((err as Error)?.message ?? err), true);
    }
  };

  const selectedIdea = selected?.includes("#idea:") && ideas ? ideas.ideas.find((i) => `${local}#idea:${i.name}` === selected) : undefined;
  const counts = shown ? { dots: shown.nodes.length, suggested: (graph?.edges ?? []).filter((e) => e.kind === "suggested").length } : null;

  return (
    <div className="graph-view">
      <div
        className="graph-canvas"
        ref={wrapRef}
        onContextMenu={(e) => {
          const n = nodeAt(e.clientX, e.clientY);
          if (!n) return;
          e.preventDefault();
          setSelected(n.id);
          nodeMenu(n, e.clientX, e.clientY);
        }}
      >
        <canvas
          ref={canvasRef}
          aria-label="Topic graph"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerLeave={() => {
            if (hoverRef.current) {
              hoverRef.current = null;
              redraw();
            }
          }}
          onWheel={onWheel}
        />
        {error && <p className="graph-message ai-error">{error}</p>}
        {graph && !graph.nodes.length && <p className="graph-message muted">Add a subject and some topics, and they show up here.</p>}
        <div className="graph-zoom">
          <button className="icon-button" title="Zoom in" onClick={() => zoomBy(1.3)}>
            +
          </button>
          <button className="icon-button" title="Zoom out" onClick={() => zoomBy(1 / 1.3)}>
            −
          </button>
          <button className="icon-button" title="Fit everything in view" onClick={fit}>
            ⤢
          </button>
          {!prefs.panel && (
            <button className="icon-button" title="Show the graph settings" onClick={() => setPrefs({ panel: true })}>
              ⚙
            </button>
          )}
        </div>
        <div className="graph-legend muted small">
          <span>
            <i className="lg-line" /> link
          </span>
          <span>
            <i className="lg-line lg-related" /> related
          </span>
          <span>
            <i className="lg-line lg-prereq" /> needed first
          </span>
          {prefs.suggested && (
            <span>
              <i className="lg-line lg-suggested" /> suggested
            </span>
          )}
        </div>
        {/* The dots as a list, for the keyboard and screen readers. */}
        <ul className="sr-only graph-dots">
          {shown?.nodes.map((n) => (
            <li key={n.id}>
              <button data-id={n.id} onClick={() => openNode(n)}>
                {n.name}
              </button>
            </li>
          ))}
        </ul>
      </div>
      {prefs.panel && (
        <aside className="graph-panel">
          <div className="graph-panel-head">
            <input type="search" placeholder="Search the graph" value={query} onChange={(e) => setQuery(e.target.value)} />
            <button className="icon-button" title="Hide the graph settings" onClick={() => setPrefs({ panel: false })}>
              ×
            </button>
          </div>
          {local ? (
            <div className="graph-local">
              <p>
                Showing what's connected to <b>{baseName(local)}</b>
              </p>
              <label className="field inline">
                <span>Steps away</span>
                <select value={prefs.depth} onChange={(e) => setPrefs({ depth: Number(e.target.value) })}>
                  {[1, 2, 3].map((n) => (
                    <option key={n}>{n}</option>
                  ))}
                </select>
              </label>
              <button onClick={() => setLocal("")}>Show everything</button>
            </div>
          ) : (
            selected &&
            graph?.nodes.some((n) => n.id === selected && n.kind === "topic") && (
              <div className="graph-local">
                <button onClick={() => setLocal(selected)}>Show only what's connected to {baseName(selected)}</button>
              </div>
            )
          )}
          {local && isTopicId(local) && (
            <section className="graph-ideas">
              <h4>Key ideas in {baseName(local)}</h4>
              {ideas ? (
                <>
                  <label className="checkbox">
                    <input type="checkbox" checked={showIdeas} onChange={(e) => setShowIdeas(e.target.checked)} /> Show its {ideas.ideas.length} key ideas
                  </label>
                  {selectedIdea ? (
                    <p className="small graph-idea">
                      <b>{selectedIdea.name}</b>
                      {selectedIdea.summary ? `: ${selectedIdea.summary}` : ""}
                    </p>
                  ) : (
                    showIdeas && <p className="muted small">Click an idea to read what it is.</p>
                  )}
                  <div className="graph-suggestion-buttons">
                    <button className="small" onClick={() => actions.open(`${local}/Key ideas.md`, { kind: "note", newTab: true })}>
                      Open the note
                    </button>
                    <button className="small" disabled={mapping || !actions.ai.ready} onClick={mapIdeas} title="Read the topic again and make a new map">
                      ✦ Map again
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <p className="muted small">
                    Your AI reads this topic's notes, cards and questions and maps its main ideas and how they connect. It's saved as a "Key ideas" note
                    you can edit.
                  </p>
                  <button className="primary small" disabled={mapping || !actions.ai.ready} onClick={mapIdeas}>
                    {mapping ? "Reading…" : "✦ Map its key ideas"}
                  </button>
                  <p className="muted small">{actions.ai.ready ? ideasCost : actions.ai.problem}</p>
                </>
              )}
            </section>
          )}
          <section>
            <h4>Show</h4>
            <label className="checkbox">
              <input type="checkbox" checked={prefs.inside} onChange={(e) => setPrefs({ inside: e.target.checked })} /> Lines to the topics inside
            </label>
            <label className="checkbox">
              <input type="checkbox" checked={prefs.notes} onChange={(e) => setPrefs({ notes: e.target.checked })} /> Notes and PDFs
            </label>
            <label className="checkbox">
              <input type="checkbox" checked={prefs.suggested} onChange={(e) => setPrefs({ suggested: e.target.checked })} /> Suggested links
            </label>
            <label className="checkbox">
              <input type="checkbox" checked={prefs.orphans} onChange={(e) => setPrefs({ orphans: e.target.checked })} /> Topics with no links
            </label>
          </section>
          <section>
            <h4>Color by</h4>
            <div className="graph-seg">
              <button className={prefs.color === "subject" ? "is-active" : ""} onClick={() => setPrefs({ color: "subject" })}>
                Subject
              </button>
              <button className={prefs.color === "known" ? "is-active" : ""} onClick={() => setPrefs({ color: "known" })}>
                How well I know it
              </button>
            </div>
            {prefs.color === "known" ? (
              <ul className="graph-subjects">
                <li>
                  <i style={{ background: "var(--success)" }} /> 85% or more right
                </li>
                <li>
                  <i style={{ background: "var(--warning)" }} /> 70 to 85%
                </li>
                <li>
                  <i style={{ background: "var(--danger)" }} /> under 70%
                </li>
                <li>
                  <i style={{ background: "var(--text-faint)" }} /> not enough answers yet
                </li>
              </ul>
            ) : (
              <ul className="graph-subjects">
                {subjects.map((s) => (
                  <li key={s}>
                    <label className="checkbox">
                      <input
                        type="checkbox"
                        checked={!prefs.hidden.includes(s)}
                        onChange={(e) => setPrefs({ hidden: e.target.checked ? prefs.hidden.filter((x) => x !== s) : [...prefs.hidden, s] })}
                      />
                      <i style={{ background: subjectColor(s) }} /> {s}
                    </label>
                  </li>
                ))}
              </ul>
            )}
          </section>
          {prefs.suggested && (
            <section className="graph-suggestions">
              <h4>
                Suggested links
                {selected && !selected.includes("#idea:") ? ` for ${baseName(selected)}` : local ? ` for ${baseName(local)}` : ""}
              </h4>
              {!suggestions.length ? (
                <p className="muted small">
                  {counts?.suggested
                    ? "None here."
                    : "None yet. Topics that talk about the same things show up here once they have some notes, cards or questions."}
                </p>
              ) : (
                <ul>
                  {suggestions.map((e) => (
                    <li key={`${e.source}|${e.target}`} onMouseEnter={() => setHoverEdge(e)} onMouseLeave={() => setHoverEdge(null)}>
                      <div>
                        <b>{baseName(e.source)}</b> and <b>{baseName(e.target)}</b>
                      </div>
                      {e.shared?.length ? <div className="muted small">Both mention {e.shared.join(", ")}</div> : null}
                      <div className="graph-suggestion-buttons">
                        <button className="small" onClick={() => accept(e)}>
                          Link them
                        </button>
                        <button className="small" onClick={() => dismiss(e)}>
                          Dismiss
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <p className="muted small">Found by comparing the words in each topic's material, on your computer. No AI is used.</p>
            </section>
          )}
          {counts && (
            <p className="muted small graph-count">
              {counts.dots} dot{counts.dots === 1 ? "" : "s"}. Drag to move, scroll to zoom, right-click a topic for more.
            </p>
          )}
        </aside>
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </div>
  );
}
