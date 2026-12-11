import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import type { Card } from "../lib/types";
import { useDialogs } from "./Dialogs";
import Markdown from "./Markdown";

import { tr } from "../i18n";
export interface CardDraft {
  topic: string;
  card?: Card;
  front?: string;
  back?: string;
  source?: string;
}

export default function CardEditor({ draft, onClose, onSaved }: { draft: CardDraft; onClose: () => void; onSaved: (c: Card) => void }) {
  const d = useDialogs();
  const [front, setFront] = useState(draft.card?.front ?? draft.front ?? "");
  const [back, setBack] = useState(draft.card?.back ?? draft.back ?? "");
  const [source, setSource] = useState(draft.card?.source ?? draft.source ?? "");
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState(false);
  const frontRef = useRef<HTMLTextAreaElement>(null);
  const editing = !!draft.card;

  useEffect(() => frontRef.current?.focus(), []);

  const save = async (another: boolean) => {
    if (!front.trim()) return;
    setSaving(true);
    try {
      const card = await api.saveCard({
        path: draft.card?.path ?? null,
        topic: draft.card?.topic ?? draft.topic,
        front,
        back,
        source: source.trim() || null,
      });
      onSaved(card);
      if (another) {
        setFront("");
        setBack("");
        d.toast(tr("Card added"));
        frontRef.current?.focus();
      } else {
        onClose();
      }
    } catch (e) {
      d.toast(String(e instanceof Error ? e.message : e), true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="modal card-editor"
        role="dialog"
        aria-label={editing ? tr("Edit flashcard") : tr("New flashcard")}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void save(!editing);
          }
        }}
      >
        <div className="modal-header">
          <h2>{editing ? tr("Edit flashcard") : tr("New flashcard")}</h2>
          <span className="muted small">{draft.card?.topic ?? draft.topic}</span>
        </div>
        <label className="checkbox small preview-toggle">
          <input type="checkbox" checked={preview} onChange={(e) => setPreview(e.target.checked)} />
          {tr("Preview (Markdown and $math$ work on both sides)")}</label>
        <div className="card-sides">
          <label className="field">
            <span>{tr("Front")}</span>
            {preview ? (
              <div className="card-preview"><Markdown text={front} sourcePath={draft.topic} /></div>
            ) : (
              <textarea ref={frontRef} rows={4} value={front} onChange={(e) => setFront(e.target.value)} placeholder={tr("The question or term")} />
            )}
          </label>
          <label className="field">
            <span>{tr("Back")}</span>
            {preview ? (
              <div className="card-preview"><Markdown text={back} sourcePath={draft.topic} /></div>
            ) : (
              <textarea rows={4} value={back} onChange={(e) => setBack(e.target.value)} placeholder={tr("The answer")} />
            )}
          </label>
        </div>
        <label className="field">
          <span>{tr("Source (optional)")}</span>
          <input value={source} onChange={(e) => setSource(e.target.value)} placeholder={tr("[[Lecture 3.pdf#page=4]]")} />
        </label>
        <div className="dialog-buttons">
          <span className="muted small hint">{tr("Ctrl+Enter to save")}{editing ? "" : tr(" and add another")}</span>
          <button onClick={onClose}>{tr("Cancel")}</button>
          {!editing && (
            <button disabled={saving || !front.trim()} onClick={() => save(true)}>
              {tr("Save and add another")}</button>
          )}
          <button className="primary" disabled={saving || !front.trim()} onClick={() => save(false)}>
            {tr("Save")}</button>
        </div>
      </div>
    </div>
  );
}
