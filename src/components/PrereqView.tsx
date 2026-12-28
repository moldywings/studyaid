// Prerequisites: the bar on a topic page (what it needs first, what it
// leads to, related topics), the editor, and the prerequisite view, which
// lays a topic's chain out top down, foundations first, showing only the
// topics marked as prerequisites (not every subtopic).

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { api } from "../lib/api";
import { baseName } from "../lib/paths";
import type { ChainStep, GraphEdge, TopicLinks, TreeNode, WeakAreas } from "../lib/types";
import { knownness } from "./GraphView";
import type { WorkspaceActions } from "./Workspace";

import FolderPicker from "./FolderPicker";
import { pathPicks } from "../lib/pickers";
import { tr } from "../i18n";
const within = (inner: string, outer: string) => inner === outer || inner.startsWith(`${outer}/`);
const WEAK = 0.7;
const pct = (x: number) => `${Math.round(x * 100)}%`;

function allTopics(nodes: TreeNode[], out: string[] = []): string[] {
  for (const n of nodes)
    if (n.kind === "topic") {
      out.push(n.path);
      allTopics(n.children, out);
    }
  return out;
}

function findNode(nodes: TreeNode[], path: string): TreeNode | null {
  for (const n of nodes) {
    if (n.path === path) return n;
    const hit = findNode(n.children, path);
    if (hit) return hit;
  }
  return null;
}

function cardsIn(n: TreeNode | null): number {
  return n ? n.cardCount + n.children.reduce((s, c) => s + cardsIn(c), 0) : 0;
}

const isWeak = (k: { accuracy: number; answers: number } | null) => !!k && k.answers >= 3 && k.accuracy < WEAK;

/** Prerequisites you're weak in, when you're struggling with the topic itself
 *  (or, with `always`, whenever they're weak). */
export function weakFoundations(weak: WeakAreas | null, topic: string, chain: ChainStep[], always = false): ChainStep[] {
  if (!weak) return [];
  if (!always && !isWeak(knownness(weak, topic))) return [];
  return chain.filter((s) => isWeak(knownness(weak, s.topic)));
}

function Pill({ topic, actions, missing, onRemove }: { topic: string; actions: WorkspaceActions; missing?: boolean; onRemove?: () => void }) {
  return (
    <span className={`topic-pill${missing ? " is-missing" : ""}`} title={missing ? tr("There's no topic with this name yet") : topic.split("/").join(" › ")}>
      {missing ? (
        <span>{topic}</span>
      ) : (
        <button className="link" data-nav onClick={() => actions.open(topic, { kind: "topic" })}>
          {baseName(topic)}
        </button>
      )}
      {onRemove && (
        <button className="pill-x" title={tr("Remove")} onClick={onRemove}>
          ×
        </button>
      )}
    </span>
  );
}

/** The line on a topic page: needs first, leads to, related, and a hint
 *  when a prerequisite looks like the reason you're struggling. */
