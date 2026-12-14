// Practice problems in a session with the tutor: the problem, a place to
// answer (words, a drawing pad, or code run against the tutor's tests in a
// sandbox), hints, and the solution once the tutor concludes.

import { useCallback, useEffect, useRef, useState } from "react";
import { inTauri, tutor } from "../lib/api";
import { parentOf } from "../lib/paths";
import type { AiStatus, CodeTest, LessonProblem, ProblemWork } from "../lib/types";
import runnerPage from "../lib/runner.html?raw";
import { NotReady } from "./Ai";
import AttachWork, { type Attached } from "./AttachWork";
import { useDialogs } from "./Dialogs";
import Dictate from "./Dictate";
import { mediaUrl } from "./LessonVisuals";
import Markdown from "./Markdown";
import type { WorkspaceActions } from "./Workspace";

import { tr, N_ } from "../i18n";
const MODE: Record<LessonProblem["mode"], [string, string]> = {
  recall: [N_("Recall"), N_("Bring the idea to mind from a new cue")],
  discrimination: [N_("Tell apart"), N_("Tell the idea apart from a look-alike")],
  composition: [N_("Put together"), N_("Use several ideas together on a new problem")],
};
const TEMPLATE: Record<string, string> = {
  reverse: N_("Work backwards"),
  discriminate: N_("Look-alikes"),
  probe_premises: N_("Check the premises"),
};
const VERDICT: Record<string, string> = {
  solved: N_("Solved"),
  partly: N_("Partly right"),
  missed: N_("Missed"),
  gave_up: N_("Solution shown"),
};

export interface ProblemProps {
  /** The problem waiting for work (and the tutor isn't busy). */
  open: boolean;
  /** The newest problem, concluded: offer the next one. */
  offerNext: boolean;
  busy: boolean;
  speech: boolean;
  deepgram: boolean;
  onSpent: () => void;
  onSubmit: (work: ProblemWork, drawing: string | null, pictures: string[]) => void;
  onHint: () => void;
  onReply: (text: string) => void;
}

function join(a: string, b: string) {
  if (!a.trim()) return b;
  return /\s$/.test(a) ? `${a}${b}` : `${a} ${b}`;
}

