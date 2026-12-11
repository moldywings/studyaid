import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { baseName, extOf, stripExt } from "../lib/paths";
import { makePdfSearchable, photosToPdf, PHOTO_TYPES, scannedPages } from "../lib/searchable";
import type { TreeNode } from "../lib/types";
import { useDialogs } from "./Dialogs";
import type { WorkspaceActions } from "./Workspace";

import { tr } from "../i18n";
export type ScanRequest =
  | { kind: "photos"; topic: string; photos?: string[] }
  | { kind: "pdf"; path: string; onDone?: () => void };

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

/** The photos directly inside a topic, in sidebar order. */
export function photosIn(tree: TreeNode[], topic: string): string[] {
  const find = (nodes: TreeNode[]): TreeNode[] | null => {
    for (const n of nodes) {
      if (n.path === topic) return n.children;
      const hit = find(n.children);
      if (hit) return hit;
    }
    return null;
  };
  return (find(tree) ?? []).filter((n) => n.kind === "image" && PHOTO_TYPES.includes(extOf(n.path))).map((n) => n.path);
}

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function ScanModal({
  req,
  tree,
  actions,
  onClose,
}: {
  req: ScanRequest;
  tree: TreeNode[];
  actions: WorkspaceActions;
  onClose: () => void;
}) {
  return req.kind === "photos" ? (
    <PhotosModal topic={req.topic} initial={req.photos} tree={tree} actions={actions} onClose={onClose} />
  ) : (
    <PdfModal path={req.path} actions={actions} onClose={onClose} onDone={req.onDone} />
  );
}

function ProgressBar({ done, total, what }: { done: number; total: number; what: string }) {
  return (
    <div className="scan-progress">
      <div className="scan-bar">
        <div style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
      </div>
      <p className="muted small">
        {done < total ? tr("Reading {what} {v1} of {total}…", { what, v1: done + 1, total }) : tr("Saving…")} {" "}{tr("This happens on your computer, so it's free; it takes a few seconds a page.")}</p>
    </div>
  );
}

