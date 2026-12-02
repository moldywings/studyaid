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
    blurb: "Claude models from Anthropic. Pay as you go with an API key.",
    keyUrl: "https://console.anthropic.com/settings/keys",
    steps: [
      "Sign in to the Claude Console and add a payment method or prepaid credits under Billing.",
      "Open API keys, create a key, and copy it.",
      "Paste it below.",
    ],
    backstop: "In the Console, set a monthly spend limit under Limits, or buy a small amount of prepaid credit.",
  },
  openai: {
    blurb: "GPT models from OpenAI. Pay as you go with an API key.",
    keyUrl: "https://platform.openai.com/api-keys",
    steps: [
      "Sign in to the OpenAI Platform and add credit under Billing.",
      "Create a secret key under API keys and copy it.",
      "Paste it below, then load the models.",
    ],
    backstop: "On the OpenAI Platform, set a monthly budget under Limits, or keep only a small prepaid balance.",
    pricing: "https://openai.com/api/pricing/",
  },
  gemini: {
    blurb: "Gemini models from Google. Get a key from Google AI Studio.",
    keyUrl: "https://aistudio.google.com/apikey",
    steps: ["Sign in to Google AI Studio.", "Create an API key and copy it.", "Paste it below, then load the models."],
    backstop: "In Google Cloud billing, set a budget alert on the project the key belongs to.",
    pricing: "https://ai.google.dev/gemini-api/docs/pricing",
  },
  openrouter: {
    blurb: "One key for models from many companies, paid from prepaid OpenRouter credits.",
    keyUrl: "https://openrouter.ai/keys",
    steps: ["Sign in to OpenRouter and buy a few dollars of credits.", "Create a key and copy it.", "Paste it below, then load the models."],
    backstop: "OpenRouter only spends credits you've bought, and you can set a credit limit on the key itself.",
  },
  ollama: {
    blurb: "Free models that run on your own computer. Private, and works offline.",
    keyUrl: "https://ollama.com/download",
    steps: [
      "Install Ollama and start it.",
      "Download a model, for example by running `ollama pull llama3.2` in a terminal.",
      "Load the models below and pick one.",
    ],
    backstop: "Local models cost nothing and don't count toward your cap.",
  },
};

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

