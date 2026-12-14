// AI features: generating flashcards, "Explain this", and the spending bar.
// Every request goes through the desktop shell, which checks the spending
// limits before anything is sent.

import { useEffect, useRef, useState } from "react";
import { ai, api } from "../lib/api";
import { baseName } from "../lib/paths";
import type { AiStatus, ExplainStyle, GeneratedCard, QuestionFields, QuestionKind } from "../lib/types";
import { QUESTION_KINDS } from "../lib/types";
import { useDialogs } from "./Dialogs";
import Markdown from "./Markdown";
import { KIND_LABEL, QuestionFieldsEditor } from "./Questions";
import type { WorkspaceActions } from "./Workspace";

import { tr, N_ } from "../i18n";
export interface GenerateRequest {
  topic: string;
  /** The text the cards are written from. */
  material: string;
  /** Where it came from, as an Obsidian link stored on each card. */
  source?: string;
  /** Shown in the dialog, e.g. "Lecture 3.pdf, page 4". */
  label: string;
}

export interface ExplainRequest {
  passage: string;
  context?: string;
  topic?: string;
  source?: string;
}

/** Jobs that could cost more than this need a confirm first. */
const CONFIRM_ABOVE_USD = 0.1;

const COUNTS = [5, 10, 15, 20, 30];

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

export function isTiny(n: number) {
  return n > 0 && n < 0.01;
}

export function money(n: number) {
  if (isTiny(n)) return tr("under $0.01");
  return `$${n.toFixed(2)}`;
}

export function NotReady({ status, onSetup }: { status: AiStatus | null; onSetup: () => void }) {
  return (
    <div className="ai-not-ready">
      <p>{status?.problem ?? tr("AI isn't set up yet.")}</p>
      <p className="muted small">
        {tr("StudyAid uses your own AI account, so you pay your provider directly, with a monthly cap you choose.")}</p>
      <button className="primary" onClick={onSetup}>
        {tr("Open AI settings")}</button>
    </div>
  );
}