export function ProblemCard({ p, note, actions, ...x }: { p: LessonProblem; note: string; actions: WorkspaceActions } & ProblemProps) {
  const [text, setText] = useState("");
  const [code, setCode] = useState(p.code?.starter ?? "");
  const pad = useRef<PadHandle | null>(null);
  const [drawn, setDrawn] = useState(false);
  const [files, setFiles] = useState<Attached[]>([]);
  const d = useDialogs();
  const media = (name: string) => `${parentOf(note)}/Media/${name}`;
  const [mode, modeHint] = (MODE[p.mode] ?? ["Problem", ""]).map((s) => tr(s));

  const handIn = (results: string | null = null) => {
    const drawing = p.answerKind === "drawing" && drawn ? (pad.current?.png() ?? null) : null;
    x.onSubmit({ text, drawing: null, code: p.answerKind === "code" ? code : null, results }, drawing, files.map((f) => f.data));
    setText("");
    setFiles([]);
    pad.current?.clear();
  };
  const ready =
    p.answerKind === "code" ? code.trim() !== "" : p.answerKind === "drawing" ? drawn || text.trim() !== "" || files.length > 0 : text.trim() !== "" || files.length > 0;

  return (
    <div className={`practice-problem${x.open ? " is-open" : ""}${p.verdict ? ` is-${p.verdict}` : ""}`}>
      <div className="lesson-question-head">
        <span className={`practice-mode mode-${p.mode}`} title={modeHint}>
          {mode}
        </span>
        {tr(TEMPLATE[p.template]) && <span className="muted small">{tr(TEMPLATE[p.template])}</span>}
        {p.ideas.length > 0 && <span className="muted small practice-ideas">· {p.ideas.join(" · ")}</span>}
        <span className="muted small practice-id">{p.id}</span>
      </div>
      <Markdown text={p.prompt} sourcePath={note} actions={actions} className="lesson-prompt" />

      {p.work.map((w, i) => (
        <div key={i} className="practice-work">
          <span className="muted small">{p.work.length > 1 ? tr("Your try {v0}", { v0: i + 1 }) : tr("Your work")}</span>
          {w.text && <p>{w.text}</p>}
          {w.drawing && <MediaImage path={media(w.drawing)} alt={tr("Your drawing")} />}
          {w.code && <pre className="practice-code-shown">{w.code}</pre>}
          {(w.attachments?.length ?? 0) > 0 && (
            <div className="attach-work is-shown">
              {w.attachments!.map((m) => (
                <MediaImage key={m} path={media(m)} alt={tr("Your work")} className="attach-work-shown" />
              ))}
            </div>
          )}
          {w.results && <p className="muted small">{w.results}</p>}
        </div>
      ))}

      {x.open && (
        <div className="practice-answer">
          {p.answerKind === "drawing" && (
            <DrawingPad
              handle={pad}
              background={p.background ? { url: media(p.background.media), region: p.background.region } : null}
              onChange={setDrawn}
              disabled={x.busy}
            />
          )}
          {p.answerKind === "code" && p.code ? (
            <CodeBox code={code} onCode={setCode} tests={p.code.tests} busy={x.busy} onHandIn={(results) => handIn(results)} />
          ) : (
            <div className="with-dictate">
              <textarea
                className="practice-text"
                rows={p.answerKind === "drawing" ? 2 : 4}
                placeholder={p.answerKind === "drawing" ? tr("Anything to say about your drawing (optional)") : tr("Your answer and how you got there")}
                value={text}
                disabled={x.busy}
                onChange={(e) => setText(e.target.value)}
              />
              <Dictate speech={x.speech} deepgram={x.deepgram} onSpent={x.onSpent} disabled={x.busy} onText={(t) => setText((v) => join(v, t))} />
            </div>
          )}
          {p.answerKind !== "code" && <AttachWork files={files} onChange={setFiles} disabled={x.busy} onError={(m) => d.toast(m, true)} />}
          <div className="lesson-question-buttons">
            {p.answerKind !== "code" && (
              <button className="primary" disabled={!ready || x.busy} onClick={() => handIn()}>
                {tr("Hand in")}</button>
            )}
            <button disabled={x.busy} onClick={x.onHint} title={tr("A nudge from where you are, not the answer")}>
              {tr("Hint")}{p.hints ? tr(" ({hints} so far)", { hints: p.hints }) : ""}
            </button>
            <button className="link" disabled={x.busy} onClick={() => x.onReply(tr("I give up on this one. Show me the solution."))}>
              {tr("Show the solution")}</button>
          </div>
        </div>
      )}

      {p.verdict && (
        <div className="practice-solution">
          <div className={`practice-verdict verdict-${p.verdict}`}>{tr(VERDICT[p.verdict]) ?? p.verdict}</div>
          {p.feedback && <Markdown text={p.feedback} sourcePath={note} actions={actions} />}
          {p.solution && (
            <>
              <span className="muted small">{tr("Solution")}</span>
              <Markdown text={p.solution} sourcePath={note} actions={actions} className="practice-solution-text" />
            </>
          )}
        </div>
      )}
      {x.offerNext && (
        <div className="lesson-question-buttons">
          <button className="primary" disabled={x.busy} onClick={() => x.onReply(tr("Next problem."))}>
            {tr("Next problem →")}</button>
          <button className="link" disabled={x.busy} onClick={() => x.onReply(tr("Let's stop here. Sum up how it went."))}>
            {tr("End practice")}</button>
        </div>
      )}
    </div>
  );
}

