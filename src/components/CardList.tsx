import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { dueLabel } from "../lib/format";
import type { Card } from "../lib/types";
import Markdown from "./Markdown";
import type { WorkspaceActions } from "./Workspace";

import { tr } from "../i18n";
export default function CardList({ topic, actions }: { topic: string; actions: WorkspaceActions }) {
  const [cards, setCards] = useState<Card[] | null>(null);
  const [includeSub, setIncludeSub] = useState(true);
  const [filter, setFilter] = useState("");

  useEffect(() => {
    api.listCards(topic, includeSub).then(setCards).catch(() => setCards([]));
  }, [topic, includeSub, actions.version]);

  if (!cards) return null;
  const q = filter.trim().toLowerCase();
  const shown = q ? cards.filter((c) => `${c.front}\n${c.back}`.toLowerCase().includes(q)) : cards;

  return (
    <div className="card-list">
      <div className="card-list-toolbar">
        <input className="filter" placeholder={tr("Filter cards")} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <label className="checkbox">
          <input type="checkbox" checked={includeSub} onChange={(e) => setIncludeSub(e.target.checked)} />
          {tr("Include subtopics")}</label>
        <button className="primary" onClick={() => actions.editCard({ topic })}>
          {tr("Add card")}</button>
      </div>
      {cards.length === 0 ? (
        <div className="empty-state small">
          <p className="muted">{tr("No flashcards here yet.")}</p>
          <p className="muted small">
            {tr("Write one by hand, select text in a PDF and choose \"Make flashcard\", or use \"✦ Cards\" on a note or PDF to have your AI write some for you to review.")}</p>
        </div>
      ) : (
        <ul className="cards">
          {shown.map((c) => (
            <li key={c.path} className="card-row">
              <div className="card-meta">
                {c.topic !== topic && <span className="pill">{c.topic.slice(topic.length + 1)}</span>}
                <span className={`pill${dueLabel(c.schedule.due) === tr("Due") ? " is-due" : ""}`}>{dueLabel(c.schedule.due)}</span>
                <button className="icon-button" title={tr("Move card to trash")} onClick={() => actions.trash(c.path)}>
                  🗑
                </button>
              </div>
              <div
                role="button"
                tabIndex={0}
                className="card-row-main has-sides"
                onClick={() => actions.editCard({ topic: c.topic, card: c })}
                onKeyDown={(e) => e.key === "Enter" && actions.editCard({ topic: c.topic, card: c })}
              >
                <div className="card-front">
                  <Markdown text={c.front} sourcePath={c.path} />
                </div>
                <div className="card-back muted">
                  <Markdown text={c.back} sourcePath={c.path} />
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
