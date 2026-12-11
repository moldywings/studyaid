import { useCallback, useEffect, useState } from "react";
import { api, inTauri } from "../lib/api";
import type { BackupInfo, Settings } from "../lib/types";
import { useDialogs } from "./Dialogs";

import { tr, N_, locale } from "../i18n";
export function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

const REASON: Record<BackupInfo["reason"], string> = {
  auto: N_("Automatic"),
  manual: N_("Backed up by you"),
  "before-restore": N_("Before a restore"),
};

function when(at: string) {
  return new Date(at).toLocaleString(locale(), { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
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
      d.toast(tr("Backed up {v0} files ({v1}).", { v0: b.files.toLocaleString(), v1: size(b.bytes) }));
      load();
    } catch (e) {
      d.toast(tr("Couldn't back up: {v0}", { v0: e instanceof Error ? e.message : e }), true);
    } finally {
      setBusy(null);
    }
  };

  const restore = async (b: BackupInfo) => {
    const ok = await d.confirm(
      tr("Restore this backup?"),
      tr("Your library goes back to how it was on {v0}: notes, flashcards, questions, exams and review history. Your library as it is now is backed up first, so you can undo this.", { v0: when(b.at) }),
      { confirm: tr("Restore") },
    );
    if (!ok) return;
    setBusy(b.file);
    try {
      await api.restoreBackup(b.file);
      d.toast(tr("Restored the backup from {v0}. The library as it was a moment ago is the newest backup, if you want it back.", { v0: when(b.at) }));
      onRestored();
      load();
    } catch (e) {
      d.toast(tr("Couldn't restore: {v0}", { v0: e instanceof Error ? e.message : e }), true);
    } finally {
      setBusy(null);
    }
  };

  const remove = async (b: BackupInfo) => {
    if (!(await d.confirm(tr("Delete this backup?"), tr("The backup from {v0} is deleted for good.", { v0: when(b.at) }), { confirm: tr("Delete"), danger: true }))) return;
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
      <h2>{tr("Backups")}</h2>
      <div className="setting">
        <div>
          <div className="setting-name">{tr("Back up automatically")}</div>
          <div className="setting-desc">{tr("A copy of the whole library, kept in StudyAid's own folder on this computer. It's skipped when nothing changed.")}</div>
        </div>
        <input type="checkbox" checked={settings.backups} onChange={(e) => set("backups", e.target.checked)} aria-label={tr("Back up automatically")} />
      </div>
      {settings.backups && (
        <div className="setting">
          <div>
            <div className="setting-name">{tr("How often")}</div>
          </div>
          <div className="backup-schedule">
            <select value={settings.backupEveryHours} onChange={(e) => set("backupEveryHours", Number(e.target.value))} aria-label={tr("How often")}>
              <option value={1}>{tr("Every hour")}</option>
              <option value={4}>{tr("Every 4 hours")}</option>
              <option value={24}>{tr("Every day")}</option>
              <option value={168}>{tr("Every week")}</option>
            </select>
            <select value={settings.backupsKept} onChange={(e) => set("backupsKept", Number(e.target.value))} aria-label={tr("Backups kept")}>
              {[3, 7, 14, 30, 60].map((n) => (
                <option key={n} value={n}>
                  {tr("Keep the last {n}", { n })}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}
      <div className="setting">
        <div>
          <div className="setting-name">
            {list === null ? tr("Backups") : list.length ? `${list.length} backup${list.length === 1 ? "" : "s"}` : tr("No backups yet")}
          </div>
          {list?.[0] && <div className="setting-desc">{tr("Newest: {v0}", { v0: when(list[0].at) })}</div>}
        </div>
        <div className="backup-actions">
          {inTauri && !!list?.length && (
            <button onClick={reveal} title={folder}>
              {tr("Show folder")}</button>
          )}
          <button onClick={now} disabled={!!busy}>
            {busy === "now" ? tr("Backing up…") : tr("Back up now")}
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
                  {tr("{v0} · {v1} files · {v2}", { v0: tr(REASON[b.reason]), v1: b.files.toLocaleString(), v2: size(b.bytes) })}
                </div>
              </div>
              <div className="backup-actions">
                <button className="link danger-link" onClick={() => remove(b)} disabled={!!busy}>
                  {tr("Delete")}</button>
                <button onClick={() => restore(b)} disabled={!!busy}>
                  {busy === b.file ? tr("Restoring…") : tr("Restore")}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {list && list.length > 5 && (
        <button className="link" onClick={() => setShowAll((v) => !v)}>
          {showAll ? tr("Show fewer") : tr("Show all {length}", { length: list.length })}
        </button>
      )}
    </section>
  );
}