export function TopicLinksBar({ topic, tree, actions }: { topic: string; tree: TreeNode[]; actions: WorkspaceActions }) {
  const [links, setLinks] = useState<TopicLinks | null>(null);
  const [chain, setChain] = useState<ChainStep[]>([]);
  const [weak, setWeak] = useState<WeakAreas | null>(null);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    api.topicLinks(topic).then(setLinks).catch(() => setLinks(null));
    api.prerequisiteChain(topic, true).then(setChain).catch(() => setChain([]));
    api.weakAreas(90, null).then(setWeak).catch(() => setWeak(null));
  }, [topic, actions.version]);

  if (!links) return null;
  const hasPrereqs = links.prerequisites.length > 0 || links.inherited.length > 0 || chain.length > 0;
  const shaky = weakFoundations(weak, topic, chain);
  const removeRelated = async (other: string) => {
    await api.removeRelated(topic, other).catch(() => undefined);
    actions.refresh();
  };

  return (
    <div className="topic-links">
      <div className="topic-links-row">
        {(links.prerequisites.length > 0 || links.inherited.length > 0) && <span className="muted">{tr("Needs first:")}</span>}
        {links.prerequisites.map((p) => (
          <Pill key={p.text} topic={p.topic ?? p.text} missing={!p.topic} actions={actions} />
        ))}
        {links.inherited.map((p) => (
          <span key={p.topic} className="inherited" title={tr("Because {v0} needs it", { v0: baseName(p.from) })}>
            <Pill topic={p.topic} actions={actions} />
          </span>
        ))}
        <button className="link small" onClick={() => setEditing(true)}>
          {links.prerequisites.length ? tr("Edit") : tr("Add a Prerequisite")}
        </button>
        {hasPrereqs && (
          <>
            <button className="link small" data-nav onClick={() => actions.prereqView(topic)}>
              {tr("See the chain")}</button>
            <button className="link small" data-nav onClick={() => actions.reviewPrereqs(topic)}>
              {tr("Review prerequisites")}</button>
          </>
        )}
        {findNode(tree, topic)?.children.some((c) => c.kind === "topic") && (
          <button className="link small" data-nav onClick={() => actions.prereqView(topic, "inside")} title={tr("See how the topics inside {v0} connect", { v0: baseName(topic) })}>
            {tr("View Requisites")}</button>
        )}
        <span className="spacer" />
        <button className="link small" data-nav onClick={() => actions.graph(topic)} title={tr("This topic and what it's connected to, in the graph")}>
          {tr("⬡ View Graph")}</button>
      </div>
      {(links.neededBy.length > 0 || links.related.length > 0) && (
        <div className="topic-links-row">
          {links.neededBy.length > 0 && (
            <>
              <span className="muted">{tr("Leads to:")}</span>
              {links.neededBy.map((t) => (
                <Pill key={t} topic={t} actions={actions} />
              ))}
            </>
          )}
          {links.related.length > 0 && (
            <>
              <span className="muted">{tr("Related:")}</span>
              {links.related.map((r) => (
                <Pill key={r.text} topic={r.topic ?? r.text} missing={!r.topic} actions={actions} onRemove={r.topic ? () => removeRelated(r.topic!) : undefined} />
              ))}
            </>
          )}
        </div>
      )}
      {shaky.length > 0 && (
        <div className="weak-foundation">
          <b>{tr("Weak foundation?")}</b> {" "}{tr("You're missing questions here, and also in")}{" "}
          {shaky.map((s, i) => (
            <span key={s.topic}>
              {i > 0 && (i === shaky.length - 1 ? " and " : ", ")}
              <button className="link" data-nav onClick={() => actions.open(s.topic, { kind: "topic" })}>
                {baseName(s.topic)}
              </button>{" "}
              {tr("({v0} right)", { v0: pct(knownness(weak, s.topic)!.accuracy) })}</span>
          ))}
          {tr(", which come")}{shaky.length === 1 ? "s" : ""} {" "}{tr("before it. Going over")}{" "}{shaky.length === 1 ? "it" : "them"} {" "}{tr("first may help.")}{" "}
          <button className="small" data-nav onClick={() => actions.reviewPrereqs(topic)}>
            {tr("Review prerequisites")}</button>
        </div>
      )}
      {editing && (
        <PrereqEditor
          topic={topic}
          tree={tree}
          links={links}
          onChange={(l) => {
            setLinks(l);
            actions.refresh();
          }}
          onClose={() => setEditing(false)}
        />
      )}
    </div>
  );
}

