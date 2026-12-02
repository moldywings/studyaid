import { useEffect, useState } from "react";
import { inTauri } from "../lib/api";
import type { Settings, VaultInfo } from "../lib/types";
import { appVersion, checkForUpdate } from "../lib/updates";
import AiSettings from "./AiSettings";
import BackupSettings from "./BackupSettings";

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
      <h1>Settings</h1>

      <section>
        <h2>Appearance</h2>
        <div className="setting">
          <div>
            <div className="setting-name">Theme</div>
            <div className="setting-desc">Dark, light, or match your computer.</div>
          </div>
          <select value={settings.theme} onChange={(e) => set("theme", e.target.value as Settings["theme"])}>
            <option value="dark">Dark</option>
            <option value="light">Light</option>
            <option value="system">Follow system</option>
          </select>
        </div>
        <div className="setting">
          <div>
            <div className="setting-name">Accent color</div>
          </div>
          <div className="swatches">
            {ACCENTS.map((c) => (
              <button
                key={c}
                className={`swatch${settings.accent === c ? " is-active" : ""}`}
                style={{ background: c }}
                aria-label={`Accent ${c}`}
                onClick={() => set("accent", c)}
              />
            ))}
            <input type="color" value={settings.accent} onChange={(e) => set("accent", e.target.value)} aria-label="Custom accent color" />
          </div>
        </div>
        <div className="setting">
          <div>
            <div className="setting-name">Text size</div>
            <div className="setting-desc">{settings.fontSize}px</div>
          </div>
          <input type="range" min={12} max={24} value={settings.fontSize} onChange={(e) => set("fontSize", Number(e.target.value))} />
        </div>
        <div className="setting">
          <div>
            <div className="setting-name">Line spacing</div>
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
        <h2>Studying</h2>
        <div className="setting">
          <div>
            <div className="setting-name">New cards per session</div>
            <div className="setting-desc">How many never-studied cards a study session adds on top of the ones that are due.</div>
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
            <div className="setting-name">Questions per exam</div>
            <div className="setting-desc">How many questions a new exam starts with. You can change it each time.</div>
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
        <h2>AI</h2>
        <AiSettings onChange={onAiChange} />
      </section>

      <section>
        <h2>Vault</h2>
        <div className="setting">
          <div>
            <div className="setting-name">{vault.name}</div>
            <div className="setting-desc mono">{vault.path}</div>
          </div>
        </div>
        <p className="muted small">
          Everything is stored as plain files in this folder. You can open the same folder in Obsidian. StudyAid's own
          data (the trash, the review log and earlier versions of notes) is in the hidden <code>.studyaid</code> folder.
        </p>
      </section>

      <section>
        <h2>Keyboard shortcuts</h2>
        <table className="shortcuts">
          <tbody>
            <tr><td>Search</td><td><kbd>Ctrl</kbd>+<kbd>K</kbd></td></tr>
            <tr><td>Switch reading and editing</td><td><kbd>Ctrl</kbd>+<kbd>E</kbd></td></tr>
            <tr><td>Close tab</td><td><kbd>Ctrl</kbd>+<kbd>W</kbd></td></tr>
            <tr><td>Show or hide the sidebar</td><td><kbd>Ctrl</kbd>+<kbd>\</kbd></td></tr>
            <tr><td>Settings</td><td><kbd>Ctrl</kbd>+<kbd>,</kbd></td></tr>
            <tr><td>Open in a new tab</td><td><kbd>Ctrl</kbd>+click</td></tr>
            <tr><td>Studying: show answer</td><td><kbd>Space</kbd></td></tr>
            <tr><td>Studying: Again, Hard, Good, Easy</td><td><kbd>1</kbd> <kbd>2</kbd> <kbd>3</kbd> <kbd>4</kbd></td></tr>
          </tbody>
        </table>
      </section>

      <section>
        <h2>Getting started</h2>
        <div className="setting">
          <div>
            <div className="setting-name">Welcome tour</div>
            <div className="setting-desc">A one-minute look at where everything is. Add the sample subject for something to try it all on.</div>
          </div>
          <div className="backup-actions">
            <button onClick={() => onTour(true)}>Add sample and tour</button>
            <button onClick={() => onTour(false)}>Take the tour</button>
          </div>
        </div>
      </section>

      <BackupSettings settings={settings} set={set} onRestored={onRestored} />

      <section>
        <h2>Updates</h2>
        <div className="setting">
          <div>
            <div className="setting-name">Check for updates when StudyAid starts</div>
            <div className="setting-desc">When a new version is out, you're asked before anything is installed.</div>
          </div>
          <input
            type="checkbox"
            checked={settings.checkForUpdates}
            onChange={(e) => set("checkForUpdates", e.target.checked)}
            aria-label="Check for updates when StudyAid starts"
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
      setStatus(u ? `Version ${u.version} is available. Use the banner at the bottom to install it.` : "You have the latest version.");
    } catch (e) {
      setStatus(`Couldn't check for updates: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="setting">
      <div>
        <div className="setting-name">StudyAid {version}</div>
        {status && <div className="setting-desc">{status}</div>}
      </div>
      <button disabled={busy || !inTauri} onClick={check}>
        {busy ? "Checking…" : "Check now"}
      </button>
    </div>
  );
}