function PhotosModal({
  topic,
  initial,
  tree,
  actions,
  onClose,
}: {
  topic: string;
  initial?: string[];
  tree: TreeNode[];
  actions: WorkspaceActions;
  onClose: () => void;
}) {
  const d = useDialogs();
  const all = photosIn(tree, topic);
  // Picked photos first, in the order given, then the rest unticked.
  const [rows, setRows] = useState(() => {
    const first = initial?.filter((p) => all.includes(p)) ?? all;
    return [...first.map((p) => ({ path: p, on: true })), ...all.filter((p) => !first.includes(p)).map((p) => ({ path: p, on: false }))];
  });
  const [name, setName] = useState(() =>
    initial?.length === 1 ? stripExt(baseName(initial[0])).replace(/\.[^.]+$/, "") : `Scan ${today()}`,
  );
  const [trashPhotos, setTrashPhotos] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const chosen = rows.filter((r) => r.on).map((r) => r.path);
  const move = (i: number, by: number) =>
    setRows((rs) => {
      const j = i + by;
      if (j < 0 || j >= rs.length) return rs;
      const next = [...rs];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });

  const create = async () => {
    setError(null);
    setProgress({ done: 0, total: chosen.length });
    try {
      const made = await photosToPdf(chosen, (done, total) => alive.current && setProgress({ done, total }));
      const file = `${name.trim().replace(/\.pdf$/i, "") || "Scan"}.pdf`;
      const path = await api.addFile(topic, file, made.bytes);
      await api.savePdfText(path, made.pages).catch(() => {});
      if (trashPhotos) for (const p of chosen) await api.trash(p);
      actions.refresh();
      d.toast(
        made.words
          ? tr("Made {v0}: {length} page{v2}, searchable", { v0: baseName(path), length: chosen.length, v2: chosen.length === 1 ? "" : "s" })
          : tr("Made {v0}, but no text was found in the photos", { v0: baseName(path) }),
        !made.words,
      );
      actions.open(path, { newTab: true, kind: "pdf" });
      onClose();
    } catch (e) {
      if (!alive.current) return;
      setError(message(e));
      setProgress(null);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !progress && onClose()}>
      <div className="modal scan-modal" role="dialog" aria-label={tr("Photos to PDF")}>
        <div className="modal-header">
          <h2>{tr("Photos to a searchable PDF")}</h2>
        </div>
        {all.length === 0 ? (
          <>
            <p className="muted">{tr("There are no photos in {v0} yet. Import some first (drag them onto the topic in the sidebar).", { v0: baseName(topic) })}</p>
            <div className="dialog-buttons">
              <button onClick={onClose}>{tr("Close")}</button>
            </div>
          </>
        ) : progress ? (
          <ProgressBar done={progress.done} total={progress.total} what="photo" />
        ) : (
          <>
            <p className="muted small">
              {tr("Each photo becomes a page, in this order. StudyAid reads the words in them so you can select, copy and search the text. It works best on clear, flat, well-lit photos of printed text; handwriting is hit and miss.")}</p>
            <ol className="scan-photos">
              {rows.map((r, i) => (
                <li key={r.path} className={r.on ? "" : "is-off"}>
                  <label>
                    <input type="checkbox" checked={r.on} onChange={() => setRows((rs) => rs.map((x, j) => (j === i ? { ...x, on: !x.on } : x)))} />
                    <span>{baseName(r.path)}</span>
                  </label>
                  <span className="scan-order">
                    <button className="icon-button" title={tr("Earlier")} disabled={i === 0} onClick={() => move(i, -1)}>
                      ↑
                    </button>
                    <button className="icon-button" title={tr("Later")} disabled={i === rows.length - 1} onClick={() => move(i, 1)}>
                      ↓
                    </button>
                  </span>
                </li>
              ))}
            </ol>
            <label className="field">
              <span>{tr("PDF name")}</span>
              <input value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <label className="checkbox">
              <input type="checkbox" checked={trashPhotos} onChange={(e) => setTrashPhotos(e.target.checked)} />
              {tr("Move the photos to the trash afterwards")}</label>
            {error && <p className="ai-error">{error}</p>}
            <div className="dialog-buttons">
              <button onClick={onClose}>{tr("Cancel")}</button>
              <button className="primary" disabled={!chosen.length || !name.trim()} onClick={create}>
                {tr("Make PDF from {length} photo", { length: chosen.length })}{chosen.length === 1 ? "" : "s"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function PdfModal({
  path,
  actions,
  onClose,
  onDone,
}: {
  path: string;
  actions: WorkspaceActions;
  onClose: () => void;
  onDone?: () => void;
}) {
  const d = useDialogs();
  const [info, setInfo] = useState<{ scanned: number[]; total: number } | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    api
      .readBytes(path)
      .then(scannedPages)
      .then((i) => alive.current && setInfo(i))
      .catch((e) => alive.current && setError(message(e)));
    return () => {
      alive.current = false;
    };
  }, [path]);

  const run = async () => {
    setError(null);
    setProgress({ done: 0, total: info?.scanned.length ?? 0 });
    try {
      const made = await makePdfSearchable(await api.readBytes(path), (done, total) => alive.current && setProgress({ done, total }));
      if (!made) {
        d.toast(tr("Every page already has text."));
        onClose();
        return;
      }
      await api.replaceFile(path, made.bytes);
      await api.savePdfText(path, made.pages).catch(() => {});
      actions.refresh();
      onDone?.();
      d.toast(tr("Read {pagesRead} scanned page{v1} in {v2}. The original is in the trash.", { pagesRead: made.pagesRead, v1: made.pagesRead === 1 ? "" : "s", v2: baseName(path) }));
      onClose();
    } catch (e) {
      if (!alive.current) return;
      setError(message(e));
      setProgress(null);
    }
  };

  const n = info?.scanned.length ?? 0;
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !progress && onClose()}>
      <div className="modal scan-modal" role="dialog" aria-label={tr("Make PDF searchable")}>
        <div className="modal-header">
          <h2>{tr("Make {v0} searchable", { v0: baseName(path) })}</h2>
        </div>
        {progress ? (
          <ProgressBar done={progress.done} total={progress.total} what="page" />
        ) : (
          <>
            {!info && !error && <p className="muted">{tr("Looking at the pages…")}</p>}
            {info && n === 0 && <p>{tr("Every page already has text you can select and search.")}</p>}
            {info && n > 0 && (
              <p>
                {n === info.total
                  ? info.total === 1
                    ? tr("This PDF is a scanned picture")
                    : tr("Every page is a scanned picture")
                  : tr("{n} of {total} pages {v2}", { n, total: info.total, v2: n === 1 ? "is a scanned picture" : "are scanned pictures" })}
                {tr(", so the text can't be selected or searched. StudyAid can read the words and add them as invisible text, without changing how the pages look. Page links and cards made from this PDF keep working, and the original goes to the trash.")}</p>
            )}
            {error && <p className="ai-error">{error}</p>}
            <div className="dialog-buttons">
              <button onClick={onClose}>{n ? tr("Cancel") : tr("Close")}</button>
              {n > 0 && (
                <button className="primary" onClick={run}>
                  {tr("Read {n} page", { n })}{n === 1 ? "" : "s"}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