/** Add and remove a topic's prerequisites. Loops are refused with a reason. */
export function PrereqEditor({
  topic,
  tree,
  links,
  onChange,
  onClose,
}: {
  topic: string;
  tree: TreeNode[];
  links: TopicLinks;
  onChange: (l: TopicLinks) => void;
  onClose: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [pick, setPick] = useState("");
  const [busy, setBusy] = useState(false);
  const current = links.prerequisites;
  const options = useMemo(
    () => allTopics(tree).filter((t) => !within(t, topic) && !within(topic, t) && !current.some((p) => p.topic === t)),
    [tree, topic, current],
  );

  const save = async (list: string[]) => {
    setBusy(true);
    setError(null);
    try {
      onChange(await api.setPrerequisites(topic, list));
      setPick("");
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    } finally {
      setBusy(false);
    }
  };
  const entries = current.map((p) => p.topic ?? p.text);

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal prereq-editor" role="dialog" aria-label={tr("Prerequisites")}>
        <div className="modal-header">
          <h2>{tr("What {v0} needs first", { v0: baseName(topic) })}</h2>
        </div>
        <p className="muted small">
          {tr("Pick the subjects or topics to know before this one, like Calculus 1 before Calculus 2. They're saved as the")}{" "}<code>{tr("prerequisites")}</code> {" "}{tr("property of the topic's note, so Obsidian shows them too. Topics inside {v0} need them as well.", { v0: baseName(topic) })}</p>
        {current.length === 0 ? (
          <p className="muted">{tr("No prerequisites yet.")}</p>
        ) : (
          <ul className="prereq-list">
            {current.map((p, i) => (
              <li key={p.text}>
                <span>
                  {p.topic ? p.topic.split("/").join(" › ") : p.text}
                  {!p.topic && <span className="muted small"> {" "}{tr("(no topic with this name yet)")}</span>}
                </span>
                <button className="small" disabled={busy} onClick={() => save(entries.filter((_, j) => j !== i))}>
                  {tr("Remove")}</button>
              </li>
            ))}
          </ul>
        )}
        {links.inherited.length > 0 && (
          <p className="muted small">
            {tr("Also needs")}{" "}{links.inherited.map((i) => baseName(i.topic)).join(", ")}{tr(", because")}{" "}
            {[...new Set(links.inherited.map((i) => baseName(i.from)))].join(" and ")} {links.inherited.length === 1 ? "does" : "do"}.
          </p>
        )}
        <div className="prereq-add">
          <FolderPicker options={pathPicks(options)} value={pick} onChange={setPick} placeholder={tr("Choose a topic…")} ariaLabel={tr("Topic to add")} />
          <button className="primary" disabled={!pick || busy} onClick={() => save([...entries, pick])}>
            {tr("Add")}</button>
        </div>
        {error && <p className="ai-error">{error}</p>}
        <div className="dialog-buttons">
          <button onClick={onClose}>{tr("Done")}</button>
        </div>
      </div>
    </div>
  );
}

type Box = { topic: string; level: number; outside?: boolean };
type Arrow = { from: string; to: string; why?: string[] };
type Layout = { boxes: Box[]; arrows: Arrow[] };
export type PrereqMode = "whole" | "direct" | "inside";

/** Give each topic a level by how many steps of prerequisites lie below it,
 *  so foundations end up at the top. `needs` maps a topic to what it needs;
 *  `order` is the left-to-right order inside a level. */
function levels(order: string[], needs: Map<string, string[]>, outside = new Set<string>()): Box[] {
  const level = new Map<string, number>();
  const visiting = new Set<string>();
  const lvl = (t: string): number => {
    if (level.has(t)) return level.get(t)!;
    if (visiting.has(t)) return 0;
    visiting.add(t);
    const v = Math.max(-1, ...(needs.get(t) ?? []).map(lvl)) + 1;
    visiting.delete(t);
    level.set(t, v);
    return v;
  };
  return order.map((t) => ({ topic: t, level: lvl(t), outside: outside.has(t) || undefined }));
}

/** The topics directly inside `topic`, and the prerequisites between them.
 *  A prerequisite set on a topic deeper down counts for the subtopic it's
 *  in, so Calculus 2 › Chapter 4 needing Calculus 1 › Exam 2 draws an arrow
 *  from Calculus 1 to Calculus 2. Prerequisites from outside `topic` show
 *  as dashed boxes. */
