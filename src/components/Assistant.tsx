import { useEffect, useRef, useState } from "react";
import { ai, api, onEvent } from "../lib/api";
import {
  applyChanges,
  changesLibrary,
  describeOpen,
  lookAt,
  outline,
  checkEdits,
  plan,
  undoChanges,
  type PlannedStep,
  type UndoEntry,
} from "../lib/assistant";
import { baseName, extOf, parentOf, stripExt } from "../lib/paths";
import type { AiStatus, AssistantStep, AssistantTurn, TreeNode } from "../lib/types";
import { money } from "./Ai";
import { useDialogs } from "./Dialogs";
import Markdown from "./Markdown";
import type { WorkspaceActions } from "./Workspace";

import { tr, N_, plural } from "../i18n";
/** Messages that could cost more than this ask once per chat first. */
const CONFIRM_ABOVE_USD = 0.1;
/** After this long, the progress line says a stop and retry is fine. */
const SLOW_AFTER_MS = 90_000;

/** Rounds of looking before the assistant must answer (as the prompt says). */
const LOOK_ROUNDS = 4;
/** A reply that says what it will do, e.g. "I'll read pages 59-73 and write
 *  the note": with no steps, nothing would happen. */
const PROMISE = /\b(I'll|I will|I'm going to|Let me|I can now)\b|(します|しましょう|していきます)[。.!！]?\s*$/i;

/** Job ids, unique for this run of the app. */
let nextJob = Date.now();

/** What the assistant is doing right now, shown while it works. */
interface Progress {
  step: string;
  /** A second line, e.g. why the last try failed. */
  detail?: string;
  started: number;
}

class Stopped extends Error {}

