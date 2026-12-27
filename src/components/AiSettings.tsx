// Settings > AI: pick a provider, add a key, choose models, and set the
// spending cap. The key goes to the system's password storage, never into
// the settings file.

import { useCallback, useEffect, useState } from "react";
import { ai } from "../lib/api";
import { openExternal } from "../lib/external";
import type { AiSettings as AiSettingsT, AiStatus, ModelInfo, Price, ProviderKind } from "../lib/types";
import { SpendingBar, money } from "./Ai";
import { useDialogs } from "./Dialogs";
import TutorSettings from "./TutorSettings";

import { tr, N_ } from "../i18n";
interface Guide {
  blurb: string;
  keyUrl?: string;
  steps: string[];
  /** Where to set a limit on the provider's own site, as a backstop. */
  backstop: string;
  pricing?: string;
}

const GUIDES: Record<ProviderKind, Guide> = {
  anthropic: {
    blurb: N_("Claude models from Anthropic. Pay as you go with an API key."),
    keyUrl: "https://console.anthropic.com/settings/keys",
    steps: [
      N_("Sign in to the Claude Console and add a payment method or prepaid credits under Billing."),
      N_("Open API keys, create a key, and copy it."),
      N_("Paste it below."),
    ],
    backstop: N_("In the Console, set a monthly spend limit under Limits, or buy a small amount of prepaid credit."),
  },
  openai: {
    blurb: N_("GPT models from OpenAI. Pay as you go with an API key."),
    keyUrl: "https://platform.openai.com/api-keys",
    steps: [
      N_("Sign in to the OpenAI Platform and add credit under Billing."),
      N_("Create a secret key under API keys and copy it."),
      N_("Paste it below, then load the models."),
    ],
    backstop: N_("On the OpenAI Platform, set a monthly budget under Limits, or keep only a small prepaid balance."),
    pricing: "https://openai.com/api/pricing/",
  },
  gemini: {
    blurb: N_("Gemini models from Google. Get a key from Google AI Studio."),
    keyUrl: "https://aistudio.google.com/apikey",
    steps: [N_("Sign in to Google AI Studio."), N_("Create an API key and copy it."), N_("Paste it below, then load the models.")],
    backstop: N_("In Google Cloud billing, set a budget alert on the project the key belongs to."),
    pricing: "https://ai.google.dev/gemini-api/docs/pricing",
  },
  openrouter: {
    blurb: N_("One key for models from many companies, paid from prepaid OpenRouter credits."),
    keyUrl: "https://openrouter.ai/keys",
    steps: [N_("Sign in to OpenRouter and buy a few dollars of credits."), N_("Create a key and copy it."), N_("Paste it below, then load the models.")],
    backstop: N_("OpenRouter only spends credits you've bought, and you can set a credit limit on the key itself."),
  },
  ollama: {
    blurb: N_("Free models that run on your own computer. Private, and works offline."),
    keyUrl: "https://ollama.com/download",
    steps: [
      N_("Install Ollama and start it."),
      N_("Download a model, for example by running `ollama pull llama3.2` in a terminal."),
      N_("Load the models below and pick one."),
    ],
    backstop: N_("Local models cost nothing and don't count toward your cap."),
  },
};

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

function priceText(p: Price | null | undefined) {
  if (!p) return tr("price unknown");
  if (p.input === 0 && p.output === 0) return tr("free");
  return tr("${input}/${output} per M tokens", { input: p.input, output: p.output });
}

