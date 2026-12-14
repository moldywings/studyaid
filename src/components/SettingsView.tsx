import { useEffect, useState } from "react";
import { inTauri } from "../lib/api";
import type { Settings, VaultInfo } from "../lib/types";
import { appVersion, checkForUpdate } from "../lib/updates";
import AiSettings from "./AiSettings";
import BackupSettings from "./BackupSettings";
import SyncSettings from "./SyncSettings";

import { LANGUAGES, tr } from "../i18n";
const ACCENTS = ["#8b6cef", "#3b82f6", "#10b981", "#f59e0b", "#ef4444", "#ec4899"];

export default function SettingsView({
  settings,
  onChange,
  vault,
  onAiChange,
  onRestored,
  onTour,
}: {
  settings: Settings;
  onChange: (s: Settings) => void;
  vault: VaultInfo;
  onAiChange: () => void;
  /** After a backup was restored: everything open may be out of date. */
  onRestored: () => void;
  /** Starts the welcome tour, adding the sample subject first when asked. */
  onTour: (addSample: boolean) => void;
}) {
  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => onChange({ ...settings, [key]: value });

  return (
    <div className="settings-view">
      <h1>{tr("Settings")}</h1>

      <section id="settings-language">
        <h2>{tr("Language")}</h2>
        <div className="setting">
          <div>
            <div className="setting-name">{tr("App language")}</div>
            <div className="setting-desc">{tr("The language StudyAid's menus, buttons and messages are shown in.")}</div>
          </div>
          <select value={settings.language ?? "en"} onChange={(e) => set("language", e.target.value)} aria-label={tr("App language")}>
            {LANGUAGES.map((l) => (
              <option key={l.code} value={l.code}>
                {l.name === l.english ? l.name : `${l.name} (${l.english})`}
              </option>
            ))}
          </select>
        </div>
        <div className="setting">
          <div>
            <div className="setting-name">{tr("AI answers in this language")}</div>
            <div className="setting-desc">
              {tr("The assistant, the tutor, and the cards, questions and exams the AI writes use the app's language. Turn this off to let the AI follow the language of your notes instead.")}
            </div>
          </div>
          <input
            type="checkbox"
            checked={settings.aiFollowsLanguage ?? true}
            onChange={(e) => set("aiFollowsLanguage", e.target.checked)}
            aria-label={tr("AI answers in this language")}
          />
        </div>
      </section>

      <section>
        <h2>{tr("Appearance")}</h2>
        <div className="setting">
          <div>
            <div className="setting-name">{tr("Theme")}</div>
            <div className="setting-desc">{tr("Dark, light, or match your computer.")}</div>
          </div>
          <select value={settings.theme} onChange={(e) => set("theme", e.target.value as Settings["theme"])}>
            <option value="dark">{tr("Dark")}</option>
            <option value="light">{tr("Light")}</option>
            <option value="system">{tr("Follow system")}</option>
          </select>
        </div>
        <div className="setting">
          <div>
            <div className="setting-name">{tr("Accent color")}</div>
          </div>
          <div className="swatches">
            {ACCENTS.map((c) => (
              <button
                key={c}
                className={`swatch${settings.accent === c ? " is-active" : ""}`}
                style={{ background: c }}
                aria-label={tr("Accent {c}", { c })}
                onClick={() => set("accent", c)}
              />
            ))}
            <input type="color" value={settings.accent} onChange={(e) => set("accent", e.target.value)} aria-label={tr("Custom accent color")} />
          </div>
        </div>
        <div className="setting">
          <div>
            <div className="setting-name">{tr("Text size")}</div>
            <div className="setting-desc">{tr("{fontSize}px", { fontSize: settings.fontSize })}</div>
          </div>
          <input type="range" min={12} max={24} value={settings.fontSize} onChange={(e) => set("fontSize", Number(e.target.value))} />
        </div>
        <div className="setting">
          <div>
            <div className="setting-name">{tr("Line spacing")}</div>
            <div className="setting-desc">{settings.lineHeight.toFixed(1)}</div>
          </div>
          <input
            type="range"
            min={1.2}
            max={2.2}
            step={0.1}
            value={settings.lineHeight}
            onChange={(e) => set("lineHeight", Number(e.target.value))}
          />
        </div>
      </section>

      <section>
        <h2>{tr("Studying")}</h2>
        <div className="setting">
          <div>
            <div className="setting-name">{tr("New cards per session")}</div>
            <div className="setting-desc">{tr("How many never-studied cards a study session adds on top of the ones that are due.")}</div>
          </div>
          <input
            type="number"
            min={0}
            max={500}
            value={settings.newCardsPerSession}
            onChange={(e) => set("newCardsPerSession", Math.max(0, Math.min(500, Number(e.target.value) || 0)))}
          />
        </div>
        <div className="setting">
          <div>
            <div className="setting-name">{tr("Questions per exam")}</div>
            <div className="setting-desc">{tr("How many questions a new exam starts with. You can change it each time.")}</div>
          </div>
          <input
            type="number"
            min={1}
            max={200}
            value={settings.examQuestions ?? 20}
            onChange={(e) => set("examQuestions", Math.max(1, Math.min(200, Number(e.target.value) || 1)))}
          />
        </div>
      </section>

      <section id="settings-ai">
        <h2>{tr("AI")}</h2>
        <AiSettings onChange={onAiChange} />
      </section>

      <section>
        <h2>{tr("Vault")}</h2>
        <div className="setting">
          <div>
            <div className="setting-name">{vault.name}</div>
            <div className="setting-desc mono">{vault.path}</div>
          </div>
        </div>
        <p className="muted small">
          {tr("Everything is stored as plain files in this folder. You can open the same folder in Obsidian. StudyAid's own data (the trash, the review log and earlier versions of notes) is in the hidden")}{" "}<code>{tr(".studyaid")}</code> {" "}{tr("folder.")}</p>
      </section>

      <section>
        <h2>{tr("Keyboard shortcuts")}</h2>
        <table className="shortcuts">
          <tbody>
            <tr><td>{tr("Search")}</td><td><kbd>{tr("Ctrl")}</kbd>+<kbd>{tr("K")}</kbd></td></tr>
            <tr><td>{tr("Switch reading and editing")}</td><td><kbd>{tr("Ctrl")}</kbd>+<kbd>{tr("E")}</kbd></td></tr>
            <tr><td>{tr("Close tab")}</td><td><kbd>{tr("Ctrl")}</kbd>+<kbd>{tr("W")}</kbd></td></tr>
            <tr><td>{tr("Show or hide the sidebar")}</td><td><kbd>{tr("Ctrl")}</kbd>+<kbd>\</kbd></td></tr>
            <tr><td>{tr("Settings")}</td><td><kbd>{tr("Ctrl")}</kbd>+<kbd>,</kbd></td></tr>
            <tr><td>{tr("Open in a new tab")}</td><td><kbd>{tr("Ctrl")}</kbd>{tr("+click")}</td></tr>
            <tr><td>{tr("Studying: show answer")}</td><td><kbd>{tr("Space")}</kbd></td></tr>
            <tr><td>{tr("Studying: Again, Hard, Good, Easy")}</td><td><kbd>1</kbd> <kbd>2</kbd> <kbd>3</kbd> <kbd>4</kbd></td></tr>
          </tbody>
        </table>
      </section>

      <section>
        <h2>{tr("Getting started")}</h2>
        <div className="setting">
          <div>
            <div className="setting-name">{tr("Welcome tour")}</div>
            <div className="setting-desc">{tr("A one-minute look at where everything is. Add the sample subject for something to try it all on.")}</div>
          </div>
          <div className="backup-actions">
            <button onClick={() => onTour(true)}>{tr("Add sample and tour")}</button>
            <button onClick={() => onTour(false)}>{tr("Take the tour")}</button>
          </div>
        </div>
      </section>

      <SyncSettings settings={settings} set={set} />

      <BackupSettings settings={settings} set={set} onRestored={onRestored} />

      <section>
        <h2>{tr("Updates")}</h2>
        <div className="setting">
          <div>
            <div className="setting-name">{tr("Check for updates when StudyAid starts")}</div>
            <div className="setting-desc">{tr("When a new version is out, you're asked before anything is installed.")}</div>
          </div>
          <input
            type="checkbox"
            checked={settings.checkForUpdates}
            onChange={(e) => set("checkForUpdates", e.target.checked)}
            aria-label={tr("Check for updates when StudyAid starts")}
          />
        </div>
        <UpdateCheck />
      </section>

    </div>
  );
}

function UpdateCheck() {
  const [version, setVersion] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    appVersion().then(setVersion).catch(() => {});
  }, []);

  const check = async () => {
    setBusy(true);
    setStatus(null);
    try {
      const u = await checkForUpdate();
      setStatus(u ? tr("Version {version} is available. Use the banner at the bottom to install it.", { version: u.version }) : tr("You have the latest version."));
    } catch (e) {
      setStatus(tr("Couldn't check for updates: {v0}", { v0: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="setting">
      <div>
        <div className="setting-name">{tr("StudyAid {version}", { version })}</div>
        {status && <div className="setting-desc">{status}</div>}
      </div>
      <button disabled={busy || !inTauri} onClick={check}>
        {busy ? tr("Checking…") : tr("Check now")}
      </button>
    </div>
  );
}
