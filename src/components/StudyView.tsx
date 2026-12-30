// A flashcard session: show the front, reveal the back, rate it. Cards rated
// "Again" come back later in the same session.
//
// "study" reviews what's due and updates each card's schedule.
// "practice" goes through every card in the topic, shuffled, and never
// touches the schedule, so it can be done any time without side effects.

import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import { formatInterval } from "../lib/format";
import { baseName } from "../lib/paths";
import type { Card, Rating } from "../lib/types";
import { useDialogs } from "./Dialogs";
import Markdown from "./Markdown";
import type { WorkspaceActions } from "./Workspace";

import { plural, tr, N_ } from "../i18n";
const BUTTONS: { rating: Rating; label: string; key: string }[] = [
  { rating: "again", label: N_("Again"), key: "1" },
  { rating: "hard", label: N_("Hard"), key: "2" },
  { rating: "good", label: N_("Good"), key: "3" },
  { rating: "easy", label: N_("Easy"), key: "4" },
];

const PRACTICE_BUTTONS: { rating: Rating; label: string; key: string }[] = [
  { rating: "again", label: N_("Again"), key: "1" },
  { rating: "good", label: N_("Got it"), key: "2" },
];

function shuffle<T>(items: T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export default function StudyView({
  topic,
  mode,
  newLimit,
  actions,
}: {
  topic: string;
  mode: "study" | "practice";
  newLimit: number;
  actions: WorkspaceActions;
}) {
  const practice = mode === "practice";
  const buttons = practice ? PRACTICE_BUTTONS : BUTTONS;
  const d = useDialogs();
  /** The whole library is studied from the sidebar's reminder. */
  const name = baseName(topic) || tr("your library");
  const [queue, setQueue] = useState<Card[] | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [preview, setPreview] = useState<Record<Rating, number> | null>(null);
  const [done, setDone] = useState({ reviewed: 0, again: 0 });
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setDone({ reviewed: 0, again: 0 });
    setRevealed(false);
    (practice ? api.listCards(topic, true).then(shuffle) : api.studyQueue(topic, newLimit))
      .then(setQueue)
      .catch((e) => d.toast(String(e.message ?? e), true));
  }, [practice, topic, newLimit, d]);

  useEffect(load, [load]);

  const current = queue?.[0] ?? null;

  useEffect(() => {
    setPreview(null);
    if (current && !practice) api.reviewPreview(current.path).then(setPreview).catch(() => {});
  }, [current, practice]);

  const answer = useCallback(
    async (rating: Rating) => {
      if (!current || busy) return;
      setBusy(true);
      try {
        let again: Card | null = null;
        if (practice) {
          await api.logPractice(current.path, rating);
          if (rating === "again") again = current;
        } else {
          const updated = await api.reviewCard(current.path, rating);
          if (updated.schedule.interval === 0) again = updated;
        }
        setDone((s) => ({ reviewed: s.reviewed + 1, again: s.again + (rating === "again" ? 1 : 0) }));
        setQueue((q) => {
          const rest = (q ?? []).slice(1);
          return again ? [...rest, again] : rest;
        });
        setRevealed(false);
        if (!practice) actions.refresh();
      } catch (e) {
        d.toast(String(e instanceof Error ? e.message : e), true);
      } finally {
        setBusy(false);
      }
    },
    [current, busy, practice, actions, d],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as HTMLElement;
      if (t.closest("input, textarea, .modal")) return;
      if (!revealed && (e.key === " " || e.key === "Enter")) {
        e.preventDefault();
        setRevealed(true);
      } else if (revealed) {
        const good = buttons.find((x) => x.rating === "good");
        const b = buttons.find((x) => x.key === e.key) ?? (e.key === " " ? good : undefined);
        if (b) {
          e.preventDefault();
          void answer(b.rating);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [revealed, answer, buttons]);

  if (!queue) return <div className="study-view" />;

  if (!current) {
    return (
      <div className="study-view">
        <div className="study-done">
          <h2>{done.reviewed ? (practice ? tr("Practice complete") : tr("Session complete")) : practice ? tr("No cards yet") : tr("Nothing to study right now")}</h2>
          <p className="muted">
            {done.reviewed
              ? practice
                ? tr("You went through every card in {v0}. Your study schedule wasn't changed.", { v0: baseName(topic) })
                : !topic
                ? plural(done.reviewed, "You reviewed {n} card. Nothing else is due today.", "You reviewed {n} cards. Nothing else is due today.")
                : tr("You reviewed {reviewed} card{v1} in {v2}. Want to keep going? Practice goes through every card without changing your schedule.", { reviewed: done.reviewed, v1: done.reviewed === 1 ? "" : "s", v2: name })
              : practice
                ? tr("{v0} has no flashcards yet.", { v0: baseName(topic) })
                : tr("No cards in {v0} are due. Come back later, add more cards, or practice anyway.", { v0: name })}
          </p>
          <div className="topic-actions">
            {topic && <button data-nav onClick={() => actions.open(topic, { kind: "topic" })}>{tr("Back to {v0}", { v0: baseName(topic) })}</button>}
            {practice && done.reviewed > 0 && <button onClick={load}>{tr("Practice again")}</button>}
            {!practice && topic && (
              <button className={done.reviewed ? "primary" : ""} data-nav onClick={() => actions.practice(topic)} title={tr("Go through every card in this topic. Your study schedule isn't changed.")}>
                {done.reviewed ? tr("Practice all cards") : tr("Practice anyway")}
              </button>
            )}
            {topic && <button onClick={() => actions.editCard({ topic })}>{tr("Add a card")}</button>}
          </div>
        </div>
      </div>
    );
  }

  const remaining = queue.length;
  return (
    <div className="study-view">
      <div className="study-top">
        <span className="muted small">
          {practice && <span className="pill practice-pill">{tr("Practice · schedule not changed")}</span>} {tr("{v0} · {remaining} left", { v0: name, remaining })}{current.topic !== topic && ` · ${topic ? current.topic.slice(topic.length + 1) : current.topic}`}
        </span>
        <button className="link small" onClick={() => actions.editCard({ topic: current.topic, card: current })}>
          {tr("Edit card")}</button>
      </div>
      <div className="flashcard" onClick={() => !revealed && setRevealed(true)}>
        <div className="flashcard-front">
          <Markdown text={current.front} sourcePath={current.path} actions={actions} />
        </div>
        {revealed && (
          <>
            <hr />
            <div className="flashcard-back">
              <Markdown text={current.back} sourcePath={current.path} actions={actions} />
            </div>
            {current.source && (
              <div className="flashcard-source small">
                {tr("Source:")}{" "}<Markdown className="inline" text={current.source} sourcePath={current.path} actions={actions} />
              </div>
            )}
          </>
        )}
      </div>
      <div className="study-buttons">
        {!revealed ? (
          <button className="primary big" onClick={() => setRevealed(true)}>
            {tr("Show answer")}{" "}<kbd>{tr("Space")}</kbd>
          </button>
        ) : (
          buttons.map((b) => (
            <button key={b.rating} className={`rate rate-${b.rating}`} disabled={busy} onClick={() => answer(b.rating)}>
              {!practice && <span className="rate-time">{preview ? formatInterval(preview[b.rating]) : " "}</span>}
              <span>{tr(b.label)}</span>
              <kbd>{b.key}</kbd>
            </button>
          ))
        )}
      </div>
    </div>
  );
}
