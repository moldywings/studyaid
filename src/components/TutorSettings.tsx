// Settings > AI > Tutor: which model teaches, caching, effort, quiz style,
// when long lessons are condensed, and the tutor's own instructions.

import { useEffect, useState } from "react";
import { serviceKeys, tutor } from "../lib/api";
import { DEFAULT_TUTOR, type AiSettings, type ServiceKey, type TutorPrompt, type TutorSettings as T } from "../lib/types";
import { useDialogs } from "./Dialogs";

import { tr } from "../i18n";
function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

export default function TutorSettings({ draft, save }: { draft: AiSettings; save: (next: AiSettings) => void }) {
  const t: T = { ...DEFAULT_TUTOR, ...(draft.tutor ?? {}) };
  const set = (patch: Partial<T>) => save({ ...draft, tutor: { ...t, ...patch } });
  const which = (v: string, fallback: "smart" | "fast") => (v === "fast" || v === "smart" ? v : v ? "other" : fallback);
  const modelChoice = (value: string, fallback: "smart" | "fast", onPick: (v: string) => void) => (
    <select value={which(value, fallback)} onChange={(e) => onPick(e.target.value)}>
      <option value="smart">{tr("Smart model")}{draft.smartModel ? ` (${draft.smartModel})` : ""}</option>
      <option value="fast">{tr("Fast model")}{draft.fastModel ? ` (${draft.fastModel})` : ""}</option>
      {which(value, fallback) === "other" && <option value="other">{value}</option>}
    </select>
  );

  return (
    <div className="tutor-settings">
      <h3>{tr("Tutor")}</h3>
      <div className="setting">
        <div>
          <div className="setting-name">{tr("Model for lessons")}</div>
          <div className="setting-desc">{tr("Finds out what you know, plans and teaches. The smart model teaches best.")}</div>
        </div>
        {modelChoice(t.model, "smart", (v) => v !== "other" && set({ model: v }))}
      </div>
      <div className="setting">
        <div>
          <div className="setting-name">{tr("Model for side questions")}</div>
          <div className="setting-desc">{tr("Answers quick questions about a selection, and condenses long lessons.")}</div>
        </div>
        {modelChoice(t.sideModel, "fast", (v) => v !== "other" && set({ sideModel: v }))}
      </div>
      <div className="setting">
        <div>
          <div className="setting-name">{tr("Questions")}</div>
          <div className="setting-desc">{tr("The kind of questions the tutor prefers.")}</div>
        </div>
        <select value={t.quizStyle} onChange={(e) => set({ quizStyle: e.target.value as T["quizStyle"] })}>
          <option value="mixed">{tr("A mix")}</option>
          <option value="multiple_choice">{tr("Mostly multiple choice")}</option>
          <option value="free_recall">{tr("Mostly in my own words")}</option>
        </select>
      </div>
      <div className="setting">
        <div>
          <div className="setting-name">{tr("Thinking effort")}</div>
          <div className="setting-desc">{tr("More effort gives better plans and explanations, but each turn is slower and costs more.")}</div>
        </div>
        <select value={t.effort} onChange={(e) => set({ effort: e.target.value as T["effort"] })}>
          <option value="low">{tr("Low")}</option>
          <option value="medium">{tr("Medium")}</option>
          <option value="high">{tr("High")}</option>
        </select>
      </div>
      <div className="setting">
        <div>
          <div className="setting-name">{tr("Caching")}</div>
          <div className="setting-desc">
            {tr("Providers can keep the start of a lesson so it isn't paid for in full every turn. Keeping it for an hour costs a little more up front and pays off when you take long pauses.")}</div>
        </div>
        <select value={t.cache} onChange={(e) => set({ cache: e.target.value as T["cache"] })}>
          <option value="short">{tr("A few minutes")}</option>
          <option value="long">{tr("An hour")}</option>
          <option value="none">{tr("Off")}</option>
        </select>
      </div>
      <div className="setting">
        <div>
          <div className="setting-name">{tr("Condense long lessons after")}</div>
          <div className="setting-desc">
            {tr("When a lesson gets this long (in tokens), the earlier part is summarised so each turn stays cheap. The last part is kept word for word.")}</div>
        </div>
        <NumberField value={t.condenseAfter} min={8000} step={10000} onCommit={(v) => set({ condenseAfter: v })} />
      </div>
      <div className="setting">
        <div>
          <div className="setting-name">{tr("Longest turn")}</div>
          <div className="setting-desc">{tr("The most the tutor can write at once, in tokens.")}</div>
        </div>
        <NumberField value={t.maxTokens} min={1024} step={1024} onCommit={(v) => set({ maxTokens: v })} />
      </div>
      <Toggle
        name={tr("Add what's taught to the graph")}
        desc={tr("After a lesson (and during long ones), your fast model writes down the ideas taught and how they connect, and they show as the Ideas layer in your graph.")}
        on={t.extractIdeas}
        set={(v) => set({ extractIdeas: v })}
      />
      <Toggle
        name={tr("Molecules")}
        desc={tr("Let the tutor draw molecules from SMILES, for chemistry.")}
        on={t.chemistry}
        set={(v) => set({ chemistry: v })}
      />
      <Toggle name={tr("Music")} desc={tr("Let the tutor write music in ABC notation, with a play button.")} on={t.music} set={(v) => set({ music: v })} />
      <Toggle
        name={tr("TikZ drawings")}
        desc={tr("Let the tutor draw with TikZ, CircuiTikZ and PGFPlots. Needs LaTeX on this computer (TeX Live or MiKTeX).")}
        on={t.tikz}
        set={(v) => set({ tikz: v })}
      />
      <Toggle
        name={tr("Web research")}
        desc={tr("Let the tutor search the web and read pages when your library doesn't cover something. It says when it does and cites the page. Searches go to the service you pick, with your own key, and are billed by it (most have a free allowance); they don't count toward your AI limit.")}
        on={t.research}
        set={(v) => set({ research: v })}
      />
      {t.research && (
        <div className="setting setting-sub">
          <div>
            <div className="setting-name">{tr("Search with")}</div>
            <div className="setting-desc">{tr("Reading a page needs no key; searching does.")}</div>
          </div>
          <div className="service-pick">
            <select value={t.search} onChange={(e) => set({ search: e.target.value as T["search"] })} aria-label={tr("Search service")}>
              <option value="tavily">{tr("Tavily")}</option>
              <option value="brave">{tr("Brave Search")}</option>
              <option value="exa">{tr("Exa")}</option>
            </select>
            <ServiceKeyField name={t.search} />
          </div>
        </div>
      )}
      <div className="setting">
        <div>
          <div className="setting-name">{tr("Dictation")}</div>
          <div className="setting-desc">
            {tr("What turns speech into text when you press 🎙 or")}{" "}<kbd>{tr("Ctrl")}</kbd>+<kbd>{tr("D")}</kbd>{tr(". Your AI provider works with OpenAI and Gemini; otherwise your system's speech recognition is used where there is one. Deepgram is fast and accurate and billed by Deepgram on your own key. (Offline dictation isn't built in yet; your system's own dictation, Win+H or Fn twice on a Mac, works in any box.)")}</div>
        </div>
        <div className="service-pick">
          <select value={t.dictation} onChange={(e) => set({ dictation: e.target.value as T["dictation"] })} aria-label={tr("Dictation")}>
            <option value="">{tr("AI provider or system")}</option>
            <option value="deepgram">{tr("Deepgram")}</option>
          </select>
          {t.dictation === "deepgram" && <ServiceKeyField name="deepgram" />}
        </div>
      </div>
      <TutorPrompts />
    </div>
  );
}