/** Resolves or rejects like `p`, unless `signal` aborts first. */
function unlessStopped<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Stopped());
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new Stopped());
    signal.addEventListener("abort", stop, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

function clock(ms: number) {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

type PlanState = "proposed" | "applying" | "applied" | "cancelled" | "undoing" | "undone";

interface Message {
  id: number;
  speaker: "student" | "assistant";
  text: string;
  error?: boolean;
  steps?: PlannedStep[];
  /** Which steps are ticked (only library changes can be unticked). */
  ticked?: boolean[];
  state?: PlanState;
  undo?: UndoEntry[];
  /** What happened, shown under the steps. */
  outcome?: string;
  /** A small status line ("Looking at …"), not a full message. */
  quiet?: boolean;
  /** For an error or a stop: the message to send again. */
  retry?: string;
}

const SUGGESTIONS = [
  N_("Re-organize the topics in this subject"),
  N_("Quiz me on this topic"),
  N_("Make flashcards from this note"),
];

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

/** What the model is told about an earlier answer, so it knows what
 *  happened to its steps. */
function turnText(m: Message): string {
  if (m.speaker === "student" || !m.steps?.length) return m.text;
  const done =
    m.state === "applied" ? "carried out" : m.state === "undone" ? "carried out, then undone" : m.state === "cancelled" ? "not carried out" : "waiting for the student";
  const steps = m.steps.filter((s, i) => m.ticked?.[i] !== false && !s.problem).map((s) => s.label);
  return `${m.text}\n[Steps proposed (${done}): ${steps.join("; ")}]`;
}

export default function Assistant({
  visible,
  tree,
  openKind,
  openPath,
  status,
  actions,
  onClose,
  onSetup,
}: {
  visible: boolean;
  tree: TreeNode[];
  openKind: string | null;
  openPath: string | null;
  status: AiStatus | null;
  actions: WorkspaceActions;
  onClose: () => void;
  onSetup: () => void;
}) {
  const d = useDialogs();
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState("");
  const [working, setWorking] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [now, setNow] = useState(Date.now());
  /** Stops the message being worked on. */
  const abort = useRef<AbortController | null>(null);
  /** The backend job of the request in flight, if one is. */
  const job = useRef<number | null>(null);
  const confirmedBig = useRef(false);
  const nextId = useRef(1);
  const chat = useRef(0);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const treeRef = useRef(tree);
  treeRef.current = tree;

  useEffect(() => {
    if (visible) input.current?.focus();
  }, [visible]);
  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight, behavior: "smooth" });
  }, [messages, working]);
  // The elapsed time ticks while it works.
  useEffect(() => {
    if (!working) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [working]);
  // The backend says when a try failed and it's trying again.
  useEffect(
    () =>
      onEvent<{ job: number; attempt: number; attempts: number; error: string }>("ai-progress", (p) => {
        if (p.job !== job.current) return;
        setProgress((old) =>
          old && {
            ...old,
            step: tr("Trying again ({n} of {total})…", { n: p.attempt, total: p.attempts }),
            detail: tr("The last try failed: {error}", { error: p.error }),
          },
        );
      }),
    [],
  );

  const update = (id: number, patch: Partial<Message>) =>
    setMessages((ms) => ms.map((m) => (m.id === id ? { ...m, ...patch } : m)));

  /** Runs the steps that only open something. At most one dialog opens. */
  const runNavigation = async (steps: PlannedStep[]) => {
    let dialog = false;
    // The first thing opens like a click; any more go in tabs beside it.
    let opened = false;
    for (const { step: s, problem } of steps) {
      if (problem || changesLibrary(s)) continue;
      switch (s.op) {
        case "open":
          // Just made, so not in the sidebar's tree yet: say what it is.
          actions.open(s.path, { newTab: opened, kind: extOf(s.path) ? undefined : "topic" });
          opened = true;
          break;
        case "study":
          actions.study(s.path);
          break;
        case "quiz":
          actions.quiz(s.path);
          break;
        case "exam":
          actions.exam(s.names);
          break;
        case "make_cards":
        case "make_questions": {
          if (dialog) break;
          dialog = true;
          const material = await api.readText(s.path).catch(() => "");
          const req = {
            topic: parentOf(s.path),
            material,
            source: `[[${stripExt(baseName(s.path))}]]`,
            label: stripExt(baseName(s.path)),
          };
          if (s.op === "make_cards") actions.generateCards(req);
          else actions.generateQuestions(req);
          break;
        }
      }
    }
  };

  const stop = () => {
    abort.current?.abort();
    if (job.current !== null) void ai.cancel(job.current).catch(() => {});
  };

  /** Sends `text`. `drop` leaves earlier messages out (a retry replaces the
   *  failed try). */
  const send = async (text: string, drop: number[] = []) => {
    text = text.trim();
    if (!text || working) return;
    const thisChat = chat.current;
    const controller = new AbortController();
    abort.current = controller;
    const signal = controller.signal;
    const started = Date.now();
    const step = (s: string, detail?: string) => {
      if (!signal.aborted) setProgress({ step: s, detail, started });
    };
    const model = status?.settings.smartModel || status?.settings.fastModel || tr("the model");
    const student: Message = { id: nextId.current++, speaker: "student", text };
    const kept = messages.filter((m) => !drop.includes(m.id));
    const turns: AssistantTurn[] = [...kept.filter((m) => !m.error && !m.quiet), student].map((m) => ({
      speaker: m.speaker,
      text: turnText(m),
    }));
    setMessages((ms) => [...ms.filter((m) => !drop.includes(m.id)), student]);
    setDraft("");
    setWorking(true);
    step(tr("Getting ready…"));
    const say = (m: Omit<Message, "id" | "speaker">) => {
      if (chat.current === thisChat) setMessages((ms) => [...ms, { id: nextId.current++, speaker: "assistant", ...m }]);
    };
    try {
      const library = outline(treeRef.current);
      const reading = (path: string) => (done: number, total: number) =>
        step(tr("Reading the text of {name} (page {n} of {total})…", { name: baseName(path), n: done + 1, total }));
      if (openPath && openKind && ["note", "topic", "pdf", "file"].includes(openKind)) step(tr("Reading {name}…", { name: baseName(openPath) || openPath }));
      const open = await unlessStopped(describeOpen(openKind, openPath, { signal, onPage: openPath ? reading(openPath) : undefined }), signal);
      // The assistant can ask to look at notes, topics and PDFs; the app
      // sends their contents back and asks again (a few rounds at most).
      // What it looked at, by path and pages. Reading pages of a PDF
      // replaces its outline, to leave room for the pages.
      const lookedAt = new Map<string, string>();
      /** Notes to the model about its last answer. */
      let nudge = "";
      let nudged = false;
      let looking = 0;
      const lookKey = (s: AssistantStep) => `${s.path}#${s.op === "look" && extOf(s.path) === "pdf" ? s.name : ""}`;
      const lookLabel = (s: AssistantStep) =>
        extOf(s.path) === "pdf" && s.name ? tr("{name}, pages {pages}", { name: baseName(s.path), pages: s.name }) : baseName(s.path) || s.path;
      for (let round = 0; ; round++) {
        const looked = [...lookedAt.values(), nudge].filter(Boolean).join("\n\n");
        nudge = "";
        const est = await unlessStopped(ai.estimateAssistant(turns, library, open, looked), signal);
        if (est.remainingUsd !== null && est.maxCostUsd > est.remainingUsd) {
          say({
            text: tr("This message could take you past your spending limit ({v0} left), so it wasn't sent. You can raise the limit in Settings.", { v0: money(Math.max(0, est.remainingUsd)) }),
            error: true,
          });
          return;
        }
        if (round === 0 && est.remainingUsd !== null && est.maxCostUsd > CONFIRM_ABOVE_USD && !confirmedBig.current) {
          setProgress(null);
          const ok = await d.confirm(
            tr("Messages here are bigger jobs"),
            tr("Your whole library outline goes with each message, so one could cost up to {v0} (usually much less). You have {v1} left this month. You won't be asked again in this chat.", { v0: money(est.maxCostUsd), v1: money(est.remainingUsd) }),
            { confirm: tr("Send") },
          );
          if (!ok) {
            setMessages((ms) => ms.filter((m) => m.id !== student.id));
            setDraft(text);
            return;
          }
          confirmedBig.current = true;
        }
        step(
          round === 0
            ? tr("Waiting for {model} to answer…", { model })
            : tr("Waiting for {model} to answer, with what it looked at (round {n})…", { model, n: round + 1 }),
        );
        const id = nextJob++;
        job.current = id;
        const r = await unlessStopped(ai.assistant(turns, library, open, looked, id), signal).finally(() => {
          if (job.current === id) job.current = null;
        });
        if (chat.current !== thisChat) return;
        const asked = r.steps.filter((s) => s.op === "look");
        const looks = asked.filter((s) => !lookedAt.has(lookKey(s))).slice(0, 8);
        const work = r.steps.filter((s) => s.op !== "look");
        if (asked.length && !work.length) {
          if (looking < LOOK_ROUNDS && looks.length) {
            looking++;
            say({ text: tr("Looking at {v0}…", { v0: looks.map(lookLabel).join(", ") }), quiet: true });
            for (const s of looks) {
              step(tr("Looking at {v0}…", { v0: lookLabel(s) }));
              const pages = extOf(s.path) === "pdf" ? s.name : "";
              const body = await unlessStopped(lookAt(s.path, { signal, onPage: reading(s.path), pages }), signal).catch((e) => {
                if (signal.aborted) throw e;
                return `Couldn't open ${s.path}: ${message(e)}`;
              });
              if (pages) lookedAt.delete(`${s.path}#`);
              lookedAt.set(lookKey(s), body);
            }
            continue;
          }
          if (!nudged) {
            // Asked again for what it has, or ran out of rounds: one more
            // try, told to answer from what it has.
            nudged = true;
            nudge = looks.length
              ? "[App: you've used every round of looking. Answer now with the steps that do what the student asked, from what's above.]"
              : `[App: you already have ${asked.map((s) => lookLabel(s)).join(", ")} above. Don't ask for it again: give the steps that do what the student asked, or look at different pages.]`;
            continue;
          }
        } else if (!r.steps.length && round > 0 && PROMISE.test(r.reply) && !nudged) {
          // Said what it would do, then stopped.
          nudged = true;
          nudge = `[App: your last answer was "${r.reply.slice(0, 300)}" with no steps, so nothing happened. Do it now: give the steps.]`;
          continue;
        }
        if (!work.length && asked.length) {
          say({
            text: tr("The assistant kept asking to read more instead of answering, so it was stopped. Try asking for a smaller part, like fewer pages."),
            error: true,
            retry: text,
          });
          break;
        }
        const steps = await checkEdits(
          plan(
            r.steps.filter((s) => s.op !== "look"),
            treeRef.current,
          ),
        );
        const changes = steps.some((s) => changesLibrary(s.step));
        say({
          text: r.reply,
          steps,
          ticked: steps.map(() => true),
          state: changes ? "proposed" : "applied",
        });
        if (!changes) await runNavigation(steps);
        break;
      }
    } catch (e) {
      if (signal.aborted || e instanceof Stopped || message(e) === "Stopped.") {
        say({ text: tr("Stopped after {time}. Nothing was changed.", { time: clock(Date.now() - started) }), quiet: true, retry: text });
      } else {
        say({ text: message(e), error: true, retry: text });
      }
    } finally {
      actions.aiSpent();
      if (abort.current === controller) abort.current = null;
      if (chat.current === thisChat) {
        setWorking(false);
        setProgress(null);
      }
    }
  };

  /** Ticking or unticking a step re-checks the rest, since later steps can
   *  depend on earlier ones. */
  const toggle = async (m: Message, i: number) => {
    const ticked = m.ticked!.map((t, j) => (j === i ? !t : t));
    update(m.id, { ticked });
    const chosen = m.steps!.filter((_, j) => ticked[j]).map((s) => s.step);
    const replanned = await checkEdits(plan(chosen, treeRef.current));
    let k = 0;
    const steps = m.steps!.map((s, j) => (ticked[j] ? { ...replanned[k++] } : { ...s, problem: null }));
    update(m.id, { ticked, steps });
  };

  const apply = async (m: Message) => {
    const chosen = m.steps!.filter((s, i) => m.ticked![i] && !s.problem);
    const changes: AssistantStep[] = chosen.filter((s) => changesLibrary(s.step)).map((s) => s.step);
    update(m.id, { state: "applying" });
    let r: Awaited<ReturnType<typeof applyChanges>>;
    try {
      r = await applyChanges(changes);
    } catch (e) {
      update(m.id, { state: "proposed", outcome: message(e) });
      return;
    }
    actions.pathsChanged(r.moves, r.trashed);
    actions.refresh();
    const n = (k: number) => plural(k, "{n} change", "{n} changes");
    update(m.id, {
      state: "applied",
      undo: r.undo,
      outcome: r.error
        ? tr("Made {done} of {total}, then stopped: {error}", { done: r.done, total: n(changes.length), error: r.error }) + (r.done ? tr(" Undo puts back what was changed.") : "")
        : tr("Done: {n} made.", { n: n(r.done) }),
    });
    if (!r.error) await runNavigation(chosen).catch((e) => update(m.id, { outcome: message(e) }));
  };

  const undo = async (m: Message) => {
    update(m.id, { state: "undoing" });
    const r = await undoChanges(m.undo ?? []);
    actions.pathsChanged(r.moves, []);
    actions.refresh();
    update(m.id, {
      state: "undone",
      outcome: r.errors.length
        ? tr("Undone, except: {errors} Things moved to the trash are in .studyaid/trash inside your vault.", { errors: r.errors.join(" ") })
        : tr("Undone. Your library is back the way it was."),
    });
  };

  const newChat = () => {
    stop();
    chat.current++;
    setMessages([]);
    setWorking(false);
    confirmedBig.current = false;
    input.current?.focus();
  };

  // Closed, it keeps the conversation but shows nothing.
  if (!visible) return <aside className="assistant is-hidden" aria-hidden />;

  return (
    <aside className="assistant" aria-label={tr("Assistant")}>
      <div className="assistant-header">
        <strong>{tr("✦ Assistant")}</strong>
        <span className="spacer" />
        {messages.length > 0 && (
          <button className="link small" onClick={newChat} title={tr("Start over")}>
            {tr("New chat")}</button>
        )}
        <button className="icon-button" onClick={onClose} title={tr("Close (Ctrl+J)")} aria-label={tr("Close assistant")}>
          ×
        </button>
      </div>

      {!status?.ready ? (
        <div className="assistant-body">
          <div className="ai-not-ready">
            <p>{status?.problem ?? tr("AI isn't set up yet.")}</p>
            <p className="muted small">
              {tr("The assistant uses your own AI account, so you pay your provider directly, with a monthly cap you choose.")}</p>
            <button className="primary" onClick={onSetup}>
              {tr("Open AI settings")}</button>
          </div>
        </div>
      ) : (
        <div className="assistant-body" ref={list}>
          {messages.length === 0 && (
            <div className="assistant-intro">
              <p>{tr("Ask for something in your own words. Before anything in your library changes, you'll see the plan and approve it, and you can undo it afterwards.")}</p>
              <div className="assistant-suggestions">
                {SUGGESTIONS.map((s) => (
                  <button key={s} onClick={() => void send(tr(s))}>
                    {tr(s)}
                  </button>
                ))}
              </div>
            </div>
          )}
          {messages.map((m) =>
            m.speaker === "student" ? (
              <div key={m.id} className="assistant-msg is-student">
                {m.text}
              </div>
            ) : (
              <div key={m.id} className={`assistant-msg is-assistant${m.error ? " is-error" : ""}${m.quiet ? " is-quiet" : ""}`}>
                {m.error ? <p className="ai-error">{m.text}</p> : m.text && <Markdown text={m.text} sourcePath="" />}
                {m.retry && m.id === messages[messages.length - 1]?.id && !working && (
                  <button
                    className="small assistant-retry"
                    onClick={() => {
                      // The failed try and the message it answered make way for the new try.
                      const i = messages.indexOf(m);
                      const asked = messages.slice(0, i).reverse().find((x) => x.speaker === "student");
                      void send(m.retry!, [m.id, ...(asked && asked.text === m.retry ? [asked.id] : [])]);
                    }}
                  >
                    {tr("Try again")}</button>
                )}
                {!!m.steps?.length && <Plan m={m} onToggle={(i) => void toggle(m, i)} onApply={() => void apply(m)} onCancel={() => update(m.id, { state: "cancelled" })} onUndo={() => void undo(m)} />}
              </div>
            ),
          )}
          {working && (
            <div className="assistant-msg is-assistant is-working" role="status">
              <div className="assistant-progress">
                <span className="assistant-spinner" aria-hidden />
                <span className="assistant-progress-step">{progress?.step ?? tr("Thinking…")}</span>
                {progress && <span className="assistant-progress-time">{clock(now - progress.started)}</span>}
              </div>
              {progress?.detail && <p className="small ai-error">{progress.detail}</p>}
              {progress && now - progress.started > SLOW_AFTER_MS && (
                <p className="small muted">{tr("This is taking longer than usual. Big libraries and slow models can take a few minutes. If it seems stuck, stop it and try again.")}</p>
              )}
              {progress && (
                <button className="small" onClick={stop}>
                  {tr("Stop")}</button>
              )}
            </div>
          )}
        </div>
      )}

      {status?.ready && (
        <form
          className="assistant-input"
          onSubmit={(e) => {
            e.preventDefault();
            void send(draft);
          }}
        >
          <textarea
            ref={input}
            value={draft}
            rows={2}
            placeholder={tr("Ask or tell the assistant…")}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send(draft);
              }
            }}
          />
          {working ? (
            <button type="button" onClick={stop}>
              {tr("Stop")}</button>
          ) : (
            <button className="primary" type="submit" disabled={!draft.trim()}>
              {tr("Send")}</button>
          )}
        </form>
      )}
    </aside>
  );
}

