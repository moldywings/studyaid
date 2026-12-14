// "Upload notes and sort them": pick a pile of files, the AI reads the start
// of each and says which topic it belongs in (within the topics you tick, or
// a new topic it names) and what kind of material it is. You check the plan,
// then the files are copied in. Everything it added can be undone.

import { useEffect, useMemo, useRef, useState } from "react";
import { ai, api, dialogs, inTauri } from "../lib/api";
import { FILE_KINDS, KIND_ICON, kindName } from "../lib/kinds";
import { OFFICE_TYPES } from "../lib/office";
import { baseName, extOf, parentOf } from "../lib/paths";
import { batches, estimateSort, readForSorting, scopeOutline, scopeTopics, SORTABLE_TYPES, type Picked, type Read } from "../lib/sortFiles";
import type { FileKind, SortFile, TreeNode } from "../lib/types";
import { isTiny, money } from "./Ai";
import type { WorkspaceActions } from "./Workspace";

import { tr, plural } from "../i18n";

type Row = { id: number; file: Picked; topic: string; kind: FileKind; why: string; skip: boolean };
type Phase = "pick" | "sorting" | "review" | "saving" | "done";

const fileKey = (p: Picked) => `${p.path ?? p.name}:${p.file?.size ?? ""}`;
const ICON: Record<string, string> = { pdf: "📕", md: "📝", txt: "📝", docx: "📄", pptx: "📊" };
const fileIcon = (name: string) => ICON[extOf(name)] ?? "🖼";

/** Every file path in the library. */
function allFiles(tree: TreeNode[]): Set<string> {
  const out = new Set<string>();
  const walk = (nodes: TreeNode[]) =>
    nodes.forEach((n) => {
      if (n.kind === "topic") walk(n.children);
      else out.add(n.path);
    });
  walk(tree);
  return out;
}