/** A key for a search or dictation service, kept in the system's password
 *  storage. Shows whether one is saved, never the key itself. */
function ServiceKeyField({ name }: { name: ServiceKey["name"] }) {
  const d = useDialogs();
  const [keys, setKeys] = useState<ServiceKey[] | null>(null);
  const [value, setValue] = useState("");
  const load = () => serviceKeys.list().then(setKeys, () => setKeys([]));
  useEffect(() => {
    void load();
  }, []);
  const k = keys?.find((x) => x.name === name);
  if (!keys) return null;
  return k?.storage ? (
    <span className="service-key small">
      {tr("{label} key saved", { label: k.label })}{k.storage === "sessionOnly" ? tr(" for this session") : ""}.{" "}
      <button
        className="link small"
        onClick={() =>
          serviceKeys.remove(name).then(load, (e) => d.toast(message(e), true))
        }
      >
        {tr("Remove")}</button>
    </span>
  ) : (
    <form
      className="service-key"
      onSubmit={(e) => {
        e.preventDefault();
        serviceKeys.set(name, value).then(
          () => {
            setValue("");
            void load();
          },
          (err) => d.toast(message(err), true),
        );
      }}
    >
      <input type="password" placeholder={`${k?.label ?? name} key`} aria-label={`${k?.label ?? name} key`} value={value} onChange={(e) => setValue(e.target.value)} />
      <button className="small" disabled={!value.trim()}>
        {tr("Save")}</button>
    </form>
  );
}

function Toggle({ name, desc, on, set }: { name: string; desc: string; on: boolean; set: (v: boolean) => void }) {
  return (
    <label className="setting">
      <div>
        <div className="setting-name">{name}</div>
        <div className="setting-desc">{desc}</div>
      </div>
      <input type="checkbox" checked={on} onChange={(e) => set(e.target.checked)} aria-label={name} />
    </label>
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
      <div className="setting-name">{tr("The tutor's instructions")}</div>
      <p className="setting-desc">
        {tr("What the tutor is told to do. You can change them for this library; Reset brings back StudyAid's own. Changes apply to the next lesson.")}</p>
      <ul>
        {prompts.map((p) => (
          <li key={p.name}>
            <div className="tutor-prompt-head">
              <span>
                {p.label}
                {p.changed && <span className="badge">{tr("Changed")}</span>}
              </span>
              {editing !== p.name && (
                <button
                  className="small"
                  onClick={() => {
                    setEditing(p.name);
                    setText(p.text);
                  }}
                >
                  {tr("Edit")}</button>
              )}
              {p.changed && editing !== p.name && (
                <button className="small" onClick={() => void save(p.name, "")}>
                  {tr("Reset")}</button>
              )}
            </div>
            {editing === p.name && (
              <>
                <textarea className="tutor-prompt-text" rows={14} value={text} aria-label={`${p.label} instructions`} onChange={(e) => setText(e.target.value)} />
                <div className="dialog-buttons">
                  <button onClick={() => setEditing(null)}>{tr("Cancel")}</button>
                  <button onClick={() => setText(p.defaultText)}>{tr("Use StudyAid's version")}</button>
                  <button className="primary" onClick={() => void save(p.name, text)}>
                    {tr("Save")}</button>
                </div>
              </>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