export function insideLayout(topic: string, tree: TreeNode[], edges: GraphEdge[]) {
  const node = findNode(tree, topic);
  const kids = (node?.children ?? []).filter((c) => c.kind === "topic").map((c) => c.path);
  const kidOf = (t: string) => kids.find((k) => within(t, k)) ?? null;
  const arrows = new Map<string, Arrow>();
  const outside: string[] = [];
  let deeper = 0;
  for (const e of edges) {
    if (e.kind !== "prerequisite") continue;
    const to = kidOf(e.target);
    if (!to) continue;
    let from = kidOf(e.source);
    if (from === to) {
      deeper++;
      continue;
    }
    if (!from) {
      if (within(e.source, topic) || within(topic, e.source)) continue;
      from = e.source;
      if (!outside.includes(from)) outside.push(from);
    }
    const key = `${from}>${to}`;
    const a = arrows.get(key) ?? { from, to, why: [] };
    if (e.source !== from || e.target !== to) a.why!.push(tr("{v0} needs {v1}", { v0: baseName(e.target), v1: baseName(e.source) }));
    arrows.set(key, a);
  }
  const needs = new Map<string, string[]>();
  for (const a of arrows.values()) needs.set(a.to, [...(needs.get(a.to) ?? []), a.from]);
  const linked = new Set([...arrows.values()].flatMap((a) => [a.from, a.to]));
  const connected = kids.filter((k) => linked.has(k));
  const loose = kids.filter((k) => !linked.has(k));
  const boxes = levels([...outside, ...connected], needs, new Set(outside));
  return { layout: { boxes, arrows: [...arrows.values()] } as Layout, loose, deeper, kids };
}

const W = 230;
const H = 74;
const GAP_X = 28;
const GAP_Y = 56;

type Point = { x: number; y: number };

/** Place the boxes in lines from the top, one line per level. A level too
 *  wide for `perLine` boxes takes several lines, so the chart fits the page. */
function place(boxes: Box[], perLine: number) {
  const byLevel = new Map<number, Box[]>();
  for (const b of boxes) byLevel.set(b.level, [...(byLevel.get(b.level) ?? []), b]);
  const lines: Box[][] = [];
  for (const level of [...byLevel.keys()].sort((a, b) => a - b)) {
    const all = byLevel.get(level)!;
    const count = Math.ceil(all.length / perLine);
    const size = Math.ceil(all.length / count);
    for (let i = 0; i < all.length; i += size) lines.push(all.slice(i, i + size));
  }
  const width = Math.max(1, ...lines.map((l) => l.length)) * (W + GAP_X) - GAP_X;
  const at = new Map<string, Point & { line: number }>();
  lines.forEach((l, line) => {
    const left = (width - (l.length * (W + GAP_X) - GAP_X)) / 2;
    l.forEach((b, i) => at.set(b.topic, { x: left + i * (W + GAP_X), y: line * (H + GAP_Y), line }));
  });
  return { lines, at, width, height: Math.max(1, lines.length) * (H + GAP_Y) - GAP_Y };
}

/** An arrow from the bottom of one box to the top of another. Where it
 *  passes other lines it goes through the gaps, never behind a box. */
function arrowPath({ lines, at }: ReturnType<typeof place>, from: string, to: string): string | null {
  const a = at.get(from);
  const b = at.get(to);
  if (!a || !b) return null;
  let x = a.x + W / 2;
  let y = a.y + H;
  const endX = b.x + W / 2;
  let d = `M ${x} ${y}`;
  const curve = (nx: number, ny: number) => {
    const mid = (y + ny) / 2;
    d += ` C ${x} ${mid}, ${nx} ${mid}, ${nx} ${ny}`;
    x = nx;
    y = ny;
  };
  for (let line = a.line + 1; line < b.line; line++) {
    const lefts = lines[line].map((o) => at.get(o.topic)!.x);
    const ideal = x + (endX - x) / (b.line - line + 1);
    const blocked = lefts.some((l) => ideal > l - GAP_X / 2 && ideal < l + W + GAP_X / 2);
    const gaps = lefts.flatMap((l) => [l - GAP_X / 2, l + W + GAP_X / 2]);
    const pass = blocked ? gaps.reduce((best, g) => (Math.abs(g - ideal) < Math.abs(best - ideal) ? g : best)) : ideal;
    const top = line * (H + GAP_Y);
    curve(pass, top);
    y = top + H;
    d += ` L ${x} ${y}`;
  }
  curve(endX, b.y - 2);
  return d;
}