function priceText(p: Price | null | undefined) {
  if (!p) return "price unknown";
  if (p.input === 0 && p.output === 0) return "free";
  return `$${p.input}/$${p.output} per M tokens`;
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

  if (!status || !draft) return <p className="muted">Loading…</p>;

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
      if (!list.length) d.toast("No models found.", true);
    });

  const saveKey = () =>
    run("key", async () => {
      if (!provider) return;
      const where = await ai.setKey(provider, key);
      setKey("");
      await load();
      onChange();
      d.toast(where === "system" ? "Key saved in your system's password storage." : "Key saved for this session only.");
      if (!models) await ai.listModels(provider, draft.baseUrl).then(setModels).catch(() => {});
    });

  const removeKey = () =>
    run("key", async () => {
      if (!provider) return;
      if (!(await d.confirm("Remove the key?", "AI features stop working until you add a key again.", { confirm: "Remove", danger: true })))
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
        setTestResult({ ok: true, text: `Connected. The model replied “${r.reply || "(empty)"}”.` });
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
        <option value="">Choose a model…</option>
        {!known && current && <option value={current}>{current}</option>}
        {list.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name}
            {m.vision ? " · reads images" : ""}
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
        AI features use your own account with an AI provider, so you pay them directly. Everything else in StudyAid
        works without AI.
      </p>

      <div className="provider-grid" role="radiogroup" aria-label="AI provider">
        {status.providers.map((p) => (
          <button
            key={p.id}
            role="radio"
            aria-checked={provider === p.id}
            className={`provider-card${provider === p.id ? " is-active" : ""}`}
            onClick={() => chooseProvider(p.id)}
          >
            <span className="provider-name">{p.label}</span>
            <span className="provider-blurb">{GUIDES[p.id].blurb}</span>
          </button>
        ))}
      </div>

      {provider && guide && info && (
        <>
          <ol className="ai-steps">
            {guide.steps.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ol>
          {guide.keyUrl && (
            <button className="link small" onClick={() => openExternal(guide.keyUrl!)}>
              {info.needsKey ? `Open ${info.label} to get a key ↗` : "Download Ollama ↗"}
            </button>
          )}

          {info.needsKey && (
            <div className="setting">
              <div>
                <div className="setting-name">API key</div>
                <div className="setting-desc">
                  {status.keyStorage === "system"
                    ? "Saved in your computer's password storage."
                    : status.keyStorage === "sessionOnly"
                      ? "Kept for this session only: your system has no password storage StudyAid can use. You'll need to paste it again next time."
                      : "Not added yet. It's stored in your computer's password storage, not in a file."}
                </div>
              </div>
              {status.keyStorage ? (
                <button disabled={!!busy} onClick={removeKey}>
                  Remove key
                </button>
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
                    placeholder="Paste your key"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => setKey(e.target.value)}
                    aria-label="API key"
                  />
                  <button className="primary" disabled={!key.trim() || !!busy}>
                    Save
                  </button>
                </form>
              )}
            </div>
          )}

          {provider === "ollama" && (
            <div className="setting">
              <div>
                <div className="setting-name">Ollama address</div>
                <div className="setting-desc">Leave empty if Ollama runs on this computer.</div>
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
              <div className="setting-name">Models</div>
              <div className="setting-desc">
                A cheaper model for cards, questions and explanations, and a stronger one for grading answers, reading uploaded exams and the assistant.
              </div>
            </div>
            <button disabled={!!busy || (info.needsKey && !status.keyStorage && provider !== "openrouter")} onClick={loadModels}>
              {busy === "models" ? "Loading…" : models ? "Reload models" : "Load models"}
            </button>
          </div>
          <div className="model-pickers">
            <label className="field">
              <span>For cards, questions and explanations</span>
              <select value={draft.fastModel} onChange={(e) => pickModel("fastModel", e.target.value)}>
                {modelOptions(draft.fastModel)}
              </select>
              {draft.fastModel && <span className="muted small">{priceText(status.fastPrice)}</span>}
            </label>
            <label className="field">
              <span>For grading, exams and the assistant</span>
              <select value={draft.smartModel} onChange={(e) => pickModel("smartModel", e.target.value)}>
                {modelOptions(draft.smartModel)}
              </select>
              {draft.smartModel && <span className="muted small">{priceText(status.smartPrice)}</span>}
            </label>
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
              <div className="setting-name">Test connection</div>
              {testResult && <div className={`setting-desc ${testResult.ok ? "ai-ok" : "ai-error"}`}>{testResult.text}</div>}
            </div>
            <button disabled={!!busy || !status.ready} onClick={test} title={status.problem ?? ""}>
              {busy === "test" ? "Testing…" : "Test"}
            </button>
          </div>
        </>
      )}

      {provider && <TutorSettings draft={draft} save={(next) => void save(next)} />}

      <h3>Spending</h3>
      {status.paused && (
        <div className="ai-paused">
          <span>AI is paused: {status.paused}</span>
          <button disabled={!!busy} onClick={resume}>
            Resume AI
          </button>
        </div>
      )}
      <SpendingBar status={status} />
      <div className="setting">
        <div>
          <div className="setting-name">Monthly cap</div>
          <div className="setting-desc">
            Before every request, StudyAid works out the most it could cost. If that could take you past the cap, it
            isn't sent. AI comes back next month, or as soon as you raise the cap.
          </div>
        </div>
        <DollarInput value={draft.monthlyCap} min={0} onCommit={(v) => save({ ...draft, monthlyCap: v ?? 0 })} />
      </div>
      <div className="setting">
        <div>
          <div className="setting-name">Daily limit (optional)</div>
          <div className="setting-desc">
            So one long session can't use up the month.
            {draft.dailyLimit ? ` ${money(status.spentToday)} used today.` : ""}
          </div>
        </div>
        <DollarInput value={draft.dailyLimit} min={0} optional onCommit={(v) => save({ ...draft, dailyLimit: v && v > 0 ? v : null })} />
      </div>
      {guide && <p className="muted small">Backstop: {guide.backstop}</p>}
      <p className="muted small">
        Spending is counted from the usage your provider reports for each request. Requests are also limited to a
        set size, to 12 a minute and to 2 automatic retries, and AI pauses itself if the same request keeps
        repeating.
      </p>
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
        <strong>What does {model} cost?</strong> StudyAid needs the price to keep you under your cap. Copy it from the
        provider's pricing page, in dollars per million tokens.{" "}
        {pricingUrl && (
          <button className="link small" onClick={() => openExternal(pricingUrl)}>
            Pricing page ↗
          </button>
        )}
      </p>
      <div className="price-fields">
        <label className="field">
          <span>Input</span>
          <input type="number" min={0} step="0.01" value={input} onChange={(e) => setInput(e.target.value)} placeholder="e.g. 0.25" />
        </label>
        <label className="field">
          <span>Output</span>
          <input type="number" min={0} step="0.01" value={output} onChange={(e) => setOutput(e.target.value)} placeholder="e.g. 2.00" />
        </label>
        <button className="primary" disabled={!valid} onClick={() => onSave({ input: i, output: o })}>
          Save price
        </button>
      </div>
    </div>
  );
}