function Plan({
  m,
  onToggle,
  onApply,
  onCancel,
  onUndo,
}: {
  m: Message;
  onToggle: (i: number) => void;
  onApply: () => void;
  onCancel: () => void;
  onUndo: () => void;
}) {
  const steps = m.steps!;
  const proposed = m.state === "proposed";
  const ready = steps.filter((s, i) => m.ticked![i] && !s.problem && changesLibrary(s.step)).length;
  const hasChanges = steps.some((s) => changesLibrary(s.step));
  return (
    <div className={`assistant-plan is-${m.state}`}>
      <ol>
        {steps.map((s, i) => (
          <li key={i} className={`${s.problem ? "has-problem" : ""}${m.ticked![i] ? "" : " is-off"}${s.step.op === "trash" ? " is-trash" : ""}`}>
            {changesLibrary(s.step) && proposed ? (
              <label>
                <input type="checkbox" checked={m.ticked![i]} onChange={() => onToggle(i)} />
                <span>{s.label}</span>
              </label>
            ) : (
              <span>{s.label}</span>
            )}
            {s.step.op === "append_note" || (s.step.op === "create_note" && s.step.text.trim()) ? (
              <details>
                <summary className="muted small">{tr("Text")}</summary>
                <pre className="assistant-text">{s.step.text.trim()}</pre>
              </details>
            ) : null}
            {s.step.op === "edit_note" ? (
              <details>
                <summary className="muted small">{s.step.text.trim() ? tr("Change") : tr("New text")}</summary>
                {s.step.text.trim() && <pre className="assistant-text is-old">{s.step.text}</pre>}
                <pre className="assistant-text is-new">{s.step.answer || tr("(removed)")}</pre>
              </details>
            ) : null}
            {s.step.op === "add_card" || s.step.op === "add_question" ? (
              <div className="assistant-card small">
                <div className="assistant-card-side">
                  <Markdown text={s.step.text} sourcePath={s.step.parent} />
                </div>
                {s.step.names.length > 0 && (
                  <ul>
                    {s.step.names.map((c, j) => (
                      <li key={j} className={c === s.step.answer ? "is-correct" : ""}>
                        <Markdown text={c} sourcePath={s.step.parent} />
                      </li>
                    ))}
                  </ul>
                )}
                {!s.step.names.length && (
                  <div className="assistant-card-side is-back">
                    <Markdown text={s.step.answer} sourcePath={s.step.parent} />
                  </div>
                )}
              </div>
            ) : null}
            {s.problem && m.ticked![i] && <div className="small ai-error">{tr("Can't do this: {problem}.", { problem: s.problem })}</div>}
          </li>
        ))}
      </ol>
      {proposed && (
        <div className="assistant-plan-buttons">
          <button onClick={onCancel}>{tr("Cancel")}</button>
          <button className="primary" disabled={!ready} onClick={onApply}>
            {ready === 1 ? tr("Make this change") : tr("Make {ready} changes", { ready })}
          </button>
        </div>
      )}
      {m.state === "applying" && <p className="muted small">{tr("Making changes…")}</p>}
      {m.state === "undoing" && <p className="muted small">{tr("Undoing…")}</p>}
      {m.state === "cancelled" && <p className="muted small">{tr("Canceled. Nothing was changed.")}</p>}
      {m.outcome && <p className={`small${/stopped|except/.test(m.outcome) ? " ai-error" : " muted"}`}>{m.outcome}</p>}
      {m.state === "applied" && hasChanges && !!m.undo?.length && (
        <button className="small" onClick={onUndo}>
          {tr("Undo")}</button>
      )}
    </div>
  );
}
