// The screen shown when no vault is open: the vaults you already have (ones
// opened in StudyAid before, plus any Obsidian knows about), next to creating a
// new vault or opening another folder.

import { useCallback, useEffect, useState } from "react";
import { api, dialogs } from "../lib/api";
import { openedLabel } from "../lib/format";
import type { KnownVault, VaultInfo } from "../lib/types";
import { useDialogs } from "./Dialogs";

import { LANGUAGES, tr } from "../i18n";
export default function Welcome({
  onOpen,
  canPickFolders,
  language,
  onLanguage,
}: {
  onOpen: (v: VaultInfo) => void;
  canPickFolders: boolean;
  language: string;
  onLanguage: (code: string) => void;
}) {
  const d = useDialogs();
  const [busy, setBusy] = useState(false);
  const [vaults, setVaults] = useState<KnownVault[] | null>(null);

  const loadVaults = useCallback(() => {
    api.knownVaults().then(setVaults).catch(() => setVaults([]));
  }, []);
  useEffect(loadVaults, [loadVaults]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      d.toast(String(e instanceof Error ? e.message : e), true);
    } finally {
      setBusy(false);
    }
  };

  const openKnown = (v: KnownVault) => run(async () => onOpen(await api.openVault(v.path, false)));

  const forget = (v: KnownVault) =>
    run(async () => {
      await api.forgetVault(v.path);
      loadVaults();
    });

  const openExisting = () =>
    run(async () => {
      const folder = await dialogs.pickFolder(tr("Open a folder as your StudyAid vault"));
      if (folder) onOpen(await api.openVault(folder, false));
    });

  const createNew = () =>
    run(async () => {
      if (!canPickFolders) {
        onOpen(await api.openVault("", false));
        return;
      }
      const where = await dialogs.pickFolder(tr("Choose where to create the vault"));
      if (!where) return;
      const name = await d.prompt(tr("Name your vault"), { label: tr("A new folder with this name is created there."), initial: "StudyAid", confirm: tr("Create") });
      if (!name) return;
      const sep = where.includes("\\") && !where.includes("/") ? "\\" : "/";
      onOpen(await api.openVault(`${where.replace(/[\\/]$/, "")}${sep}${name}`, true));
    });

  const recent = (vaults ?? []).filter((v) => v.source === "studyaid");
  const obsidian = (vaults ?? []).filter((v) => v.source === "obsidian");
  const hasList = recent.length + obsidian.length > 0;

  return (
    <div className="welcome">
      <select className="welcome-language" value={language} onChange={(e) => onLanguage(e.target.value)} aria-label={tr("App language")}>
        {LANGUAGES.map((l) => (
          <option key={l.code} value={l.code}>
            {l.name}
          </option>
        ))}
      </select>
      <div className={`welcome-card${hasList ? " with-list" : ""}`}>
        <header className="welcome-head">
          <img src="/icon.svg" alt="" width={hasList ? 48 : 72} height={hasList ? 48 : 72} />
          <h1>{tr("StudyAid")}</h1>
          {!hasList && (
            <p className="muted">
              {tr("Your notes, PDFs and flashcards live in a")}{" "}<em>{tr("vault")}</em>{tr(": an ordinary folder on your computer. It stays readable without the app, and you can open the same folder in Obsidian.")}</p>
          )}
        </header>

        {hasList && (
          <div className="vault-picker">
            {recent.length > 0 && (
              <VaultList title={tr("Your vaults")} vaults={recent} busy={busy} onOpen={openKnown} onForget={forget} />
            )}
            {obsidian.length > 0 && (
              <VaultList title={tr("Found in Obsidian")} vaults={obsidian} busy={busy} onOpen={openKnown} />
            )}
          </div>
        )}

        {canPickFolders ? (
          <div className={`welcome-actions${hasList ? " row" : ""}`}>
            <button className={`big${hasList ? "" : " primary"}`} disabled={busy} onClick={createNew}>
              {tr("Create a new vault")}</button>
            <button className="big" disabled={busy} onClick={openExisting}>
              {hasList ? tr("Open another folder") : tr("Open a folder or Obsidian vault")}
            </button>
          </div>
        ) : (
          <div className="welcome-actions">
            {!hasList && (
              <button className="primary big" disabled={busy} onClick={createNew}>
                {tr("Open the sample vault")}</button>
            )}
            <p className="muted small">{tr("You're in the browser preview. The desktop app opens real folders.")}</p>
          </div>
        )}
      </div>
    </div>
  );
}

/** Keeps the end of a long path, which is the part that tells vaults apart. */
function shortPath(path: string, max = 64): string {
  return path.length <= max ? path : `…${path.slice(path.length - max + 1)}`;
}

function VaultList({
  title,
  vaults,
  busy,
  onOpen,
  onForget,
}: {
  title: string;
  vaults: KnownVault[];
  busy: boolean;
  onOpen: (v: KnownVault) => void;
  onForget?: (v: KnownVault) => void;
}) {
  return (
    <section className="vault-section">
      <h2 className="vault-section-title">{title}</h2>
      <ul className="vault-list">
        {vaults.map((v) => (
          <li key={v.path} className={`vault-row${v.exists ? "" : " missing"}`}>
            <button
              className="vault-open"
              disabled={busy || !v.exists}
              onClick={() => onOpen(v)}
              title={v.exists ? tr("Open {path}", { path: v.path }) : tr("This folder was moved or deleted")}
            >
              <span className="vault-name">{v.name}</span>
              <span className="vault-path">{shortPath(v.path)}</span>
              <span className="vault-meta">
                {!v.exists ? tr("Folder not found") : v.lastOpened ? tr("Opened {v0}", { v0: openedLabel(v.lastOpened) }) : tr("Obsidian vault")}
              </span>
            </button>
            {onForget && (
              <button
                className="vault-forget"
                disabled={busy}
                onClick={() => onForget(v)}
                title={tr("Remove from this list. The folder itself isn't touched.")}
                aria-label={tr("Remove {name} from the list", { name: v.name })}
              >
                ×
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
