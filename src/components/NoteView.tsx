import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { splitFrontmatter } from "../lib/markdown";
import { baseName, parentOf, stripExt } from "../lib/paths";
import Markdown from "./Markdown";
import NoteHistory from "./NoteHistory";
import { useDialogs } from "./Dialogs";
import type { WorkspaceActions } from "./Workspace";

import { tr } from "../i18n";
const SAVE_DELAY = 600;

/** The note without its first line when that line is a heading repeating the page title. */
export function withoutTitle(text: string, title: string): string {
  const t = text.replace(/^\uFEFF/, "").replace(/^\s*\n/, "");
  const m = /^[ \t]*#[ \t]+(.*?)[ \t#]*(?:\r?\n|$)/.exec(t);
  const same = (a: string) => a.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
  return m && same(m[1]) === same(title) ? t.slice(m[0].length) : text;
}

export default function NoteView({
  path,
  actions,
  embedded = false,
}: {
  path: string;
  actions: WorkspaceActions;
  /** Shown inside a topic page rather than in its own tab. */
  embedded?: boolean;
}) {
  const d = useDialogs();
  const [text, setText] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [status, setStatus] = useState<"saved" | "saving" | "unsaved">("saved");
  const pending = useRef<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<{ text: string; x: number; y: number } | null>(null);
  const [history, setHistory] = useState(false);

  const flush = useCallback(async () => {
    window.clearTimeout(timer.current);
    const value = pending.current;
    if (value === null) return;
    pending.current = null;
    setStatus("saving");
    try {
      await api.writeNote(path, value);
      setStatus(pending.current === null ? "saved" : "unsaved");
    } catch (e) {
      pending.current = value;
      setStatus("unsaved");
      d.toast(tr("Couldn't save: {v0}", { v0: e instanceof Error ? e.message : e }), true);
    }
  }, [path, d]);

  useEffect(() => {
    let cancelled = false;
    api
      .readText(path)
      .then((t) => {
        if (cancelled) return;
        setText(t);
        // A brand-new note opens ready to type. A topic's page doesn't:
        // it shows the page, with a hint, until you choose to edit it.
        if (!embedded && !withoutTitle(t, stripExt(baseName(path))).trim()) setEditing(true);
      })
      .catch((e) => d.toast(String(e.message ?? e), true));
    return () => {
      cancelled = true;
    };
  }, [path, d]);

  // Save on the way out.
  useEffect(() => () => void flush(), [flush]);

  // Pick up changes made elsewhere in the app (such as an added transcript),
  // unless the note is being edited here.
  const version = actions.version;
  const editingRef = useRef(editing);
  editingRef.current = editing;
  useEffect(() => {
    if (editingRef.current || pending.current !== null) return;
    let cancelled = false;
    api
      .readText(path)
      .then((t) => !cancelled && !editingRef.current && pending.current === null && setText((prev) => (prev === t ? prev : t)))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [version, path]);

  useEffect(() => {
    if (editing) textarea.current?.focus();
  }, [editing]);

  const onKey = (e: React.KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "e") {
      e.preventDefault();
      if (editing) void flush();
      setEditing((v) => !v);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void flush();
    }
  };

  if (text === null) return <div className="note-view loading" />;

  const topic = parentOf(path);
  const source = `[[${stripExt(baseName(path))}]]`;

  const onMouseUp = () => {
    const sel = window.getSelection();
    const picked = sel?.toString().trim() ?? "";
    if (!sel || !picked || !sel.rangeCount || !root.current) return setSelection(null);
    const r = sel.getRangeAt(0).getBoundingClientRect();
    const box = root.current.getBoundingClientRect();
    setSelection({
      text: picked,
      x: Math.max(110, Math.min(r.left - box.left + r.width / 2, box.width - 110)),
      y: r.top - box.top + root.current.scrollTop - 44,
    });
  };

  const done = () => {
    window.getSelection()?.removeAllRanges();
    setSelection(null);
  };

  const { props, body: fullBody } = splitFrontmatter(text);
  // On a topic page the topic's name is already the page title.
  const body = embedded ? withoutTitle(fullBody, stripExt(baseName(path))) : fullBody;
  const onlyTitle = embedded && !body.trim() && !!fullBody.trim();

  return (
    <div ref={root} className={`note-view${embedded ? " is-embedded" : ""}`} onKeyDown={onKey} tabIndex={-1}>
      <div className="view-header">
        {!embedded && (
          <div className="breadcrumb">
            {parentOf(path)
              .split("/")
              .filter(Boolean)
              .map((p, i, all) => (
                <span key={i}>
                  <button className="link" onClick={() => actions.open(all.slice(0, i + 1).join("/"), { kind: "topic" })}>
                    {p}
                  </button>
                  <span className="crumb-sep">/</span>
                </span>
              ))}
            <span>{stripExt(baseName(path))}</span>
          </div>
        )}
        <div className="view-actions">
          <span className={`save-status is-${status}`}>{status === "saved" ? "" : status === "saving" ? tr("Saving…") : tr("Unsaved")}</span>
          {topic && (
            <button
              className={`ai-button${actions.ai.ready ? "" : " ai-off"}`}
              title={actions.ai.ready ? tr("Write flashcards from this note") : actions.ai.problem ?? ""}
              onClick={() => {
                void flush();
                actions.generateCards({ topic, material: body, source, label: stripExt(baseName(path)) });
              }}
            >
              {tr("✦ Cards")}</button>
          )}
          {topic && (
            <button
              className={`ai-button${actions.ai.ready ? "" : " ai-off"}`}
              title={actions.ai.ready ? tr("Write practice questions from this note") : actions.ai.problem ?? ""}
              onClick={() => {
                void flush();
                actions.generateQuestions({ topic, material: body, source, label: stripExt(baseName(path)) });
              }}
            >
              {tr("✦ Questions")}</button>
          )}
          <button
            className="history-button"
            title={tr("Earlier versions of this note")}
            onClick={async () => {
              await flush();
              setHistory(true);
            }}
          >
            {tr("History")}</button>
          <button
            className="toggle"
            title={tr("Switch between reading and editing (Ctrl+E)")}
            onClick={() => {
              if (editing) void flush();
              setEditing((v) => !v);
            }}
          >
            {editing ? tr("Done") : tr("Edit")}
          </button>
        </div>
      </div>
      {editing ? (
        <textarea
          ref={textarea}
          className="note-editor"
          value={text}
          spellCheck
          onChange={(e) => {
            setText(e.target.value);
            pending.current = e.target.value;
            setStatus("unsaved");
            window.clearTimeout(timer.current);
            timer.current = window.setTimeout(flush, SAVE_DELAY);
          }}
          onBlur={() => void flush()}
        />
      ) : (
        <div className="note-reading" onDoubleClick={() => setEditing(true)} onMouseUp={onMouseUp}>
          {props.length > 0 && (
            <dl className="properties">
              {props.map(([k, v]) => (
                <div key={k} className="property">
                  <dt>{k}</dt>
                  <dd>
                    {v.map((item, i) => {
                      const link = /^\[\[([^\]]+)\]\]$/.exec(item);
                      return (
                        <span key={i}>
                          {i > 0 && ", "}
                          {link ? (
                            <button className="link internal-link" onClick={(e) => void actions.openLink(link[1], path, e.ctrlKey || e.metaKey)}>
                              {link[1].split("|").pop()}
                            </button>
                          ) : (
                            item
                          )}
                        </span>
                      );
                    })}
                  </dd>
                </div>
              ))}
            </dl>
          )}
          {body.trim() ? (
            <Markdown text={body} sourcePath={path} actions={actions} />
          ) : onlyTitle ? (
            <p className="muted placeholder" onClick={() => setEditing(true)}>
              {tr("So far this note only has its title, which is shown at the top of the page. Click Edit or press Ctrl+E to add to it.")}</p>
          ) : (
            <p className="muted placeholder" onClick={() => setEditing(true)}>
              {tr("Empty note. Click Edit or press Ctrl+E to start writing.")}</p>
          )}
        </div>
      )}
      {history && (
        <NoteHistory
          path={path}
          current={text}
          onClose={() => setHistory(false)}
          onRestore={(t, at) => {
            setText(t);
            setHistory(false);
            actions.refresh();
            d.toast(tr("Restored the version from {at}. The text it replaced is in the history too.", { at }));
          }}
        />
      )}
      {selection && !editing && (
        <div className="selection-action" style={{ left: selection.x, top: selection.y }} onMouseDown={(e) => e.preventDefault()}>
          <button
            className={actions.ai.ready ? "" : "ai-off"}
            onClick={() => {
              actions.explain({ passage: selection.text, context: body.slice(0, 4000), topic: topic || undefined, source });
              done();
            }}
          >
            {tr("✦ Explain")}</button>
          {topic && (
            <button
              className={actions.ai.ready ? "" : "ai-off"}
              onClick={() => {
                actions.generateCards({ topic, material: selection.text, source, label: tr("a selection in {v0}", { v0: stripExt(baseName(path)) }) });
                done();
              }}
            >
              {tr("✦ Cards")}</button>
          )}
          {topic && (
            <button
              className={actions.ai.ready ? "" : "ai-off"}
              onClick={() => {
                actions.generateQuestions({ topic, material: selection.text, source, label: tr("a selection in {v0}", { v0: stripExt(baseName(path)) }) });
                done();
              }}
            >
              {tr("✦ Questions")}</button>
          )}
        </div>
      )}
    </div>
  );
}
