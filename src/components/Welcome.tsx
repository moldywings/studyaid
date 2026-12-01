import { useState } from "react";
import { api, dialogs } from "../lib/api";
import type { VaultInfo } from "../lib/types";
import { useDialogs } from "./Dialogs";

export default function Welcome({ onOpen, canPickFolders }: { onOpen: (v: VaultInfo) => void; canPickFolders: boolean }) {
  const d = useDialogs();
  const [busy, setBusy] = useState(false);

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

  const openExisting = () =>
    run(async () => {
      const folder = await dialogs.pickFolder("Open a folder as your StudyAid vault");
      if (folder) onOpen(await api.openVault(folder, false));
    });

  const createNew = () =>
    run(async () => {
      const where = await dialogs.pickFolder("Choose where to create the vault");
      if (!where) return;
      const name = await d.prompt("Name your vault", { label: "A new folder with this name is created there.", initial: "StudyAid", confirm: "Create" });
      if (!name) return;
      const sep = where.includes("\\") && !where.includes("/") ? "\\" : "/";
      onOpen(await api.openVault(`${where.replace(/[\\/]$/, "")}${sep}${name}`, true));
    });

  return (
    <div className="welcome">
      <div className="welcome-card">
        <img src="/icon.svg" alt="" width={72} height={72} />
        <h1>StudyAid</h1>
        <p className="muted">
          Your notes, PDFs and flashcards live in a <em>vault</em>: an ordinary folder on your computer. It stays readable
          without the app, and you can open the same folder in Obsidian.
        </p>
        {canPickFolders ? (
          <div className="welcome-actions">
            <button className="primary big" disabled={busy} onClick={createNew}>
              Create a new vault
            </button>
            <button className="big" disabled={busy} onClick={openExisting}>
              Open a folder or Obsidian vault
            </button>
          </div>
        ) : (
          <div className="welcome-actions">
            <button className="primary big" disabled={busy} onClick={() => run(async () => onOpen(await api.openVault("", false)))}>
              Open the sample vault
            </button>
            <p className="muted small">You're in the browser preview. The desktop app opens real folders.</p>
          </div>
        )}
      </div>
    </div>
  );
}
