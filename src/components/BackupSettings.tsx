import { useCallback, useEffect, useState } from "react";
import { api, inTauri } from "../lib/api";
import type { BackupInfo, Settings } from "../lib/types";
import { useDialogs } from "./Dialogs";

export function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

const REASON: Record<BackupInfo["reason"], string> = {
  auto: "Automatic",
  manual: "Backed up by you",
  "before-restore": "Before a restore",
};

function when(at: string) {
  return new Date(at).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** The Backups section of Settings: the schedule, the list, and one-click restore. */
export default function BackupSettings({
  settings,
  set,
  onRestored,
}: {
  settings: Settings;
  set: <K extends keyof Settings>(key: K, value: Settings[K]) => void;
  onRestored: () => void;
}) {
  const d = useDialogs();
  const [list, setList] = useState<BackupInfo[] | null>(null);
  const [folder, setFolder] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  const load = useCallback(() => {
    api
      .listBackups()
      .then((r) => {
        setList(r.backups);
        setFolder(r.folder);
      })
      .catch((e) => d.toast(String(e.message ?? e), true));
  }, [d]);
  useEffect(load, [load]);

  const now = async () => {
    setBusy("now");
    try {
      const b = await api.backupNow();
      d.toast(`Backed up ${b.files.toLocaleString()} files (${size(b.bytes)}).`);
      load();
    } catch (e) {
      d.toast(`Couldn't back up: ${e instanceof Error ? e.message : e}`, true);
    } finally {
      setBusy(null);
    }
  };

  const restore = async (b: BackupInfo) => {
    const ok = await d.confirm(
      "Restore this backup?",
      `Your library goes back to how it was on ${when(b.at)}: notes, flashcards, questions, exams and review history. Your library as it is now is backed up first, so you can undo this.`,
      { confirm: "Restore" },
    );
    if (!ok) return;
    setBusy(b.file);
    try {
      await api.restoreBackup(b.file);
      d.toast(`Restored the backup from ${when(b.at)}. The library as it was a moment ago is the newest backup, if you want it back.`);
      onRestored();
      load();
    } catch (e) {
      d.toast(`Couldn't restore: ${e instanceof Error ? e.message : e}`, true);
    } finally {
      setBusy(null);
    }
  };

  const remove = async (b: BackupInfo) => {
    if (!(await d.confirm("Delete this backup?", `The backup from ${when(b.at)} is deleted for good.`, { confirm: "Delete", danger: true }))) return;
    try {
      await api.deleteBackup(b.file);
      load();
    } catch (e) {
      d.toast(String(e instanceof Error ? e.message : e), true);
    }
  };

  const reveal = async () => {
    if (!inTauri || !list?.length) return;
    const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
    await revealItemInDir(list[0].file).catch(() => {});
  };

  const shown = showAll ? list : list?.slice(0, 5);

  return (
    <section>
      <h2>Backups</h2>
      <div className="setting">
        <div>
          <div className="setting-name">Back up automatically</div>
          <div className="setting-desc">A copy of the whole library, kept in StudyAid's own folder on this computer. It's skipped when nothing changed.</div>
        </div>
        <input type="checkbox" checked={settings.backups} onChange={(e) => set("backups", e.target.checked)} aria-label="Back up automatically" />
      </div>
      {settings.backups && (
        <div className="setting">
          <div>
            <div className="setting-name">How often</div>
          </div>
          <div className="backup-schedule">
            <select value={settings.backupEveryHours} onChange={(e) => set("backupEveryHours", Number(e.target.value))} aria-label="How often">
              <option value={1}>Every hour</option>
              <option value={4}>Every 4 hours</option>
              <option value={24}>Every day</option>
              <option value={168}>Every week</option>
            </select>
            <select value={settings.backupsKept} onChange={(e) => set("backupsKept", Number(e.target.value))} aria-label="Backups kept">
              {[3, 7, 14, 30, 60].map((n) => (
                <option key={n} value={n}>
                  Keep the last {n}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}
      <div className="setting">
        <div>
          <div className="setting-name">
            {list === null ? "Backups" : list.length ? `${list.length} backup${list.length === 1 ? "" : "s"}` : "No backups yet"}
          </div>
          {list?.[0] && <div className="setting-desc">Newest: {when(list[0].at)}</div>}
        </div>
        <div className="backup-actions">
          {inTauri && !!list?.length && (
            <button onClick={reveal} title={folder}>
              Show folder
            </button>
          )}
          <button onClick={now} disabled={!!busy}>
            {busy === "now" ? "Backing up…" : "Back up now"}
          </button>
        </div>
      </div>
      {!!shown?.length && (
        <ul className="backup-list">
          {shown.map((b) => (
            <li key={b.file} className="backup-row">
              <div>
                <div>{when(b.at)}</div>
                <div className="muted small">
                  {REASON[b.reason]} · {b.files.toLocaleString()} files · {size(b.bytes)}
                </div>
              </div>
              <div className="backup-actions">
                <button className="link danger-link" onClick={() => remove(b)} disabled={!!busy}>
                  Delete
                </button>
                <button onClick={() => restore(b)} disabled={!!busy}>
                  {busy === b.file ? "Restoring…" : "Restore"}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {list && list.length > 5 && (
        <button className="link" onClick={() => setShowAll((v) => !v)}>
          {showAll ? "Show fewer" : `Show all ${list.length}`}
        </button>
      )}
    </section>
  );
}
