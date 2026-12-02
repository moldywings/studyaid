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

export function money(n: number) {
  if (n > 0 && n < 0.01) return "under $0.01";
  return `$${n.toFixed(2)}`;
}

export function NotReady({ status, onSetup }: { status: AiStatus | null; onSetup: () => void }) {
  return (
    <div className="ai-not-ready">
      <p>{status?.problem ?? "AI isn't set up yet."}</p>
      <p className="muted small">
        StudyAid uses your own AI account, so you pay your provider directly, with a monthly cap you choose.
      </p>
      <button className="primary" onClick={onSetup}>
        Open AI settings
      </button>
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
          `This could take you past your spending limit (${money(Math.max(0, est.remainingUsd))} left), so it wasn't sent. Choose fewer cards, or raise the limit in Settings.`,
        );
        return;
      }
      const big =
        est.remainingUsd !== null && (est.maxCostUsd > CONFIRM_ABOVE_USD || est.maxCostUsd > est.remainingUsd * 0.25);
      if (big) {
        const ok = await d.confirm(
          "This is a bigger job",
          `It could cost up to ${money(est.maxCostUsd)} (usually much less). You have ${money(est.remainingUsd ?? 0)} left this month.`,
          { confirm: "Generate" },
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
      d.toast(`Added ${saved} card${saved === 1 ? "" : "s"} to ${baseName(req.topic)}`);
      actions.refresh();
      onClose();
    } catch (e) {
      d.toast(`Saved ${saved} of ${keep.length} cards: ${message(e)}`, true);
      actions.refresh();
      setPhase("review");
    }
  };

  const kept = cards.filter((c) => c.keep).length;
  const update = (i: number, patch: Partial<GeneratedCard & { keep: boolean }>) =>
    setCards((cs) => cs.map((c, j) => (j === i ? { ...c, ...patch } : c)));

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && phase !== "saving" && onClose()}>
      <div className="modal ai-modal" role="dialog" aria-label="Generate flashcards">
        <div className="modal-header">
          <h2>Generate flashcards</h2>
          <span className="muted small ai-from" title={req.label}>
            From {req.label}
          </span>
        </div>

        {!status?.ready ? (
          <NotReady status={status} onSetup={onSetup} />
        ) : phase === "setup" || phase === "working" ? (
          <>
            <p className="muted small">
              Your model reads this material and suggests cards for {baseName(req.topic)}. You choose which to keep
              before anything is saved.
            </p>
            <blockquote className="ai-material">{req.material.trim().slice(0, 600)}{req.material.trim().length > 600 ? "…" : ""}</blockquote>
            <label className="field inline">
              <span>Up to</span>
              <select value={count} disabled={phase === "working"} onChange={(e) => setCount(Number(e.target.value))}>
                {COUNTS.map((n) => (
                  <option key={n} value={n}>
                    {n} cards
                  </option>
                ))}
              </select>
            </label>
            {error && <p className="ai-error">{error}</p>}
            <div className="dialog-buttons">
              <button onClick={onClose}>{phase === "working" ? "Stop" : "Cancel"}</button>
              <button className="primary" disabled={phase === "working"} onClick={generate}>
                {phase === "working" ? "Writing cards…" : "Generate"}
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
                    aria-label={`Keep card ${i + 1}`}
                  />
                  <div className="ai-card-fields">
                    <textarea
                      value={c.front}
                      rows={2}
                      onChange={(e) => update(i, { front: e.target.value })}
                      aria-label={`Front of card ${i + 1}`}
                    />
                    <textarea
                      value={c.back}
                      rows={2}
                      onChange={(e) => update(i, { back: e.target.value })}
                      aria-label={`Back of card ${i + 1}`}
                    />
                  </div>
                </li>
              ))}
            </ol>
            <div className="dialog-buttons">
              <button className="link" onClick={() => setCards((cs) => cs.map((c) => ({ ...c, keep: kept < cs.length })))}>
                {kept < cards.length ? "Select all" : "Select none"}
              </button>
              <span className="spacer" />
              <button onClick={onClose} disabled={phase === "saving"}>
                Discard
              </button>
              <button className="primary" disabled={!kept || phase === "saving"} onClick={save}>
                {phase === "saving" ? "Saving…" : `Add ${kept} card${kept === 1 ? "" : "s"}`}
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
          `This could take you past your spending limit (${money(Math.max(0, est.remainingUsd))} left), so it wasn't sent. Choose fewer questions, or raise the limit in Settings.`,
        );
        return;
      }
      if (est.remainingUsd !== null && (est.maxCostUsd > CONFIRM_ABOVE_USD || est.maxCostUsd > est.remainingUsd * 0.25)) {
        const ok = await d.confirm(
          "This is a bigger job",
          `It could cost up to ${money(est.maxCostUsd)} (usually much less). You have ${money(est.remainingUsd)} left this month.`,
          { confirm: "Generate" },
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
      d.toast(`Added ${saved} of ${keep.length}. ${failed[0]}`, true);
      setPhase("review");
    } else {
      d.toast(`Added ${saved} question${saved === 1 ? "" : "s"} to ${topicName}`);
      onClose();
    }
  };

  const kept = items.filter((q) => q.keep).length;
  const update = (i: number, patch: Partial<QuestionFields & { keep: boolean }>) =>
    setItems((xs) => xs.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && phase !== "saving" && onClose()}>
      <div className="modal ai-modal" role="dialog" aria-label="Generate questions">
        <div className="modal-header">
          <h2>Generate practice questions</h2>
          <span className="muted small ai-from" title={req.label}>
            From {req.label}
          </span>
        </div>
        {!status?.ready ? (
          <NotReady status={status} onSetup={onSetup} />
        ) : phase === "setup" || phase === "working" ? (
          <>
            <p className="muted small">
              Your model reads this material and writes questions for {topicName}, each with an answer and an explanation. You check them before
              anything is saved.
            </p>
            <blockquote className="ai-material">
              {req.material.trim().slice(0, 600)}
              {req.material.trim().length > 600 ? "…" : ""}
            </blockquote>
            <fieldset className="kind-picker" disabled={phase === "working"}>
              <legend className="muted small">Kinds of question</legend>
              {QUESTION_KINDS.map((k) => (
                <label key={k.id} className="checkbox">
                  <input
                    type="checkbox"
                    checked={kinds.includes(k.id)}
                    onChange={(e) => setKinds((ks) => (e.target.checked ? [...ks, k.id] : ks.filter((x) => x !== k.id)))}
                  />
                  {k.label}
                </label>
              ))}
            </fieldset>
            <label className="field inline">
              <span>Up to</span>
              <select value={count} disabled={phase === "working"} onChange={(e) => setCount(Number(e.target.value))}>
                {QUESTION_COUNTS.map((n) => (
                  <option key={n} value={n}>
                    {n} questions
                  </option>
                ))}
              </select>
            </label>
            {error && <p className="ai-error">{error}</p>}
            <div className="dialog-buttons">
              <button onClick={onClose}>{phase === "working" ? "Stop" : "Cancel"}</button>
              <button className="primary" disabled={phase === "working" || !kinds.length} onClick={generate}>
                {phase === "working" ? "Writing questions…" : "Generate"}
              </button>
            </div>
          </>
        ) : (
          <>
            <ol className="ai-cards ai-questions">
              {items.map((q, i) => (
                <li key={i} className={q.keep ? "" : "is-skipped"}>
                  <input type="checkbox" checked={q.keep} onChange={(e) => update(i, { keep: e.target.checked })} aria-label={`Keep question ${i + 1}`} />
                  <div className="ai-card-fields">
                    <div className="ai-question-head">
                      <span className="pill">{KIND_LABEL[q.kind]}</span>
                      <button className="link small" onClick={() => setOpen(open === i ? null : i)}>
                        {open === i ? "Done" : "Edit"}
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
                          <p className="muted small">Answer: {q.answer}</p>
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
                {kept < items.length ? "Select all" : "Select none"}
              </button>
              <span className="spacer" />
              <button onClick={onClose} disabled={phase === "saving"}>
                Discard
              </button>
              <button className="primary" disabled={!kept || phase === "saving"} onClick={save}>
                {phase === "saving" ? "Saving…" : `Add ${kept} question${kept === 1 ? "" : "s"}`}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

const STYLES: { id: ExplainStyle; label: string }[] = [
  { id: "simpler", label: "Simpler" },
  { id: "example", label: "Example" },
  { id: "analogy", label: "Analogy" },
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
      <div className="modal ai-modal" role="dialog" aria-label="Explain this">
        <div className="modal-header">
          <h2>Explain this</h2>
          <button className="icon-button" aria-label="Close" onClick={onClose}>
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
                  {s.label}
                </button>
              ))}
            </div>
            <div className="ai-answer">
              {text ? (
                <Markdown text={text} sourcePath={req.source ?? ""} actions={actions} />
              ) : errors[style] ? (
                <>
                  <p className="ai-error">{errors[style]}</p>
                  <button onClick={retry}>Try again</button>
                </>
              ) : (
                <p className="muted">{busy === style ? "Thinking…" : ""}</p>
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
                  Make a card from this
                </button>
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
  const label = `AI this month: ${money(spentMonth)} of ${money(cap)}`;
  return (
    <div className={`spending${compact ? " is-compact" : ""}`} title={label}>
      {!compact && (
        <div className="spending-text">
          <span>{money(spentMonth)} spent this month</span>
          <span className="muted">cap {money(cap)}</span>
        </div>
      )}
      <div className={`spending-bar ${level}`} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={cap} aria-valuenow={spentMonth}>
        <div style={{ width: `${pct}%` }} />
      </div>
      {compact && <span className="spending-compact-text">{money(spentMonth)} / {money(cap)}</span>}
    </div>
  );
}
