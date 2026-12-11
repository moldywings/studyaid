// "Add a web page or video": saves a link into a topic as a note (or a PDF),
// and for a video with no captions, takes a pasted transcript.

import { useEffect, useRef, useState } from "react";
import { baseName } from "../lib/paths";
import { addTranscript, normalizeUrl, saveLink, type Saved } from "../lib/web";
import { parsePastedTranscript, youtubeId } from "../lib/youtube";
import type { WorkspaceActions } from "./Workspace";

import { tr } from "../i18n";
export default function AddLinkModal({ topic, actions, onClose }: { topic: string; actions: WorkspaceActions; onClose: () => void }) {
  const [url, setUrl] = useState("");
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<(Saved & { video: string }) | null>(null);
  const [pasted, setPasted] = useState("");
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const video = youtubeId(normalizeUrl(url));

  const save = async () => {
    setError(null);
    setStep(tr("Loading…"));
    try {
      const done = await saveLink(topic, url, (s) => alive.current && setStep(s));
      actions.refresh();
      if (done.kind === "pdf") {
        actions.open(done.path, { newTab: true, kind: "pdf", fresh: true });
        onClose();
        return;
      }
      actions.open(done.path, { newTab: true });
      if (video && !done.transcript) {
        // Ask for the transcript instead of closing.
        if (alive.current) {
          setSaved({ ...done, video });
          setStep(null);
        }
        return;
      }
      onClose();
    } catch (e) {
      if (!alive.current) return;
      setError(e instanceof Error ? e.message : String(e));
      setStep(null);
    }
  };

  const cues = parsePastedTranscript(pasted);
  const addPasted = async () => {
    if (!saved) return;
    try {
      await addTranscript(saved.path, saved.video, cues);
      // The open note picks up its transcript.
      actions.refresh();
      actions.open(saved.path);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !step && onClose()}>
      <div className="modal add-link-modal" role="dialog" aria-label={tr("Add a web page or video")}>
        <div className="modal-header">
          <h2>{saved ? tr("Add the transcript") : tr("Add a web page or video to {v0}", { v0: baseName(topic) })}</h2>
        </div>
        {saved ? (
          <>
            <p className="muted small">
              {tr("The video is saved, but YouTube didn't share captions for it. If it has a transcript, open it on YouTube, choose")}{" "}
              <b>{tr("…more")}</b> {" "}{tr("then")}{" "}<b>{tr("Show transcript")}</b> {" "}{tr("under the video, select the whole transcript, copy it and paste it here.")}</p>
            <textarea rows={8} value={pasted} placeholder={tr("0:00\nWelcome back…\n0:07\nToday we're looking at…")} onChange={(e) => setPasted(e.target.value)} />
            <p className="muted small">{pasted.trim() ? tr("{length} line{v1} with times found.", { length: cues.length, v1: cues.length === 1 ? "" : "s" }) : " "}</p>
            {error && <p className="ai-error">{error}</p>}
            <div className="dialog-buttons">
              <button onClick={onClose}>{tr("Skip")}</button>
              <button className="primary" disabled={!cues.length} onClick={addPasted}>
                {tr("Add transcript")}</button>
            </div>
          </>
        ) : (
          <>
            <p className="muted small">
              {tr("A page is saved as a note with its text and pictures, so you can read it, search it and make cards from it without internet. A YouTube video is saved with its transcript, with a link to each moment. A link to a PDF saves the PDF.")}</p>
            <label className="field">
              <span>{tr("Web address")}</span>
              <input
                autoFocus
                value={url}
                placeholder="https://…"
                disabled={!!step}
                onChange={(e) => setUrl(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && url.trim() && !step && void save()}
              />
            </label>
            {step && <p className="muted small">{step}</p>}
            {error && <p className="ai-error">{error}</p>}
            <div className="dialog-buttons">
              <button onClick={onClose} disabled={!!step}>
                {tr("Cancel")}</button>
              <button className="primary" disabled={!url.trim() || !!step} onClick={save}>
                {video ? tr("Save video") : tr("Save page")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
