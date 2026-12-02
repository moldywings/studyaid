// Settings > AI > Tutor: which model teaches, caching, effort, quiz style,
// when long lessons are condensed, and the tutor's own instructions.

import { useEffect, useState } from "react";
import { tutor } from "../lib/api";
import { DEFAULT_TUTOR, type AiSettings, type TutorPrompt, type TutorSettings as T } from "../lib/types";
import { useDialogs } from "./Dialogs";

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

export default function TutorSettings({ draft, save }: { draft: AiSettings; save: (next: AiSettings) => void }) {
  const t: T = { ...DEFAULT_TUTOR, ...(draft.tutor ?? {}) };
  const set = (patch: Partial<T>) => save({ ...draft, tutor: { ...t, ...patch } });
  const which = (v: string, fallback: "smart" | "fast") => (v === "fast" || v === "smart" ? v : v ? "other" : fallback);
  const modelChoice = (value: string, fallback: "smart" | "fast", onPick: (v: string) => void) => (
    <select value={which(value, fallback)} onChange={(e) => onPick(e.target.value)}>
      <option value="smart">Smart model{draft.smartModel ? ` (${draft.smartModel})` : ""}</option>
      <option value="fast">Fast model{draft.fastModel ? ` (${draft.fastModel})` : ""}</option>
      {which(value, fallback) === "other" && <option value="other">{value}</option>}
    </select>
  );

  return (
    <div className="tutor-settings">
      <h3>Tutor</h3>
      <div className="setting">
        <div>
          <div className="setting-name">Model for lessons</div>
          <div className="setting-desc">Finds out what you know, plans and teaches. The smart model teaches best.</div>
        </div>
        {modelChoice(t.model, "smart", (v) => v !== "other" && set({ model: v }))}
      </div>
      <div className="setting">
        <div>
          <div className="setting-name">Model for side questions</div>
          <div className="setting-desc">Answers quick questions about a selection, and condenses long lessons.</div>
        </div>
        {modelChoice(t.sideModel, "fast", (v) => v !== "other" && set({ sideModel: v }))}
      </div>
      <div className="setting">
        <div>
          <div className="setting-name">Questions</div>
          <div className="setting-desc">The kind of questions the tutor prefers.</div>
        </div>
        <select value={t.quizStyle} onChange={(e) => set({ quizStyle: e.target.value as T["quizStyle"] })}>
          <option value="mixed">A mix</option>
          <option value="multiple_choice">Mostly multiple choice</option>
          <option value="free_recall">Mostly in my own words</option>
        </select>
      </div>
      <div className="setting">
        <div>
          <div className="setting-name">Thinking effort</div>
          <div className="setting-desc">More effort gives better plans and explanations, but each turn is slower and costs more.</div>
        </div>
        <select value={t.effort} onChange={(e) => set({ effort: e.target.value as T["effort"] })}>
          <option value="low">Low</option>
          <option value="medium">Medium</option>
          <option value="high">High</option>
        </select>
      </div>
      <div className="setting">
        <div>
          <div className="setting-name">Caching</div>
          <div className="setting-desc">
            Providers can keep the start of a lesson so it isn't paid for in full every turn. Keeping it for an hour costs
            a little more up front and pays off when you take long pauses.
          </div>
        </div>
        <select value={t.cache} onChange={(e) => set({ cache: e.target.value as T["cache"] })}>
          <option value="short">A few minutes</option>
          <option value="long">An hour</option>
          <option value="none">Off</option>
        </select>
      </div>
      <div className="setting">
        <div>
          <div className="setting-name">Condense long lessons after</div>
          <div className="setting-desc">
            When a lesson gets this long (in tokens), the earlier part is summarised so each turn stays cheap. The last
            part is kept word for word.
          </div>
        </div>
        <NumberField value={t.condenseAfter} min={8000} step={10000} onCommit={(v) => set({ condenseAfter: v })} />
      </div>
      <div className="setting">
        <div>
          <div className="setting-name">Longest turn</div>
          <div className="setting-desc">The most the tutor can write at once, in tokens.</div>
        </div>
        <NumberField value={t.maxTokens} min={1024} step={1024} onCommit={(v) => set({ maxTokens: v })} />
      </div>
      <TutorPrompts />
    </div>
  );
}

function NumberField({ value, min, step, onCommit }: { value: number; min: number; step: number; onCommit: (v: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Math.round(Number(text));
    if (!Number.isFinite(n) || n < min) return setText(String(value));
    if (n !== value) onCommit(n);
  };
  return (
    <input
      className="number-field"
      type="number"
      min={min}
      step={step}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && commit()}
    />
  );
}

/** The tutor's instructions, which can be changed for this library. */
function TutorPrompts() {
  const d = useDialogs();
  const [prompts, setPrompts] = useState<TutorPrompt[] | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [text, setText] = useState("");

  const load = () =>
    tutor
      .prompts()
      .then(setPrompts)
      .catch(() => setPrompts([]));
  useEffect(() => {
    void load();
  }, []);

  if (!prompts?.length) return null;
  const save = async (name: string, value: string) => {
    try {
      await tutor.savePrompt(name, value);
      await load();
      setEditing(null);
    } catch (e) {
      d.toast(message(e), true);
    }
  };

  return (
    <div className="tutor-prompts">
      <div className="setting-name">The tutor's instructions</div>
      <p className="setting-desc">
        What the tutor is told to do. You can change them for this library; Reset brings back StudyAid's own. Changes apply
        to the next lesson.
      </p>
      <ul>
        {prompts.map((p) => (
          <li key={p.name}>
            <div className="tutor-prompt-head">
              <span>
                {p.label}
                {p.changed && <span className="badge">Changed</span>}
              </span>
              {editing !== p.name && (
                <button
                  className="small"
                  onClick={() => {
                    setEditing(p.name);
                    setText(p.text);
                  }}
                >
                  Edit
                </button>
              )}
              {p.changed && editing !== p.name && (
                <button className="small" onClick={() => void save(p.name, "")}>
                  Reset
                </button>
              )}
            </div>
            {editing === p.name && (
              <>
                <textarea className="tutor-prompt-text" rows={14} value={text} aria-label={`${p.label} instructions`} onChange={(e) => setText(e.target.value)} />
                <div className="dialog-buttons">
                  <button onClick={() => setEditing(null)}>Cancel</button>
                  <button onClick={() => setText(p.defaultText)}>Use StudyAid's version</button>
                  <button className="primary" onClick={() => void save(p.name, text)}>
                    Save
                  </button>
                </div>
              </>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
