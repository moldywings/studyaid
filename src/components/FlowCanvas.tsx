// Drawing a flowchart by hand: add boxes, drag them around, drag from a
// box's dot to another box to connect them, double-click to name things.
// Every change goes back to the editor as a Flow, which it saves as Mermaid.

import { useEffect, useRef, useState } from "react";
import { freshId, layout, nodeSize, wrapLabel, type Flow, type FlowNode, type Shape } from "../lib/flowModel";

import { N_, tr } from "../i18n";

type Selection = { kind: "node"; id: string } | { kind: "edge"; index: number } | null;
type Editing = { kind: "node"; id: string; value: string } | { kind: "edge"; index: number; value: string } | null;

const SHAPE_BUTTONS: { shape: Shape; label: string; icon: string }[] = [
  { shape: "box", label: N_("Step"), icon: "▭" },
  { shape: "round", label: N_("Start / end"), icon: "⬭" },
  { shape: "diamond", label: N_("Question"), icon: "◇" },
  { shape: "circle", label: N_("Circle"), icon: "○" },
];

/** Where the line from a box's center toward (dx, dy) leaves its outline. */
function edgeOf(n: FlowNode, dx: number, dy: number) {
  const { w, h } = nodeSize(n);
  const len = Math.hypot(dx, dy) || 1;
  let t: number;
  if (n.shape === "circle") t = w / 2 / len;
  else if (n.shape === "diamond") t = 1 / (Math.abs(dx) / (w / 2) + Math.abs(dy) / (h / 2) || 1);
  else t = Math.min(w / 2 / (Math.abs(dx) || 1e-9), h / 2 / (Math.abs(dy) || 1e-9));
  return { x: n.x + dx * t, y: n.y + dy * t };
}

function outline(n: FlowNode, className: string) {
  const { w, h } = nodeSize(n);
  if (n.shape === "circle") return <circle className={className} cx={0} cy={0} r={w / 2} />;
  if (n.shape === "diamond") return <polygon className={className} points={`0,${-h / 2} ${w / 2},0 0,${h / 2} ${-w / 2},0`} />;
  return <rect className={className} x={-w / 2} y={-h / 2} width={w} height={h} rx={n.shape === "round" ? h / 2 : 6} />;
}

