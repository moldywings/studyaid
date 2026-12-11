// "Import a chat": a study chat with another AI (a ChatGPT share link or the
// copied text) is read for weak points, saved as a note and counted in the
// weak-areas view.

import { useEffect, useMemo, useRef, useState } from "react";
import { ai } from "../lib/api";
import { chatParts, estimateChat, isChatGptShare, mergeReviews, pastedLink, readChat, saveChat, topicOutline, topicPaths, weakMaterial, type Chat } from "../lib/chats";
import { baseName, stripExt } from "../lib/paths";
import type { ChatReview, TreeNode } from "../lib/types";
import { isTiny, money } from "./Ai";
import type { WorkspaceActions } from "./Workspace";

import { tr } from "../i18n";
type Plan = { chat: Chat; parts: string[]; cost: number; remaining: number | null };

export default function ImportChatModal({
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
  const [input, setInput] = useState("");
  const [topic, setTopic] = useState(given ?? "");
  const [plan, setPlan] = useState<Plan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [review, setReview] = useState<ChatReview | null>(null);
  const [place, setPlace] = useState("");
  const [saved, setSaved] = useState<{ path: string; topic: string; review: ChatReview } | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    actions.aiSpent();
    return () => {
      alive.current = false;
    };
  }, []);

  const topics = useMemo(() => topicPaths(tree), [tree]);
  const library = useMemo(() => topicOutline(tree), [tree]);
  const link = pastedLink(input);

  // Read the chat (fetching a share link) and work out the cost.
  useEffect(() => {
    let cancelled = false;
    setPlan(null);
    setPlanError(null);
    if (!input.trim() || !actions.ai.ready) return;
    const t = setTimeout(
      async () => {
        try {
          setReading(true);
          const chat = await readChat(input);
          const parts = chatParts(chat.text);
          if (!parts.length) throw new Error(tr("There's nothing to read in that."));
          const { cost, remaining } = await estimateChat(parts, library, topic);
          if (!cancelled) setPlan({ chat, parts, cost, remaining });
        } catch (e) {
          if (!cancelled) setPlanError(e instanceof Error ? e.message : String(e));
        } finally {
          if (!cancelled) setReading(false);
        }
      },
      link ? 300 : 500,
    );
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [input, topic, library, actions.ai.ready]);

  const save = async (r: ChatReview, where: string) => {
    if (!plan) return;
    const path = await saveChat(plan.chat, r, where);
    actions.refresh();
    actions.open(path, { newTab: true, kind: "note" });
    if (alive.current) setSaved({ path, topic: where, review: r });
  };

  const run = async () => {
    if (!plan) return;
    setError(null);
    setProgress({ done: 0, total: plan.parts.length });
    try {
      const got: ChatReview[] = [];
      for (let i = 0; i < plan.parts.length; i++) {
        const r = await ai.reviewChat(plan.parts[i], library, topics, topic, i + 1, plan.parts.length);
        actions.aiSpent();
        got.push(r);
        if (alive.current) setProgress({ done: i + 1, total: plan.parts.length });
      }
      const merged = mergeReviews(got);
      if (!merged.title && plan.chat.title) merged.title = plan.chat.title;
      const where = topic || merged.topic;
      if (where) await save(merged, where);
      else if (alive.current) {
        // The AI couldn't tell where it goes: ask.
        setReview(merged);
        setPlace(topics[0] ?? "");
      }
    } catch (e) {
      if (alive.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (alive.current) setProgress(null);
    }
  };

  const overLimit = !!plan && plan.remaining !== null && plan.cost > plan.remaining;
  const struggles = (saved?.review ?? review)?.points.filter((p) => p.kind === "struggle") ?? [];
  const strengths = (saved?.review ?? review)?.points.filter((p) => p.kind === "strength") ?? [];
  const busy = !!progress;
  const turns = plan?.chat.turns;

  let body;
  if (saved) {
    const title = stripExt(baseName(saved.path));
    const req = { topic: saved.topic, material: weakMaterial(saved.review), source: `[[${stripExt(saved.path)}|${title}]]`, label: tr("the weak points in {title}", { title }) };
    body = (
      <>
        <p>
          {tr("Saved as")}{" "}<b>{title}</b> {" "}{tr("in {v0}.", { v0: baseName(saved.topic) })}{" "}
          {struggles.length
            ? tr("{length} weak point{v1}{v2} now count in your weak areas.", { length: struggles.length, v1: struggles.length === 1 ? "" : "s", v2: strengths.length ? ` and ${strengths.length} thing${strengths.length === 1 ? "" : "s"} you did well` : "" })
            : tr("No weak points showed up in this chat.")}
        </p>
        {struggles.length > 0 && (
          <ul className="chat-points">
            {struggles.map((p, i) => (
              <li key={i}>
                <b>{p.point}</b>
                {p.topic && p.topic !== saved.topic && <span className="muted small"> · {baseName(p.topic)}</span>}
              </li>
            ))}
          </ul>
        )}
        <div className="dialog-buttons">
          {struggles.length > 0 && <button onClick={onClose}>{tr("Done")}</button>}
          <button onClick={() => (onClose(), actions.weakAreas())}>{tr("See weak areas")}</button>
          {struggles.length > 0 && (
            <>
              <button onClick={() => (onClose(), actions.generateCards(req))}>{tr("✦ Cards on these")}</button>
              <button className="primary" onClick={() => (onClose(), actions.generateQuestions(req))}>
                {tr("✦ Practice questions on these")}</button>
            </>
          )}
          {!struggles.length && (
            <button className="primary" onClick={onClose}>
              {tr("Done")}</button>
          )}
        </div>
      </>
    );
  } else if (review) {
    body = (
      <>
        <p>{tr("The AI couldn't tell which topic this chat is about. Where should it go?")}</p>
        <label className="field">
          <span>{tr("Topic")}</span>
          <TopicSelect topics={topics} value={place} onChange={setPlace} />
        </label>
        {error && <p className="ai-error">{error}</p>}
        <div className="dialog-buttons">
          <button onClick={onClose}>{tr("Cancel")}</button>
          <button className="primary" disabled={!place} onClick={() => save(review, place).catch((e) => setError(e instanceof Error ? e.message : String(e)))}>
            {tr("Save")}</button>
        </div>
      </>
    );
  } else if (busy) {
    body = (
      <div className="scan-progress">
        <div className="scan-bar">
          <div style={{ width: `${(progress.done / Math.max(1, progress.total)) * 100}%` }} />
        </div>
        <p className="muted small">{progress.total > 1 ? tr("Reading part {v0} of {total}…", { v0: Math.min(progress.done + 1, progress.total), total: progress.total }) : tr("Reading the chat…")}</p>
      </div>
    );
  } else {
    body = (
      <>
        <p className="muted small">
          {tr("Paste a chat you had with ChatGPT or another AI while studying. Your AI reads it for what you struggled with and what you got right. The chat is saved as a note, and those points count in your weak areas.")}</p>
        <textarea
          className="chat-input"
          autoFocus
          rows={9}
          value={input}
          placeholder={tr("A ChatGPT share link (https://chatgpt.com/share/…)\nor the whole chat, copied")}
          onChange={(e) => setInput(e.target.value)}
        />
        <details className="muted small chat-help">
          <summary>{tr("How to copy a chat")}</summary>
          <p>
            <b>{tr("ChatGPT app or website:")}</b> {" "}{tr("open the chat, choose")}{" "}<b>{tr("Share")}</b>{tr(", then")}{" "}<b>{tr("Copy link")}</b>{tr(", and paste the link here.")}</p>
          <p>
            <b>{tr("Any AI:")}</b> {" "}{tr("on its website, select everything from your first message to the last answer, copy, and paste it here. Lines like \"You said:\" tell your messages apart from the AI's.")}</p>
        </details>
        <label className="field">
          <span>{tr("Topic")}</span>
          <TopicSelect topics={topics} value={topic} onChange={setTopic} empty={tr("Let the AI pick from my topics")} />
        </label>
        <p className="muted small annotate-cost">
          {!actions.ai.ready
            ? actions.ai.problem
            : !topics.length
              ? tr("Make a subject first, so the chat has somewhere to go.")
              : !input.trim()
                ? " "
                : planError
                  ? planError
                  : reading || !plan
                    ? link && isChatGptShare(link)
                      ? tr("Opening the shared chat…")
                      : tr("Working out the cost…")
                    : `${
                        turns
                          ? tr("{you} messages from you and {ai} from {who}", { you: turns.filter((t) => t.role === "you").length, ai: turns.filter((t) => t.role === "ai").length, who: plan.chat.with })
                          : tr("{n} characters", { n: plan.chat.text.length.toLocaleString() })
                      }${plan.parts.length > 1 ? tr(", read in {n} parts", { n: plan.parts.length }) : ""}. ${
                        isTiny(plan.cost) ? tr("It costs {cost}", { cost: money(plan.cost) }) : tr("It could cost up to {cost} (usually much less)", { cost: money(plan.cost) })
                      }.`}
          {overLimit && tr(" That's more than the {v0} left in your spending limit; raise the limit in Settings to read it.", { v0: money(Math.max(0, plan!.remaining ?? 0)) })}
        </p>
        {error && <p className="ai-error">{error}</p>}
        <div className="dialog-buttons">
          <button onClick={onClose}>{tr("Cancel")}</button>
          <button className="primary" disabled={!plan || overLimit || !topics.length} onClick={run}>
            {tr("✦ Find my weak points")}</button>
        </div>
      </>
    );
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && !saved && onClose()}>
      <div className="modal import-chat-modal" role="dialog" aria-label={tr("Import a chat")}>
        <div className="modal-header">
          <h2>{saved ? tr("Chat imported") : tr("Import a chat from another AI")}</h2>
        </div>
        {body}
      </div>
    </div>
  );
}

function TopicSelect({ topics, value, onChange, empty }: { topics: string[]; value: string; onChange: (t: string) => void; empty?: string }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      {empty !== undefined && <option value="">{empty}</option>}
      {topics.map((t) => (
        <option key={t} value={t}>
          {t.split("/").join(" › ")}
        </option>
      ))}
    </select>
  );
}