/** Boxes from top to bottom with arrows between them. */
function BoxMap({
  layout,
  target,
  tree,
  weak,
  chain,
  actions,
  onInside,
}: {
  layout: Layout;
  target?: string;
  tree: TreeNode[];
  weak: WeakAreas | null;
  chain?: ChainStep[] | null;
  actions: WorkspaceActions;
  onInside?: (topic: string) => void;
}) {
  const [hover, setHover] = useState<string | null>(null);
  const room = useRef<HTMLDivElement>(null);
  const [perLine, setPerLine] = useState(4);
  useLayoutEffect(() => {
    const el = room.current;
    if (!el) return;
    // A hidden tab has no width: keep the layout it had.
    const measure = () => el.clientWidth > 0 && setPerLine(Math.max(1, Math.floor((el.clientWidth + GAP_X) / (W + GAP_X))));
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  const placed = useMemo(() => place(layout.boxes, perLine), [layout, perLine]);
  return (
    <div className="prereq-room" ref={room}>
      <div className="prereq-canvas" style={{ width: placed.width, height: placed.height }}>
        <svg className="prereq-arrows" width={placed.width} height={placed.height}>
          <defs>
            <marker id="prereq-head" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke" />
            </marker>
          </defs>
          {layout.arrows.map(({ from, to, why }) => {
            const d = arrowPath(placed, from, to);
            if (!d) return null;
            const outside = layout.boxes.find((b) => b.topic === from)?.outside;
            const lit = hover === from || hover === to;
            return (
              <path
                key={`${from}>${to}`}
                className={`prereq-arrow${lit ? " is-lit" : ""}${outside ? " is-outside" : ""}`}
                d={d}
                markerEnd="url(#prereq-head)"
              >
                <title>{[tr("{v0} comes before {v1}", { v0: baseName(from), v1: baseName(to) }), ...(why ?? [])].join("\n")}</title>
              </path>
            );
          })}
        </svg>
        {layout.boxes.map((b) => {
          const p = placed.at.get(b.topic)!;
          return (
            <TopicBox
              key={b.topic}
              topic={b.topic}
              style={{ left: p.x, top: p.y, width: W, height: H }}
              className={`${b.topic === target ? " is-target" : ""}${b.outside ? " is-outside" : ""}`}
              tree={tree}
              weak={weak}
              step={chain?.find((s) => s.topic === b.topic)}
              showPath={!!chain || b.outside}
              actions={actions}
              onHover={setHover}
              onInside={b.outside ? undefined : onInside}
            />
          );
        })}
      </div>
    </div>
  );
}

function TopicBox({
  topic,
  style,
  className = "",
  tree,
  weak,
  step,
  showPath,
  actions,
  onHover,
  onInside,
}: {
  topic: string;
  style?: CSSProperties;
  className?: string;
  tree: TreeNode[];
  weak: WeakAreas | null;
  step?: ChainStep;
  showPath?: boolean;
  actions: WorkspaceActions;
  onHover?: (t: string | null) => void;
  onInside?: (topic: string) => void;
}) {
  const k = knownness(weak, topic);
  const n = findNode(tree, topic);
  const subs = n?.children.filter((c) => c.kind === "topic").length ?? 0;
  return (
    <div
      role="button"
      tabIndex={0}
      data-nav
      className={`prereq-box${className}${isWeak(k) ? " is-weak" : ""}${onInside && subs > 0 ? " has-inside" : ""}`}
      style={style}
      onMouseEnter={() => onHover?.(topic)}
      onMouseLeave={() => onHover?.(null)}
      onClick={() => actions.open(topic, { kind: "topic" })}
      onKeyDown={(e) => e.key === "Enter" && actions.open(topic, { kind: "topic" })}
      title={topic.split("/").join(" › ")}
    >
      <span className="prereq-name">{baseName(topic)}</span>
      <span className="muted small">
        {showPath && topic.includes("/") ? `${topic.split("/").slice(0, -1).join(" › ")} · ` : ""}
        {tr("{v0} card", { v0: cardsIn(n) })}{cardsIn(n) === 1 ? "" : "s"}
        {step && step.depth > 1 ? tr(" · {depth} steps back", { depth: step.depth }) : ""}
      </span>
      <span className="small prereq-known">
        {k && k.answers >= 3 ? (
          <>
            <i className={isWeak(k) ? "dot-weak" : k.accuracy >= 0.85 ? "dot-good" : "dot-ok"} /> {tr("{v0} right", { v0: pct(k.accuracy) })}</>
        ) : (
          <span className="muted">{tr("not practiced yet")}</span>
        )}
      </span>
      {onInside && subs > 0 && (
        <button
          className="prereq-inside small"
          data-nav
          title={tr("See how the topics inside {v0} connect", { v0: baseName(topic) })}
          onClick={(e) => {
            e.stopPropagation();
            onInside(topic);
          }}
        >
          {tr("Inside ›")}
        </button>
      )}
    </div>
  );
}

/** A topic's prerequisites top down, foundations first, or (inside)
 *  the topics in it and how they connect. */
export default function PrereqView({ topic, tree, actions, mode: startMode }: { topic: string; tree: TreeNode[]; actions: WorkspaceActions; mode?: PrereqMode }) {
  const node = findNode(tree, topic);
  const hasSubs = !!node?.children.some((c) => c.kind === "topic");
  const [mode, setMode] = useState<PrereqMode>(startMode === "inside" && !hasSubs ? "whole" : startMode ?? "whole");
  const whole = mode !== "direct";
  const [chain, setChain] = useState<ChainStep[] | null>(null);
  const [links, setLinks] = useState<TopicLinks | null>(null);
  const [weak, setWeak] = useState<WeakAreas | null>(null);
  const [edges, setEdges] = useState<GraphEdge[] | null>(null);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    api.prerequisiteChain(topic, whole).then(setChain).catch(() => setChain([]));
    api.topicLinks(topic).then(setLinks).catch(() => setLinks(null));
    api.weakAreas(90, null).then(setWeak).catch(() => setWeak(null));
  }, [topic, whole, actions.version]);

  useEffect(() => {
    if (mode !== "inside") return;
    api
      .graph(false)
      .then((g) => setEdges(g.edges))
      .catch(() => setEdges([]));
  }, [mode, topic, actions.version]);

  // Levels by how many steps of prerequisites lie below each topic.
  const layout = useMemo<Layout | null>(() => {
    if (!chain) return null;
    const inSet = new Set([topic, ...chain.map((s) => s.topic)]);
    const needs = new Map<string, string[]>();
    for (const s of chain)
      for (const by of s.neededBy) {
        const who = inSet.has(by) ? by : topic;
        needs.set(who, [...(needs.get(who) ?? []), s.topic]);
      }
    const boxes = levels([...chain.map((s) => s.topic).reverse(), topic], needs);
    const arrows: Arrow[] = [];
    for (const [who, ps] of needs) for (const p of ps) arrows.push({ from: p, to: who });
    return { boxes, arrows };
  }, [chain, topic]);

  const inside = useMemo(() => (mode === "inside" && edges ? insideLayout(topic, tree, edges) : null), [mode, edges, topic, tree]);

  const shaky = chain ? weakFoundations(weak, topic, chain, true) : [];
  const name = node?.name ?? baseName(topic);

  return (
    <div className="prereq-view">
      <div className="view-header">
        <div>
          <div className="breadcrumb muted small">{topic.split("/").slice(0, -1).join(" › ")}</div>
          <h1>{mode === "inside" ? tr("How the topics in {v0} connect", { v0: name }) : <>{tr("What comes before")}{" "}{name}</>}</h1>
        </div>
        <div className="view-actions">
          <div className="graph-seg">
            <button className={mode === "whole" ? "is-active" : ""} onClick={() => setMode("whole")}>
              {tr("Whole chain")}</button>
            <button className={mode === "direct" ? "is-active" : ""} onClick={() => setMode("direct")}>
              {tr("Direct only")}</button>
            {hasSubs && (
              <button className={mode === "inside" ? "is-active" : ""} onClick={() => setMode("inside")} title={tr("The topics inside {v0} and the prerequisites between them", { v0: name })}>
                {tr("Inside {v0}", { v0: name })}</button>
            )}
          </div>
          <button onClick={() => setEditing(true)} disabled={!links}>
            {tr("Edit prerequisites")}</button>
          <button className="primary" disabled={!chain?.length} data-nav onClick={() => actions.reviewPrereqs(topic)}>
            {tr("Review prerequisites")}</button>
        </div>
      </div>
      {mode === "inside" ? (
        <>
          <p className="muted small">
            {tr("Every topic inside {v0}, foundations at the top. An arrow means the topic it points to needs the one it comes from. Prerequisites set on topics deeper inside count for the topic they're in (hover an arrow to see them). Dashed boxes are from outside {v0}.", { v0: name })}</p>
          {inside && inside.layout.boxes.length > 0 && (
            <BoxMap layout={inside.layout} tree={tree} weak={weak} actions={actions} onInside={(t) => actions.prereqView(t, "inside")} />
          )}
          {inside && inside.layout.arrows.length === 0 && (
            <div className="empty-state">
              <p className="muted">{tr("None of the topics inside {v0} have prerequisites yet. Open a topic and use Add a Prerequisite, like Calculus 1 before Calculus 2.", { v0: name })}</p>
            </div>
          )}
          {inside && inside.loose.length > 0 && inside.layout.arrows.length > 0 && (
            <>
              <h3 className="prereq-loose-title">{tr("Not connected yet")}</h3>
              <p className="muted small">{tr("These have no prerequisites with the other topics here.")}</p>
            </>
          )}
          {inside && inside.loose.length > 0 && (
            <div className="prereq-loose">
              {inside.loose.map((t) => (
                <TopicBox key={t} topic={t} tree={tree} weak={weak} actions={actions} onInside={(x) => actions.prereqView(x, "inside")} style={{ width: W, height: H }} />
              ))}
            </div>
          )}
          {inside && inside.deeper > 0 && (
            <p className="muted small prereq-leads">
              {inside.deeper === 1
                ? tr("1 more prerequisite connects topics inside the same subtopic. Use Inside on a box to see it.")
                : tr("{v0} more prerequisites connect topics inside the same subtopic. Use Inside on a box to see them.", { v0: inside.deeper })}
            </p>
          )}
        </>
      ) : (
        <>
          <p className="muted small">
            {tr("Foundations at the top,")}{" "}{name} {" "}{tr("at the bottom. Only topics marked as prerequisites are shown, not every subtopic in them. A topic also needs what the topic it's in needs.")}</p>
          {shaky.length > 0 && (
            <div className="weak-foundation">
              <b>{tr("Shaky foundations:")}</b> {" "}{tr("you're getting")}{" "}{shaky.map((s) => `${baseName(s.topic)} (${pct(knownness(weak, s.topic)!.accuracy)} right)`).join(", ")} {" "}{tr("wrong often. Reviewing")}{" "}{shaky.length === 1 ? "it" : "them"} {" "}{tr("before")}{" "}{name} {" "}{tr("may help.")}</div>
          )}
          {chain && !chain.length ? (
            <div className="empty-state">
              <p className="muted">{name} {" "}{tr("has no prerequisites yet.")}</p>
              <button className="primary" onClick={() => setEditing(true)} disabled={!links}>
                {tr("Add a Prerequisite")}</button>
              {hasSubs && (
                <button onClick={() => setMode("inside")}>{tr("See how the topics inside {v0} connect", { v0: name })}</button>
              )}
            </div>
          ) : (
            layout && <BoxMap layout={layout} target={topic} tree={tree} weak={weak} chain={chain} actions={actions} />
          )}
        </>
      )}
      {links && links.neededBy.length > 0 && (
        <p className="muted small prereq-leads">
          {node?.name ?? baseName(topic)} {" "}{tr("leads to")}{" "}
          {links.neededBy.map((t, i) => (
            <span key={t}>
              {i > 0 && ", "}
              <button className="link" data-nav onClick={() => actions.prereqView(t)}>
                {baseName(t)}
              </button>
            </span>
          ))}
          .
        </p>
      )}
      {editing && links && (
        <PrereqEditor
          topic={topic}
          tree={tree}
          links={links}
          onChange={(l) => {
            setLinks(l);
            actions.refresh();
          }}
          onClose={() => setEditing(false)}
        />
      )}
    </div>
  );
}
