// Sync state shared by Settings and the sidebar's sync button.

import { useCallback, useEffect, useState } from "react";
import { api, onEvent } from "./api";
import type { SyncReport, SyncStatus } from "./types";
import { tr } from "../i18n";

export interface SyncView {
  status: SyncStatus | null;
  /** Files done out of total while a sync runs. */
  progress: { done: number; total: number } | null;
  /** The last sync's error, until the next one works. */
  error: string | null;
  reload: () => void;
}

export function useSync(): SyncView {
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(() => {
    api
      .syncStatus()
      .then(setStatus)
      .catch(() => {});
  }, []);

  useEffect(() => {
    reload();
    const stops = [
      onEvent<null>("sync-started", () => {
        setStatus((s) => (s ? { ...s, running: true } : s));
        setProgress({ done: 0, total: 0 });
      }),
      onEvent<{ done: number; total: number }>("sync-progress", (p) => setProgress(p)),
      onEvent<SyncReport>("sync-done", () => {
        setProgress(null);
        setError(null);
        reload();
      }),
      onEvent<string>("sync-failed", (e) => {
        setProgress(null);
        setError(e);
        reload();
      }),
    ];
    return () => stops.forEach((s) => s());
  }, [reload]);

  return { status, progress, error, reload };
}

/** "Synced 3 minutes ago" and the like. */
export function syncedAgo(at: string | null | undefined): string {
  if (!at) return tr("Not synced yet");
  const mins = Math.round((Date.now() - Date.parse(at)) / 60000);
  if (mins < 1) return tr("Synced just now");
  if (mins < 60) return tr("Synced {n} min ago", { n: mins });
  const hours = Math.round(mins / 60);
  if (hours < 24) return tr("Synced {n} h ago", { n: hours });
  return tr("Synced {n} d ago", { n: Math.round(hours / 24) });
}

/** One line about what a sync did. */
export function describeReport(r: SyncReport): string {
  const parts: string[] = [];
  if (r.downloaded) parts.push(tr("{n} from other devices", { n: r.downloaded }));
  if (r.uploaded) parts.push(tr("{n} sent", { n: r.uploaded }));
  if (r.merged) parts.push(tr("{n} combined", { n: r.merged }));
  if (r.removedHere + r.removedThere) parts.push(tr("{n} removed", { n: r.removedHere + r.removedThere }));
  if (!parts.length) return tr("Everything was already up to date.");
  return tr("Files: {v0}.", { v0: parts.join(", ") });
}
