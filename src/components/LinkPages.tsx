// Links the pages of a textbook that a topic is on, as
// `[[Textbook.pdf#page=40-48]]` in the topic's own note, so the tutor reads
// those pages first and the link opens the book at the first of them.

import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import { pageLabel } from "../lib/markdown";
import type { TreeNode } from "../lib/types";
import { useDialogs } from "./Dialogs";
import type { WorkspaceActions } from "./Workspace";

import { byKind, kindLabel } from "../lib/kinds";
import { tr } from "../i18n";
const HEADING = "## Textbook pages";

function walk(nodes: TreeNode[], topics: { path: string; depth: number; name: string }[], pdfs: TreeNode[], depth = 0) {
  for (const n of nodes) {
    if (n.kind === "topic") {
      topics.push({ path: n.path, name: n.name, depth });
      walk(n.children, topics, pdfs, depth + 1);
    } else if (n.kind === "pdf") pdfs.push(n);
  }
}

/** The link's target: the PDF's name when no other PDF shares it. */
export function pageLink(pdf: string, pdfs: string[], range: string) {
  const name = pdf.split("/").pop()!;
  const unique = pdfs.filter((p) => p.split("/").pop() === name).length <= 1;
  return `${unique ? name : pdf}#page=${range}`;
}

/** Adds `- [[target]]` under "## Textbook pages" in the note. */
export function addPageLink(note: string, target: string) {
  const line = `- [[${target}]]`;
  if (note.includes(`[[${target}]]`) || note.includes(`[[${target}|`)) return note;
  const at = note.indexOf(HEADING);
  if (at < 0) return `${note.trimEnd()}${note.trim() ? "\n\n" : ""}${HEADING}\n\n${line}\n`;
  const after = at + HEADING.length;
  const next = note.slice(after).search(/\n#{1,2} /);
  const end = next < 0 ? note.length : after + next;
  const section = note.slice(at, end).trimEnd();
  return `${note.slice(0, at)}${section}\n${section === HEADING ? "\n" : ""}${line}\n${end < note.length ? `\n${note.slice(end).replace(/^\n+/, "")}` : ""}`;
}

export function LinkPagesModal({
  topic: initialTopic,
  pdf: initialPdf,
  from: initialFrom,
  to: initialTo,
  actions,
  onClose,
}: {
  topic?: string;
  pdf?: string;
  from?: number;
  to?: number;
  actions: WorkspaceActions;
  onClose: () => void;
}) {
  const d = useDialogs();
  const [tree, setTree] = useState<TreeNode[] | null>(null);
  const [topic, setTopic] = useState(initialTopic ?? "");
  const [pdf, setPdf] = useState(initialPdf ?? "");
  const [from, setFrom] = useState(String(initialFrom ?? ""));
  const [to, setTo] = useState(String(initialTo ?? initialFrom ?? ""));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.tree().then(setTree, () => setTree([]));
  }, []);
  const { topics, pdfs, groups } = useMemo(() => {
    const topics: { path: string; depth: number; name: string }[] = [];
    const nodes: TreeNode[] = [];
    walk(tree ?? [], topics, nodes);
    // Textbooks first, then the other kinds, each in its own group.
    const groups = byKind(nodes, (n) => n.group);
    return { topics, pdfs: groups.flatMap((g) => g.items.map((n) => n.path)), groups };
  }, [tree]);
  useEffect(() => {
    if (!topic && initialPdf) setTopic(initialPdf.split("/").slice(0, -1).join("/"));
    if (!pdf && pdfs.length) setPdf(pdfs.find((p) => initialTopic && p.startsWith(`${initialTopic}/`)) ?? pdfs[0]);
  }, [pdfs]); // eslint-disable-line react-hooks/exhaustive-deps

  const a = Number(from);
  const b = Number(to || from);
  const ok = !!topic && !!pdf && a >= 1 && b >= a;
  const range = a === b ? `${a}` : `${a}-${b}`;
  const target = ok ? pageLink(pdf, pdfs, range) : "";

  const save = async () => {
    if (!ok) return;
    setBusy(true);
    const name = topic.split("/").pop()!;
    const note = `${topic}/${name}.md`;
    try {
      const text = await api.readText(note).catch(() => "");
      await api.writeNote(note, addPageLink(text, target));
      actions.refresh();
      d.toast(tr("Linked {v0} to {name}. The tutor reads these pages first.", { v0: pageLabel(target) ?? target, name }));
      onClose();
    } catch (e) {
      d.toast(e instanceof Error ? e.message : String(e), true);
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal link-pages" role="dialog" aria-label={tr("Link textbook pages")}>
        <div className="modal-header">
          <h2>{tr("Link textbook pages to a topic")}</h2>
          <button className="icon-button" aria-label={tr("Close")} onClick={onClose}>
            ×
          </button>
        </div>
        <p className="muted small">
          {tr("Say which pages of a textbook a topic is on. The link goes in the topic's overview and opens the book at those pages, and the tutor reads them first when you learn the topic.")}</p>
        {tree && pdfs.length === 0 ? (
          <p className="muted">{tr("There are no PDFs in your library yet. Import your textbook first.")}</p>
        ) : (
          <div className="link-pages-form">
            <label>
              <span>{tr("Topic")}</span>
              <select value={topic} onChange={(e) => setTopic(e.target.value)} aria-label={tr("Topic")}>
                <option value="" disabled>
                  {tr("Pick a topic")}</option>
                {topics.map((t) => (
                  <option key={t.path} value={t.path}>
                    {"  ".repeat(t.depth)}
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>{tr("Textbook")}</span>
              <select value={pdf} onChange={(e) => setPdf(e.target.value)} aria-label={tr("Textbook")}>
                {groups.map((g) => (
                  <optgroup key={g.kind} label={kindLabel(g.kind)}>
                    {g.items.map((n) => (
                      <option key={n.path} value={n.path}>
                        {n.path}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
            <div className="link-pages-range">
              <label>
                <span>{tr("From page")}</span>
                <input type="number" min={1} value={from} onChange={(e) => setFrom(e.target.value)} aria-label={tr("From page")} />
              </label>
              <label>
                <span>{tr("To page")}</span>
                <input
                  type="number"
                  min={1}
                  value={to}
                  onChange={(e) => setTo(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && void save()}
                  aria-label={tr("To page")}
                />
              </label>
            </div>
            {ok && (
              <p className="muted small">
                {tr("Adds {link} under “Textbook pages” in {topic}.", { link: `[[${target}]]`, topic: topic.split("/").pop() })}
              </p>
            )}
            {!ok && from && to && b < a && <p className="muted small">{tr("The last page comes before the first.")}</p>}
          </div>
        )}
        <div className="dialog-buttons">
          <button onClick={onClose}>{tr("Cancel")}</button>
          <button className="primary" disabled={!ok || busy} onClick={() => void save()}>
            {tr("Link pages")}</button>
        </div>
      </div>
    </div>
  );
}
