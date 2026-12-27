// The graph, in two views switched at its top: "Material" shows every
// topic as a dot, with lines for links, topics inside topics, related
// topics and prerequisites (arrows), and dotted lines for suggested links;
// notes and PDFs, and a topic's key ideas, are layers you can turn on.
// "Learned" shows the ideas taught in lessons, in their topics, with lines
// along the chains they make. Both are drawn by the same engine with the
// same settings; each view keeps its own dot positions.
//
// The drawing and physics live in ../graph (one engine for every layer).
// This component decides what's shown (filters, search, the "connected to
// one topic" view), colors and groups the dots, and owns the panel: what
// to show, the folder filter, and the display, group, physics and
// orientation settings, which are saved with the library together with
// where the dots are.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ai, api, inTauri, knowledge, onEvent } from "../lib/api";
import { baseName, parentOf } from "../lib/paths";
import type { ConceptMap, Graph, GraphEdge, GraphNode, Knowledge, WeakAreas } from "../lib/types";
import { isLevelLine, levels } from "../graph/layout";
import { GraphRenderer, type DrawEdge, type DrawGroup, type DrawNode, type Pt } from "../graph/renderer";
import {
  cleanSettings,
  DEFAULT_SETTINGS,
  fromPosition,
  KNOBS,
  showValue,
  sliderMax,
  toPosition,
  type GraphSettings,
  type Knob,
} from "../graph/settings";
import { isTiny, money } from "./Ai";
import { ContextMenu, type MenuEntry } from "./ContextMenu";
import { useDialogs } from "./Dialogs";
import type { WorkspaceActions } from "./Workspace";

import { tr, N_ } from "../i18n";
/** Colors for subjects and groups, readable on dark and light backgrounds. */
const PALETTE = ["#7f9cf5", "#4fc1a6", "#e6a756", "#e07aa0", "#a58bf0", "#58b4d8", "#c4c25a", "#ec8a68", "#8fc16b", "#d58ad8"];

type GraphKind = "material" | "learned";

/** What's remembered on this computer (the settings travel with the library). */
const PREFS_KEY = "studyaid.graph";

interface Prefs {
  notes: boolean;
  inside: boolean;
  suggested: boolean;
  orphans: boolean;
  /** Which graph: your material, or the ideas taught in lessons. */
  view: GraphKind;
  color: "subject" | "known";
  depth: number;
  panel: boolean;
  /** Folder filter: only these topics (and what's in them). Empty = everything. */
  folders: string[];
  /** Which panel sections are open. */
  open: string[];
  /** Topic circles opened up; the rest start folded into one dot. */
  unfolded: string[];
}

const DEFAULT_PREFS: Prefs = {
  notes: false,
  inside: true,
  suggested: true,
  orphans: true,
  view: "material",
  color: "subject",
  depth: 1,
  panel: true,
  folders: [],
  open: ["show", "names", "color"],
  unfolded: [],
};

function loadPrefs(): Prefs {
  try {
    const p = { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") };
    delete p.taught;
    return { ...p, view: p.view === "learned" ? "learned" : "material", folders: Array.isArray(p.folders) ? p.folders : [], open: Array.isArray(p.open) ? p.open : DEFAULT_PREFS.open, unfolded: Array.isArray(p.unfolded) ? p.unfolded : [] };
  } catch {
    return DEFAULT_PREFS;
  }
}

const within = (inner: string, outer: string) => inner === outer || inner.startsWith(`${outer}/`) || inner.startsWith(`${outer}#`);

/** For search: lower case, without accents. */
const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** How well each topic is known (its subtopics count too), from the weak-areas data. */
export function knownness(weak: WeakAreas | null, topic: string): { accuracy: number; answers: number } | null {
  if (!weak) return null;
  let answers = 0;
  let right = 0;
  for (const t of weak.topics)
    if (t.topic === topic || t.topic.startsWith(`${topic}/`)) {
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

/** Saved positions from the layout file. */
function readPositions(raw: unknown): Map<string, Pt> {
  const out = new Map<string, Pt>();
  if (raw && typeof raw === "object")
    for (const [id, p] of Object.entries(raw as Record<string, unknown>))
      if (Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])) out.set(id, { x: p[0], y: p[1] });
  return out;
}

function radius(n: GraphNode): number {
  if (n.kind === "topic") return 5 + Math.min(18, Math.sqrt(n.size) * 2.2) + (n.parent ? 0 : 3);
  return n.kind === "idea" ? 5 : n.kind === "prop" ? 3 : 3.5;
}

const PROP = "prop:";
const short = (t: string, n = 48) => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t);

/** The learned graph: a dot for each idea taught in lessons, in its topic,
 *  with lines along their chains. Only the topics that hold taught ideas
 *  (and the topics they're inside) are kept, with the lines between them;
 *  notes, PDFs and suggested links belong to the material graph. */
function learnedGraph(g: Graph, k: Knowledge | null): Graph {
  if (!k?.propositions.length) return { ...g, nodes: [], edges: [] };
  const topics = new Map(g.nodes.filter((n) => n.kind === "topic").map((n) => [n.id, n]));
  const keep = new Set<string>();
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const have = new Set<string>();
  for (const p of k.propositions) {
    const home = topics.get(p.topic);
    if (!home) continue;
    for (let t: GraphNode | undefined = home; t && !keep.has(t.id); t = t.parent ? topics.get(t.parent) : undefined) keep.add(t.id);
    const id = PROP + p.id;
    have.add(p.id);
    nodes.push({ id, name: short(p.text), kind: "prop", subject: home.subject, parent: home.id, size: 0 });
    edges.push({ source: home.id, target: id, kind: "parent", weight: 1 });
  }
  for (const c of k.chains)
    for (let i = 1; i < c.steps.length; i++)
      if (have.has(c.steps[i - 1]) && have.has(c.steps[i])) edges.push({ source: PROP + c.steps[i - 1], target: PROP + c.steps[i], kind: "chain", weight: 1, label: i === 1 ? c.label : undefined });
  const kept = g.nodes.filter((n) => keep.has(n.id));
  const between = g.edges.filter((e) => e.kind !== "suggested" && keep.has(e.source) && keep.has(e.target));
  return { ...g, nodes: [...kept, ...nodes], edges: [...between, ...edges] };
}

// ---- Panel pieces -------------------------------------------------------------

function Slider({ label, knob, value, onChange, show, disabled }: { label: string; knob: Knob; value: number; onChange: (v: number) => void; show: string; disabled?: boolean }) {
  return (
    <label className={`graph-slider${disabled ? " is-disabled" : ""}`}>
      <span>{tr(label)}</span>
      <output>{show}</output>
      <input
        type="range"
        min={0}
        max={sliderMax(knob)}
        step={1}
        value={toPosition(knob, value)}
        disabled={disabled}
        aria-label={tr(label)}
        onChange={(e) => onChange(fromPosition(knob, Number(e.target.value)))}
      />
    </label>
  );
}

