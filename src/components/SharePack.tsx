// Shared topics: export a topic as one .studypack file, and add one someone
// sent you. Packs hold the material only, never how the sharer did.

import { useEffect, useMemo, useState } from "react";
import { api, dialogs } from "../lib/api";
import { baseName } from "../lib/paths";
import type { PackCounts, PackInfo, TreeNode } from "../lib/types";
import { useDialogs } from "./Dialogs";
import type { WorkspaceActions } from "./Workspace";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "12 notes, 3 files, 40 flashcards…", leaving out what there's none of. */
export function describeCounts(c: PackCounts): string {
  const parts = [
    c.topics ? plural(c.topics, "subtopic") : "",
    c.notes ? plural(c.notes, "note") : "",
    c.files ? plural(c.files, "file") : "",
    c.cards ? plural(c.cards, "flashcard") : "",
    c.questions ? plural(c.questions, "practice question") : "",
    c.exams ? plural(c.exams, "exam") : "",
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "nothing yet";
}

function size(bytes: number) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Asks where to save, then writes the pack. Returns a message for a toast, or null if cancelled. */
export async function sharePack(topic: string): Promise<string | null> {
  const dest = await dialogs.savePack(baseName(topic));
  if (!dest) return null;
  const r = await api.exportPack(topic, dest);
  const left: string[] = [];
  if (r.gradedLeftOut) left.push(plural(r.gradedLeftOut, "graded paper"));
  if (r.chatsLeftOut) left.push(plural(r.chatsLeftOut, "imported chat"));
  return (
    `Saved ${baseName(dest)} (${size(r.bytes)}): ${describeCounts(r.info.counts)}.` +
    (left.length ? ` Left out, since they're yours: ${left.join(" and ")}.` : "") +
    " Flashcards go as new cards, without your review history."
  );
}

function topicOptions(tree: TreeNode[]): string[] {
  const out: string[] = [];
  const walk = (nodes: TreeNode[]) => {
    for (const n of nodes) {
      if (n.kind !== "topic") continue;
      out.push(n.path);
      walk(n.children);
    }
  };
  walk(tree);
  return out;
}

export function InstallPackModal({
  file,
  tree,
  initialParent,
  actions,
  onClose,
}: {
  file: string;
  tree: TreeNode[];
  initialParent?: string;
  actions: WorkspaceActions;
  onClose: () => void;
}) {
  const d = useDialogs();
  const [info, setInfo] = useState<PackInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const topics = useMemo(() => topicOptions(tree), [tree]);
  const [parent, setParent] = useState(initialParent && topics.includes(initialParent) ? initialParent : "");

  useEffect(() => {
    api
      .readPack(file)
      .then(setInfo)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [file]);

  const add = async () => {
    setBusy(true);
    setError(null);
    try {
      const path = await api.installPack(file, parent);
      actions.refresh();
      onClose();
      actions.open(path, { kind: "topic", newTab: true });
      d.toast(`Added ${baseName(path)}${parent ? ` to ${baseName(parent)}` : " as a subject"}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="modal install-pack" role="dialog" aria-label="Add a shared topic">
        <div className="modal-header">
          <h2>Add a shared topic</h2>
          <span className="muted small">{baseName(file)}</span>
        </div>
        {info ? (
          <>
            <p className="install-pack-name">
              <b>{info.name}</b>
            </p>
            <p className="muted small">
              {describeCounts(info.counts)}. Shared {info.exported}. Flashcards start as new cards for you.
            </p>
            <label className="field">
              <span>Put it in</span>
              <select value={parent} onChange={(e) => setParent(e.target.value)} aria-label="Put it in">
                <option value="">Its own subject</option>
                {topics.map((t) => (
                  <option key={t} value={t}>
                    {t.split("/").join(" › ")}
                  </option>
                ))}
              </select>
            </label>
          </>
        ) : (
          !error && <p className="muted small">Reading the file…</p>
        )}
        {error && <p className="ai-error">{error}</p>}
        <div className="dialog-buttons">
          <button onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="primary" disabled={!info || busy} onClick={add}>
            {busy ? "Adding…" : "Add to my library"}
          </button>
        </div>
      </div>
    </div>
  );
}