/** Puts browser-picked files into the sample vault (preview only). */
async function putInPreview(topic: string, f: File): Promise<string> {
  const bytes = new Uint8Array(await f.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const mock = (globalThis as { __studyaidMock?: (cmd: string, args: unknown) => Promise<unknown> }).__studyaidMock;
  if (!mock) throw new Error(tr("Uploading needs the desktop app."));
  const path = `${topic}/${f.name}`;
  await mock("mock_put_file", { path, base64: btoa(bin) });
  return path;
}

export default function SortNotesModal({
  topic: given,
  tree,
  actions,
  onClose,
}: {
  topic: string | null;
  tree: TreeNode[];
  actions: WorkspaceActions;
  onClose: () => void;
}) {
  const [files, setFiles] = useState<Picked[]>([]);
  const [scopes, setScopes] = useState<string[]>(given ? [given] : []);
  const [allowNew, setAllowNew] = useState(true);
  const [phase, setPhase] = useState<Phase>("pick");
  const [rows, setRows] = useState<Row[]>([]);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [estimate, setEstimate] = useState<{ cost: number; remaining: number | null } | null>(null);
  const [estimateError, setEstimateError] = useState<string | null>(null);
  const [added, setAdded] = useState<{ files: string[]; topics: string[] } | null>(null);
  const [undone, setUndone] = useState(false);
  /** What each picked file says, read once. */
  const reads = useRef(new Map<string, Promise<Read>>());
  const input = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    actions.aiSpent();
    return () => {
      alive.current = false;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const allTopics = useMemo(() => scopeTopics(tree, []), [tree]);
  const inScope = useMemo(() => scopeTopics(tree, scopes), [tree, scopes]);
  const library = useMemo(() => scopeOutline(inScope, []), [inScope]);

  const read = (p: Picked) => {
    const k = fileKey(p);
    let r = reads.current.get(k);
    if (!r) {
      r = readForSorting(p);
      reads.current.set(k, r);
    }
    return r;
  };
  const sortFiles = async (list: Picked[]): Promise<SortFile[]> =>
    Promise.all(list.map(async (file, id) => ({ id, name: file.name, ...(await read(file)) })));

  // Read the files (on this computer, free) and work out the most it costs.
  useEffect(() => {
    let cancelled = false;
    setEstimate(null);
    setEstimateError(null);
    if (!files.length || !actions.ai.ready) return;
    const t = setTimeout(async () => {
      try {
        const sf = await sortFiles(files);
        const e = await estimateSort(sf, library, scopes, allowNew);
        if (!cancelled) setEstimate(e);
      } catch (e) {
        if (!cancelled) setEstimateError(e instanceof Error ? e.message : String(e));
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [files, library, scopes, allowNew, actions.ai.ready]); // eslint-disable-line react-hooks/exhaustive-deps

  const add = (list: Picked[]) => {
    const have = new Set(files.map(fileKey));
    setFiles([...files, ...list.filter((p) => SORTABLE_TYPES.includes(extOf(p.name)) && !have.has(fileKey(p)))]);
  };
  const pick = async () => {
    if (inTauri) {
      const paths = await dialogs.pickFiles(tr("Upload notes to sort"), SORTABLE_TYPES);
      add(paths.map((p) => ({ name: p.split(/[\\/]/).pop() ?? p, path: p })));
    } else input.current?.click();
  };

  const toggleScope = (path: string) =>
    setScopes((s) => (s.includes(path) ? s.filter((x) => x !== path) : [...s.filter((x) => !x.startsWith(`${path}/`)), path]));

  // ---- Sorting ----

  const sort = async () => {
    setPhase("sorting");
    setError(null);
    try {
      const sf = await sortFiles(files);
      const parts = batches(sf);
      setProgress({ done: 0, total: parts.length });
      const known = inScope.map((t) => t.path);
      const made: string[] = [];
      const out: Row[] = [];
      for (const [i, part] of parts.entries()) {
        const outline = scopeOutline(inScope, made);
        const r = await ai.sortNotes(part, outline, [...known, ...made], scopes, allowNew);
        actions.aiSpent();
        for (const p of r.placements) {
          if (p.topic && !known.includes(p.topic) && !made.includes(p.topic)) made.push(p.topic);
          out.push({ id: p.id, file: files[p.id], topic: p.topic || (scopes[0] ?? ""), kind: p.kind, why: p.why, skip: false });
        }
        if (!alive.current) return;
        setProgress({ done: i + 1, total: parts.length });
      }
      out.sort((a, b) => a.id - b.id);
      setRows(out);
      setPhase("review");
    } catch (e) {
      if (!alive.current) return;
      setError(e instanceof Error ? e.message : String(e));
      setPhase("pick");
    } finally {
      setProgress(null);
    }
  };

  const existing = useMemo(() => new Set(allTopics.map((t) => t.path)), [allTopics]);
  const used = rows.filter((r) => !r.skip);
  const newTopics = [...new Set(used.map((r) => r.topic).filter((t) => t && !existing.has(t)))].sort();
  /** Destinations to pick from: the topics in scope, then new ones. */
  const choices = [...inScope.map((t) => t.path), ...newTopics.filter((t) => !inScope.some((x) => x.path === t))];
  const missing = used.filter((r) => !r.topic).length;
  const setRow = (id: number, change: Partial<Row>) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...change } : r)));

  // ---- Putting them in place ----

  const save = async () => {
    setPhase("saving");
    setError(null);
    const before = allFiles(tree);
    const createdTopics: string[] = [];
    const placed: string[] = [];
    try {
      // New topics, parents first.
      const toMake = new Set<string>();
      for (const t of newTopics) {
        let p = t;
        while (p && !existing.has(p)) {
          toMake.add(p);
          p = parentOf(p);
        }
      }
      for (const t of [...toMake].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))) {
        const path = await api.createTopic(parentOf(t), baseName(t));
        if (!createdTopics.some((c) => path.startsWith(`${c}/`))) createdTopics.push(path);
      }
      // The files, topic by topic.
      const byTopic = new Map<string, Row[]>();
      for (const r of used) byTopic.set(r.topic, [...(byTopic.get(r.topic) ?? []), r]);
      for (const [topic, list] of byTopic) {
        const paths = list.filter((r) => r.file.path).map((r) => r.file.path!);
        const done = paths.length ? await api.importFiles(topic, paths) : [];
        const fromPaths = list.filter((r) => r.file.path);
        for (const [i, r] of fromPaths.entries()) if (extOf(r.file.name) === "pdf" && done[i]) await api.setFileKind(done[i], r.kind);
        placed.push(...done);
        for (const r of list.filter((x) => x.file.file)) {
          const p = await putInPreview(topic, r.file.file!);
          if (extOf(p) === "pdf") await api.setFileKind(p, r.kind);
          placed.push(p);
        }
      }
      actions.refresh();
      for (const p of placed.filter((f) => OFFICE_TYPES.includes(extOf(f)))) await actions.convertOffice(p);
      // Everything new in the library (notes made from slides too), for undo.
      const after = allFiles(await api.tree());
      const files = [...after].filter((f) => !before.has(f) && !createdTopics.some((t) => f.startsWith(`${t}/`)));
      setAdded({ files, topics: createdTopics });
      setPhase("done");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      // Keep what got done so far undoable.
      setAdded({ files: placed.filter((f) => !createdTopics.some((t) => f.startsWith(`${t}/`))), topics: createdTopics });
      setPhase("done");
    } finally {
      actions.refresh();
    }
  };

  const undo = async () => {
    if (!added) return;
    const failed: string[] = [];
    for (const p of [...added.files, ...added.topics]) {
      try {
        await api.trash(p);
      } catch {
        failed.push(p);
      }
    }
    actions.pathsChanged([], [...added.files, ...added.topics]);
    actions.refresh();
    setUndone(true);
    if (failed.length) setError(tr("Couldn't move these to the trash: {list}", { list: failed.join(", ") }));
  };

  const close = () => (phase === "sorting" || phase === "saving" ? undefined : onClose());
  const placedTopics = [...new Set(used.map((r) => r.topic))];

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="modal ai-modal sort-notes" role="dialog" aria-label={tr("Upload notes and sort them")}>
        <div className="modal-header">
          <h2>{tr("Upload notes and sort them")}</h2>
          <button className="icon-button" aria-label={tr("Close")} onClick={close} disabled={phase === "sorting" || phase === "saving"}>
            ×
          </button>
        </div>

        {(phase === "pick" || phase === "sorting") && (
          <>
            <p className="muted small">
              {tr("Add as many notes, slides, worksheets and PDFs as you like. Your AI reads the start of each one and files it under the right topic, or makes a new topic when nothing fits. You see the plan before anything is copied.")}
            </p>
            <div className="field upload-files">
              <span>{tr("Files")}</span>
              <div className="upload-file-list sort-file-list">
                {files.map((f, i) => (
                  <span key={fileKey(f)} className="file-chip">
                    {fileIcon(f.name)} {f.name}
                    <button className="icon-button" aria-label={tr("Remove {name}", { name: f.name })} disabled={phase !== "pick"} onClick={() => setFiles(files.filter((_, j) => j !== i))}>
                      ×
                    </button>
                  </span>
                ))}
                <button className="small" onClick={pick} disabled={phase !== "pick"}>
                  {files.length ? tr("Add more…") : tr("Choose files…")}
                </button>
                <input
                  ref={input}
                  type="file"
                  multiple
                  hidden
                  accept={SORTABLE_TYPES.map((e) => `.${e}`).join(",")}
                  onChange={(e) => {
                    const list = [...(e.target.files ?? [])];
                    e.target.value = "";
                    add(list.map((file) => ({ name: file.name, file })));
                  }}
                />
              </div>
              <span className="muted small">{tr("PDFs, Word and PowerPoint files, notes (.md, .txt) and photos.")}</span>
            </div>

            <div className="field">
              <span>{tr("Sort them into")}</span>
              <div className="sort-scope">
                {allTopics.length === 0 ? (
                  <p className="muted small">{tr("Your library has no topics yet, so the AI makes them from your notes.")}</p>
                ) : (
                  allTopics.map((t) => {
                    const under = scopes.some((s) => t.path.startsWith(`${s}/`));
                    return (
                      <label key={t.path} className="sort-scope-row" style={{ paddingLeft: 4 + (t.path.split("/").length - 1) * 16 }}>
                        <input type="checkbox" checked={scopes.includes(t.path) || under} disabled={under || phase !== "pick"} onChange={() => toggleScope(t.path)} />
                        <span>{t.name}</span>
                      </label>
                    );
                  })
                )}
              </div>
              <span className="muted small">
                {scopes.length === 0
                  ? tr("Nothing ticked: anywhere in your library.")
                  : tr("Files go in the ticked topics or the topics inside them.")}
              </span>
            </div>

            <label className="checkbox">
              <input type="checkbox" checked={allowNew} disabled={phase !== "pick"} onChange={(e) => setAllowNew(e.target.checked)} />
              <span>
                {scopes.length === 0 ? tr("Make new topics (and subjects) when nothing fits") : tr("Make new topics inside them when nothing fits")}
              </span>
            </label>

            {!actions.ai.ready && <p className="ai-error small">{actions.ai.problem ?? tr("Set up AI in Settings first.")}</p>}
            {estimateError && <p className="ai-error small">{estimateError}</p>}
            {error && <p className="ai-error small">{error}</p>}

            <div className="dialog-buttons">
              <span className="muted small">
                {phase === "sorting" && progress
                  ? progress.total > 1
                    ? tr("Sorting… part {done} of {total}", { done: Math.min(progress.done + 1, progress.total), total: progress.total })
                    : tr("Sorting…")
                  : estimate
                    ? `${isTiny(estimate.cost) ? tr("Costs {cost}", { cost: money(estimate.cost) }) : tr("At most {cost}", { cost: money(estimate.cost) })}${estimate.remaining !== null && estimate.cost > estimate.remaining ? tr(" (more than is left this month)") : ""}`
                    : files.length && actions.ai.ready && !estimateError
                      ? tr("Reading your files…")
                      : ""}
              </span>
              <button onClick={onClose} disabled={phase === "sorting"}>
                {tr("Cancel")}
              </button>
              <button className="primary" disabled={phase !== "pick" || !files.length || !estimate || !actions.ai.ready} onClick={() => void sort()}>
                {phase === "sorting"
                  ? tr("Sorting…")
                  : plural(files.length, "✦ Sort {n} file", "✦ Sort {n} files")}
              </button>
            </div>
          </>
        )}

        {(phase === "review" || phase === "saving") && (
          <>
            <p className="muted small">
              {tr("Here's where each file would go. Change any you like, then put them in place.")}
              {newTopics.length > 0 && (
                <>
                  {" "}
                  {plural(newTopics.length, "{n} new topic will be made:", "{n} new topics will be made:")} <strong>{newTopics.map((t) => t.split("/").join(" › ")).join(", ")}</strong>
                </>
              )}
            </p>
            <div className="sort-plan">
              {rows.map((r) => (
                <div key={r.id} className={`sort-plan-row${r.skip ? " is-skipped" : ""}`}>
                  <label className="sort-plan-file" title={r.file.name}>
                    <input type="checkbox" checked={!r.skip} disabled={phase !== "review"} onChange={(e) => setRow(r.id, { skip: !e.target.checked })} aria-label={tr("Include {name}", { name: r.file.name })} />
                    <span>{fileIcon(r.file.name)}</span>
                    <span className="sort-plan-name">{r.file.name}</span>
                  </label>
                  <div className="sort-plan-where">
                    <select value={r.topic} disabled={r.skip || phase !== "review"} onChange={(e) => setRow(r.id, { topic: e.target.value })} aria-label={tr("Topic for {name}", { name: r.file.name })}>
                      {!r.topic && (
                        <option value="" disabled>
                          {tr("Pick a topic")}
                        </option>
                      )}
                      {choices.map((t) => (
                        <option key={t} value={t}>
                          {t.split("/").join(" › ")}
                          {existing.has(t) ? "" : ` ${tr("(new)")}`}
                        </option>
                      ))}
                    </select>
                    {extOf(r.file.name) === "pdf" && (
                      <select value={r.kind} disabled={r.skip || phase !== "review"} onChange={(e) => setRow(r.id, { kind: e.target.value as FileKind })} aria-label={tr("Kind of file for {name}", { name: r.file.name })}>
                        {FILE_KINDS.map((k) => (
                          <option key={k} value={k}>
                            {KIND_ICON[k]} {kindName(k)}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  {r.why && <span className="muted small sort-plan-why">{r.why}</span>}
                </div>
              ))}
            </div>
            {error && <p className="ai-error small">{error}</p>}
            <div className="dialog-buttons">
              <span className="muted small">{missing ? plural(missing, "Pick a topic for {n} file.", "Pick a topic for {n} files.") : ""}</span>
              <button onClick={() => setPhase("pick")} disabled={phase === "saving"}>
                {tr("Back")}
              </button>
              <button className="primary" disabled={phase === "saving" || !used.length || missing > 0} onClick={() => void save()}>
                {phase === "saving" ? tr("Putting them in place…") : plural(used.length, "Put {n} file in place", "Put {n} files in place")}
              </button>
            </div>
          </>
        )}

        {phase === "done" && added && (
          <>
            {undone ? (
              <p>{tr("Undone: the files and new topics are in the trash.")}</p>
            ) : (
              <>
                <p>
                  {plural(used.length, "Sorted {n} file", "Sorted {n} files")}
                  {added.topics.length > 0 ? ` ${plural(added.topics.length, "and made {n} new topic", "and made {n} new topics")}` : ""}.
                </p>
                <ul className="sort-done">
                  {placedTopics.map((t) => (
                    <li key={t}>
                      <button className="link" onClick={() => actions.open(t, { kind: "topic", newTab: true })}>
                        {t.split("/").join(" › ")}
                      </button>{" "}
                      <span className="muted small">
                        {plural(used.filter((r) => r.topic === t).length, "{n} file", "{n} files")}
                        {existing.has(t) ? "" : ` · ${tr("new")}`}
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {error && <p className="ai-error small">{error}</p>}
            <div className="dialog-buttons">
              {!undone && (added.files.length > 0 || added.topics.length > 0) && (
                <button onClick={() => void undo()} title={tr("Moves the files it added and the new topics to the trash")}>
                  {tr("Undo")}
                </button>
              )}
              <button className="primary" onClick={onClose}>
                {tr("Done")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