export function MediaImage({ path, alt, className = "practice-drawing" }: { path: string; alt: string; className?: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    mediaUrl(path).then(
      (u) => live && setUrl(u),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [path]);
  return url ? <img className={className} src={url} alt={alt} /> : null;
}

// ---- Drawing pad -------------------------------------------------------------

export interface PadHandle {
  png(): string | null;
  clear(): void;
}

type Stroke = { color: string; width: number; points: [number, number][] };
const W = 720;
const H = 440;
const PENS = [
  { color: "#1f1f1f", label: N_("Black") },
  { color: "#d93a3a", label: N_("Red") },
  { color: "#2f6fd6", label: N_("Blue") },
];

export function DrawingPad({
  handle,
  background,
  onChange,
  disabled,
}: {
  handle: React.MutableRefObject<PadHandle | null>;
  background: { url: string; region: { x: number; y: number; w: number; h: number } | null } | null;
  onChange: (drawn: boolean) => void;
  disabled?: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [pen, setPen] = useState(PENS[0].color);
  const [width, setWidth] = useState(3);
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const live = useRef<Stroke | null>(null);

  useEffect(() => {
    if (!background) return setImg(null);
    let on = true;
    mediaUrl(background.url).then((u) => {
      const i = new Image();
      i.onload = () => on && setImg(i);
      i.src = u;
    }, () => {});
    return () => {
      on = false;
    };
  }, [background?.url]); // eslint-disable-line react-hooks/exhaustive-deps

  const draw = useCallback(() => {
    const c = canvas.current;
    const ctx = c?.getContext("2d");
    if (!c || !ctx) return;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, W, H);
    if (img) {
      const r = background?.region ?? { x: 0, y: 0, w: 1, h: 1 };
      const sw = img.naturalWidth * r.w;
      const sh = img.naturalHeight * r.h;
      const k = Math.min(W / sw, H / sh);
      ctx.drawImage(img, img.naturalWidth * r.x, img.naturalHeight * r.y, sw, sh, (W - sw * k) / 2, (H - sh * k) / 2, sw * k, sh * k);
    } else {
      // A light grid, for sketching graphs.
      ctx.strokeStyle = "#e8e8ee";
      ctx.lineWidth = 1;
      for (let x = 40; x < W; x += 40) {
        ctx.beginPath();
        ctx.moveTo(x + 0.5, 0);
        ctx.lineTo(x + 0.5, H);
        ctx.stroke();
      }
      for (let y = 40; y < H; y += 40) {
        ctx.beginPath();
        ctx.moveTo(0, y + 0.5);
        ctx.lineTo(W, y + 0.5);
        ctx.stroke();
      }
    }
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const s of [...strokes, ...(live.current ? [live.current] : [])]) {
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.width;
      ctx.beginPath();
      s.points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      if (s.points.length === 1) ctx.lineTo(s.points[0][0] + 0.1, s.points[0][1]);
      ctx.stroke();
    }
  }, [strokes, img, background?.region]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(draw, [draw]);
  useEffect(() => onChange(strokes.length > 0), [strokes, onChange]);

  handle.current = {
    png: () => {
      const data = canvas.current?.toDataURL("image/png");
      return data ? data.slice(data.indexOf(",") + 1) : null;
    },
    clear: () => setStrokes([]),
  };

  const at = (e: React.PointerEvent): [number, number] => {
    const r = canvas.current!.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * W, ((e.clientY - r.top) / r.height) * H];
  };

  return (
    <div className="drawing-pad">
      <canvas
        ref={canvas}
        width={W}
        height={H}
        aria-label={tr("Drawing pad")}
        style={{ touchAction: "none" }}
        onPointerDown={(e) => {
          if (disabled) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          live.current = { color: pen, width, points: [at(e)] };
          draw();
        }}
        onPointerMove={(e) => {
          if (!live.current) return;
          live.current.points.push(at(e));
          draw();
        }}
        onPointerUp={() => {
          const s = live.current;
          live.current = null;
          if (s) setStrokes((x) => [...x, s]);
        }}
        onPointerCancel={() => {
          live.current = null;
          draw();
        }}
      />
      <div className="drawing-tools">
        {PENS.map((p) => (
          <button
            key={p.color}
            className={`drawing-pen${pen === p.color ? " is-active" : ""}`}
            title={tr(p.label)}
            aria-label={tr("{color} pen", { color: tr(p.label) })}
            aria-pressed={pen === p.color}
            onClick={() => setPen(p.color)}
          >
            <i style={{ background: p.color }} />
          </button>
        ))}
        <select value={width} onChange={(e) => setWidth(Number(e.target.value))} aria-label={tr("Pen size")}>
          <option value={2}>{tr("Thin")}</option>
          <option value={3}>{tr("Medium")}</option>
          <option value={6}>{tr("Thick")}</option>
        </select>
        <button className="small" disabled={!strokes.length} onClick={() => setStrokes((s) => s.slice(0, -1))}>
          {tr("Undo")}</button>
        <button className="small" disabled={!strokes.length} onClick={() => setStrokes([])}>
          {tr("Clear")}</button>
      </div>
    </div>
  );
}

