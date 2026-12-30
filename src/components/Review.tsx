// Starting a review with the tutor: what's due (Anki-style spacing, in
// sessions of a fixed size), or practice on anything you like. Also the
// yellow reminders that stay up while something is due.

import { useEffect, useMemo, useState } from "react";
import { knowledge, tutor } from "../lib/api";
import { dueLabel } from "../lib/format";
import { baseName } from "../lib/paths";
import type { AiStatus, ReviewPlan, TopicReview } from "../lib/types";
import { NotReady } from "./Ai";
import { useDialogs } from "./Dialogs";
import type { WorkspaceActions } from "./Workspace";

import { plural, tr, N_ } from "../i18n";

const inside = (topic: string, outer: string) => !outer || topic === outer || topic.startsWith(`${outer}/`);
const SIZES: [number, string][] = [
  [5, N_("Short: 5 things")],
  [10, N_("Medium: 10 things")],
  [20, N_("Long: 20 things")],
];
const SIZE_KEY = "studyaid.reviewSize";

/** What's due in a topic and its subtopics ("" for the whole library). */
export function dueIn(reviews: TopicReview[], topic: string) {
  const t = reviews.filter((r) => inside(r.topic, topic));
  const sum = (f: (r: TopicReview) => number) => t.reduce((n, r) => n + f(r), 0);
  return {
    ideas: sum((r) => r.due),
    fresh: sum((r) => r.fresh),
    cards: sum((r) => r.cards),
    next: t.map((r) => r.next).filter((d): d is string => !!d).sort()[0] ?? null,
  };
}

/** Yellow reminders of what's due. They go away only once it's reviewed. */
export function DueReminders({ actions, compact }: { actions: WorkspaceActions; compact?: boolean }) {
  const due = dueIn(actions.reviews, "");
  if (!due.cards && !due.ideas) return null;
  const cards = plural(due.cards, "{n} flashcard due", "{n} flashcards due");
  const ideas = plural(due.ideas, "{n} idea to review", "{n} ideas to review");
  return (
    <div className={`due-reminders${compact ? " is-compact" : ""}`} role="status">
      {due.ideas > 0 && (
        <button className="due-button" aria-label={ideas} title={`${ideas}. ${tr("This stays here until you've reviewed them.")}`} onClick={() => actions.practiceWithTutor("")}>
          <span aria-hidden>⚠</span> {compact ? `✦ ${due.ideas}` : ideas}
        </button>
      )}
      {due.cards > 0 && (
        <button className="due-button" data-nav aria-label={cards} title={`${cards}. ${tr("This stays here until you've reviewed them.")}`} onClick={() => actions.study("")}>
          <span aria-hidden>⚠</span> {compact ? `🃏 ${due.cards}` : cards}
        </button>
      )}
    </div>
  );
}

export function StartReviewModal({
  topic,
  initialAbout,
  focus,
  status,
  actions,
  onSetup,
  onStarted,
  onClose,
}: {
  /** "" for the whole library. */
  topic: string;
  initialAbout?: string;
  /** Ideas picked in the graph, or misses to work on. */
  focus?: string[];
  status: AiStatus | null;
  actions: WorkspaceActions;
  onSetup: () => void;
  onStarted: (note: string) => void;
  onClose: () => void;
}) {
  const name = baseName(topic);
  const [mode, setMode] = useState<"review" | "practice">(initialAbout || focus?.length ? "practice" : "review");
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal ai-modal start-lesson start-practice" role="dialog" aria-label={tr("Review with the tutor")}>
        <div className="modal-header">
          <h2>{name ? (mode === "review" ? tr("Review {name}", { name }) : tr("Practice {name}", { name })) : tr("Review with the tutor")}</h2>
          <button className="icon-button" aria-label={tr("Close")} onClick={onClose}>
            ×
          </button>
        </div>
        {topic && (
          <div className="segmented" role="tablist">
            <button role="tab" aria-selected={mode === "review"} className={mode === "review" ? "is-active" : ""} onClick={() => setMode("review")}>
              {tr("Review what's due")}</button>
            <button role="tab" aria-selected={mode === "practice"} className={mode === "practice" ? "is-active" : ""} onClick={() => setMode("practice")}>
              {tr("Practice anything")}</button>
          </div>
        )}
        {!status?.ready ? (
          <NotReady status={status} onSetup={onSetup} />
        ) : mode === "review" ? (
          <ReviewForm topic={topic} actions={actions} onStarted={onStarted} onClose={onClose} onPractice={topic ? () => setMode("practice") : undefined} />
        ) : (
          <PracticeForm topic={topic} initialAbout={initialAbout} focus={focus} onStarted={onStarted} onClose={onClose} />
        )}
      </div>
    </div>
  );
}