export default function FlowCanvas({ flow, onChange }: { flow: Flow; onChange: (f: Flow) => void }) {
  const [sel, setSel] = useState<Selection>(null);
  const [editing, setEditing] = useState<Editing>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [link, setLink] = useState<{ from: string; x: number; y: number; over: string | null } | null>(null);
  const drag = useRef<{ id: string; dx: number; dy: number; moved: boolean } | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const byId = new Map(flow.nodes.map((n) => [n.id, n]));

  const point = (e: { clientX: number; clientY: number }) => {
    const r = svg.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const nodeAt = (x: number, y: number) =>
    [...flow.nodes].reverse().find((n) => {
      const { w, h } = nodeSize(n);
      return Math.abs(x - n.x) <= w / 2 + 6 && Math.abs(y - n.y) <= h / 2 + 6;
    })?.id ?? null;

  const update = (f: Partial<Flow>) => onChange({ ...flow, ...f });
  const moveNode = (id: string, x: number, y: number) => {
    const n = byId.get(id)!;
    const { w, h } = nodeSize(n);
    update({ nodes: flow.nodes.map((m) => (m.id === id ? { ...m, x: Math.max(w / 2 + 4, Math.round(x)), y: Math.max(h / 2 + 4, Math.round(y)) } : m)) });
  };

  const remove = () => {
    if (!sel) return;
    if (sel.kind === "node") update({ nodes: flow.nodes.filter((n) => n.id !== sel.id), edges: flow.edges.filter((e) => e.from !== sel.id && e.to !== sel.id) });
    else update({ edges: flow.edges.filter((_, i) => i !== sel.index) });
    setSel(null);
  };

  /** Adds a box: after the selected one (connected to it) or at a point. */
  const add = (shape: Shape, at?: { x: number; y: number }) => {
    const id = freshId(flow);
    const label = shape === "diamond" ? tr("Question?") : shape === "round" ? tr("End") : tr("New step");
    const after = sel?.kind === "node" ? byId.get(sel.id) : undefined;
    let x: number, y: number;
    if (at) ({ x, y } = at);
    else if (after) {
      const s = nodeSize(after);
      const taken = (px: number, py: number) => flow.nodes.some((n) => Math.abs(n.x - px) < 60 && Math.abs(n.y - py) < 40);
      x = flow.dir === "LR" ? after.x + s.w / 2 + 140 : after.x;
      y = flow.dir === "LR" ? after.y : after.y + s.h / 2 + 90;
      while (taken(x, y)) flow.dir === "LR" ? (y += 80) : (x += 170);
    } else {
      const bottom = Math.max(0, ...flow.nodes.map((n) => (flow.dir === "LR" ? n.x + nodeSize(n).w / 2 : n.y + nodeSize(n).h / 2)));
      const mid = flow.nodes.length ? flow.nodes.reduce((s, n) => s + (flow.dir === "LR" ? n.y : n.x), 0) / flow.nodes.length : 160;
      x = flow.dir === "LR" ? bottom + 140 : mid;
      y = flow.dir === "LR" ? mid : bottom + 90;
    }
    const node: FlowNode = { id, label, shape, x, y };
    const s = nodeSize(node);
    node.x = Math.max(s.w / 2 + 4, Math.round(x));
    node.y = Math.max(s.h / 2 + 4, Math.round(y));
    update({ nodes: [...flow.nodes, node], edges: after && !at ? [...flow.edges, { from: after.id, to: id, label: "" }] : flow.edges });
    setSel({ kind: "node", id });
    setEditing({ kind: "node", id, value: label });
  };

  const setShape = (shape: Shape) => {
    if (sel?.kind !== "node") return;
    update({ nodes: flow.nodes.map((n) => (n.id === sel.id ? { ...n, shape } : n)) });
  };

  const commit = () => {
    if (!editing) return;
    const v = editing.value.trim();
    if (editing.kind === "node") {
      if (v) update({ nodes: flow.nodes.map((n) => (n.id === editing.id ? { ...n, label: v } : n)) });
    } else update({ edges: flow.edges.map((e, i) => (i === editing.index ? { ...e, label: v } : e)) });
    setEditing(null);
  };

  // Delete removes what's selected; Enter renames it.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onKey = (e: KeyboardEvent) => {
      if (editing || (e.target as HTMLElement).tagName === "INPUT") return;
      if ((e.key === "Delete" || e.key === "Backspace") && sel) {
        e.preventDefault();
        remove();
      } else if (e.key === "Enter" && sel) {
        e.preventDefault();
        if (sel.kind === "node") setEditing({ kind: "node", id: sel.id, value: byId.get(sel.id)?.label ?? "" });
        else setEditing({ kind: "edge", index: sel.index, value: flow.edges[sel.index]?.label ?? "" });
      } else if (e.key === "Escape" && sel) {
        e.stopPropagation();
        setSel(null);
      }
    };
    el.addEventListener("keydown", onKey);
    return () => el.removeEventListener("keydown", onKey);
  });

  // Canvas size: the drawing plus room to grow.
  const right = Math.max(0, ...flow.nodes.map((n) => n.x + nodeSize(n).w / 2));
  const bottom = Math.max(0, ...flow.nodes.map((n) => n.y + nodeSize(n).h / 2));
  const width = right + 200;
  const height = bottom + 160;

  // Arrows: straight, or bowed when two boxes point at each other.
  const edges = flow.edges.map((e, i) => {
    const a = byId.get(e.from);
    const b = byId.get(e.to);
    if (!a || !b || a === b) return null;
    const both = flow.edges.some((o) => o.from === e.to && o.to === e.from);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const bow = both ? 22 : 0;
    const cx = (a.x + b.x) / 2 + (-dy / len) * bow * 2;
    const cy = (a.y + b.y) / 2 + (dx / len) * bow * 2;
    const p = edgeOf(a, cx - a.x, cy - a.y);
    const q = edgeOf(b, cx - b.x, cy - b.y);
    const mid = { x: (p.x + 2 * cx + q.x) / 4, y: (p.y + 2 * cy + q.y) / 4 };
    return { e, i, d: both ? `M${p.x},${p.y} Q${cx},${cy} ${q.x},${q.y}` : `M${p.x},${p.y} L${q.x},${q.y}`, mid };
  });

  const selNode = sel?.kind === "node" ? byId.get(sel.id) : undefined;
  const editNode = editing?.kind === "node" ? byId.get(editing.id) : undefined;
  const editEdge = editing?.kind === "edge" ? edges[editing.index] : undefined;

  return (
    <div className="flow-editor">
      <div className="flow-toolbar">
        <span className="muted small">{tr("Add")}</span>
        {SHAPE_BUTTONS.map((b) => (
          <button key={b.shape} className="small" title={selNode ? tr("Add after the selected box, connected to it") : undefined} onClick={() => add(b.shape)}>
            <span className="flow-icon">{b.icon}</span> {tr(b.label)}
          </button>
        ))}
        <span className="flow-sep" />
        {selNode && (
          <>
            <span className="muted small">{tr("Shape")}</span>
            <div className="flow-seg">
              {SHAPE_BUTTONS.map((b) => (
                <button key={b.shape} title={tr(b.label)} className={selNode.shape === b.shape ? "is-active" : ""} onClick={() => setShape(b.shape)}>
                  {b.icon}
                </button>
              ))}
            </div>
          </>
        )}
        {sel && (
          <button className="small" onClick={remove}>
            {tr("Delete")}
          </button>
        )}
        <span className="flow-grow" />
        <div className="flow-seg" title={tr("Which way the diagram runs in your note")}>
          <button className={flow.dir === "TD" ? "is-active" : ""} onClick={() => update({ dir: "TD" })}>
            ↓ {tr("Down")}
          </button>
          <button className={flow.dir === "LR" ? "is-active" : ""} onClick={() => update({ dir: "LR" })}>
            → {tr("Across")}
          </button>
        </div>
        <button className="small" title={tr("Line the boxes up neatly")} onClick={() => onChange(layout({ ...flow, nodes: flow.nodes.map((n) => ({ ...n })) }, true))}>
          {tr("Tidy up")}
        </button>
      </div>
      <div className="flow-canvas" ref={box} tabIndex={0}>
        <svg
          ref={svg}
          width={width}
          height={height}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            box.current?.focus({ preventScroll: true });
            if (editing) commit();
            if (e.target === svg.current) setSel(null);
          }}
          onPointerMove={(e) => {
            const p = point(e);
            if (drag.current) {
              drag.current.moved = true;
              moveNode(drag.current.id, p.x - drag.current.dx, p.y - drag.current.dy);
            } else if (link) {
              const over = nodeAt(p.x, p.y);
              setLink({ ...link, x: p.x, y: p.y, over: over !== link.from ? over : null });
            }
          }}
          onPointerUp={() => {
            if (link?.over && !flow.edges.some((x) => x.from === link.from && x.to === link.over)) {
              update({ edges: [...flow.edges, { from: link.from, to: link.over, label: "" }] });
              setSel({ kind: "edge", index: flow.edges.length });
            }
            drag.current = null;
            setLink(null);
          }}
          onDoubleClick={(e) => {
            if (e.target !== svg.current) return;
            const p = point(e);
            setSel(null);
            add("box", p);
          }}
        >
          <defs>
            <marker id="flow-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" className="flow-arrowhead" />
            </marker>
          </defs>
          {edges.map((x) =>
            x ? (
              <g
                key={x.i}
                className={`flow-edge${sel?.kind === "edge" && sel.index === x.i ? " is-selected" : ""}`}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  if (editing) commit();
                  setSel({ kind: "edge", index: x.i });
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  setEditing({ kind: "edge", index: x.i, value: x.e.label });
                }}
              >
                <path className="flow-edge-hit" d={x.d} />
                <path className="flow-edge-line" d={x.d} markerEnd="url(#flow-arrow)" />
                {x.e.label && !(editing?.kind === "edge" && editing.index === x.i) && (
                  <g transform={`translate(${x.mid.x},${x.mid.y})`}>
                    <rect className="flow-edge-label-bg" x={-(x.e.label.length * 3.6 + 8)} y={-11} width={x.e.label.length * 7.2 + 16} height={22} rx={4} />
                    <text className="flow-edge-label" textAnchor="middle" dominantBaseline="central">
                      {x.e.label}
                    </text>
                  </g>
                )}
              </g>
            ) : null,
          )}
          {link && (
            <line className="flow-linking" x1={byId.get(link.from)!.x} y1={byId.get(link.from)!.y} x2={link.x} y2={link.y} markerEnd="url(#flow-arrow)" />
          )}
          {flow.nodes.map((n) => {
            const { w, h } = nodeSize(n);
            const lines = wrapLabel(n.label);
            const isSel = sel?.kind === "node" && sel.id === n.id;
            const dots = [
              [0, -h / 2],
              [w / 2, 0],
              [0, h / 2],
              [-w / 2, 0],
            ];
            return (
              <g
                key={n.id}
                transform={`translate(${n.x},${n.y})`}
                className={`flow-node${isSel ? " is-selected" : ""}${link?.over === n.id ? " is-target" : ""}`}
                onPointerEnter={() => setHover(n.id)}
                onPointerLeave={() => setHover((h) => (h === n.id ? null : h))}
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  e.stopPropagation();
                  box.current?.focus({ preventScroll: true });
                  if (editing) commit();
                  setSel({ kind: "node", id: n.id });
                  const p = point(e);
                  drag.current = { id: n.id, dx: p.x - n.x, dy: p.y - n.y, moved: false };
                  svg.current?.setPointerCapture(e.pointerId);
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  setEditing({ kind: "node", id: n.id, value: n.label });
                }}
              >
                {outline(n, "flow-shape")}
                {!(editing?.kind === "node" && editing.id === n.id) && (
                  <text className="flow-text" textAnchor="middle">
                    {lines.map((l, i) => (
                      <tspan key={i} x={0} y={(i - (lines.length - 1) / 2) * 18} dominantBaseline="central">
                        {l}
                      </tspan>
                    ))}
                  </text>
                )}
                {(hover === n.id || isSel) &&
                  !link &&
                  dots.map(([dx, dy], i) => (
                    <circle
                      key={i}
                      className="flow-dot"
                      cx={dx}
                      cy={dy}
                      r={6}
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        if (editing) commit();
                        const p = point(e);
                        setLink({ from: n.id, x: p.x, y: p.y, over: null });
                        svg.current?.setPointerCapture(e.pointerId);
                      }}
                    >
                      <title>{tr("Drag to another box to connect them")}</title>
                    </circle>
                  ))}
              </g>
            );
          })}
        </svg>
        {editNode && (
          <textarea
            className="flow-input"
            autoFocus
            rows={1}
            style={{ left: editNode.x - Math.max(120, nodeSize(editNode).w) / 2, top: editNode.y - 18, width: Math.max(120, nodeSize(editNode).w) }}
            value={editing!.value}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setEditing({ ...editing!, value: e.target.value.replace(/\n/g, " ") } as Editing)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commit();
                box.current?.focus({ preventScroll: true });
              } else if (e.key === "Escape") {
                e.stopPropagation();
                setEditing(null);
                box.current?.focus({ preventScroll: true });
              }
            }}
            onBlur={commit}
          />
        )}
        {editEdge && (
          <input
            className="flow-input"
            autoFocus
            placeholder={tr("Label, like \"yes\"")}
            style={{ left: editEdge.mid.x - 70, top: editEdge.mid.y - 16, width: 140 }}
            value={editing!.value}
            onChange={(e) => setEditing({ ...editing!, value: e.target.value } as Editing)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                commit();
                box.current?.focus({ preventScroll: true });
              } else if (e.key === "Escape") {
                e.stopPropagation();
                setEditing(null);
              }
            }}
            onBlur={commit}
          />
        )}
      </div>
      <p className="muted small flow-hint">
        {tr("Double-click empty space to add a box, or a box or arrow to name it. Drag from a box's dot to another box to connect them. Select something and press Delete to remove it.")}
      </p>
    </div>
  );
}