// ---- Code ----------------------------------------------------------------------

interface RunResult {
  results: { name: string; pass: boolean; got: string | null; error?: string }[];
  logs: string[];
  error: string | null;
}

let runs = 0;

/** A sandboxed frame that runs code against tests. */
function useRunner() {
  const frame = useRef<HTMLIFrameElement>(null);
  const ready = useRef<Promise<void> | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!inTauri) return;
    void import("@tauri-apps/api/core").then(({ convertFileSrc }) => setSrc(convertFileSrc("runner", "studyaid-demo")));
  }, []);
  const element = (
    <iframe
      ref={frame}
      className="code-runner"
      title={tr("Code runner")}
      sandbox="allow-scripts"
      aria-hidden
      {...(inTauri ? { src: src ?? "about:blank" } : { srcDoc: runnerPage })}
    />
  );
  const run = (code: string, tests: CodeTest[]) =>
    new Promise<RunResult>((resolve, reject) => {
      const id = `run${++runs}`;
      const win = () => frame.current?.contentWindow;
      ready.current ??= new Promise<void>((ok) => {
        const onReady = (e: MessageEvent) => {
          if (e.source === win() && e.data?.studyaidRunner === "ready") {
            window.removeEventListener("message", onReady);
            ok();
          }
        };
        window.addEventListener("message", onReady);
        // Already loaded before we listened.
        window.setTimeout(ok, 1500);
      });
      const onMessage = (e: MessageEvent) => {
        if (e.source !== win() || e.data?.studyaidRun !== id) return;
        window.removeEventListener("message", onMessage);
        window.clearTimeout(t);
        resolve(e.data as RunResult);
      };
      const t = window.setTimeout(() => {
        window.removeEventListener("message", onMessage);
        reject(new Error(tr("The code runner didn't answer.")));
      }, 8000);
      window.addEventListener("message", onMessage);
      void ready.current.then(() => win()?.postMessage({ studyaidRun: id, code, tests }, "*"));
    });
  return { element, run };
}

function summary(r: RunResult) {
  if (r.error) return `Error: ${r.error}`;
  const passed = r.results.filter((x) => x.pass).length;
  const lines = r.results.map((x) => `${x.pass ? "✓" : "✗"} ${x.name}${x.pass ? "" : x.error ? ` (error: ${x.error})` : ` (got ${x.got})`}`);
  return `${passed} of ${r.results.length} tests passed. ${lines.join("; ")}${r.logs.length ? `. Printed: ${r.logs.slice(0, 10).join(" | ")}` : ""}`;
}

export function CodeBox({
  code,
  onCode,
  tests,
  busy,
  onHandIn,
}: {
  code: string;
  onCode: (c: string) => void;
  tests: CodeTest[];
  busy: boolean;
  onHandIn: (results: string) => void;
}) {
  const runner = useRunner();
  const [result, setResult] = useState<RunResult | null>(null);
  const [ran, setRan] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  const test = async () => {
    setRunning(true);
    try {
      const r = await runner.run(code, tests);
      setResult(r);
      setRan(code);
      return r;
    } catch (e) {
      const r = { results: [], logs: [], error: e instanceof Error ? e.message : String(e) };
      setResult(r);
      return r;
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="code-box">
      <textarea
        className="code-input"
        spellCheck={false}
        value={code}
        rows={Math.min(22, Math.max(8, code.split("\n").length + 2))}
        aria-label={tr("Your code (JavaScript)")}
        disabled={busy}
        onChange={(e) => onCode(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Tab" && !e.shiftKey) {
            e.preventDefault();
            const el = e.currentTarget;
            const { selectionStart: a, selectionEnd: b } = el;
            onCode(`${code.slice(0, a)}  ${code.slice(b)}`);
            window.setTimeout(() => el.setSelectionRange(a + 2, a + 2), 0);
          } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void test();
          }
        }}
      />
      <div className="lesson-question-buttons">
        <button disabled={running || busy} onClick={() => void test()} title={tr("Ctrl+Enter")}>
          {running ? tr("Running…") : tr("▶ Run the tests")}
        </button>
        <button
          className="primary"
          disabled={running || busy || !code.trim()}
          onClick={async () => {
            const r = ran === code && result ? result : await test();
            onHandIn(summary(r));
          }}
        >
          {tr("Hand in")}</button>
        <span className="muted small">{tr("JavaScript, run on your computer in a sealed-off box with no internet.")}</span>
      </div>
      {result && (
        <div className="code-results">
          {result.error && <p className="code-error">{result.error}</p>}
          <ul>
            {result.results.map((r, i) => (
              <li key={i} className={r.pass ? "is-pass" : "is-fail"}>
                <span>{r.pass ? "✓" : "✗"}</span> {r.name}
                {!r.pass && <span className="muted small">{r.error ? tr(" (error: {error})", { error: r.error }) : tr(" (got {got}, expected {v1})", { got: r.got, v1: JSON.stringify(tests[i]?.expected) })}</span>}
              </li>
            ))}
          </ul>
          {result.logs.length > 0 && <pre className="code-logs">{result.logs.join("\n")}</pre>}
        </div>
      )}
      {runner.element}
    </div>
  );
}

