import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { parentOf, topicOfCard } from "../lib/paths";
import type { Hit } from "../lib/types";
import type { WorkspaceActions } from "./Workspace";

import { tr, N_ } from "../i18n";
const KIND_LABEL: Record<Hit["kind"], string> = { note: N_("Note"), card: N_("Card"), file: N_("File") };

export default function SearchModal({ onClose, actions }: { onClose: () => void; actions: WorkspaceActions }) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  const [selected, setSelected] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);

  useEffect(() => input.current?.focus(), []);

  useEffect(() => {
    if (!query.trim()) {
      setHits([]);
      return;
    }
    let cancelled = false;
    const t = window.setTimeout(() => {
      api
        .search(query)
        .then((h) => {
          if (!cancelled) {
            setHits(h);
            setSelected(0);
          }
        })
        .catch(() => {});
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [query]);

  useEffect(() => {
    list.current?.querySelector(".is-selected")?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const choose = (hit: Hit, newTab = false) => {
    onClose();
    if (hit.kind === "card") {
      // Cards open in their topic's flashcard editor.
      api
        .listCards(topicOfCard(hit.path), false)
        .then((cards) => {
          const card = cards.find((c) => c.path === hit.path);
          if (card) actions.editCard({ topic: card.topic, card });
        })
        .catch(() => {});
    } else {
      actions.open(hit.path, { newTab, page: hit.page });
    }
  };

  return (
    <div className="modal-backdrop top" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal search-modal" role="dialog" aria-label={tr("Search")}>
        <input
          ref={input}
          className="search-input"
          placeholder={tr("Search notes, flashcards and files…")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") onClose();
            else if (e.key === "ArrowDown") {
              e.preventDefault();
              setSelected((s) => Math.min(hits.length - 1, s + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSelected((s) => Math.max(0, s - 1));
            } else if (e.key === "Enter" && hits[selected]) {
              choose(hits[selected], e.ctrlKey || e.metaKey);
            }
          }}
        />
        {query.trim() && (
          <ul className="search-results" ref={list}>
            {hits.length === 0 && <li className="muted small search-empty">{tr("No matches.")}</li>}
            {hits.map((h, i) => (
              <li
                key={h.path}
                className={`search-hit${i === selected ? " is-selected" : ""}`}
                onMouseEnter={() => setSelected(i)}
                data-nav={h.kind !== "card" ? true : undefined}
                onClick={(e) => choose(h, e.ctrlKey || e.metaKey)}
              >
                <div className="search-hit-head">
                  <span className="pill">{tr(KIND_LABEL[h.kind])}</span>
                  <span className="search-hit-title">
                    {h.title}
                    {h.page ? <span className="muted"> {" "}{tr("· page {page}", { page: h.page })}</span> : null}
                  </span>
                  <span className="muted small search-hit-path">{h.kind === "card" ? topicOfCard(h.path) : parentOf(h.path)}</span>
                </div>
                {h.snippet && <div className="muted small search-snippet">{h.snippet}</div>}
              </li>
            ))}
          </ul>
        )}
        <div className="search-footer muted small">
          <span><kbd>↑</kbd><kbd>↓</kbd> {" "}{tr("to move")}</span>
          <span><kbd>{tr("Enter")}</kbd> {" "}{tr("to open")}</span>
          <span><kbd>{tr("Ctrl")}</kbd>+<kbd>{tr("Enter")}</kbd> {" "}{tr("new tab")}</span>
          <span><kbd>{tr("Esc")}</kbd> {" "}{tr("to close")}</span>
        </div>
      </div>
    </div>
  );
}