function Section({ id, title, prefs, toggle, onReset, children }: { id: string; title: string; prefs: Prefs; toggle: (id: string) => void; onReset?: () => void; children: React.ReactNode }) {
  const open = prefs.open.includes(id);
  return (
    <section className={`graph-section${open ? " is-open" : ""}`} data-section={id}>
      <h4>
        <button className="graph-section-toggle" aria-expanded={open} onClick={() => toggle(id)}>
          <span className="graph-caret">{open ? "▾" : "▸"}</span> {title}
        </button>
        {open && onReset && (
          <button className="link small graph-reset" onClick={onReset} title={tr("Put the {v0} settings back to how they started", { v0: title.toLowerCase() })}>
            {tr("Reset")}</button>
        )}
      </h4>
      {open && <div className="graph-section-body">{children}</div>}
    </section>
  );
}

interface Folder {
  id: string;
  name: string;
  children: Folder[];
}

function FolderTree({ folders, ticked, onTick, depth = 0 }: { folders: Folder[]; ticked: string[]; onTick: (id: string, on: boolean) => void; depth?: number }) {
  const [open, setOpen] = useState<string[]>([]);
  return (
    <ul className="graph-folders">
      {folders.map((f) => {
        const isOpen = open.includes(f.id);
        const inTicked = ticked.some((t) => t !== f.id && within(f.id, t));
        return (
          <li key={f.id}>
            <div className="graph-folder-row" style={{ paddingLeft: depth * 14 }}>
              {f.children.length ? (
                <button className="graph-caret-button" aria-label={isOpen ? tr("Close {name}", { name: f.name }) : tr("Open {name}", { name: f.name })} onClick={() => setOpen(isOpen ? open.filter((x) => x !== f.id) : [...open, f.id])}>
                  {isOpen ? "▾" : "▸"}
                </button>
              ) : (
                <span className="graph-caret-button" />
              )}
              <label className="checkbox">
                <input type="checkbox" checked={ticked.includes(f.id) || inTicked} disabled={inTicked} onChange={(e) => onTick(f.id, e.target.checked)} /> {f.name}
              </label>
            </div>
            {isOpen && f.children.length > 0 && <FolderTree folders={f.children} ticked={ticked} onTick={onTick} depth={depth + 1} />}
          </li>
        );
      })}
    </ul>
  );
}

