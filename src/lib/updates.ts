// Checks GitHub Releases for a newer StudyAid and installs it. Updates are
// signed, and the app refuses any update that isn't signed with StudyAid's key.

import { inTauri } from "./api";

export interface AvailableUpdate {
  version: string;
  notes: string;
  /** Downloads and installs the update, then restarts the app. */
  install(onProgress: (fraction: number | null) => void): Promise<void>;
}

const FOUND_EVENT = "studyaid:update-found";

export async function appVersion(): Promise<string> {
  if (!inTauri) return "preview";
  const { getVersion } = await import("@tauri-apps/api/app");
  return getVersion();
}

/** Returns the newer version if there is one. Also tells the update banner. */
export async function checkForUpdate(): Promise<AvailableUpdate | null> {
  if (!inTauri) return null;
  const { check } = await import("@tauri-apps/plugin-updater");
  const update = await check();
  if (!update) return null;
  const found: AvailableUpdate = {
    version: update.version,
    notes: update.body ?? "",
    async install(onProgress) {
      let total = 0;
      let done = 0;
      await update.downloadAndInstall((event) => {
        if (event.event === "Started") {
          total = event.data.contentLength ?? 0;
          onProgress(total ? 0 : null);
        } else if (event.event === "Progress") {
          done += event.data.chunkLength;
          onProgress(total ? Math.min(1, done / total) : null);
        }
      });
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    },
  };
  window.dispatchEvent(new CustomEvent<AvailableUpdate>(FOUND_EVENT, { detail: found }));
  return found;
}

export function onUpdateFound(fn: (u: AvailableUpdate) => void): () => void {
  const listener = (e: Event) => fn((e as CustomEvent<AvailableUpdate>).detail);
  window.addEventListener(FOUND_EVENT, listener);
  return () => window.removeEventListener(FOUND_EVENT, listener);
}