// ---- Starting a session ------------------------------------------------------

export function StartPracticeModal({
  topic,
  initialAbout,
  focus,
  status,
  onSetup,
  onStarted,
  onClose,
}: {
  topic: string;
  initialAbout?: string;
  /** Ideas picked in the graph, or misses to work on. */
  focus?: string[];
  status: AiStatus | null;
  onSetup: () => void;
  onStarted: (note: string) => void;
  onClose: () => void;
}) {
  const d = useDialogs();
  const name = topic.split("/").pop() ?? topic;
  const [about, setAbout] = useState(initialAbout ?? "");
  const [busy, setBusy] = useState(false);
  const chips = [tr("My weakest ideas in {name}", { name }), tr("A mix of everything in {name}", { name }), tr("Harder problems that put the ideas of {name} together", { name })];
  const start = async () => {
    setBusy(true);
    try {
      const l = await tutor.practice(topic, about.trim(), focus?.length ? focus : null);
      onStarted(l.note);
    } catch (e) {
      d.toast(e instanceof Error ? e.message : String(e), true);
      setBusy(false);
    }
  };
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal ai-modal start-lesson start-practice" role="dialog" aria-label={tr("Practice with the tutor")}>
        <div className="modal-header">
          <h2>{tr("Practice {name}", { name })}</h2>
          <button className="icon-button" aria-label={tr("Close")} onClick={onClose}>
            ×
          </button>
        </div>
        {!status?.ready ? (
          <NotReady status={status} onSetup={onSetup} />
        ) : (
          <>
            <p className="muted small">
              {tr("The tutor sets problems one at a time, weakest ideas first: recalling an idea from a new cue, telling it apart from a look-alike, then putting several together. Ask for a hint any time; the solution shows when you're done with each one.")}</p>
            <label className="field">
              <span>{tr("What would you like to practice?")}</span>
              <textarea
                autoFocus
                rows={2}
                value={about}
                placeholder={tr("Leave empty for your weakest ideas in {name}", { name })}
                onChange={(e) => setAbout(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void start();
                  }
                }}
              />
            </label>
            {focus && focus.length > 0 && (
              <div className="lesson-focus">
                <span className="muted small">{tr("Working on")}{" "}{focus.length === 1 ? "this" : `these ${focus.length}`}:</span>
                <ul>
                  {focus.slice(0, 12).map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                  {focus.length > 12 && <li className="muted">{tr("and {v0} more", { v0: focus.length - 12 })}</li>}
                </ul>
              </div>
            )}
            <div className="lesson-ideas">
              {chips.map((c) => (
                <button key={c} className="chip" onClick={() => setAbout(c)}>
                  {c}
                </button>
              ))}
            </div>
            <p className="muted small">{tr("Sessions use your smart model and are saved in this topic's Lessons folder.")}</p>
            <div className="dialog-buttons">
              <button onClick={onClose}>{tr("Cancel")}</button>
              <button className="primary" disabled={busy} onClick={() => void start()}>
                {busy ? tr("Starting…") : tr("Start practicing")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