function ReviewForm({
  topic,
  actions,
  onStarted,
  onClose,
  onPractice,
}: {
  topic: string;
  actions: WorkspaceActions;
  onStarted: (note: string) => void;
  onClose: () => void;
  onPractice?: () => void;
}) {
  const d = useDialogs();
  const [all, setAll] = useState<TopicReview[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [exclude, setExclude] = useState<string[]>([]);
  const [size, setSize] = useState(() => Number(localStorage.getItem(SIZE_KEY)) || 10);
  const [cards, setCards] = useState(false);
  const [plan, setPlan] = useState<ReviewPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const fail = (e: unknown) => d.toast(e instanceof Error ? e.message : String(e), true);

  const load = () =>
    tutor.reviewOverview().then((r) => {
      const here = dueIn(r, topic);
      setAll(r);
      setPicked(new Set(r.map((x) => x.topic).filter((t) => inside(t, topic))));
      // Flashcards have their own study session, so they're only gone over
      // here by themselves when there's nothing else.
      setCards(!here.ideas && !here.fresh && here.cards > 0);
    }, fail);
  useEffect(() => void load(), [topic]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!all) return;
    let live = true;
    tutor.reviewPlan({ topics: [...picked], exclude, size, cards }).then((p) => live && setPlan(p), fail);
    return () => {
      live = false;
    };
  }, [all, picked, exclude, size, cards]); // eslint-disable-line react-hooks/exhaustive-deps

  const waiting = useMemo(() => (all ?? []).filter((r) => r.due || r.fresh || r.cards), [all]);
  if (!all || !plan) return <p className="muted">{tr("Loading…")}</p>;

  const here = waiting.filter((r) => inside(r.topic, topic));
  const others = waiting.filter((r) => !inside(r.topic, topic));
  const cardsDue = waiting.filter((r) => picked.has(r.topic)).reduce((n, r) => n + r.cards, 0);
  const next = dueIn(all, topic).next;

  const toggle = (t: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (!n.delete(t)) n.add(t);
      return n;
    });
  const row = (r: TopicReview) => (
    <label key={r.topic} className="checkbox review-topic" title={r.topic}>
      <input type="checkbox" checked={picked.has(r.topic)} onChange={() => toggle(r.topic)} />
      <span className="review-topic-name">
        {baseName(r.topic)} {r.topic.includes("/") && <span className="muted small">{r.topic.split("/").slice(0, -1).join(" › ")}</span>}
      </span>
      <span className="muted small">
        {[r.due && tr("{n} due", { n: r.due }), r.fresh && tr("{n} new", { n: r.fresh }), r.cards && plural(r.cards, "{n} flashcard due", "{n} flashcards due")].filter(Boolean).join(" · ")}
      </span>
    </label>
  );

  const start = async () => {
    setBusy(true);
    try {
      onStarted((await tutor.review(topic, plan.items.map((i) => i.id))).note);
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  };
  const takeIdeas = async () => {
    setBusy(true);
    try {
      await knowledge.extractTopic(topic);
      actions.aiSpent();
      await load();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  /** Nothing is waiting in this topic: say when it will be, or how to start. */
  const nothing = (
    <>
      <p>{next ? tr("Nothing is due here. The next review: {when}.", { when: dueLabel(next) }) : tr("There's nothing to review here yet.")}</p>
      <p className="muted small">
        {tr("Ideas from your lessons come back the day after you learn them, then after longer and longer gaps while you remember them. You can also start from the ideas in your notes.")}</p>
      <div className="topic-actions">
        {topic && !next && (
          <button disabled={busy} onClick={() => void takeIdeas()} title={tr("Read this topic's notes and linked PDF pages for the ideas in them")}>
            {busy ? tr("Reading…") : tr("✦ Take ideas from this topic's notes")}
          </button>
        )}
        {onPractice && <button onClick={onPractice}>{tr("Practice anyway")}</button>}
      </div>
    </>
  );
  if (!here.length && !others.length) return nothing;

  const inSession = plan.items.length;
  const dueNow = plan.items.filter((i) => i.due).length;
  return (
    <>
      <div className="review-scroll">
        {here.length > 0 ? (
          <>
            <p className="muted small">
              {tr("Things come back just as you're about to forget them. The better you remember something, the longer until you see it again.")}</p>
            <div className="review-topics">{here.map(row)}</div>
          </>
        ) : (
          nothing
        )}
        {others.length > 0 && (
          <details className="review-others" open={!topic || undefined}>
            <summary>{tr("Add other topics ({n})", { n: others.length })}</summary>
            <div className="review-topics">{others.map(row)}</div>
          </details>
        )}
        <div className="review-options">
          <label>
            {tr("Session length")}{" "}
            <select
              value={size}
              onChange={(e) => {
                setSize(Number(e.target.value));
                localStorage.setItem(SIZE_KEY, e.target.value);
              }}
            >
              {SIZES.map(([n, label]) => (
                <option key={n} value={n}>
                  {tr(label)}
                </option>
              ))}
            </select>
          </label>
          {cardsDue > 0 && (
            <label className="checkbox">
              <input type="checkbox" checked={cards} onChange={(e) => setCards(e.target.checked)} />
              <span>{tr("Go over due flashcards too ({n})", { n: cardsDue })}</span>
            </label>
          )}
        </div>
        <div className="lesson-focus review-session">
          <div className="review-session-head">
            <strong>
              {plan.due > dueNow
                ? tr("This session: {n} of the {due} due", { n: dueNow, due: plan.due })
                : tr("This session: {n}", { n: inSession })}
            </strong>
            {exclude.length > 0 && (
              <button className="link small" onClick={() => setExclude([])}>
                {tr("Put back what you left out ({n})", { n: exclude.length })}</button>
            )}
          </div>
          {plan.due > dueNow && (
            <p className="muted small">{tr("You've got a backlog, so it's a mix from {n} lessons and notes at the same length as always. The rest waits for next time.", { n: plan.sources })}</p>
          )}
          {inSession > 0 ? (
            <ol>
              {plan.items.map((i) => (
                <li key={i.id}>
                  <span className="review-item-text" title={i.text}>
                    {i.kind === "card" ? "🃏 " : ""}
                    {i.text}
                  </span>
                  <span className="muted small">{baseName(i.topic)}</span>
                  <button className="icon-button" title={tr("Leave this out")} aria-label={tr("Leave this out")} onClick={() => setExclude((x) => [...x, i.id])}>
                    ×
                  </button>
                </li>
              ))}
            </ol>
          ) : (
            <p className="muted small">{tr("Tick a topic above to review.")}</p>
          )}
          {plan.items.some((i) => i.after.length > 0) && <p className="muted small">{tr("Prerequisites come first.")}</p>}
        </div>
      </div>
      <div className="dialog-buttons">
        <button onClick={onClose}>{tr("Cancel")}</button>
        <button className="primary" disabled={busy || !inSession} onClick={() => void start()}>
          {busy ? tr("Starting…") : tr("Start review")}
        </button>
      </div>
    </>
  );
}

/** Problems on whatever you like, due or not. */
function PracticeForm({
  topic,
  initialAbout,
  focus,
  onStarted,
  onClose,
}: {
  topic: string;
  initialAbout?: string;
  focus?: string[];
  onStarted: (note: string) => void;
  onClose: () => void;
}) {
  const d = useDialogs();
  const name = baseName(topic);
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
  );
}
