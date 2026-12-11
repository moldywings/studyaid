import { useEffect, useRef, useState } from "react";
import { ai, api } from "../lib/api";
import {
  applyChanges,
  changesLibrary,
  describeOpen,
  lookAt,
  outline,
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

  const update = (id: number, patch: Partial<Message>) =>
    setMessages((ms) => ms.map((m) => (m.id === id ? { ...m, ...patch } : m)));

  /** Runs the steps that only open something. At most one dialog opens. */
  const runNavigation = async (steps: PlannedStep[]) => {
    let dialog = false;
    for (const { step: s, problem } of steps) {
      if (problem || changesLibrary(s)) continue;
      switch (s.op) {
        case "open":
          // Just made, so not in the sidebar's tree yet: say what it is.
          actions.open(s.path, { newTab: true, kind: extOf(s.path) ? undefined : "topic" });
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

  const send = async (text: string) => {
    text = text.trim();
    if (!text || working) return;
    const thisChat = chat.current;
    const student: Message = { id: nextId.current++, speaker: "student", text };
    const turns: AssistantTurn[] = [...messages.filter((m) => !m.error && !m.quiet), student].map((m) => ({
      speaker: m.speaker,
      text: turnText(m),
    }));
    setMessages((ms) => [...ms, student]);
    setDraft("");
    setWorking(true);
    const say = (m: Omit<Message, "id" | "speaker">) => {
      if (chat.current === thisChat) setMessages((ms) => [...ms, { id: nextId.current++, speaker: "assistant", ...m }]);
    };
    try {
      const library = outline(treeRef.current);
      const open = await describeOpen(openKind, openPath);
      // The assistant can ask to look at notes, topics and PDFs; the app
      // sends their contents back and asks again (a few rounds at most).
      let looked = "";
      const seen = new Set<string>();
      for (let round = 0; ; round++) {
        const est = await ai.estimateAssistant(turns, library, open, looked);
        if (est.remainingUsd !== null && est.maxCostUsd > est.remainingUsd) {
          say({
            text: tr("This message could take you past your spending limit ({v0} left), so it wasn't sent. You can raise the limit in Settings.", { v0: money(Math.max(0, est.remainingUsd)) }),
            error: true,
          });
          return;
        }
        if (round === 0 && est.remainingUsd !== null && est.maxCostUsd > CONFIRM_ABOVE_USD && !confirmedBig.current) {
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
        const r = await ai.assistant(turns, library, open, looked);
        if (chat.current !== thisChat) return;
        const looks = r.steps.filter((s) => s.op === "look" && !seen.has(s.path)).slice(0, 8);
        if (looks.length && round < 3) {
          say({ text: tr("Looking at {v0}…", { v0: looks.map((s) => s.path.split("/").pop()).join(", ") }), quiet: true });
          for (const s of looks) {
            seen.add(s.path);
            const body = await lookAt(s.path).catch((e) => `Couldn't open ${s.path}: ${message(e)}`);
            looked += `${body}\n\n`;
          }
          continue;
        }
        const steps = plan(
          r.steps.filter((s) => s.op !== "look"),
          treeRef.current,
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
      say({ text: message(e), error: true });
    } finally {
      actions.aiSpent();
      if (chat.current === thisChat) setWorking(false);
    }
  };

  /** Ticking or unticking a step re-checks the rest, since later steps can
   *  depend on earlier ones. */
  const toggle = (m: Message, i: number) => {
    const ticked = m.ticked!.map((t, j) => (j === i ? !t : t));
    const chosen = m.steps!.filter((_, j) => ticked[j]).map((s) => s.step);
    const replanned = plan(chosen, treeRef.current);
    let k = 0;
    const steps = m.steps!.map((s, j) => (ticked[j] ? { ...replanned[k++] } : { ...s, problem: null }));
    update(m.id, { ticked, steps });
  };

  const apply = async (m: Message) => {
    const chosen = m.steps!.filter((s, i) => m.ticked![i] && !s.problem);
    const changes: AssistantStep[] = chosen.filter((s) => changesLibrary(s.step)).map((s) => s.step);
    update(m.id, { state: "applying" });
    const r = await applyChanges(changes);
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
    if (!r.error) await runNavigation(chosen);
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
                {!!m.steps?.length && <Plan m={m} onToggle={(i) => toggle(m, i)} onApply={() => void apply(m)} onCancel={() => update(m.id, { state: "cancelled" })} onUndo={() => void undo(m)} />}
              </div>
            ),
          )}
          {working && <div className="assistant-msg is-assistant is-working">{tr("Thinking…")}</div>}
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
          <button className="primary" type="submit" disabled={working || !draft.trim()}>
            {tr("Send")}</button>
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
      {m.state === "cancelled" && <p className="muted small">{tr("Cancelled. Nothing was changed.")}</p>}
      {m.outcome && <p className={`small${/stopped|except/.test(m.outcome) ? " ai-error" : " muted"}`}>{m.outcome}</p>}
      {m.state === "applied" && hasChanges && !!m.undo?.length && (
        <button className="small" onClick={onUndo}>
          {tr("Undo")}</button>
      )}
    </div>
  );
}
