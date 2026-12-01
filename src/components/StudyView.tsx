// A flashcard review session: show the front, reveal the back, rate it.
// Cards rated "Again" come back later in the same session.

import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import { formatInterval } from "../lib/format";
import { baseName } from "../lib/paths";
import type { Card, Rating } from "../lib/types";
import { useDialogs } from "./Dialogs";
import Markdown from "./Markdown";
import type { WorkspaceActions } from "./Workspace";

const BUTTONS: { rating: Rating; label: string; key: string }[] = [
  { rating: "again", label: "Again", key: "1" },
  { rating: "hard", label: "Hard", key: "2" },
  { rating: "good", label: "Good", key: "3" },
  { rating: "easy", label: "Easy", key: "4" },
];

export default function StudyView({ topic, newLimit, actions }: { topic: string; newLimit: number; actions: WorkspaceActions }) {
  const d = useDialogs();
  const [queue, setQueue] = useState<Card[] | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [preview, setPreview] = useState<Record<Rating, number> | null>(null);
  const [done, setDone] = useState({ reviewed: 0, again: 0 });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .studyQueue(topic, newLimit)
      .then(setQueue)
      .catch((e) => d.toast(String(e.message ?? e), true));
  }, [topic, newLimit, d]);

  const current = queue?.[0] ?? null;

  useEffect(() => {
    setPreview(null);
    if (current) api.reviewPreview(current.path).then(setPreview).catch(() => {});
  }, [current]);

  const answer = useCallback(
    async (rating: Rating) => {
      if (!current || busy) return;
      setBusy(true);
      try {
        const updated = await api.reviewCard(current.path, rating);
        setDone((s) => ({ reviewed: s.reviewed + 1, again: s.again + (rating === "again" ? 1 : 0) }));
        setQueue((q) => {
          const rest = (q ?? []).slice(1);
          return updated.schedule.interval === 0 ? [...rest, updated] : rest;
        });
        setRevealed(false);
        actions.refresh();
      } catch (e) {
        d.toast(String(e instanceof Error ? e.message : e), true);
      } finally {
        setBusy(false);
      }
    },
    [current, busy, actions, d],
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
        const b = BUTTONS.find((x) => x.key === e.key) ?? (e.key === " " ? BUTTONS[2] : undefined);
        if (b) {
          e.preventDefault();
          void answer(b.rating);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [revealed, answer]);

  if (!queue) return <div className="study-view" />;

  if (!current) {
    return (
      <div className="study-view">
        <div className="study-done">
          <h2>{done.reviewed ? "Session complete" : "Nothing to study right now"}</h2>
          <p className="muted">
            {done.reviewed
              ? `You reviewed ${done.reviewed} card${done.reviewed === 1 ? "" : "s"} in ${baseName(topic)}.`
              : `No cards in ${baseName(topic)} are due. Come back later, or add more cards.`}
          </p>
          <div className="topic-actions">
            <button onClick={() => actions.open(topic, { kind: "topic" })}>Back to {baseName(topic)}</button>
            <button onClick={() => actions.editCard({ topic })}>Add a card</button>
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
          {baseName(topic)} · {remaining} left
          {current.topic !== topic && ` · ${current.topic.slice(topic.length + 1)}`}
        </span>
        <button className="link small" onClick={() => actions.editCard({ topic: current.topic, card: current })}>
          Edit card
        </button>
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
                Source: <Markdown className="inline" text={current.source} sourcePath={current.path} actions={actions} />
              </div>
            )}
          </>
        )}
      </div>
      <div className="study-buttons">
        {!revealed ? (
          <button className="primary big" onClick={() => setRevealed(true)}>
            Show answer <kbd>Space</kbd>
          </button>
        ) : (
          BUTTONS.map((b) => (
            <button key={b.rating} className={`rate rate-${b.rating}`} disabled={busy} onClick={() => answer(b.rating)}>
              <span className="rate-time">{preview ? formatInterval(preview[b.rating]) : " "}</span>
              <span>{b.label}</span>
              <kbd>{b.key}</kbd>
            </button>
          ))
        )}
      </div>
    </div>
  );
}
