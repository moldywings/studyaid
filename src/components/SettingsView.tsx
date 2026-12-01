import type { Settings, VaultInfo } from "../lib/types";

const ACCENTS = ["#8b6cef", "#3b82f6", "#10b981", "#f59e0b", "#ef4444", "#ec4899"];

export default function SettingsView({
  settings,
  onChange,
  vault,
}: {
  settings: Settings;
  onChange: (s: Settings) => void;
  vault: VaultInfo;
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
          data (the trash and the review log) is in the hidden <code>.studyaid</code> folder.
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
        <h2>AI</h2>
        <p className="muted">
          Connecting your own AI model (with a required monthly spending cap) comes in the next milestone. Everything
          here works without AI.
        </p>
      </section>
    </div>
  );
}
