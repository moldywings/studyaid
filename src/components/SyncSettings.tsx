import { useState } from "react";
import { api } from "../lib/api";
import type { CloudLibrary, Settings } from "../lib/types";
import { describeReport, syncedAgo, useSync } from "../lib/sync";
import { useDialogs } from "./Dialogs";
import { tr, locale } from "../i18n";

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

/** The Sync section of Settings: Google sign-in, linking this library, and syncing. */
export default function SyncSettings({
  settings,
  set,
}: {
  settings: Settings;
  set: <K extends keyof Settings>(key: K, value: Settings[K]) => void;
}) {
  const d = useDialogs();
  const { status, progress, error, reload } = useSync();
  const [busy, setBusy] = useState<"sign-in" | "libraries" | "link" | "sync" | null>(null);
  const [libraries, setLibraries] = useState<CloudLibrary[] | null>(null);

  if (!status) return null;

  const signIn = async () => {
    setBusy("sign-in");
    try {
      const email = await api.syncSignIn();
      d.toast(email ? tr("Signed in to Google Drive as {v0}.", { v0: email }) : tr("Signed in to Google Drive."));
      reload();
      await loadLibraries();
    } catch (e) {
      d.toast(message(e), true);
    } finally {
      setBusy((b) => (b === "sign-in" ? null : b));
    }
  };

  const signOut = async () => {
    if (!(await d.confirm(tr("Sign out of Google Drive?"), tr("Syncing stops on this computer until you sign in again. Nothing is deleted here or in Google Drive."), { confirm: tr("Sign out") })))
      return;
    await api.syncSignOut().catch((e) => d.toast(message(e), true));
    setLibraries(null);
    reload();
  };

  const loadLibraries = async () => {
    setBusy("libraries");
    try {
      setLibraries(await api.syncLibraries());
    } catch (e) {
      d.toast(message(e), true);
    } finally {
      setBusy(null);
    }
  };

  const syncNow = async () => {
    setBusy("sync");
    try {
      const r = await api.syncNow();
      d.toast(describeReport(r));
    } catch (e) {
      d.toast(tr("Couldn't sync: {v0}", { v0: message(e) }), true);
    } finally {
      setBusy(null);
      reload();
    }
  };

  const link = async (lib: CloudLibrary | null) => {
    const ok = lib
      ? await d.confirm(
          tr("Sync with “{v0}”?", { v0: lib.name }),
          tr("Files from Google Drive are added to this library, and this library's files are added to Google Drive. Where the same file differs, both versions are kept."),
          { confirm: tr("Start syncing") },
        )
      : true;
    if (!ok) return;
    setBusy("link");
    try {
      await api.syncLink(lib?.id ?? null);
      reload();
      await syncNow();
    } catch (e) {
      d.toast(message(e), true);
      setBusy(null);
    }
  };

  const unlink = async () => {
    if (!(await d.confirm(tr("Stop syncing this library?"), tr("Nothing is deleted, here or in Google Drive. You can link it again later."), { confirm: tr("Stop syncing") })))
      return;
    await api.syncUnlink().catch((e) => d.toast(message(e), true));
    reload();
  };

  const running = status.running || busy === "sync" || !!progress;
  const last = status.last;

  return (
    <section id="settings-sync">
      <h2>{tr("Sync")}</h2>
      <p className="muted small">
        {tr("Keep this library the same on all your computers through your own Google Drive, so you can pick up where you left off: notes, files, flashcards and their schedules, exams and lessons. StudyAid uses a private app folder in your Drive and can't see your other files.")}
      </p>

      {!status.available ? (
        <p className="muted small">{tr("Sync isn't available in this build of StudyAid.")}</p>
      ) : status.account === null ? (
        <div className="setting">
          <div>
            <div className="setting-name">{tr("Google Drive")}</div>
            <div className="setting-desc">
              {busy === "sign-in" ? tr("Finish signing in in your browser…") : tr("Not signed in")}
            </div>
          </div>
          <div className="backup-actions">
            {busy === "sign-in" ? (
              <button onClick={() => void api.syncCancelSignIn()}>{tr("Cancel")}</button>
            ) : (
              <button className="primary" onClick={signIn} disabled={!!busy}>
                {tr("Sign in with Google")}
              </button>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="setting">
            <div>
              <div className="setting-name">{tr("Google Drive")}</div>
              <div className="setting-desc">{status.account ? tr("Signed in as {v0}", { v0: status.account }) : tr("Signed in")}</div>
            </div>
            <button onClick={signOut}>{tr("Sign out")}</button>
          </div>

          {status.linked ? (
            <>
              <div className="setting">
                <div>
                  <div className="setting-name">{tr("Syncing with “{v0}”", { v0: status.linked })}</div>
                  <div className="setting-desc">
                    {running
                      ? progress && progress.total
                        ? tr("Syncing… {done} of {total}", { done: progress.done, total: progress.total })
                        : tr("Syncing…")
                      : error
                        ? tr("Last sync failed: {v0}", { v0: error })
                        : last
                          ? `${syncedAgo(last.finishedAt)}. ${describeReport(last)}`
                          : tr("Not synced yet")}
                  </div>
                </div>
                <div className="backup-actions">
                  <button onClick={unlink} disabled={running}>
                    {tr("Stop syncing")}
                  </button>
                  <button className="primary" onClick={syncNow} disabled={running}>
                    {running ? tr("Syncing…") : tr("Sync now")}
                  </button>
                </div>
              </div>
              {!running && !!last?.conflicts.length && (
                <div className="sync-note">
                  <div className="setting-name">{tr("Changed on two devices")}</div>
                  <div className="setting-desc">{tr("These files were changed on two devices before they could sync. The newer version kept its name, and the other was saved next to it:")}</div>
                  <ul className="small mono">
                    {last.conflicts.map((c) => (
                      <li key={c}>{c}</li>
                    ))}
                  </ul>
                </div>
              )}
              {!running && !!last?.failed.length && (
                <div className="sync-note">
                  <div className="setting-name">{tr("Not synced yet")}</div>
                  <div className="setting-desc">{tr("These files will be tried again next time:")}</div>
                  <ul className="small mono">
                    {last.failed.map((c) => (
                      <li key={c}>{c}</li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="setting">
                <div>
                  <div className="setting-name">{tr("Sync automatically")}</div>
                  <div className="setting-desc">{tr("When the library opens, then every 10 minutes.")}</div>
                </div>
                <input type="checkbox" checked={settings.syncAuto} onChange={(e) => set("syncAuto", e.target.checked)} aria-label={tr("Sync automatically")} />
              </div>
            </>
          ) : (
            <div className="sync-link">
              <div className="setting-name">{tr("This library isn't synced yet")}</div>
              <div className="setting-desc">
                {tr("Upload it to start syncing. On another computer, open an empty folder as a library, come here and pick it from the list to download it.")}
              </div>
              <div className="sync-libraries">
                {libraries === null ? (
                  <button onClick={loadLibraries} disabled={!!busy}>
                    {busy === "libraries" ? tr("Looking…") : tr("Show libraries in my Google Drive")}
                  </button>
                ) : libraries.length === 0 ? (
                  <p className="muted small">{tr("No libraries in your Google Drive yet.")}</p>
                ) : (
                  <ul className="sync-library-list">
                    {libraries.map((l) => (
                      <li key={l.id}>
                        <span>
                          <strong>{l.name}</strong>{" "}
                          <span className="muted small">
                            {tr("changed {v0}", { v0: new Date(l.modified).toLocaleString(locale(), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) })}
                          </span>
                        </span>
                        <button onClick={() => link(l)} disabled={!!busy}>
                          {tr("Sync with this")}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <button className="primary" onClick={() => link(null)} disabled={!!busy}>
                  {busy === "link" ? tr("Starting…") : tr("Upload this library")}
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