export default function AiSettings({ onChange }: { onChange: () => void }) {
  const d = useDialogs();
  const [status, setStatus] = useState<AiStatus | null>(null);
  const [draft, setDraft] = useState<AiSettingsT | null>(null);
  const [key, setKey] = useState("");
  const [models, setModels] = useState<ModelInfo[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    const s = await ai.status();
    setStatus(s);
    setDraft((cur) => cur ?? s.settings);
    return s;
  }, []);

  useEffect(() => {
    load().catch((e) => d.toast(message(e), true));
  }, [load, d]);

  if (!status || !draft) return <p className="muted">{tr("Loading…")}</p>;

  const provider = draft.provider;
  const info = status.providers.find((p) => p.id === provider) ?? null;
  const guide = provider ? GUIDES[provider] : null;

  const save = async (next: AiSettingsT) => {
    setDraft(next);
    try {
      await ai.saveSettings(next);
      await load();
      onChange();
    } catch (e) {
      d.toast(message(e), true);
    }
  };

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    try {
      await fn();
    } catch (e) {
      d.toast(message(e), true);
    } finally {
      setBusy(null);
    }
  };

  const chooseProvider = (id: ProviderKind) => {
    if (id === provider) return;
    const p = status.providers.find((x) => x.id === id)!;
    setModels(null);
    setKey("");
    setTestResult(null);
    void save({
      ...draft,
      provider: id,
      baseUrl: "",
      fastModel: p.suggestedFast ?? "",
      smartModel: p.suggestedSmart ?? "",
    });
  };

  const loadModels = () =>
    run("models", async () => {
      if (!provider) return;
      const list = await ai.listModels(provider, draft.baseUrl);
      setModels(list);
      if (!list.length) d.toast(tr("No models found."), true);
    });

  const saveKey = () =>
    run("key", async () => {
      if (!provider) return;
      const where = await ai.setKey(provider, key);
      setKey("");
      await load();
      onChange();
      d.toast(where === "system" ? tr("Key saved in your system's password storage.") : tr("Key saved for this session only."));
      if (!models) await ai.listModels(provider, draft.baseUrl).then(setModels).catch(() => {});
    });

  const removeKey = () =>
    run("key", async () => {
      if (!provider) return;
      if (!(await d.confirm(tr("Remove the key?"), tr("AI features stop working until you add a key again."), { confirm: tr("Remove"), danger: true })))
        return;
      await ai.clearKey(provider);
      await load();
      onChange();
    });

  const pickModel = (which: "fastModel" | "smartModel", id: string) => {
    const m = models?.find((x) => x.id === id);
    const prices = { ...draft.prices };
    // Remember prices the provider told us (OpenRouter), so the cap works.
    if (m?.price && provider === "openrouter") prices[id] = m.price;
    void save({ ...draft, [which]: id, prices });
  };

  const test = () =>
    run("test", async () => {
      setTestResult(null);
      try {
        const r = await ai.test();
        setTestResult({ ok: true, text: tr("Connected. The model replied “{v0}”.", { v0: r.reply || "(empty)" }) });
      } catch (e) {
        setTestResult({ ok: false, text: message(e) });
      } finally {
        await load();
        onChange();
      }
    });

  const resume = () =>
    run("resume", async () => {
      await ai.resume();
      await load();
      onChange();
    });

  const modelOptions = (current: string) => {
    const list = models ?? [];
    const known = list.some((m) => m.id === current);
    return (
      <>
        <option value="">{tr("Choose a model…")}</option>
        {!known && current && <option value={current}>{current}</option>}
        {list.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name}
            {m.vision ? tr(" · reads images") : ""}
            {m.price ? ` · ${priceText(m.price)}` : ""}
          </option>
        ))}
      </>
    );
  };

  const missingPrice = (model: string, price: Price | null) =>
    provider && !info?.free && model && !price ? model : null;
  const needPrice = [missingPrice(draft.fastModel, status.fastPrice), missingPrice(draft.smartModel, status.smartPrice)].filter(
    (m, i, a): m is string => !!m && a.indexOf(m) === i,
  );

  return (
    <div className="ai-settings">
      <p className="muted">
        {tr("AI features use your own account with an AI provider, so you pay them directly. Everything else in StudyAid works without AI.")}</p>

      <div className="provider-grid" role="radiogroup" aria-label={tr("AI provider")}>
        {status.providers.map((p) => (
          <button
            key={p.id}
            role="radio"
            aria-checked={provider === p.id}
            className={`provider-card${provider === p.id ? " is-active" : ""}`}
            onClick={() => chooseProvider(p.id)}
          >
            <span className="provider-name">{p.label}</span>
            <span className="provider-blurb">{tr(GUIDES[p.id].blurb)}</span>
          </button>
        ))}
      </div>

      {provider && guide && info && (
        <>
          <ol className="ai-steps">
            {guide.steps.map((s, i) => (
              <li key={i}>{tr(s)}</li>
            ))}
          </ol>
          {guide.keyUrl && (
            <button className="link small" onClick={() => openExternal(guide.keyUrl!)}>
              {info.needsKey ? tr("Open {label} to get a key ↗", { label: info.label }) : tr("Download Ollama ↗")}
            </button>
          )}

          {info.needsKey && (
            <div className="setting">
              <div>
                <div className="setting-name">{tr("API key")}</div>
                <div className="setting-desc">
                  {status.keyStorage === "system"
                    ? tr("Saved in your computer's password storage.")
                    : status.keyStorage === "sessionOnly"
                      ? tr("Kept for this session only: your system has no password storage StudyAid can use. You'll need to paste it again next time.")
                      : tr("Not added yet. It's stored in your computer's password storage, not in a file.")}
                </div>
              </div>
              {status.keyStorage ? (
                <button disabled={!!busy} onClick={removeKey}>
                  {tr("Remove key")}</button>
              ) : (
                <form
                  className="key-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void saveKey();
                  }}
                >
                  <input
                    type="password"
                    value={key}
                    placeholder={tr("Paste your key")}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => setKey(e.target.value)}
                    aria-label={tr("API key")}
                  />
                  <button className="primary" disabled={!key.trim() || !!busy}>
                    {tr("Save")}</button>
                </form>
              )}
            </div>
          )}

          {provider === "ollama" && (
            <div className="setting">
              <div>
                <div className="setting-name">{tr("Ollama address")}</div>
                <div className="setting-desc">{tr("Leave empty if Ollama runs on this computer.")}</div>
              </div>
              <input
                type="text"
                value={draft.baseUrl}
                placeholder={info.defaultBaseUrl}
                onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })}
                onBlur={() => void save(draft)}
              />
            </div>
          )}

          <div className="setting">
            <div>
              <div className="setting-name">{tr("Models")}</div>
              <div className="setting-desc">
                {tr("A cheaper model for cards, questions and explanations, and a stronger one for grading answers, reading uploaded exams and the assistant.")}</div>
            </div>
            <button disabled={!!busy || (info.needsKey && !status.keyStorage && provider !== "openrouter")} onClick={loadModels}>
              {busy === "models" ? tr("Loading…") : models ? tr("Reload models") : tr("Load models")}
            </button>
          </div>
          <div className="model-pickers">
            <label className="field">
              <span>{tr("For cards, questions and explanations")}</span>
              <select value={draft.fastModel} onChange={(e) => pickModel("fastModel", e.target.value)}>
                {modelOptions(draft.fastModel)}
              </select>
              {draft.fastModel && <span className="muted small">{priceText(status.fastPrice)}</span>}
            </label>
            <label className="field">
              <span>{tr("For grading, exams and the assistant")}</span>
              <select value={draft.smartModel} onChange={(e) => pickModel("smartModel", e.target.value)}>
                {modelOptions(draft.smartModel)}
              </select>
              {draft.smartModel && <span className="muted small">{priceText(status.smartPrice)}</span>}
            </label>
          </div>

          <div className="setting">
            <div>
              <div className="setting-name">{tr("Grade answers on")}</div>
              <div className="setting-desc">
                {tr("For quizzes, exams, worksheets and the tutor. \"Understanding\" ignores wording, typos and small slips but still marks down missing or vague ideas. \"Exact answers\" wants precise terms, units and results, as on a strict exam. You can also ask the tutor to be stricter or easier in a lesson.")}</div>
            </div>
            <select
              value={draft.grading ?? "understanding"}
              onChange={(e) => void save({ ...draft, grading: e.target.value as AiSettingsT["grading"] })}
              aria-label={tr("Grade answers on")}
            >
              <option value="understanding">{tr("Understanding")}</option>
              <option value="exact">{tr("Exact answers")}</option>
            </select>
          </div>

          {needPrice.map((m) => (
            <PriceEntry
              key={m}
              model={m}
              pricingUrl={guide.pricing}
              onSave={(p) => save({ ...draft, prices: { ...draft.prices, [m]: p } })}
            />
          ))}

          <div className="setting">
            <div>
              <div className="setting-name">{tr("Test connection")}</div>
              {testResult && <div className={`setting-desc ${testResult.ok ? "ai-ok" : "ai-error"}`}>{testResult.text}</div>}
            </div>
            <button disabled={!!busy || !status.ready} onClick={test} title={status.problem ?? ""}>
              {busy === "test" ? tr("Testing…") : tr("Test")}
            </button>
          </div>
        </>
      )}

      {provider && <TutorSettings draft={draft} save={(next) => void save(next)} />}

      <h3>{tr("Spending")}</h3>
      {status.paused && (
        <div className="ai-paused">
          <span>{tr("AI is paused: {paused}", { paused: status.paused })}</span>
          <button disabled={!!busy} onClick={resume}>
            {tr("Resume AI")}</button>
        </div>
      )}
      <SpendingBar status={status} />
      <div className="setting">
        <div>
          <div className="setting-name">{tr("Monthly cap")}</div>
          <div className="setting-desc">
            {tr("Before every request, StudyAid works out the most it could cost. If that could take you past the cap, it isn't sent. AI comes back next month, or as soon as you raise the cap.")}</div>
        </div>
        <DollarInput value={draft.monthlyCap} min={0} onCommit={(v) => save({ ...draft, monthlyCap: v ?? 0 })} />
      </div>
      <div className="setting">
        <div>
          <div className="setting-name">{tr("Daily limit (optional)")}</div>
          <div className="setting-desc">
            {tr("So one long session can't use up the month.")}{draft.dailyLimit ? tr(" {v0} used today.", { v0: money(status.spentToday) }) : ""}
          </div>
        </div>
        <DollarInput value={draft.dailyLimit} min={0} optional onCommit={(v) => save({ ...draft, dailyLimit: v && v > 0 ? v : null })} />
      </div>
      <label className="setting">
        <div>
          <div className="setting-name">{tr("Pause when a request repeats")}</div>
          <div className="setting-desc">
            {tr("Pause AI if the same request is sent several times in a row, in case something is stuck in a loop. Long assistant tasks can trip it, and the assistant's Stop button already ends a task, so it's off unless you want it.")}</div>
        </div>
        <input
          type="checkbox"
          checked={!!draft.pauseOnRepeat}
          onChange={(e) => void save({ ...draft, pauseOnRepeat: e.target.checked })}
          aria-label={tr("Pause when a request repeats")}
        />
      </label>
      {guide && <p className="muted small">{tr("Backstop: {backstop}", { backstop: tr(guide.backstop) })}</p>}
      <p className="muted small">
        {tr("Spending is counted from the usage your provider reports for each request. Requests are also limited to a set size, to 12 a minute and to 2 automatic retries.")}</p>
    </div>
  );
}

