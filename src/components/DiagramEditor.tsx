// "Add a diagram": a flowchart, cycle, tree, mind map, timeline or sequence
// for a note, saved as a Mermaid block (which Obsidian draws too). Flowcharts
// are drawn by hand on a canvas; any diagram can also be written as text with
// a live preview, started from a template, or described for the AI to draw.

import { useEffect, useRef, useState } from "react";
import { ai } from "../lib/api";
import { parseFlow, toMermaid, type Flow } from "../lib/flowModel";
import { mountRich } from "../lib/richBlocks";
import FlowCanvas from "./FlowCanvas";
import { useDialogs } from "./Dialogs";
import type { WorkspaceActions } from "./Workspace";

import { N_, tr } from "../i18n";

/** A label in quotes, so any characters are fine in it. */
const q = (s: string) => `"${s}"`;

/** Templates, built when asked for so they're in the app's language. */
const KINDS: { id: string; label: string; make: () => string }[] = [
  {
    id: "flowchart",
    label: N_("Flowchart"),
    make: () =>
      [
        "flowchart TD",
        `  A(${q(tr("Start"))}) --> B[${q(tr("First step"))}]`,
        `  B --> C{${q(tr("A question?"))}}`,
        `  C -->|${q(tr("yes"))}| D[${q(tr("Do this"))}]`,
        `  C -->|${q(tr("no"))}| E[${q(tr("Do that"))}]`,
        `  D --> F(${q(tr("End"))})`,
        "  E --> F",
      ].join("\n"),
  },
  {
    id: "cycle",
    label: N_("Cycle"),
    make: () =>
      [
        "flowchart LR",
        `  A[${q(tr("Stage 1"))}] --> B[${q(tr("Stage 2"))}]`,
        `  B --> C[${q(tr("Stage 3"))}]`,
        `  C --> D[${q(tr("Stage 4"))}]`,
        "  D --> A",
      ].join("\n"),
  },
  {
    id: "tree",
    label: N_("Tree"),
    make: () =>
      [
        "flowchart TD",
        `  A[${q(tr("Main idea"))}] --> B[${q(tr("Part 1"))}]`,
        `  A --> C[${q(tr("Part 2"))}]`,
        `  B --> D[${q(tr("Detail"))}]`,
        `  B --> E[${q(tr("Detail"))}]`,
        `  C --> F[${q(tr("Detail"))}]`,
      ].join("\n"),
  },
  {
    id: "mindmap",
    label: N_("Mind map"),
    make: () =>
      [
        "mindmap",
        // Mind maps show quotes as typed, except inside a shape.
        `  root((${tr("Topic")}))`,
        `    ${tr("Idea 1")}`,
        `      ${tr("Detail")}`,
        `    ${tr("Idea 2")}`,
        `    ${tr("Idea 3")}`,
      ].join("\n"),
  },
  {
    id: "timeline",
    label: N_("Timeline"),
    make: () =>
      ["timeline", `  title ${tr("Timeline")}`, `  1900 : ${tr("Event")}`, `  1950 : ${tr("Event")} : ${tr("Another event")}`, `  2000 : ${tr("Event")}`].join("\n"),
  },
  {
    id: "sequence",
    label: N_("Sequence"),
    make: () =>
      [
        "sequenceDiagram",
        `  ${tr("Client")}->>${tr("Server")}: ${tr("Request")}`,
        `  ${tr("Server")}-->>${tr("Client")}: ${tr("Response")}`,
      ].join("\n"),
  },
];

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

