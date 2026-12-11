import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import type { NoteVersion } from "../lib/types";
import { baseName, stripExt } from "../lib/paths";

import { tr, locale } from "../i18n";
type Line = { kind: "same" | "add" | "del"; text: string };

/** A line diff from `a` (the old version) to `b` (the note now). */
export function lineDiff(a: string, b: string): Line[] {
  const x = a.replace(/\n+$/, "").split("\n");
  const y = b.replace(/\n+$/, "").split("\n");
  // Trim the shared start and end so the table stays small.
  let start = 0;
  while (start < x.length && start < y.length && x[start] === y[start]) start++;
  let endX = x.length;
  let endY = y.length;
  while (endX > start && endY > start && x[endX - 1] === y[endY - 1]) {
    endX--;
    endY--;
  }
  const xs = x.slice(start, endX);
  const ys = y.slice(start, endY);
  const out: Line[] = x.slice(0, start).map((text) => ({ kind: "same", text }));
  if (xs.length * ys.length > 4_000_000) {
    // Too big to line up: show it as removed then added.
    out.push(...xs.map((text) => ({ kind: "del" as const, text })), ...ys.map((text) => ({ kind: "add" as const, text })));
  } else {
    const n = xs.length;
    const m = ys.length;
    const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = xs[i] === ys[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && xs[i] === ys[j]) {
        out.push({ kind: "same", text: xs[i] });
        i++;
        j++;
      } else if (j < m && (i >= n || lcs[i][j + 1] >= lcs[i + 1][j])) {
        out.push({ kind: "add", text: ys[j++] });
      } else {
        out.push({ kind: "del", text: xs[i++] });
      }
    }
  }
  out.push(...x.slice(endX).map((text) => ({ kind: "same" as const, text })));
  return out;
}

function when(at: string): string {
  const d = new Date(at);
  const now = new Date();
  const time = d.toLocaleTimeString(locale(), { hour: "numeric", minute: "2-digit" });
  const days = Math.round((new Date(now.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86_400_000);
  if (days === 0) return `Today, ${time}`;
  if (days === 1) return `Yesterday, ${time}`;
  return `${d.toLocaleDateString(locale(), { month: "short", day: "numeric", year: d.getFullYear() === now.getFullYear() ? undefined : "numeric" })}, ${time}`;
}

/** Earlier versions of a note: look through them, compare, and put one back. */
export default function NoteHistory({
  path,
  current,
  onRestore,
  onClose,
}: {
  path: string;
  current: string;
  onRestore: (text: string, at: string) => void;
  onClose: () => void;
}) {
  const [versions, setVersions] = useState<NoteVersion[] | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [changes, setChanges] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .noteVersions(path)
      .then((v) => {
        setVersions(v);
        if (v.length) setPicked(v[0].id);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [path]);

  useEffect(() => {
    if (!picked) return;
    let cancelled = false;
    setText(null);
    api
      .readNoteVersion(path, picked)
      .then((t) => !cancelled && setText(t))
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
    };
  }, [path, picked]);

  const diff = useMemo(() => (text === null ? null : lineDiff(text, current)), [text, current]);
  const version = versions?.find((v) => v.id === picked);
  const same = text !== null && text === current;

  const restore = async () => {
    if (!picked || !version) return;
    setBusy(true);
    try {
      const t = await api.restoreNoteVersion(path, picked);
      onRestore(t, when(version.at));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()} onKeyDown={(e) => e.key === "Escape" && onClose()}>
      <div className="modal note-history" role="dialog" aria-label={tr("Version history")}>
        <div className="modal-header">
          <h2>{tr("Version history")}</h2>
          <span className="muted small">{stripExt(baseName(path))}</span>
        </div>
        {versions && !versions.length ? (
          <p className="muted">
            {tr("No earlier versions yet. StudyAid keeps the note as it was before each stretch of editing, at most one version every ten minutes, and keeps the last 100.")}</p>
        ) : (
          <div className="history-body">
            <ul className="history-list">
              {versions?.map((v, i) => (
                <li key={v.id}>
                  <button className={`history-item${v.id === picked ? " is-picked" : ""}`} onClick={() => setPicked(v.id)}>
                    <span className="history-when">{when(v.at)}</span>
                    <span className="history-meta muted small">
                      {tr("{v0} characters", { v0: v.chars.toLocaleString() })}{i === 0 ? tr(" · latest") : ""}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <div className="history-preview">
              <div className="history-toolbar">
                <label className="small">
                  <input type="checkbox" checked={changes} onChange={(e) => setChanges(e.target.checked)} /> {" "}{tr("Compare with the note now")}</label>
                {diff && changes && (
                  <span className="muted small">
                    <span className="diff-count is-del">−{diff.filter((l) => l.kind === "del").length}</span> <span className="diff-count is-add">+{diff.filter((l) => l.kind === "add").length}</span> {" "}{tr("lines since")}</span>
                )}
              </div>
              {text === null ? (
                <p className="muted small">{error ?? tr("Loading…")}</p>
              ) : changes && diff ? (
                same ? (
                  <p className="muted small">{tr("This version is the same as the note now.")}</p>
                ) : (
                  <pre className="history-diff">
                    {diff.map((l, i) => (
                      <div key={i} className={`diff-line is-${l.kind}`}>
                        <span className="diff-mark">{l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}</span>
                        {l.text || " "}
                      </div>
                    ))}
                  </pre>
                )
              ) : (
                <pre className="history-diff">{text}</pre>
              )}
            </div>
          </div>
        )}
        {error && text !== null && <p className="ai-error">{error}</p>}
        <div className="dialog-buttons">
          <span className="muted small history-note">{tr("Restoring keeps the note as it is now in the history, so you can switch back.")}</span>
          <button onClick={onClose} disabled={busy}>
            {tr("Close")}</button>
          <button className="primary" disabled={!picked || text === null || same || busy} onClick={restore}>
            {busy ? tr("Restoring…") : tr("Restore this version")}
          </button>
        </div>
      </div>
    </div>
  );
}