export function GenerateCardsModal({
  req,
  status,
  actions,
  onClose,
  onSetup,
  onSpent,
}: {
  req: GenerateRequest;
  status: AiStatus | null;
  actions: WorkspaceActions;
  onClose: () => void;
  onSetup: () => void;
  onSpent: () => void;
}) {
  const d = useDialogs();
  const [count, setCount] = useState(10);
  const [phase, setPhase] = useState<"setup" | "working" | "review" | "saving">("setup");
  const [error, setError] = useState<string | null>(null);
  const [cards, setCards] = useState<(GeneratedCard & { keep: boolean })[]>([]);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const generate = async () => {
    setError(null);
    try {
      const est = await ai.estimateCards(req.material, baseName(req.topic), count);
      if (est.remainingUsd !== null && est.maxCostUsd > est.remainingUsd) {
        setError(
          tr("This could take you past your spending limit ({v0} left), so it wasn't sent. Choose fewer cards, or raise the limit in Settings.", { v0: money(Math.max(0, est.remainingUsd)) }),
        );
        return;
      }
      const big =
        est.remainingUsd !== null && (est.maxCostUsd > CONFIRM_ABOVE_USD || est.maxCostUsd > est.remainingUsd * 0.25);
      if (big) {
        const ok = await d.confirm(
          tr("This is a bigger job"),
          tr("It could cost up to {v0} (usually much less). You have {v1} left this month.", { v0: money(est.maxCostUsd), v1: money(est.remainingUsd ?? 0) }),
          { confirm: tr("Generate") },
        );
        if (!ok) return;
      }
      setPhase("working");
      const r = await ai.generateCards(req.material, baseName(req.topic), count);
      if (!alive.current) return;
      setCards(r.cards.map((c) => ({ ...c, keep: true })));
      setPhase("review");
    } catch (e) {
      if (!alive.current) return;
      setError(message(e));
      setPhase("setup");
    } finally {
      onSpent();
    }
  };

  const save = async () => {
    const keep = cards.filter((c) => c.keep && c.front.trim());
    setPhase("saving");
    let saved = 0;
    try {
      for (const c of keep) {
        await api.saveCard({ path: null, topic: req.topic, front: c.front, back: c.back, source: req.source ?? null });
        saved++;
      }
      d.toast(tr("Added {saved} card{v1} to {v2}", { saved, v1: saved === 1 ? "" : "s", v2: baseName(req.topic) }));
      actions.refresh();
      onClose();
    } catch (e) {
      d.toast(tr("Saved {saved} of {length} cards: {v2}", { saved, length: keep.length, v2: message(e) }), true);
      actions.refresh();
      setPhase("review");
    }
  };

  const kept = cards.filter((c) => c.keep).length;
  const update = (i: number, patch: Partial<GeneratedCard & { keep: boolean }>) =>
    setCards((cs) => cs.map((c, j) => (j === i ? { ...c, ...patch } : c)));

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && phase !== "saving" && onClose()}>
      <div className="modal ai-modal" role="dialog" aria-label={tr("Generate flashcards")}>
        <div className="modal-header">
          <h2>{tr("Generate flashcards")}</h2>
          <span className="muted small ai-from" title={req.label}>
            {tr("From {label}", { label: req.label })}
          </span>
        </div>

        {!status?.ready ? (
          <NotReady status={status} onSetup={onSetup} />
        ) : phase === "setup" || phase === "working" ? (
          <>
            <p className="muted small">
              {tr("Your model reads this material and suggests cards for {v0}. You choose which to keep before anything is saved.", { v0: baseName(req.topic) })}</p>
            <blockquote className="ai-material">{req.material.trim().slice(0, 600)}{req.material.trim().length > 600 ? "…" : ""}</blockquote>
            <label className="field inline">
              <span>{tr("Up to")}</span>
              <select value={count} disabled={phase === "working"} onChange={(e) => setCount(Number(e.target.value))}>
                {COUNTS.map((n) => (
                  <option key={n} value={n}>
                    {tr("{n} cards", { n })}</option>
                ))}
              </select>
            </label>
            {error && <p className="ai-error">{error}</p>}
            <div className="dialog-buttons">
              <button onClick={onClose}>{phase === "working" ? tr("Stop") : tr("Cancel")}</button>
              <button className="primary" disabled={phase === "working"} onClick={generate}>
                {phase === "working" ? tr("Writing cards…") : tr("Generate")}
              </button>
            </div>
          </>
        ) : (
          <>
            <ol className="ai-cards">
              {cards.map((c, i) => (
                <li key={i} className={c.keep ? "" : "is-skipped"}>
                  <input
                    type="checkbox"
                    checked={c.keep}
                    onChange={(e) => update(i, { keep: e.target.checked })}
                    aria-label={tr("Keep card {v0}", { v0: i + 1 })}
                  />
                  <div className="ai-card-fields">
                    <textarea
                      value={c.front}
                      rows={2}
                      onChange={(e) => update(i, { front: e.target.value })}
                      aria-label={tr("Front of card {v0}", { v0: i + 1 })}
                    />
                    <textarea
                      value={c.back}
                      rows={2}
                      onChange={(e) => update(i, { back: e.target.value })}
                      aria-label={tr("Back of card {v0}", { v0: i + 1 })}
                    />
                  </div>
                </li>
              ))}
            </ol>
            <div className="dialog-buttons">
              <button className="link" onClick={() => setCards((cs) => cs.map((c) => ({ ...c, keep: kept < cs.length })))}>
                {kept < cards.length ? tr("Select all") : tr("Select none")}
              </button>
              <span className="spacer" />
              <button onClick={onClose} disabled={phase === "saving"}>
                {tr("Discard")}</button>
              <button className="primary" disabled={!kept || phase === "saving"} onClick={save}>
                {phase === "saving" ? tr("Saving…") : tr("Add {kept} card{v1}", { kept, v1: kept === 1 ? "" : "s" })}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

const QUESTION_COUNTS = [3, 5, 10, 15, 20];

export function GenerateQuestionsModal({
  req,
  status,
  actions,
  onClose,
  onSetup,
  onSpent,
}: {
  req: GenerateRequest;
  status: AiStatus | null;
  actions: WorkspaceActions;
  onClose: () => void;
  onSetup: () => void;
  onSpent: () => void;
}) {
  const d = useDialogs();
  const [count, setCount] = useState(5);
  const [kinds, setKinds] = useState<QuestionKind[]>(QUESTION_KINDS.map((k) => k.id));
  const [phase, setPhase] = useState<"setup" | "working" | "review" | "saving">("setup");
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<(QuestionFields & { keep: boolean })[]>([]);
  const [open, setOpen] = useState<number | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const topicName = baseName(req.topic);
  const generate = async () => {
    setError(null);
    try {
      const est = await ai.estimateQuestions(req.material, topicName, count, kinds);
      if (est.remainingUsd !== null && est.maxCostUsd > est.remainingUsd) {
        setError(
          tr("This could take you past your spending limit ({v0} left), so it wasn't sent. Choose fewer questions, or raise the limit in Settings.", { v0: money(Math.max(0, est.remainingUsd)) }),
        );
        return;
      }
      if (est.remainingUsd !== null && (est.maxCostUsd > CONFIRM_ABOVE_USD || est.maxCostUsd > est.remainingUsd * 0.25)) {
        const ok = await d.confirm(
          tr("This is a bigger job"),
          tr("It could cost up to {v0} (usually much less). You have {v1} left this month.", { v0: money(est.maxCostUsd), v1: money(est.remainingUsd) }),
          { confirm: tr("Generate") },
        );
        if (!ok) return;
      }
      setPhase("working");
      const r = await ai.generateQuestions(req.material, topicName, count, kinds);
      if (!alive.current) return;
      setItems(r.questions.map((q) => ({ ...q, keep: true })));
      setPhase("review");
    } catch (e) {
      if (!alive.current) return;
      setError(message(e));
      setPhase("setup");
    } finally {
      onSpent();
    }
  };

  const save = async () => {
    const keep = items.filter((q) => q.keep);
    setPhase("saving");
    let saved = 0;
    const failed: string[] = [];
    for (const { keep: _k, ...q } of keep) {
      try {
        await api.saveQuestion({ ...q, path: null, topic: req.topic, source: req.source ?? null });
        saved++;
      } catch (e) {
        failed.push(message(e));
      }
    }
    actions.refresh();
    if (failed.length) {
      d.toast(tr("Added {saved} of {length}. {v2}", { saved, length: keep.length, v2: failed[0] }), true);
      setPhase("review");
    } else {
      d.toast(tr("Added {saved} question{v1} to {topicName}", { saved, v1: saved === 1 ? "" : "s", topicName }));
      onClose();
    }
  };

  const kept = items.filter((q) => q.keep).length;
  const update = (i: number, patch: Partial<QuestionFields & { keep: boolean }>) =>
    setItems((xs) => xs.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && phase !== "saving" && onClose()}>
      <div className="modal ai-modal" role="dialog" aria-label={tr("Generate questions")}>
        <div className="modal-header">
          <h2>{tr("Generate practice questions")}</h2>
          <span className="muted small ai-from" title={req.label}>
            {tr("From {label}", { label: req.label })}
          </span>
        </div>
        {!status?.ready ? (
          <NotReady status={status} onSetup={onSetup} />
        ) : phase === "setup" || phase === "working" ? (
          <>
            <p className="muted small">
              {tr("Your model reads this material and writes questions for {topicName}, each with an answer and an explanation. You check them before anything is saved.", { topicName })}</p>
            <blockquote className="ai-material">
              {req.material.trim().slice(0, 600)}
              {req.material.trim().length > 600 ? "…" : ""}
            </blockquote>
            <fieldset className="kind-picker" disabled={phase === "working"}>
              <legend className="muted small">{tr("Kinds of question")}</legend>
              {QUESTION_KINDS.map((k) => (
                <label key={k.id} className="checkbox">
                  <input
                    type="checkbox"
                    checked={kinds.includes(k.id)}
                    onChange={(e) => setKinds((ks) => (e.target.checked ? [...ks, k.id] : ks.filter((x) => x !== k.id)))}
                  />
                  {tr(k.label)}
                </label>
              ))}
            </fieldset>
            <label className="field inline">
              <span>{tr("Up to")}</span>
              <select value={count} disabled={phase === "working"} onChange={(e) => setCount(Number(e.target.value))}>
                {QUESTION_COUNTS.map((n) => (
                  <option key={n} value={n}>
                    {tr("{n} questions", { n })}</option>
                ))}
              </select>
            </label>
            {error && <p className="ai-error">{error}</p>}
            <div className="dialog-buttons">
              <button onClick={onClose}>{phase === "working" ? tr("Stop") : tr("Cancel")}</button>
              <button className="primary" disabled={phase === "working" || !kinds.length} onClick={generate}>
                {phase === "working" ? tr("Writing questions…") : tr("Generate")}
              </button>
            </div>
          </>
        ) : (
          <>
            <ol className="ai-cards ai-questions">
              {items.map((q, i) => (
                <li key={i} className={q.keep ? "" : "is-skipped"}>
                  <input type="checkbox" checked={q.keep} onChange={(e) => update(i, { keep: e.target.checked })} aria-label={tr("Keep question {v0}", { v0: i + 1 })} />
                  <div className="ai-card-fields">
                    <div className="ai-question-head">
                      <span className="pill">{tr(KIND_LABEL[q.kind])}</span>
                      <button className="link small" onClick={() => setOpen(open === i ? null : i)}>
                        {open === i ? tr("Done") : tr("Edit")}
                      </button>
                    </div>
                    {open === i ? (
                      <QuestionFieldsEditor fields={q} onChange={(f) => update(i, f)} sourcePath={req.topic} compact />
                    ) : (
                      <div className="ai-question-summary">
                        <Markdown text={q.prompt} sourcePath={req.topic} />
                        {q.kind === "multiple-choice" && (
                          <ul className="preview-choices">
                            {q.choices.map((c, j) => (
                              <li key={j} className={c.correct ? "is-correct" : ""}>
                                <Markdown text={c.text} sourcePath={req.topic} />
                              </li>
                            ))}
                          </ul>
                        )}
                        {(q.kind === "true-false" || q.kind === "short-answer") && (
                          <p className="muted small">{tr("Answer: {answer}", { answer: q.answer })}</p>
                        )}
                        {q.kind === "code" && q.answer && (
                          <Markdown text={`${tr("Model solution:")}\n\n\`\`\`${q.language ?? ""}\n${q.answer}\n\`\`\``} sourcePath={req.topic} />
                        )}
                        {q.kind === "template" && (
                          <p className="muted small mono">
                            {q.variables.join(" · ")} → {q.answer}
                            {q.unit ? ` ${q.unit}` : ""}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                </li>
              ))}
            </ol>
            <div className="dialog-buttons">
              <button className="link" onClick={() => setItems((xs) => xs.map((x) => ({ ...x, keep: kept < xs.length })))}>
                {kept < items.length ? tr("Select all") : tr("Select none")}
              </button>
              <span className="spacer" />
              <button onClick={onClose} disabled={phase === "saving"}>
                {tr("Discard")}</button>
              <button className="primary" disabled={!kept || phase === "saving"} onClick={save}>
                {phase === "saving" ? tr("Saving…") : tr("Add {kept} question{v1}", { kept, v1: kept === 1 ? "" : "s" })}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

const STYLES: { id: ExplainStyle; label: string }[] = [
  { id: "simpler", label: N_("Simpler") },
  { id: "example", label: N_("Example") },
  { id: "analogy", label: N_("Analogy") },
];

export function ExplainModal({
  req,
  status,
  actions,
  onClose,
  onSetup,
  onSpent,
}: {
  req: ExplainRequest;
  status: AiStatus | null;
  actions: WorkspaceActions;
  onClose: () => void;
  onSetup: () => void;
  onSpent: () => void;
}) {
  const [style, setStyle] = useState<ExplainStyle>("simpler");
  const [answers, setAnswers] = useState<Partial<Record<ExplainStyle, string>>>({});
  const [errors, setErrors] = useState<Partial<Record<ExplainStyle, string>>>({});
  const [busy, setBusy] = useState<ExplainStyle | null>(null);
  const [attempt, setAttempt] = useState(0);
  const started = useRef(new Set<ExplainStyle>());

  useEffect(() => {
    if (!status?.ready || started.current.has(style)) return;
    started.current.add(style);
    setBusy(style);
    ai.explain(req.passage, req.context ?? "", style)
      .then((r) => setAnswers((a) => ({ ...a, [style]: r.text })))
      .catch((e) => {
        started.current.delete(style);
        setErrors((x) => ({ ...x, [style]: message(e) }));
      })
      .finally(() => {
        setBusy((b) => (b === style ? null : b));
        onSpent();
      });
  }, [style, status?.ready, req, onSpent, attempt]);

  const retry = () => {
    setErrors((x) => ({ ...x, [style]: undefined }));
    started.current.delete(style);
    setAttempt((n) => n + 1);
  };

  const text = answers[style];
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal ai-modal" role="dialog" aria-label={tr("Explain this")}>
        <div className="modal-header">
          <h2>{tr("Explain this")}</h2>
          <button className="icon-button" aria-label={tr("Close")} onClick={onClose}>
            ×
          </button>
        </div>
        <blockquote className="ai-material">{req.passage.slice(0, 500)}{req.passage.length > 500 ? "…" : ""}</blockquote>
        {!status?.ready ? (
          <NotReady status={status} onSetup={onSetup} />
        ) : (
          <>
            <div className="segmented" role="tablist">
              {STYLES.map((s) => (
                <button
                  key={s.id}
                  role="tab"
                  aria-selected={style === s.id}
                  className={style === s.id ? "is-active" : ""}
                  onClick={() => setStyle(s.id)}
                >
                  {tr(s.label)}
                </button>
              ))}
            </div>
            <div className="ai-answer">
              {text ? (
                <Markdown text={text} sourcePath={req.source ?? ""} actions={actions} />
              ) : errors[style] ? (
                <>
                  <p className="ai-error">{errors[style]}</p>
                  <button onClick={retry}>{tr("Try again")}</button>
                </>
              ) : (
                <p className="muted">{busy === style ? tr("Thinking…") : ""}</p>
              )}
            </div>
            {text && req.topic && (
              <div className="dialog-buttons">
                <button
                  onClick={() => {
                    actions.editCard({ topic: req.topic!, front: req.passage, back: text, source: req.source });
                    onClose();
                  }}
                >
                  {tr("Make a card from this")}</button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** How much of the month's cap is used. */
export function SpendingBar({ status, compact = false }: { status: AiStatus; compact?: boolean }) {
  const { spentMonth, settings } = status;
  const cap = settings.monthlyCap;
  const pct = cap > 0 ? Math.min(100, (spentMonth / cap) * 100) : 0;
  const level = pct >= 90 ? "is-high" : pct >= 70 ? "is-warn" : "";
  const label = tr("AI this month: {spent} of {cap}", { spent: money(spentMonth), cap: money(cap) });
  return (
    <div className={`spending${compact ? " is-compact" : ""}`} title={label}>
      {!compact && (
        <div className="spending-text">
          <span>{tr("{v0} spent this month", { v0: money(spentMonth) })}</span>
          <span className="muted">{tr("cap {v0}", { v0: money(cap) })}</span>
        </div>
      )}
      <div className={`spending-bar ${level}`} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={cap} aria-valuenow={spentMonth}>
        <div style={{ width: `${pct}%` }} />
      </div>
      {compact && <span className="spending-compact-text">{money(spentMonth)} / {money(cap)}</span>}
    </div>
  );
}
