// Prerequisites: the bar on a topic page (what it needs first, what it
// leads to, related topics), the editor, and the prerequisite view, which
// lays a topic's chain out from foundations to advanced, showing only the
// topics marked as prerequisites (not every subtopic).

import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import { baseName } from "../lib/paths";
import type { ChainStep, TopicLinks, TreeNode, WeakAreas } from "../lib/types";
import { knownness } from "./GraphView";
import type { WorkspaceActions } from "./Workspace";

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
    <span className={`topic-pill${missing ? " is-missing" : ""}`} title={missing ? "There's no topic with this name yet" : topic.split("/").join(" › ")}>
      {missing ? (
        <span>{topic}</span>
      ) : (
        <button className="link" onClick={() => actions.open(topic, { kind: "topic", newTab: true })}>
          {baseName(topic)}
        </button>
      )}
      {onRemove && (
        <button className="pill-x" title="Remove" onClick={onRemove}>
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
        <span className="muted">Needs first:</span>
        {links.prerequisites.map((p) => (
          <Pill key={p.text} topic={p.topic ?? p.text} missing={!p.topic} actions={actions} />
        ))}
        {links.inherited.map((p) => (
          <span key={p.topic} className="inherited" title={`Because ${baseName(p.from)} needs it`}>
            <Pill topic={p.topic} actions={actions} />
          </span>
        ))}
        {!links.prerequisites.length && !links.inherited.length && <span className="muted">nothing yet</span>}
        <button className="link small" onClick={() => setEditing(true)}>
          {links.prerequisites.length ? "Edit" : "Add a prerequisite"}
        </button>
        {hasPrereqs && (
          <>
            <button className="link small" onClick={() => actions.prereqView(topic)}>
              See the chain
            </button>
            <button className="link small" onClick={() => actions.reviewPrereqs(topic)}>
              Review prerequisites
            </button>
          </>
        )}
        <span className="spacer" />
        <button className="link small" onClick={() => actions.graph(topic)} title="This topic and what it's connected to, in the graph">
          ⬡ In the graph
        </button>
      </div>
      {(links.neededBy.length > 0 || links.related.length > 0) && (
        <div className="topic-links-row">
          {links.neededBy.length > 0 && (
            <>
              <span className="muted">Leads to:</span>
              {links.neededBy.map((t) => (
                <Pill key={t} topic={t} actions={actions} />
              ))}
            </>
          )}
          {links.related.length > 0 && (
            <>
              <span className="muted">Related:</span>
              {links.related.map((r) => (
                <Pill key={r.text} topic={r.topic ?? r.text} missing={!r.topic} actions={actions} onRemove={r.topic ? () => removeRelated(r.topic!) : undefined} />
              ))}
            </>
          )}
        </div>
      )}
      {shaky.length > 0 && (
        <div className="weak-foundation">
          <b>Weak foundation?</b> You're missing questions here, and also in{" "}
          {shaky.map((s, i) => (
            <span key={s.topic}>
              {i > 0 && (i === shaky.length - 1 ? " and " : ", ")}
              <button className="link" onClick={() => actions.open(s.topic, { kind: "topic", newTab: true })}>
                {baseName(s.topic)}
              </button>{" "}
              ({pct(knownness(weak, s.topic)!.accuracy)} right)
            </span>
          ))}
          , which come{shaky.length === 1 ? "s" : ""} before it. Going over {shaky.length === 1 ? "it" : "them"} first may help.{" "}
          <button className="small" onClick={() => actions.reviewPrereqs(topic)}>
            Review prerequisites
          </button>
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
      <div className="modal prereq-editor" role="dialog" aria-label="Prerequisites">
        <div className="modal-header">
          <h2>What {baseName(topic)} needs first</h2>
        </div>
        <p className="muted small">
          Pick the subjects or topics to know before this one, like Calculus 1 before Calculus 2. They're saved as the <code>prerequisites</code> property
          of the topic's note, so Obsidian shows them too. Topics inside {baseName(topic)} need them as well.
        </p>
        {current.length === 0 ? (
          <p className="muted">No prerequisites yet.</p>
        ) : (
          <ul className="prereq-list">
            {current.map((p, i) => (
              <li key={p.text}>
                <span>
                  {p.topic ? p.topic.split("/").join(" › ") : p.text}
                  {!p.topic && <span className="muted small"> (no topic with this name yet)</span>}
                </span>
                <button className="small" disabled={busy} onClick={() => save(entries.filter((_, j) => j !== i))}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        {links.inherited.length > 0 && (
          <p className="muted small">
            Also needs {links.inherited.map((i) => baseName(i.topic)).join(", ")}, because{" "}
            {[...new Set(links.inherited.map((i) => baseName(i.from)))].join(" and ")} {links.inherited.length === 1 ? "does" : "do"}.
          </p>
        )}
        <div className="prereq-add">
          <select value={pick} onChange={(e) => setPick(e.target.value)} aria-label="Topic to add">
            <option value="">Choose a topic…</option>
            {options.map((t) => (
              <option key={t} value={t}>
                {t.split("/").join(" › ")}
              </option>
            ))}
          </select>
          <button className="primary" disabled={!pick || busy} onClick={() => save([...entries, pick])}>
            Add
          </button>
        </div>
        {error && <p className="ai-error">{error}</p>}
        <div className="dialog-buttons">
          <button onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  );
}

type Box = { topic: string; col: number; row: number };

/** A topic's prerequisites in columns, foundations on the left. */
export default function PrereqView({ topic, tree, actions }: { topic: string; tree: TreeNode[]; actions: WorkspaceActions }) {
  const [whole, setWhole] = useState(true);
  const [chain, setChain] = useState<ChainStep[] | null>(null);
  const [links, setLinks] = useState<TopicLinks | null>(null);
  const [weak, setWeak] = useState<WeakAreas | null>(null);
  const [editing, setEditing] = useState(false);
  const [hover, setHover] = useState<string | null>(null);

  useEffect(() => {
    api.prerequisiteChain(topic, whole).then(setChain).catch(() => setChain([]));
    api.topicLinks(topic).then(setLinks).catch(() => setLinks(null));
    api.weakAreas(90, null).then(setWeak).catch(() => setWeak(null));
  }, [topic, whole, actions.version]);

  // Columns by how many steps of prerequisites lie below each topic.
  const layout = useMemo(() => {
    if (!chain) return null;
    const inSet = new Set([topic, ...chain.map((s) => s.topic)]);
    const needs = new Map<string, string[]>();
    for (const s of chain)
      for (const by of s.neededBy) {
        const who = inSet.has(by) ? by : topic;
        needs.set(who, [...(needs.get(who) ?? []), s.topic]);
      }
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
    lvl(topic);
    for (const s of chain) lvl(s.topic);
    const cols = new Map<number, string[]>();
    for (const t of [...chain.map((s) => s.topic).reverse(), topic]) {
      const c = level.get(t) ?? 0;
      cols.set(c, [...(cols.get(c) ?? []), t]);
    }
    const boxes: Box[] = [];
    for (const [col, ts] of cols) ts.forEach((t, row) => boxes.push({ topic: t, col, row }));
    const arrows: [string, string][] = [];
    for (const [who, ps] of needs) for (const p of ps) arrows.push([p, who]);
    const rows = Math.max(1, ...[...cols.values()].map((v) => v.length));
    return { boxes, arrows, cols: Math.max(0, ...cols.keys()) + 1, rows };
  }, [chain, topic]);

  const W = 190;
  const H = 74;
  const GAP_X = 70;
  const GAP_Y = 22;
  const pos = (b: Box, rowsInCol: number, rows: number) => ({
    x: b.col * (W + GAP_X),
    y: b.row * (H + GAP_Y) + ((rows - rowsInCol) * (H + GAP_Y)) / 2,
  });

  const shaky = chain ? weakFoundations(weak, topic, chain, true) : [];
  const node = findNode(tree, topic);

  return (
    <div className="prereq-view">
      <div className="view-header">
        <div>
          <div className="breadcrumb muted small">{topic.split("/").slice(0, -1).join(" › ")}</div>
          <h1>What comes before {node?.name ?? baseName(topic)}</h1>
        </div>
        <div className="view-actions">
          <div className="graph-seg">
            <button className={whole ? "is-active" : ""} onClick={() => setWhole(true)}>
              Whole chain
            </button>
            <button className={!whole ? "is-active" : ""} onClick={() => setWhole(false)}>
              Direct only
            </button>
          </div>
          <button onClick={() => setEditing(true)} disabled={!links}>
            Edit prerequisites
          </button>
          <button className="primary" disabled={!chain?.length} onClick={() => actions.reviewPrereqs(topic)}>
            Review prerequisites
          </button>
        </div>
      </div>
      <p className="muted small">
        Foundations on the left, {node?.name ?? baseName(topic)} on the right. Only topics marked as prerequisites are shown, not every subtopic in them. A
        topic also needs what the topic it's in needs.
      </p>
      {shaky.length > 0 && (
        <div className="weak-foundation">
          <b>Shaky foundations:</b> you're getting {shaky.map((s) => `${baseName(s.topic)} (${pct(knownness(weak, s.topic)!.accuracy)} right)`).join(", ")} wrong
          often. Reviewing {shaky.length === 1 ? "it" : "them"} before {node?.name ?? baseName(topic)} may help.
        </div>
      )}
      {chain && !chain.length ? (
        <div className="empty-state">
          <p className="muted">{node?.name ?? baseName(topic)} has no prerequisites yet.</p>
          <button className="primary" onClick={() => setEditing(true)} disabled={!links}>
            Add a prerequisite
          </button>
        </div>
      ) : (
        layout && (
          <div className="prereq-canvas" style={{ width: layout.cols * (W + GAP_X) - GAP_X, height: layout.rows * (H + GAP_Y) - GAP_Y }}>
            <svg className="prereq-arrows" width={layout.cols * (W + GAP_X)} height={layout.rows * (H + GAP_Y)}>
              <defs>
                <marker id="prereq-head" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                  <path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke" />
                </marker>
              </defs>
              {layout.arrows.map(([from, to]) => {
                const a = layout.boxes.find((b) => b.topic === from);
                const b = layout.boxes.find((x) => x.topic === to);
                if (!a || !b) return null;
                const inCol = (c: number) => layout.boxes.filter((x) => x.col === c).length;
                const pa = pos(a, inCol(a.col), layout.rows);
                const pb = pos(b, inCol(b.col), layout.rows);
                const x1 = pa.x + W;
                const y1 = pa.y + H / 2;
                const x2 = pb.x - 2;
                const y2 = pb.y + H / 2;
                const mid = (x1 + x2) / 2;
                const lit = hover === from || hover === to;
                return (
                  <path
                    key={`${from}>${to}`}
                    className={`prereq-arrow${lit ? " is-lit" : ""}`}
                    d={`M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`}
                    markerEnd="url(#prereq-head)"
                  />
                );
              })}
            </svg>
            {layout.boxes.map((b) => {
              const p = pos(b, layout.boxes.filter((x) => x.col === b.col).length, layout.rows);
              const k = knownness(weak, b.topic);
              const n = findNode(tree, b.topic);
              const step = chain?.find((s) => s.topic === b.topic);
              return (
                <button
                  key={b.topic}
                  className={`prereq-box${b.topic === topic ? " is-target" : ""}${isWeak(k) ? " is-weak" : ""}`}
                  style={{ left: p.x, top: p.y, width: W, height: H }}
                  onMouseEnter={() => setHover(b.topic)}
                  onMouseLeave={() => setHover(null)}
                  onClick={() => actions.open(b.topic, { kind: "topic", newTab: true })}
                  title={b.topic.split("/").join(" › ")}
                >
                  <span className="prereq-name">{baseName(b.topic)}</span>
                  <span className="muted small">
                    {b.topic.includes("/") ? `${b.topic.split("/").slice(0, -1).join(" › ")} · ` : ""}
                    {cardsIn(n)} card{cardsIn(n) === 1 ? "" : "s"}
                    {step && step.depth > 1 ? ` · ${step.depth} steps back` : ""}
                  </span>
                  <span className="small prereq-known">
                    {k && k.answers >= 3 ? (
                      <>
                        <i className={isWeak(k) ? "dot-weak" : k.accuracy >= 0.85 ? "dot-good" : "dot-ok"} /> {pct(k.accuracy)} right
                      </>
                    ) : (
                      <span className="muted">not practiced yet</span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        )
      )}
      {links && links.neededBy.length > 0 && (
        <p className="muted small prereq-leads">
          {node?.name ?? baseName(topic)} leads to{" "}
          {links.neededBy.map((t, i) => (
            <span key={t}>
              {i > 0 && ", "}
              <button className="link" onClick={() => actions.prereqView(t)}>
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
