import { useEffect, useState } from "react";
import { api, inTauri } from "./lib/api";
import { DEFAULT_SETTINGS, type Settings, type VaultInfo } from "./lib/types";
import { DialogProvider } from "./components/Dialogs";
import Welcome from "./components/Welcome";
import Workspace from "./components/Workspace";
import UpdateBanner from "./components/UpdateBanner";
import { setLanguage } from "./i18n";

function applySettings(s: Settings) {
  const root = document.documentElement;
  const dark =
    s.theme === "dark" || (s.theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  root.dataset.theme = dark ? "dark" : "light";
  root.style.setProperty("--accent", s.accent);
  root.style.setProperty("--font-size", `${s.fontSize}px`);
  root.style.setProperty("--line-height", String(s.lineHeight));
}

export default function App() {
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [vault, setVault] = useState<VaultInfo | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    api
      .startup()
      .then((s) => {
        setSettings({ ...DEFAULT_SETTINGS, ...s.settings });
        setVault(s.vault);
      })
      .catch(() => {})
      .finally(() => setReady(true));
  }, []);

  useEffect(() => {
    applySettings(settings);
    if (settings.theme !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => applySettings(settings);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [settings]);

  const updateSettings = (s: Settings) => {
    setSettings(s);
    api.saveSettings(s).catch(() => {});
  };

  // Before anything renders, so every tr() below uses the chosen language.
  setLanguage(settings.language);

  if (!ready) return null;

  return (
    <DialogProvider>
      {vault ? (
        <Workspace
          key={vault.path}
          vault={vault}
          settings={settings}
          onSettings={updateSettings}
          onCloseVault={async () => {
            await api.closeVault();
            setVault(null);
          }}
        />
      ) : (
        <Welcome
          onOpen={setVault}
          canPickFolders={inTauri}
          language={settings.language}
          onLanguage={(language) => updateSettings({ ...settings, language })}
        />
      )}
      <UpdateBanner checkOnStart={settings.checkForUpdates} />
    </DialogProvider>
  );
}