// ---- The view ---------------------------------------------------------------------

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
  const toggleSection = (id: string) => setPrefs({ open: prefs.open.includes(id) ? prefs.open.filter((x) => x !== id) : [...prefs.open, id] });

  const [graph, setGraph] = useState<Graph | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [weak, setWeak] = useState<WeakAreas | null>(null);
  const [query, setQuery] = useState("");
  const [walk, setWalk] = useState(-1);
  const [local, setLocal] = useState<string>(focus);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuEntry[] } | null>(null);
  const [hoverEdge, setHoverEdge] = useState<GraphEdge | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [card, setCard] = useState<{ id: string; x: number; y: number } | null>(null);
  const [ideas, setIdeas] = useState<ConceptMap | null>(null);
  const [showIdeas, setShowIdeas] = useState(false);
  const [taught, setTaught] = useState<Knowledge | null>(null);
  const [taughtVersion, setTaughtVersion] = useState(0);
  const [picks, setPicks] = useState<string[]>([]);
  const [mapping, setMapping] = useState(false);
  const [ideasCost, setIdeasCost] = useState("");

  useEffect(() => setLocal(focus), [focus]);

  // ---- The library's graph settings and dot positions ----

  const [settings, setSettingsState] = useState<GraphSettings>(DEFAULT_SETTINGS);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  // Each view keeps its own dot positions, so a topic can sit in one place
  // among your material and in another among what you've learned.
  const savedBy = useRef<Record<GraphKind, Map<string, Pt>>>({ material: new Map(), learned: new Map() });
  /** The view whose dots the engine holds now. */
  const engineView = useRef<GraphKind>(prefs.view);
  const [layoutLoaded, setLayoutLoaded] = useState(false);
  useEffect(() => {
    api
      .graphLayout()
      .then((raw) => {
        const r = (raw ?? {}) as { settings?: unknown; positions?: unknown; learnedPositions?: unknown };
        setSettingsState(cleanSettings(r.settings));
        savedBy.current = { material: readPositions(r.positions), learned: readPositions(r.learnedPositions) };
      })
      .catch(() => undefined)
      .finally(() => setLayoutLoaded(true));
  }, []);

  const rendererRef = useRef<GraphRenderer | null>(null);
  const saveTimer = useRef(0);
  /** Remembers where the engine's dots are, for the view they belong to. */
  const keepPositions = useCallback(() => {
    const r = rendererRef.current;
    if (r) for (const [id, p] of r.positions()) savedBy.current[engineView.current].set(id, p);
  }, []);
  const saveSoon = useCallback(() => {
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      keepPositions();
      const out = (m: Map<string, Pt>) => {
        const o: Record<string, [number, number]> = {};
        for (const [id, p] of m) o[id] = [Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10];
        return o;
      };
      api
        .saveGraphLayout({ version: 1, settings: settingsRef.current, positions: out(savedBy.current.material), learnedPositions: out(savedBy.current.learned) })
        .catch(() => undefined);
    }, 600);
  }, [keepPositions]);
  useEffect(() => () => window.clearTimeout(saveTimer.current), []);

  const change = (fn: (s: GraphSettings) => GraphSettings) => {
    setSettingsState((cur) => cleanSettings(fn(cur)));
    saveSoon();
  };
  const set = <S extends keyof GraphSettings>(section: S, values: Partial<GraphSettings[S]>) => change((s) => ({ ...s, [section]: { ...s[section], ...values } }));
  const resetSection = (section: keyof GraphSettings) => change((s) => ({ ...s, [section]: DEFAULT_SETTINGS[section] }));

  // ---- Key ideas ----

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

  useEffect(() => {
    let cancelled = false;
    setIdeasCost("");
    if (!local || ideas || !actions.ai.ready || !isTopicId(local)) return;
    api
      .topicMaterial(local)
      .then(async (material) => {
        if (!material.trim()) return !cancelled && setIdeasCost(tr("There's no material in this topic to read yet."));
        const e = await ai.estimateConcepts(baseName(local), material);
        if (cancelled) return;
        const over = e.remainingUsd !== null && e.maxCostUsd > e.remainingUsd;
        setIdeasCost(
          over
            ? tr("Could cost up to {cost}, more than the {left} left in your spending limit.", { cost: money(e.maxCostUsd), left: money(Math.max(0, e.remainingUsd ?? 0)) })
            : isTiny(e.maxCostUsd)
              ? tr("Costs {cost}.", { cost: money(e.maxCostUsd) })
              : tr("Could cost up to {cost}.", { cost: money(e.maxCostUsd) }),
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
      if (!material.trim()) throw new Error(tr("There's no material in this topic to read yet."));
      const e = await ai.estimateConcepts(baseName(local), material);
      if (e.remainingUsd !== null && e.maxCostUsd > e.remainingUsd)
        throw new Error(tr("That could take you past your spending limit ({v0} left), so it wasn't sent.", { v0: money(Math.max(0, e.remainingUsd)) }));
      const r = await ai.concepts(baseName(local), material);
      const map = { ideas: r.ideas, links: r.links };
      await api.saveConceptMap(local, map);
      setIdeas(map);
      setShowIdeas(true);
      actions.refresh();
      d.toast(tr("Saved {length} key ideas as a note in {v1}", { length: map.ideas.length, v1: baseName(local) }));
    } catch (e) {
      d.toast(String((e as Error)?.message ?? e), true);
    } finally {
      actions.aiSpent();
      setMapping(false);
    }
  };

  // ---- The graph ----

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
  useEffect(() => onEvent("knowledge-updated", () => setTaughtVersion((v) => v + 1)), []);
  useEffect(() => {
    if (prefs.view !== "learned") return setTaught(null);
    let live = true;
    knowledge.get().then(
      (k) => live && setTaught(k),
      () => live && setTaught(null),
    );
    return () => {
      live = false;
    };
  }, [prefs.view, actions.version, taughtVersion]);
  const learned = prefs.view === "learned";
  const full = useMemo(() => (graph ? (learned ? learnedGraph(graph, taught) : graph) : null), [graph, taught, learned]);
  const propOf = (id: string) => (id.startsWith(PROP) ? taught?.propositions.find((p) => PROP + p.id === id) : undefined);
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

  const folders = useMemo(() => {
    const topics = (graph?.nodes ?? []).filter((n) => n.kind === "topic");
    const byId = new Map<string, Folder>(topics.map((n) => [n.id, { id: n.id, name: n.name, children: [] }]));
    const roots: Folder[] = [];
    for (const n of topics) {
      const f = byId.get(n.id)!;
      const parent = n.parent ? byId.get(n.parent) : undefined;
      if (parent) parent.children.push(f);
      else roots.push(f);
    }
    return roots;
  }, [graph]);
  const ticked = useMemo(() => prefs.folders.filter((f) => graph?.nodes.some((n) => n.id === f)), [prefs.folders, graph]);

  // What's shown, after the filters, the "connected to one topic" view and the search.
  const shown = useMemo(() => {
    const graph = full;
    if (!graph) return null;
    let nodes = graph.nodes.filter((n) => !ticked.length || ticked.some((t) => within(n.id, t)));
    let ids = new Set(nodes.map((n) => n.id));
    const topicIds = new Set(graph.nodes.filter((n) => n.kind === "topic").map((n) => n.id));
    // Turning off lines to the topics inside keeps the lines from notes to their topic.
    const lines = graph.edges.filter((e) => ids.has(e.source) && ids.has(e.target) && (e.kind !== "parent" || prefs.inside || !topicIds.has(e.target)));
    const solid = lines.filter((e) => e.kind !== "suggested");
    if (local && ids.has(local)) {
      const near = new Set([local]);
      let frontier = [local];
      for (let i = 0; i < prefs.depth; i++) {
        const next: string[] = [];
        for (const e of solid)
          for (const [a, b] of [
            [e.source, e.target],
            [e.target, e.source],
          ])
            if (frontier.includes(a) && !near.has(b)) {
              near.add(b);
              next.push(b);
            }
        frontier = next;
      }
      for (const e of lines) if (e.kind === "suggested" && (e.source === local || e.target === local)) near.add(e.source === local ? e.target : e.source);
      nodes = nodes.filter((n) => near.has(n.id));
      ids = near;
    }
    if (!prefs.orphans) {
      const linked = new Set(solid.filter((e) => ids.has(e.source) && ids.has(e.target)).flatMap((e) => [e.source, e.target]));
      nodes = nodes.filter((n) => linked.has(n.id) || n.id === local);
    }
    // The search narrows what's left, after deciding what has links, so a
    // match never disappears because what it's linked to doesn't match.
    const q = fold(query.trim());
    if (q) nodes = nodes.filter((n) => fold(n.name).includes(q));
    ids = new Set(nodes.map((n) => n.id));
    const edges = lines.filter((e) => ids.has(e.source) && ids.has(e.target) && (e.kind !== "suggested" || prefs.suggested));
    // Zoomed into a topic: its key ideas as small dots around it.
    if (!learned && local && showIdeas && ideas && ids.has(local)) {
      const home = graph.nodes.find((n) => n.id === local)!;
      const idOf = (name: string) => `${local}#idea:${name}`;
      const linked = new Set(ideas.links.flatMap((l) => [l.from, l.to]));
      for (const i of ideas.ideas) {
        nodes = [...nodes, { id: idOf(i.name), name: i.name, kind: "idea", subject: home.subject, parent: local, size: 0 }];
        if (!linked.has(i.name) || ideas.links.every((l) => l.to !== i.name)) edges.push({ source: local, target: idOf(i.name), kind: "parent", weight: 1 });
      }
      for (const l of ideas.links) edges.push({ source: idOf(l.from), target: idOf(l.to), kind: "idea", weight: 1, label: l.label });
    }
    return { nodes, edges };
  }, [full, learned, prefs.inside, prefs.depth, prefs.orphans, prefs.suggested, ticked, query, local, showIdeas, ideas]);

  // Search results, and matches the filters are hiding.
  const q = fold(query.trim());
  const results = useMemo(() => (q && shown ? shown.nodes.filter((n) => n.kind !== "idea").slice(0, 8) : []), [q, shown]);
  const hiddenMatches = useMemo(() => (q && graph && shown ? full!.nodes.filter((n) => fold(n.name).includes(q)).length - shown.nodes.filter((n) => n.kind !== "idea").length : 0), [q, graph, full, shown]);
  useEffect(() => setWalk(-1), [query]);

  const suggestions = useMemo(() => {
    const all = (shown?.edges ?? []).filter((e) => e.kind === "suggested");
    const pick = (selected && !selected.includes("#idea:") ? selected : null) ?? (local || null);
    return (pick ? all.filter((e) => e.source === pick || e.target === pick) : all).slice(0, 12);
  }, [shown, selected, local]);

  // What the engine draws: colors, groups and levels.
  const drawn = useMemo(() => {
    if (!shown) return null;
    const by = settings.groups.by;
    const groupOf = (n: GraphNode): string | null => {
      if (by === "none") return null;
      if (by === "subject") return `s:${n.subject}`;
      if (n.kind === "idea" || n.kind === "prop") return `t:${n.parent}`;
      return `t:${n.parent ?? n.id}`;
    };
    const lvFrom = settings.orientation.levels;
    const lv = levels(
      shown.nodes.map((n) => n.id),
      shown.edges.filter((e) => isLevelLine(e.kind, lvFrom)),
    );
    // Topics marked as circles: each dot sits in the nearest open circle
    // it's inside (a taught idea in the circle of its topic, too). A folded
    // circle is one dot, standing in for everything inside it, with its
    // lines. While searching, every circle is open so matches can show.
    const parentOf = new Map((full?.nodes ?? []).map((n) => [n.id, n.parent]));
    const marked = shown.nodes.filter((n) => n.kind === "topic" && n.circle).map((n) => n.id);
    const folded = new Set(query.trim() ? [] : marked.filter((id) => !prefs.unfolded.includes(id)));
    const circles = new Set(marked.filter((id) => !folded.has(id)));
    const withinOf = (n: GraphNode): string | null => {
      for (let p = n.parent; p; p = parentOf.get(p) ?? null) if (circles.has(p)) return p;
      return null;
    };
    /** The outermost folded circle a dot is hidden in, if any. */
    const hiddenIn = new Map<string, string>();
    if (folded.size)
      for (const n of shown.nodes) {
        let rep: string | null = null;
        for (let p = n.parent; p; p = parentOf.get(p) ?? null) if (folded.has(p)) rep = p;
        if (rep) hiddenIn.set(n.id, rep);
      }
    const inside = new Map<string, number>();
    for (const rep of hiddenIn.values()) inside.set(rep, (inside.get(rep) ?? 0) + 1);
    const nodes: DrawNode[] = shown.nodes.filter((n) => !hiddenIn.has(n.id)).map((n) => ({
      id: n.id,
      name: n.name,
      kind: n.kind,
      group: groupOf(n),
      level: lv.get(n.id) ?? 0,
      circle: circles.has(n.id),
      folded: folded.has(n.id) ? (inside.get(n.id) ?? 0) : undefined,
      within: circles.size ? withinOf(n) : null,
      r: circles.has(n.id) ? 2 : folded.has(n.id) ? Math.min(30, 9 + Math.sqrt(inside.get(n.id) ?? 0) * 2.4) : radius(n),
      color:
        prefs.color === "known" && n.kind === "topic"
          ? knownColor(knownness(weak, n.id), (v) => v)
          : n.kind === "topic" || n.kind === "idea" || n.kind === "prop"
            ? subjectColor(n.subject)
            : "--text-muted",
    }));
    const groupIds = [...new Set(nodes.map((n) => n.group).filter((g): g is string => !!g))];
    // A topic's group takes its subject's color, so it matches its dots.
    const subjectOf = new Map(shown.nodes.map((n) => [n.id, n.subject]));
    const groups: DrawGroup[] = groupIds.map((g) => ({
      id: g,
      name: g.startsWith("s:") ? g.slice(2) : baseName(g.slice(2)),
      color: subjectColor(g.startsWith("s:") ? g.slice(2) : (subjectOf.get(g.slice(2)) ?? g.slice(2).split("/")[0])),
    }));
    // Lines to dots in a folded circle go to the folded circle instead.
    const merged = new Map<string, DrawEdge>();
    for (const e of shown.edges) {
      const source = hiddenIn.get(e.source) ?? e.source;
      const target = hiddenIn.get(e.target) ?? e.target;
      if (source === target) continue;
      const key = `${source}|${target}|${e.kind}`;
      const had = merged.get(key);
      if (had) had.weight += e.weight;
      else merged.set(key, { source, target, kind: e.kind, weight: e.weight, label: hiddenIn.size && (source !== e.source || target !== e.target) ? undefined : e.label });
    }
    const edges = [...merged.values()];
    return { nodes, edges, groups, hiddenIn };
  }, [shown, full, query, prefs.unfolded, settings.groups.by, settings.orientation.levels, prefs.color, weak, subjectColor]);

  /** Opens a folded circle, with what's inside it starting where the folded dot is. */
  const unfoldCircle = (id: string) => {
    keepPositions();
    const saved = savedBy.current[engineView.current];
    const at = saved.get(id);
    const inner = [...(drawn?.hiddenIn ?? [])].filter(([, rep]) => rep === id).map(([n]) => n);
    const known = inner.map((n) => saved.get(n)).filter((p): p is Pt => !!p);
    if (at && known.length) {
      const mx = known.reduce((t, p) => t + p.x, 0) / known.length;
      const my = known.reduce((t, p) => t + p.y, 0) / known.length;
      for (const n of inner) {
        const p = saved.get(n);
        if (p) saved.set(n, { x: p.x - mx + at.x, y: p.y - my + at.y });
      }
    }
    setCard(null);
    setPrefs({ unfolded: [...prefs.unfolded.filter((x) => x !== id), id] });
  };
  const foldCircle = (id: string) => {
    setCard(null);
    setSelected(null);
    setPrefs({ unfolded: prefs.unfolded.filter((x) => x !== id && !within(x, id)) });
  };

  // ---- The engine ----

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const handlers = useRef({
    select: (_id: string | null, _at: Pt) => {},
    open: (_id: string, _newTab?: boolean) => {},
    context: (_id: string | null, _at: Pt) => {},
  });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const r = new GraphRenderer(canvas, settingsRef.current, {
      select: (id, at) => handlers.current.select(id, at),
      open: (id, newTab) => handlers.current.open(id, newTab),
      context: (id, at) => handlers.current.context(id, at),
      cameraMoved: () => setCard(null),
      settled: () => saveSoon(),
    });
    rendererRef.current = r;
    return () => {
      r.destroy();
      rendererRef.current = null;
    };
  }, [saveSoon]);

  useEffect(() => rendererRef.current?.setSettings(settings), [settings]);
  useEffect(() => rendererRef.current?.setHighlight(selected, hoverEdge), [selected, hoverEdge]);

  // Hand the engine new data, fitting the view when what's shown changes a lot.
  const fitKey = `${prefs.view}|${local}|${prefs.depth}|${showIdeas && !!ideas}|${ticked.join(",")}|${prefs.notes}`;
  const lastFit = useRef<string | null>(null);
  const lastShape = useRef("");
  useEffect(() => {
    const r = rendererRef.current;
    if (!r || !drawn || !layoutLoaded) return;
    const fit = lastFit.current !== fitKey;
    lastFit.current = fitKey;
    // Regrouping or new levels: let the dots find their new places.
    const shape = `${settings.groups.by}|${settings.orientation.levels}`;
    const heat = lastShape.current && lastShape.current !== shape ? 0.5 : 0;
    lastShape.current = shape;
    // Switching views starts from the other view's own positions.
    const switched = engineView.current !== prefs.view;
    if (switched) keepPositions();
    engineView.current = prefs.view;
    r.setData(drawn.nodes, drawn.edges, drawn.groups, savedBy.current[prefs.view], { fit: fit || switched, heat, fresh: switched, propNames: learned ? "zoom" : "hover" });
  }, [drawn, layoutLoaded]); // eslint-disable-line react-hooks/exhaustive-deps

  // Ctrl+F searches the graph while it's showing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.key.toLowerCase() !== "f") return;
      if (!wrapRef.current?.offsetParent) return;
      e.preventDefault();
      setPrefs({ panel: true });
      setTimeout(() => {
        searchRef.current?.focus();
        searchRef.current?.select();
      });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }); // eslint-disable-line react-hooks/exhaustive-deps

  // For the browser preview's tests.
  useEffect(() => {
    if (inTauri) return;
    (window as unknown as Record<string, unknown>).__studyaidGraph = {
      dots: () => rendererRef.current?.dots() ?? [],
      edges: () => (shown?.edges ?? []).map((e) => ({ ...e })),
      settle: () => rendererRef.current?.settle(),
      fit: () => rendererRef.current?.fit(true),
      settings: () => settingsRef.current,
      zoom: () => rendererRef.current?.zoom(),
      regions: () => rendererRef.current?.hasRegions(),
    };
  });

  // ---- Acting on dots ----

  const nodeById = (id: string) => shown?.nodes.find((n) => n.id === id);
  const openNode = (n: GraphNode, newTab = false) => {
    if (n.kind === "idea") return;
    if (n.kind === "prop") return actions.open(n.parent ?? "", { kind: "ideas", newTab });
    if (n.kind === "topic") actions.open(n.id, { kind: "topic", newTab });
    else actions.open(n.id, { newTab });
  };
  const showCard = (id: string, at?: Pt) => {
    const wrap = wrapRef.current?.getBoundingClientRect();
    const p = rendererRef.current?.screenOf(id);
    if (!wrap || !p) return;
    void at;
    setCard({ id, x: p.x - wrap.left, y: p.y - wrap.top + p.r + 8 });
  };
  const choose = (id: string) => {
    setSelected(id);
    setCard(null);
    rendererRef.current?.centerOn(id);
    window.setTimeout(() => showCard(id), 420);
  };
  const togglePick = (id: string) => setPicks((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const deleteProp = async (id: string) => {
    const p = propOf(id);
    if (!p) return;
    if (!(await d.confirm(tr("Delete this idea?"), tr("“{text}” will be taken out of the graph and any chains it's in.", { text: p.text }), { confirm: tr("Delete"), danger: true }))) return;
    try {
      await knowledge.remove(p.id);
      setCard(null);
      setPicks((x) => x.filter((y) => y !== id));
      setTaughtVersion((v) => v + 1);
    } catch (e) {
      d.toast(String((e as Error)?.message ?? e), true);
    }
  };
  const pickedProps = picks.map(propOf).filter((p): p is NonNullable<typeof p> => !!p);
  const learnPicks = () => {
    if (!pickedProps.length) return;
    // The lesson goes in the topic the picked ideas share most.
    const count = new Map<string, number>();
    for (const p of pickedProps) count.set(p.topic, (count.get(p.topic) ?? 0) + 1);
    const topic = [...count.entries()].sort((a, b) => b[1] - a[1])[0][0];
    actions.learn(topic, { focus: pickedProps.map((p) => p.text) });
    setPicks([]);
  };
  const practicePicks = () => {
    if (!pickedProps.length) return;
    const count = new Map<string, number>();
    for (const p of pickedProps) count.set(p.topic, (count.get(p.topic) ?? 0) + 1);
    const topic = [...count.entries()].sort((a, b) => b[1] - a[1])[0][0];
    actions.practiceWithTutor(topic, { about: "These ideas from my graph", focus: pickedProps.map((p) => p.text) });
    setPicks([]);
  };
  const nodeMenu = (n: GraphNode, x: number, y: number) => {
    const items: MenuEntry[] = [];
    if (n.kind === "prop") {
      items.push(
        { label: picks.includes(n.id) ? tr("Take out of lesson picks") : tr("Add to lesson picks"), onClick: () => togglePick(n.id) },
        { label: tr("All ideas in this topic"), onClick: () => openNode(n) },
        "separator",
        { label: tr("Delete this idea…"), onClick: () => void deleteProp(n.id) },
      );
      return setMenu({ x, y, items });
    }
    if (n.kind !== "idea") items.push({ label: tr("Open"), onClick: () => openNode(n) }, { label: tr("Open in new tab"), onClick: () => openNode(n, true) });
    if (n.kind === "topic") {
      items.push(
        { label: tr("Show only what's connected to it"), onClick: () => setLocal(n.id) },
        {
          label: tr("Zoom into its key ideas"),
          onClick: () => {
            setLocal(n.id);
            setShowIdeas(true);
          },
        },
        { label: tr("Prerequisite view"), onClick: () => actions.prereqView(n.id) },
        ...(n.circle
          ? [
              drawn?.nodes.some((x) => x.id === n.id && x.folded !== undefined)
                ? { label: tr("Open the circle"), onClick: () => unfoldCircle(n.id) }
                : { label: tr("Fold the circle"), onClick: () => foldCircle(n.id) },
            ]
          : []),
        n.circle
          ? { label: tr("Unmark as topic"), hint: tr("Show it as a dot in the graph again"), onClick: () => markCircle(n.id, false) }
          : { label: tr("Mark as topic"), hint: tr("Show it in the graph as a circle around everything inside it"), onClick: () => markCircle(n.id, true) },
        "separator",
        { label: tr("Review prerequisites…"), onClick: () => actions.reviewPrereqs(n.id) },
      );
    }
    setMenu({ x, y, items });
  };
  handlers.current = {
    select: (id, at) => {
      setMenu(null);
      // A click on a folded circle opens it up.
      if (id && drawn?.nodes.some((n) => n.id === id && n.folded !== undefined)) return unfoldCircle(id);
      setSelected(id);
      if (id) showCard(id, at);
      else setCard(null);
    },
    open: (id, newTab) => {
      const n = nodeById(id);
      if (n) openNode(n, newTab);
    },
    context: (id, at) => {
      const n = id ? nodeById(id) : undefined;
      setCard(null);
      if (n) {
        setSelected(n.id);
        nodeMenu(n, at.x, at.y);
      } else
        setMenu({
          x: at.x,
          y: at.y,
          items: [
            { label: tr("Fit everything in view"), onClick: () => rendererRef.current?.fit() },
            { label: tr("Lay the graph out again"), onClick: relayout },
          ],
        });
    },
  };

  const markCircle = (topic: string, on: boolean) =>
    void api
      .setTopicCircle(topic, on)
      .then(() => actions.refresh())
      .catch((e) => d.toast(String(e?.message ?? e), true));

  const relayout = () => {
    savedBy.current[engineView.current] = new Map();
    rendererRef.current?.relayout();
    saveSoon();
  };

  useEffect(() => {
    if (card && !shown?.nodes.some((n) => n.id === card.id)) setCard(null);
  }, [shown, card]);

  const accept = async (e: GraphEdge) => {
    try {
      await api.addRelated(e.source, e.target);
      d.toast(tr("Linked {v0} and {v1}", { v0: baseName(e.source), v1: baseName(e.target) }));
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
  const cardNode = card ? nodeById(card.id) : undefined;
  const S = settings;

  const kindLabel = (n: GraphNode) =>
    n.kind === "idea"
      ? tr("Key idea in {name}", { name: baseName(n.parent ?? "") })
      : n.kind === "prop"
        ? tr("Idea taught in {name}", { name: baseName(n.parent ?? "") })
        : n.kind === "topic" ? (n.parent ? tr("Topic in {name}", { name: n.parent }) : tr("Subject")) : n.kind === "note" ? tr("Note in {name}", { name: parentOf(n.id) }) : tr("File in {name}", { name: parentOf(n.id) });

  return (
    <div className="graph-view">
      <div className="graph-canvas" ref={wrapRef}>
        <canvas ref={canvasRef} className="graph-canvas" aria-label={tr("Topic graph")} />
        {error && <p className="graph-message ai-error">{error}</p>}
        {graph && !graph.nodes.length && !learned && <p className="graph-message muted">{tr("Add a subject and some topics, and they show up here.")}</p>}
        {learned && full && !full.nodes.length && (
          <p className="graph-message muted">{tr("Nothing learned yet. The ideas you're taught in lessons show up here, with lines along the chains they make.")}</p>
        )}
        <div className="graph-seg graph-switch" role="tablist" aria-label={tr("Which graph")}>
          {(
            [
              ["material", N_("Material"), N_("Your subjects, topics, notes and PDFs, and how they link")],
              ["learned", N_("Learned"), N_("The ideas taught in your lessons, in their topics, and the chains they make")],
            ] as const
          ).map(([view, label, title]) => (
            <button
              key={view}
              role="tab"
              aria-selected={prefs.view === view}
              className={prefs.view === view ? "is-active" : ""}
              title={tr(title)}
              onClick={() => {
                if (prefs.view === view) return;
                setSelected(null);
                setCard(null);
                setQuery("");
                setPrefs({ view });
              }}
            >
              {tr(label)}
            </button>
          ))}
        </div>
        <div className="graph-zoom">
          <button className="icon-button" title={tr("Zoom in")} onClick={() => rendererRef.current?.zoomBy(1.3)}>
            +
          </button>
          <button className="icon-button" title={tr("Zoom out")} onClick={() => rendererRef.current?.zoomBy(1 / 1.3)}>
            −
          </button>
          <button className="icon-button" title={tr("Fit everything in view")} onClick={() => rendererRef.current?.fit()}>
            ⤢
          </button>
          {!prefs.panel && (
            <button className="icon-button" title={tr("Show the graph settings")} onClick={() => setPrefs({ panel: true })}>
              ⚙
            </button>
          )}
        </div>
        <div className="graph-legend muted small">
          {learned && (
            <span>
              <i className="lg-line lg-chain" /> {" "}{tr("leads to")}</span>
          )}
          <span>
            <i className="lg-line" /> {" "}{learned ? tr("in topic") : tr("link")}</span>
          <span>
            <i className="lg-line lg-related" /> {" "}{tr("related")}</span>
          <span>
            <i className="lg-line lg-prereq" /> {" "}{tr("needed first")}</span>
          {prefs.suggested && !learned && (
            <span>
              <i className="lg-line lg-suggested" /> {" "}{tr("suggested")}</span>
          )}
        </div>
        {card && cardNode && (
          <div className="graph-card" style={{ left: card.x, top: card.y }} role="dialog" aria-label={cardNode.name}>
            <button className="icon-button graph-card-close" title={tr("Close")} onClick={() => setCard(null)}>
              ×
            </button>
            <b>{cardNode.name}</b>
            <div className="muted small">{kindLabel(cardNode)}</div>
            {cardNode.kind === "idea" && selectedIdea?.summary && <p className="small">{selectedIdea.summary}</p>}
            {cardNode.kind === "prop" &&
              (() => {
                const p = propOf(cardNode.id);
                return (
                  p && (
                    <>
                      {p.text !== cardNode.name && <p className="small">{p.text}</p>}
                      <div className="graph-card-sources small">
                        {tr("From")}{" "}
                        {p.sources.map((s, i) => (
                          <span key={i}>
                            {i > 0 && ", "}
                            <button className="link small" title={s.quote ? `“${s.quote}”` : s.path} data-nav onClick={() => actions.open(s.path)}>
                              {baseName(s.path).replace(/\.md$/, "")}
                            </button>
                          </span>
                        ))}
                      </div>
                    </>
                  )
                );
              })()}
            {cardNode.kind === "topic" &&
              (() => {
                const k = knownness(weak, cardNode.id);
                return (
                  <div className="muted small">
                    {k ? tr("{v0}% right over {answers} answer{v2}", { v0: Math.round(k.accuracy * 100), answers: k.answers, v2: k.answers === 1 ? "" : "s" }) : tr("No answers yet")}
                  </div>
                );
              })()}
            <div className="graph-card-buttons">
              {cardNode.kind === "prop" && (
                <>
                  <button className="small primary" onClick={() => togglePick(cardNode.id)}>
                    {picks.includes(cardNode.id) ? tr("Picked ✓") : tr("Add to lesson picks")}
                  </button>
                  <button className="small" onClick={() => openNode(cardNode)}>
                    {tr("All ideas here")}</button>
                  <button className="small danger" onClick={() => void deleteProp(cardNode.id)}>
                    {tr("Delete")}</button>
                </>
              )}
              {cardNode.kind !== "idea" && cardNode.kind !== "prop" && (
                <button className="small primary" onClick={() => openNode(cardNode)}>
                  {tr("Open")}</button>
              )}
              {cardNode.kind === "topic" && (
                <>
                  {local !== cardNode.id && (
                    <button className="small" onClick={() => setLocal(cardNode.id)}>
                      {tr("What's connected")}</button>
                  )}
                  {learned ? (
                    <button className="small" data-nav onClick={() => actions.ideasView(cardNode.id)}>
                      {tr("All ideas here")}</button>
                  ) : (
                    <button
                      className="small"
                      onClick={() => {
                        setLocal(cardNode.id);
                        setShowIdeas(true);
                      }}
                    >
                      {tr("Key ideas")}</button>
                  )}
                  <button className="small" data-nav onClick={() => actions.prereqView(cardNode.id)}>
                    {tr("Prerequisites")}</button>
                  {cardNode.circle && (
                    <button className="small" onClick={() => foldCircle(cardNode.id)}>
                      {tr("Fold the circle")}</button>
                  )}
                </>
              )}
            </div>
          </div>
        )}
        {pickedProps.length > 0 && (
          <div className="graph-picks">
            <b>{tr("Lesson picks")}</b>
            <ul>
              {pickedProps.map((p) => (
                <li key={p.id}>
                  <span>{short(p.text, 70)}</span>
                  <button className="pill-x" title={tr("Take out")} onClick={() => togglePick(PROP + p.id)}>
                    ×
                  </button>
                </li>
              ))}
            </ul>
            <div className="graph-card-buttons">
              <button className="small primary" onClick={learnPicks}>
                {tr("✦ Start a lesson on these")}</button>
              <button className="small" onClick={practicePicks}>
                {tr("✦ Practice these")}</button>
              <button className="small" onClick={() => setPicks([])}>
                {tr("Clear")}</button>
            </div>
          </div>
        )}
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
            <div className="graph-search">
              <input
                ref={searchRef}
                type="search"
                placeholder={tr("Search the graph")}
                aria-label={tr("Search the graph")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown" && results.length) {
                    e.preventDefault();
                    setWalk((w) => Math.min(results.length - 1, w + 1));
                  } else if (e.key === "ArrowUp" && results.length) {
                    e.preventDefault();
                    setWalk((w) => Math.max(0, w - 1));
                  } else if (e.key === "Enter" && results.length) {
                    e.preventDefault();
                    choose(results[Math.max(0, walk)].id);
                  } else if (e.key === "Escape") (e.target as HTMLInputElement).blur();
                }}
              />
              {q && (
                <div className="graph-results">
                  {results.length ? (
                    <ul>
                      {results.map((n, i) => (
                        <li key={n.id}>
                          <button className={i === walk ? "is-active" : ""} onClick={() => choose(n.id)} onMouseEnter={() => setWalk(i)}>
                            <span>{n.name}</span>
                            <span className="muted small">{n.parent ? baseName(n.parent) : tr("Subject")}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="muted small graph-no-match">{tr("Nothing here is called “{v0}”.", { v0: query.trim() })}</p>
                  )}
                  {hiddenMatches > 0 && (
                    <p className="muted small">
                      {tr("{hiddenMatches} more", { hiddenMatches })}{" "}{hiddenMatches === 1 ? "match is" : "matches are"} {" "}{tr("hidden by the filters.")}{" "}
                      <button
                        className="link small"
                        onClick={() => {
                          setLocal("");
                          setPrefs({ folders: [], orphans: true });
                        }}
                      >
                        {tr("Show everything")}</button>
                    </p>
                  )}
                </div>
              )}
            </div>
            <button className="icon-button" title={tr("Hide the graph settings")} onClick={() => setPrefs({ panel: false })}>
              ×
            </button>
          </div>
          {local ? (
            <div className="graph-local">
              <p>
                {tr("Showing what's connected to")}{" "}<b>{baseName(local)}</b>
              </p>
              <label className="field inline">
                <span>{tr("Steps away")}</span>
                <select value={prefs.depth} onChange={(e) => setPrefs({ depth: Number(e.target.value) })}>
                  {[1, 2, 3].map((n) => (
                    <option key={n}>{n}</option>
                  ))}
                </select>
              </label>
              <button onClick={() => setLocal("")}>{tr("Show everything")}</button>
            </div>
          ) : (
            selected &&
            graph?.nodes.some((n) => n.id === selected && n.kind === "topic") && (
              <div className="graph-local">
                <button onClick={() => setLocal(selected)}>{tr("Show only what's connected to {v0}", { v0: baseName(selected) })}</button>
              </div>
            )
          )}
          {!learned && local && isTopicId(local) && (
            <section className="graph-ideas">
              <h4>{tr("Key ideas in {v0}", { v0: baseName(local) })}</h4>
              {ideas ? (
                <>
                  <label className="checkbox">
                    <input type="checkbox" checked={showIdeas} onChange={(e) => setShowIdeas(e.target.checked)} /> {" "}{tr("Show its {length} key ideas", { length: ideas.ideas.length })}</label>
                  {selectedIdea ? (
                    <p className="small graph-idea">
                      <b>{selectedIdea.name}</b>
                      {selectedIdea.summary ? `: ${selectedIdea.summary}` : ""}
                    </p>
                  ) : (
                    showIdeas && <p className="muted small">{tr("Click an idea to read what it is.")}</p>
                  )}
                  <div className="graph-suggestion-buttons">
                    <button className="small" data-nav onClick={() => actions.open(`${local}/Key ideas.md`, { kind: "note" })}>
                      {tr("Open the note")}</button>
                    <button className="small" disabled={mapping || !actions.ai.ready} onClick={mapIdeas} title={tr("Read the topic again and make a new map")}>
                      {tr("✦ Map again")}</button>
                  </div>
                </>
              ) : (
                <>
                  <p className="muted small">
                    {tr("Your AI reads this topic's notes, cards and questions and maps its main ideas and how they connect. It's saved as a \"Key ideas\" note you can edit.")}</p>
                  <button className="primary small" disabled={mapping || !actions.ai.ready} onClick={mapIdeas}>
                    {mapping ? tr("Reading…") : tr("✦ Map its key ideas")}
                  </button>
                  <p className="muted small">{actions.ai.ready ? ideasCost : actions.ai.problem}</p>
                </>
              )}
            </section>
          )}
          <Section id="show" title={tr("Show")} prefs={prefs} toggle={toggleSection}>
            <label className="checkbox">
              <input type="checkbox" checked={prefs.inside} onChange={(e) => setPrefs({ inside: e.target.checked })} /> {" "}{tr("Lines to the topics inside")}</label>
            {!learned && (
              <>
                <label className="checkbox">
                  <input type="checkbox" checked={prefs.notes} onChange={(e) => setPrefs({ notes: e.target.checked })} /> {" "}{tr("Notes and PDFs")}</label>
                <label className="checkbox">
                  <input type="checkbox" checked={prefs.suggested} onChange={(e) => setPrefs({ suggested: e.target.checked })} /> {" "}{tr("Suggested links")}</label>
                <label className="checkbox">
                  <input type="checkbox" checked={prefs.orphans} onChange={(e) => setPrefs({ orphans: e.target.checked })} /> {" "}{tr("Topics with no links")}</label>
              </>
            )}
          </Section>
          <Section id="names" title={tr("Names")} prefs={prefs} toggle={toggleSection} onReset={() => resetSection("names")}>
            <p className="muted small">{tr("Untick a kind to hide its names. Its dots stay, and a dot's name shows when you point at it.")}</p>
            {(
              (learned
                ? [
                    ["topic", N_("Topics")],
                    ["prop", N_("Ideas taught in lessons")],
                  ]
                : [
                    ["topic", N_("Topics")],
                    ["file", N_("Notes and PDFs")],
                    ["idea", N_("Key ideas")],
                  ]) as ReadonlyArray<readonly [keyof GraphSettings["names"], string]>
            ).map(([key, label]) => (
              <label className="checkbox" key={key}>
                <input type="checkbox" checked={S.names[key]} onChange={(e) => set("names", { [key]: e.target.checked })} /> {" "}{tr(label)}</label>
            ))}
          </Section>
          <Section id="color" title={tr("Color by")} prefs={prefs} toggle={toggleSection}>
            <div className="graph-seg">
              <button className={prefs.color === "subject" ? "is-active" : ""} onClick={() => setPrefs({ color: "subject" })}>
                {tr("Subject")}</button>
              <button className={prefs.color === "known" ? "is-active" : ""} onClick={() => setPrefs({ color: "known" })}>
                {tr("How well I know it")}</button>
            </div>
            {prefs.color === "known" ? (
              <ul className="graph-subjects">
                <li>
                  <i style={{ background: "var(--success)" }} /> {" "}{tr("85% or more right")}</li>
                <li>
                  <i style={{ background: "var(--warning)" }} /> {" "}{tr("70 to 85%")}</li>
                <li>
                  <i style={{ background: "var(--danger)" }} /> {" "}{tr("under 70%")}</li>
                <li>
                  <i style={{ background: "var(--text-faint)" }} /> {" "}{tr("not enough answers yet")}</li>
              </ul>
            ) : (
              <ul className="graph-subjects">
                {subjects.map((s) => (
                  <li key={s}>
                    <i style={{ background: subjectColor(s) }} /> {s}
                  </li>
                ))}
              </ul>
            )}
          </Section>
          <Section id="folders" title={ticked.length ? tr("Folders ({length})", { length: ticked.length }) : tr("Folders")} prefs={prefs} toggle={toggleSection}>
            <p className="muted small">{tr("Tick folders to show only what's in them. Nothing ticked shows everything.")}</p>
            <FolderTree folders={folders} ticked={ticked} onTick={(id, on) => setPrefs({ folders: on ? [...ticked.filter((t) => !within(t, id)), id] : ticked.filter((t) => t !== id) })} />
            {ticked.length > 0 && (
              <button className="link small" onClick={() => setPrefs({ folders: [] })}>
                {tr("Show every folder")}</button>
            )}
          </Section>
          <Section id="display" title={tr("Display")} prefs={prefs} toggle={toggleSection} onReset={() => resetSection("display")}>
            {(
              [
                ["dotSize", N_("Dot size")],
                ["lineWidth", N_("Line thickness")],
                ["arrowSize", N_("Arrow size")],
                ["labelSize", N_("Name size")],
                ["labelZoom", N_("Names appear at zoom")],
              ] as const
            ).map(([key, label]) => (
              <Slider key={key} label={label} knob={KNOBS.display[key]} value={S.display[key]} show={showValue("display", key, S.display[key])} onChange={(v) => set("display", { [key]: v })} />
            ))}
            <p className="muted small">{tr("Zoomed out further than names appear, the group names show instead.")}</p>
          </Section>
          <Section id="groups" title={tr("Groups")} prefs={prefs} toggle={toggleSection} onReset={() => resetSection("groups")}>
            <label className="graph-select">
              <span>{tr("Group by")}</span>
              <select value={S.groups.by} onChange={(e) => set("groups", { by: e.target.value as GraphSettings["groups"]["by"] })}>
                <option value="subject">{tr("Subject")}</option>
                <option value="topic">{tr("The topic they're in")}</option>
                <option value="none">{tr("Nothing")}</option>
              </select>
            </label>
            <label className="checkbox">
              <input type="checkbox" checked={S.groups.colors} disabled={S.groups.by === "none"} onChange={(e) => set("groups", { colors: e.target.checked })} /> {" "}{tr("Background colors")}</label>
            {(
              [
                ["spread", N_("Spread")],
                ["softness", N_("Softness")],
                ["strength", N_("Strength")],
              ] as const
            ).map(([key, label]) => (
              <Slider
                key={key}
                label={label}
                knob={KNOBS.groups[key]}
                value={S.groups[key]}
                disabled={!S.groups.colors || S.groups.by === "none"}
                show={showValue("groups", key, S.groups[key])}
                onChange={(v) => set("groups", { [key]: v })}
              />
            ))}
            <label className="checkbox">
              <input type="checkbox" checked={S.groups.labels} disabled={S.groups.by === "none"} onChange={(e) => set("groups", { labels: e.target.checked })} /> {" "}{tr("Group names")}</label>
            <Slider
              label={tr("Group name size")}
              knob={KNOBS.groups.labelSize}
              value={S.groups.labelSize}
              disabled={!S.groups.labels || S.groups.by === "none"}
              show={showValue("groups", "labelSize", S.groups.labelSize)}
              onChange={(v) => set("groups", { labelSize: v })}
            />
          </Section>
          <Section id="physics" title={tr("Physics")} prefs={prefs} toggle={toggleSection} onReset={() => resetSection("physics")}>
            {(
              [
                ["repulsion", N_("Push apart")],
                ["linkPull", N_("Line pull")],
                ["linkLength", N_("Line length")],
                ["centerPull", N_("Pull to the middle")],
                ["groupPull", N_("Pull to the group")],
                ["friction", N_("Friction")],
              ] as const
            ).map(([key, label]) => (
              <Slider
                key={key}
                label={label}
                knob={KNOBS.physics[key]}
                value={S.physics[key]}
                disabled={key === "groupPull" && S.groups.by === "none"}
                show={showValue("physics", key, S.physics[key])}
                onChange={(v) => set("physics", { [key]: v })}
              />
            ))}
            <button className="small" onClick={relayout} title={tr("Forget where every dot is and lay the graph out from scratch")}>
              {tr("Lay the graph out again")}</button>
          </Section>
          <Section id="orientation" title={tr("Orientation")} prefs={prefs} toggle={toggleSection} onReset={() => resetSection("orientation")}>
            <div className="graph-seg">
              {(
                [
                  ["free", N_("Free")],
                  ["vertical", N_("Bottom up")],
                  ["radial", N_("Middle out")],
                ] as const
              ).map(([mode, label]) => (
                <button key={mode} className={S.orientation.mode === mode ? "is-active" : ""} onClick={() => set("orientation", { mode })}>
                  {tr(label)}
                </button>
              ))}
            </div>
            <p className="muted small">
              {S.orientation.mode === "free"
                ? tr("Dots go wherever the physics puts them.")
                : S.orientation.mode === "vertical"
                  ? tr("Foundations along the bottom, and what builds on them rising above.")
                  : tr("Foundations in the middle, and what builds on them in rings going out.")}
            </p>
            <label className="graph-select">
              <span>{tr("Levels from")}</span>
              <select disabled={S.orientation.mode === "free"} value={S.orientation.levels} onChange={(e) => set("orientation", { levels: e.target.value as GraphSettings["orientation"]["levels"] })}>
                <option value="both">{tr("Prerequisites and topics inside")}</option>
                <option value="prerequisites">{tr("Prerequisites only")}</option>
                <option value="inside">{tr("Topics inside only")}</option>
              </select>
            </label>
            <Slider
              label={tr("Pull to the level")}
              knob={KNOBS.orientation.strength}
              value={S.orientation.strength}
              disabled={S.orientation.mode === "free"}
              show={showValue("orientation", "strength", S.orientation.strength)}
              onChange={(v) => set("orientation", { strength: v })}
            />
            <Slider
              label={tr("Space between levels")}
              knob={KNOBS.orientation.spacing}
              value={S.orientation.spacing}
              disabled={S.orientation.mode === "free"}
              show={showValue("orientation", "spacing", S.orientation.spacing)}
              onChange={(v) => set("orientation", { spacing: v })}
            />
            <Slider
              label={tr("Inner ring size")}
              knob={KNOBS.orientation.innerRadius}
              value={S.orientation.innerRadius}
              disabled={S.orientation.mode !== "radial"}
              show={showValue("orientation", "innerRadius", S.orientation.innerRadius)}
              onChange={(v) => set("orientation", { innerRadius: v })}
            />
          </Section>
          {prefs.suggested && !learned && (
            <section className="graph-suggestions">
              <h4>
                {tr("Suggested links")}{selected && !selected.includes("#idea:") ? ` for ${baseName(selected)}` : local ? ` for ${baseName(local)}` : ""}
              </h4>
              {!suggestions.length ? (
                <p className="muted small">
                  {counts?.suggested ? tr("None here.") : tr("None yet. Topics that talk about the same things show up here once they have some notes, cards or questions.")}
                </p>
              ) : (
                <ul>
                  {suggestions.map((e) => (
                    <li key={`${e.source}|${e.target}`} onMouseEnter={() => setHoverEdge(e)} onMouseLeave={() => setHoverEdge(null)}>
                      <div>
                        <b>{baseName(e.source)}</b> {" "}{tr("and")}{" "}<b>{baseName(e.target)}</b>
                      </div>
                      {e.shared?.length ? <div className="muted small">{tr("Both mention")}{" "}{e.shared.join(", ")}</div> : null}
                      <div className="graph-suggestion-buttons">
                        <button className="small" onClick={() => accept(e)}>
                          {tr("Link them")}</button>
                        <button className="small" onClick={() => dismiss(e)}>
                          {tr("Dismiss")}</button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <p className="muted small">{tr("Found by comparing the words in each topic's material, on your computer. No AI is used.")}</p>
            </section>
          )}
          {counts && (
            <p className="muted small graph-count">
              {tr("{dots} dot", { dots: counts.dots })}{counts.dots === 1 ? "" : "s"}{tr(". Drag to move, scroll to zoom, click a dot for more, double-click to open it.")}</p>
          )}
        </aside>
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </div>
  );
}
