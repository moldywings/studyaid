// The ideas taught in a topic: short statements the tutor (or a pass over
// the notes) took from what was taught, and chains of them, each with where
// it came from. They also show as small dots in the graph.

import { useEffect, useMemo, useState } from "react";
import { knowledge, onEvent } from "../lib/api";
import { baseName } from "../lib/paths";
import type { Knowledge, KnowledgeSource, Proposition } from "../lib/types";
import { useDialogs } from "./Dialogs";
import type { WorkspaceActions } from "./Workspace";

const KIND = { lesson: "lesson", note: "note", pdf: "PDF" } as const;

function SourceLink({ s, actions }: { s: KnowledgeSource; actions: WorkspaceActions }) {
  return (
    <button className="link small" title={s.quote ? `“${s.quote}”` : s.path} onClick={() => actions.open(s.path, { newTab: true })}>
      {baseName(s.path).replace(/\.md$/, "")} ({KIND[s.kind] ?? s.kind})
    </button>
  );
}

export default function IdeasView({ topic, actions }: { topic: string; actions: WorkspaceActions }) {
  const d = useDialogs();
  const [k, setK] = useState<Knowledge | null>(null);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let live = true;
    knowledge.get(topic).then(
      (r) => live && setK(r),
      () => live && setK({ propositions: [], chains: [] }),
    );
    return () => {
      live = false;
    };
  }, [topic, actions.version, reload]);

  useEffect(() => onEvent("knowledge-updated", () => setReload((r) => r + 1)), []);

  const byId = useMemo(() => new Map((k?.propositions ?? []).map((p) => [p.id, p])), [k]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all = k?.propositions ?? [];
    return q ? all.filter((p) => p.text.toLowerCase().includes(q)) : all;
  }, [k, query]);
  const sources = useMemo(() => {
    const m = new Map<string, KnowledgeSource & { count: number }>();
    for (const p of k?.propositions ?? [])
      for (const s of p.sources) {
        const e = m.get(s.path);
        if (e) e.count++;
        else m.set(s.path, { ...s, count: 1 });
      }
    return [...m.values()].sort((a, b) => b.count - a.count);
  }, [k]);

  const fail = (e: unknown) => d.toast(e instanceof Error ? e.message : String(e), true);

  const extract = async () => {
    setBusy(true);
    try {
      const r = await knowledge.extractTopic(topic);
      actions.aiSpent();
      d.toast(
        r.propositions || r.chains
          ? `Added ${r.propositions} idea${r.propositions === 1 ? "" : "s"}${r.merged ? ` (${r.merged} matched ones you had)` : ""} and ${r.chains} chain${r.chains === 1 ? "" : "s"}.`
          : "No new ideas found; everything there is already here.",
      );
      setReload((x) => x + 1);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (p: Proposition) => {
    if (!(await d.confirm("Delete this idea?", `“${p.text}” will be taken out of the graph and any chains it's in.`, { confirm: "Delete", danger: true }))) return;
    knowledge.remove(p.id).then(() => setReload((x) => x + 1), fail);
  };

  const forget = async (path: string) => {
    if (!(await d.confirm("Forget ideas from this source?", `Ideas only found in ${baseName(path)} are deleted; ideas also found elsewhere stay.`, { confirm: "Forget", danger: true })))
      return;
    knowledge.forgetSource(path).then((n) => {
      d.toast(`Deleted ${n} idea${n === 1 ? "" : "s"}.`);
      setReload((x) => x + 1);
    }, fail);
  };

  const toggle = (id: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const pickedText = () => [...picked].map((id) => byId.get(id)?.text).filter((t): t is string => !!t);
  const learn = () => actions.learn(topic, { focus: pickedText() });
  const practise = () => actions.practiceWithTutor(topic, { about: "These ideas", focus: pickedText() });
  /** Cards that cue each idea several ways, through the usual card review. */
  const cueCards = () => {
    const chosen = picked.size ? [...picked].map((id) => byId.get(id)).filter((p): p is Proposition => !!p) : (k?.propositions ?? []);
    const list = chosen.slice(0, 40);
    if (!list.length) return;
    const sources = [...new Set(list.flatMap((p) => p.sources.map((s) => s.path)))];
    actions.generateCards({
      topic,
      label: `${list.length} idea${list.length === 1 ? "" : "s"} taught in ${baseName(topic)}`,
      source: sources.length === 1 ? sources[0] : undefined,
      material:
        "These are ideas I was taught. For each idea, write two or three cards that cue it from different directions, so I learn the idea and not one wording: " +
        "from its definition to the term, from an example or a situation to the idea, from a consequence back to its cause, or telling it apart from a look-alike. " +
        "Don't write cards that only ask to repeat the statement word for word.\n\n" +
        list.map((p) => `- ${p.text}`).join("\n"),
    });
  };

  return (
    <div className="ideas-view">
      <div className="view-header">
        <div>
          <div className="breadcrumb muted small">{topic.split("/").slice(0, -1).join(" › ")}</div>
          <h1>💡 Ideas in {baseName(topic)}</h1>
        </div>
        <div className="view-actions">
          <button disabled={busy || !actions.ai.ready} title={actions.ai.problem ?? "Read this topic's notes and linked PDF pages for the ideas in them"} onClick={() => void extract()}>
            {busy ? "Reading…" : "✦ Take ideas from this topic's notes"}
          </button>
          <button onClick={() => actions.graph(topic)}>Show in graph</button>
          <button disabled={!k?.propositions.length} onClick={cueCards} title="Flashcards that cue each idea several ways (the ticked ones, or all)">
            🃏 Cue cards
          </button>
          <button disabled={!picked.size} onClick={practise} title="Practise problems on the ideas you ticked">
            🎯 Practise these
          </button>
          <button className="primary" disabled={!picked.size} onClick={learn} title="Start a lesson that covers the ideas you ticked">
            🎓 Learn these{picked.size ? ` (${picked.size})` : ""}
          </button>
        </div>
      </div>
      <p className="muted small">
        Short statements taken from your lessons and notes, merged when two say the same thing. Tick some to start a lesson on them. They also show as small ringed
        dots in the graph when “Ideas taught in lessons” is on.
      </p>
      {!k ? (
        <p className="muted">Loading…</p>
      ) : !k.propositions.length ? (
        <div className="empty-state">
          <p className="muted">No ideas here yet. They're added as the tutor teaches, or you can take them from this topic's notes now.</p>
        </div>
      ) : (
        <>
          <input className="ideas-search" type="search" placeholder={`Search ${k.propositions.length} ideas`} value={query} onChange={(e) => setQuery(e.target.value)} />
          <ul className="ideas-list">
            {shown.map((p) => (
              <li key={p.id} className={picked.has(p.id) ? "is-picked" : ""}>
                <label className="ideas-text">
                  <input type="checkbox" checked={picked.has(p.id)} onChange={() => toggle(p.id)} />
                  <span>{p.text}</span>
                </label>
                <div className="ideas-meta">
                  {p.topic !== topic && <span className="muted small">{baseName(p.topic)} · </span>}
                  {p.sources.map((s, i) => (
                    <SourceLink key={i} s={s} actions={actions} />
                  ))}
                  <button className="link small danger-link" onClick={() => void remove(p)}>
                    Delete
                  </button>
                </div>
              </li>
            ))}
          </ul>
          {k.chains.length > 0 && (
            <>
              <h3>Chains</h3>
              <p className="muted small">Ideas that lead from one to the next, as they were taught.</p>
              <table className="ideas-chains">
                <tbody>
                  {k.chains.map((c) => (
                    <tr key={c.id}>
                      <th>{c.label}</th>
                      <td>
                        {c.steps.map((s, i) => (
                          <span key={i}>
                            {i > 0 && <span className="ideas-arrow"> → </span>}
                            {byId.get(s)?.text ?? <span className="muted">(deleted idea)</span>}
                          </span>
                        ))}
                      </td>
                      <td className="small">
                        {c.sources.map((s, i) => (
                          <SourceLink key={i} s={s} actions={actions} />
                        ))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
          {sources.length > 0 && (
            <>
              <h3>Where they came from</h3>
              <ul className="ideas-sources">
                {sources.map((s) => (
                  <li key={s.path}>
                    <SourceLink s={s} actions={actions} /> <span className="muted small">{s.count} ideas</span>{" "}
                    <button className="link small danger-link" onClick={() => void forget(s.path)}>
                      Forget ideas from this source
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </div>
  );
}
