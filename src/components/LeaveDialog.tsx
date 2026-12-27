import { useEffect } from "react";
import { tr } from "../i18n";

/** Asks whether to keep a lesson or exam you're leaving early, or scrap it. */
export default function LeaveDialog({
  what,
  soFar,
  saveHint,
  scrapHint,
  busy,
  progress,
  onExit,
  onCancel,
}: {
  /** What's being left, such as "lesson". */
  what: string;
  soFar: string;
  saveHint: string;
  scrapHint: string;
  busy: boolean;
  /** What it's doing while busy. */
  progress?: string;
  onExit: (keep: boolean) => void;
  onCancel: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <div className="modal lesson-exit" role="dialog" aria-label={tr("Exit the {what}", { what })}>
        <h2>{tr("Leave this {what}?", { what })}</h2>
        <p className="muted">{(busy && progress) || soFar}</p>
        <div className="lesson-exit-options">
          <button className="lesson-exit-option" disabled={busy} onClick={() => onExit(true)} autoFocus>
            <strong>{tr("Save and exit")}</strong>
            <span className="muted small">{saveHint}</span>
          </button>
          <button className="lesson-exit-option is-danger" disabled={busy} onClick={() => onExit(false)}>
            <strong>{tr("Scrap it")}</strong>
            <span className="muted small">{scrapHint}</span>
          </button>
        </div>
        <div className="dialog-buttons">
          <button disabled={busy} onClick={onCancel}>
            {busy ? tr("Working…") : tr("Keep going")}</button>
        </div>
      </div>
    </div>
  );
}