export default function DiagramEditor({
  initial,
  context,
  actions,
  onSave,
  onClose,
}: {
  /** The diagram's Mermaid source when editing one; "" for a new one. */
  initial: string;
  /** The note it goes in, so the AI uses its facts and terms. */
  context: string;
  actions: WorkspaceActions;
  onSave: (source: string) => void;
  onClose: () => void;
}) {
  const d = useDialogs();
  const [src, setSrc] = useState(() => initial.trim() || KINDS[0].make());
  const [flow, setFlow] = useState<Flow | null>(() => parseFlow(src));
  const [mode, setMode] = useState<"draw" | "text">(() => (flow ? "draw" : "text"));
  /** New text from a template, the AI or typing; the canvas follows it when it can. */
  const setText = (text: string, show?: boolean) => {
    const f = parseFlow(text);
    setSrc(text);
    setFlow(f);
    if (show) setMode(f ? "draw" : "text");
  };
  const [kind, setKind] = useState(initial.trim() ? "" : KINDS[0].id);
  const [ask, setAsk] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const preview = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Redraw shortly after typing stops.
  useEffect(() => {
    const box = preview.current;
    if (!box) return;
    let stop = () => {};
    const t = window.setTimeout(() => {
      box.replaceChildren();
      box.className = "rich-block diagram-preview";
      if (src.trim()) stop = mountRich(box, "mermaid", src);
    }, mode === "draw" ? 150 : 300);
    return () => {
      window.clearTimeout(t);
      stop();
    };
  }, [src, mode]);

  const isTemplate = KINDS.some((k) => k.make() === src);

  const pick = async (id: string) => {
    const k = KINDS.find((x) => x.id === id)!;
    if (src.trim() && !isTemplate && src !== initial.trim()) {
      const ok = await d.confirm(tr("Start over?"), tr("This replaces the diagram you've written with a template."), { confirm: tr("Replace") });
      if (!ok) return;
    }
    setKind(id);
    setText(k.make(), true);
  };

  const draw = async () => {
    if (!ask.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      // A template isn't worth keeping; a diagram they've worked on is.
      const r = await ai.drawDiagram(ask, isTemplate ? "" : src, context);
      if (!alive.current) return;
      setText(r.text, mode === "text" ? false : true);
      setKind("");
      setAsk("");
    } catch (e) {
      if (alive.current) setError(message(e));
    } finally {
      if (alive.current) setBusy(false);
      actions.aiSpent();
    }
  };

  const changing = !!src.trim() && !isTemplate;
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="modal diagram-modal" role="dialog" aria-label={initial ? tr("Edit diagram") : tr("Add a diagram")}>
        <div className="modal-header">
          <h2>{initial ? tr("Edit diagram") : tr("Add a diagram")}</h2>
          <button className="icon-button" aria-label={tr("Close")} onClick={onClose}>
            ×
          </button>
        </div>
        <div className="diagram-kinds">
          <span className="muted small">{tr("Start from")}</span>
          {KINDS.map((k) => (
            <button key={k.id} className={`chip${kind === k.id ? " is-active" : ""}`} onClick={() => void pick(k.id)}>
              {tr(k.label)}
            </button>
          ))}
        </div>
        <div className="diagram-ask">
          <input
            value={ask}
            disabled={busy}
            placeholder={changing ? tr("Say what to change, like \"add a step for checking the answer\"") : tr("Or describe it, like \"the stages of mitosis\"")}
            onChange={(e) => setAsk(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void draw()}
          />
          <button
            className={`ai-button${actions.ai.ready ? "" : " ai-off"}`}
            title={actions.ai.ready ? tr("The AI draws it from your description and this note") : actions.ai.problem ?? ""}
            disabled={!ask.trim() || busy}
            onClick={() => void draw()}
          >
            {busy ? tr("Drawing…") : changing ? tr("✦ Change it") : tr("✦ Draw it")}
          </button>
        </div>
        {error && <p className="ai-error">{error}</p>}
        <div className="diagram-modes">
          <div className="segmented" role="tablist">
            <button
              role="tab"
              aria-selected={mode === "draw"}
              className={mode === "draw" ? "is-active" : ""}
              disabled={!flow}
              title={flow ? undefined : tr("Only flowcharts can be drawn by hand; this kind is written as text")}
              onClick={() => setMode("draw")}
            >
              {tr("Draw")}
            </button>
            <button role="tab" aria-selected={mode === "text"} className={mode === "text" ? "is-active" : ""} onClick={() => setMode("text")}>
              {tr("Text")}
            </button>
          </div>
          <span className="muted small">
            {mode === "draw" ? tr("The note keeps the diagram as text, so it shows in Obsidian too. Switch to Text to see it.") : tr("This is how the diagram is saved in the note.")}
          </span>
        </div>
        {mode === "draw" && flow ? (
          <div className="diagram-body is-draw">
            <FlowCanvas
              flow={flow}
              onChange={(f) => {
                setFlow(f);
                setSrc(toMermaid(f));
                setKind("");
              }}
            />
            <div className="diagram-result">
              <span className="muted small">{tr("In your note")}</span>
              <div ref={preview} className="rich-block diagram-preview" />
            </div>
          </div>
        ) : (
          <div className="diagram-body">
            <div className="diagram-source">
              <textarea
                value={src}
                spellCheck={false}
                aria-label={tr("Diagram text")}
                onChange={(e) => {
                  setText(e.target.value);
                  setKind("");
                }}
              />
              <p className="muted small">
                {tr("One arrow per line: A[\"Step\"] --> B[\"Next step\"]. Shapes: [\"box\"], (\"rounded\"), {\"question\"}. Label an arrow with -->|\"yes\"|. A cycle's last arrow goes back to the first box.")}
              </p>
            </div>
            <div ref={preview} className="rich-block diagram-preview" />
          </div>
        )}
        <div className="dialog-buttons">
          <button onClick={onClose} disabled={busy}>
            {tr("Cancel")}
          </button>
          <button className="primary" disabled={!src.trim() || busy} onClick={() => onSave(src.trim())}>
            {initial ? tr("Save diagram") : tr("Insert diagram")}
          </button>
        </div>
      </div>
    </div>
  );
}