function DollarInput({
  value,
  min,
  optional = false,
  onCommit,
}: {
  value: number | null;
  min: number;
  optional?: boolean;
  onCommit: (v: number | null) => void;
}) {
  const [text, setText] = useState(value === null ? "" : String(value));
  useEffect(() => setText(value === null ? "" : String(value)), [value]);
  const commit = () => {
    const t = text.trim();
    if (!t && optional) return onCommit(null);
    const n = Number(t);
    if (!Number.isFinite(n) || n < min) {
      setText(value === null ? "" : String(value));
      return;
    }
    onCommit(Math.round(n * 100) / 100);
  };
  return (
    <span className="dollar-input">
      $
      <input
        type="number"
        min={min}
        step="0.5"
        value={text}
        placeholder={optional ? "none" : ""}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
      />
    </span>
  );
}

function PriceEntry({ model, pricingUrl, onSave }: { model: string; pricingUrl?: string; onSave: (p: Price) => void }) {
  const [input, setInput] = useState("");
  const [output, setOutput] = useState("");
  const i = Number(input);
  const o = Number(output);
  const valid = input.trim() !== "" && output.trim() !== "" && i >= 0 && o >= 0 && Number.isFinite(i) && Number.isFinite(o);
  return (
    <div className="price-entry">
      <p className="small">
        <strong>{tr("What does {model} cost?", { model })}</strong> {" "}{tr("StudyAid needs the price to keep you under your cap. Copy it from the provider's pricing page, in dollars per million tokens.")}{" "}
        {pricingUrl && (
          <button className="link small" onClick={() => openExternal(pricingUrl)}>
            {tr("Pricing page ↗")}</button>
        )}
      </p>
      <div className="price-fields">
        <label className="field">
          <span>{tr("Input")}</span>
          <input type="number" min={0} step="0.01" value={input} onChange={(e) => setInput(e.target.value)} placeholder={tr("e.g. 0.25")} />
        </label>
        <label className="field">
          <span>{tr("Output")}</span>
          <input type="number" min={0} step="0.01" value={output} onChange={(e) => setOutput(e.target.value)} placeholder={tr("e.g. 2.00")} />
        </label>
        <button className="primary" disabled={!valid} onClick={() => onSave({ input: i, output: o })}>
          {tr("Save price")}</button>
      </div>
    </div>
  );
}
