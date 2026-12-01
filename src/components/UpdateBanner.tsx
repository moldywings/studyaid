import { useEffect, useState } from "react";
import { checkForUpdate, onUpdateFound, type AvailableUpdate } from "../lib/updates";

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
        <strong>StudyAid {update.version} is available.</strong>
        {error ? (
          <div className="small update-error">Couldn't update: {error}</div>
        ) : installing ? (
          <div className="small muted">
            {progress === null ? "Downloading…" : progress < 1 ? `Downloading… ${Math.round(progress * 100)}%` : "Installing, the app will restart…"}
          </div>
        ) : (
          <div className="small muted">It installs in a moment and the app restarts. Your notes and cards aren't touched.</div>
        )}
      </div>
      <div className="update-buttons">
        {!installing && (
          <button onClick={() => setDismissed(true)}>Later</button>
        )}
        <button
          className="primary"
          disabled={installing && !error}
          onClick={() => {
            setError(null);
            setProgress(null);
            update.install(setProgress).catch((e) => {
              setError(e instanceof Error ? e.message : String(e));
              setProgress(undefined);
            });
          }}
        >
          {error ? "Try again" : "Update and restart"}
        </button>
      </div>
    </div>
  );
}
