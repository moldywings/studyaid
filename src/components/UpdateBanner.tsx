import { useEffect, useState } from "react";
import { checkForUpdate, onUpdateFound, type AvailableUpdate } from "../lib/updates";
import { okToLeave } from "../lib/pageSession";

import { tr } from "../i18n";
/** Shows "a new version is available" and installs it on request. */
export default function UpdateBanner({ checkOnStart }: { checkOnStart: boolean }) {
  const [update, setUpdate] = useState<AvailableUpdate | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [progress, setProgress] = useState<number | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => onUpdateFound((u) => {
    setUpdate(u);
    setDismissed(false);
  }), []);

  useEffect(() => {
    // Development builds aren't released, so there's nothing to compare against.
    if (!checkOnStart || import.meta.env.DEV) return;
    const t = window.setTimeout(() => checkForUpdate().catch(() => {}), 4000);
    return () => window.clearTimeout(t);
  }, [checkOnStart]);

  if (!update || dismissed) return null;
  const installing = progress !== undefined;

  return (
    <div className="update-banner" role="status">
      <div>
        <strong>{tr("StudyAid {version} is available.", { version: update.version })}</strong>
        {error ? (
          <div className="small update-error">{tr("Couldn't update: {error}", { error })}</div>
        ) : installing ? (
          <div className="small muted">
            {progress === null ? tr("Downloading…") : progress < 1 ? tr("Downloading… {v0}%", { v0: Math.round(progress * 100) }) : tr("Installing, the app will restart…")}
          </div>
        ) : (
          <div className="small muted">{tr("It installs in a moment and the app restarts. Your notes and cards aren't touched.")}</div>
        )}
      </div>
      <div className="update-buttons">
        {!installing && (
          <button onClick={() => setDismissed(true)}>{tr("Later")}</button>
        )}
        <button
          className="primary"
          disabled={installing && !error}
          onClick={async () => {
            // Restarting would lose an exam or quiz you're partway through.
            if (!(await okToLeave())) return;
            setError(null);
            setProgress(null);
            update.install(setProgress).catch((e) => {
              setError(e instanceof Error ? e.message : String(e));
              setProgress(undefined);
            });
          }}
        >
          {error ? tr("Try again") : tr("Update and restart")}
        </button>
      </div>
    </div>
  );
}
