// A microphone button that adds what you say to a text box. Ctrl+D (Cmd+D)
// starts and stops the one next to the box you're typing in.

import { useEffect, useRef, useState } from "react";
import { ai, deepgram as deepgramApi } from "../lib/api";
import { canRecognize, canRecord, startRecognition, startRecording, systemDictationHint } from "../lib/speech";
import { useDialogs } from "./Dialogs";

import { tr } from "../i18n";
function message(e: unknown) {
  const m = e instanceof Error ? e.message : String(e);
  if (/NotAllowed|Permission|denied/i.test(m)) return tr("StudyAid wasn't allowed to use the microphone. Allow it in your system's privacy settings and try again.");
  if (/NotFound|no audio|device/i.test(m)) return tr("No microphone was found.");
  return m;
}

/** Dictate buttons on screen, newest last, for Ctrl+D. */
const mounted: { el: () => HTMLElement | null; toggle: () => void }[] = [];
let listening = false;

function onKey(e: KeyboardEvent) {
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "d") return;
  const visible = mounted.filter((m) => m.el()?.isConnected && m.el()!.offsetParent !== null);
  if (!visible.length) return;
  e.preventDefault();
  const focus = document.activeElement;
  // The one beside the focused box, else the one already going, else the newest.
  const near = visible.find((m) => focus && m.el()?.parentElement?.contains(focus));
  const going = visible.find((m) => m.el()?.classList.contains("is-recording") || m.el()?.classList.contains("is-listening"));
  (near ?? going ?? visible[visible.length - 1]).toggle();
}

export default function Dictate({
  speech,
  deepgram = false,
  onText,
  onSpent,
  disabled = false,
}: {
  /** Whether the AI provider can transcribe. */
  speech: boolean;
  /** Use Deepgram (the learner's own key) instead. */
  deepgram?: boolean;
  onText: (text: string) => void;
  onSpent?: () => void;
  disabled?: boolean;
}) {
  const d = useDialogs();
  const [state, setState] = useState<"idle" | "recording" | "listening" | "transcribing">("idle");
  const [seconds, setSeconds] = useState(0);
  const [level, setLevel] = useState(0);
  const [interim, setInterim] = useState("");
  const rec = useRef<Awaited<ReturnType<typeof startRecording>> | null>(null);
  const stopListening = useRef<(() => void) | null>(null);

  useEffect(
    () => () => {
      rec.current?.cancel();
      stopListening.current?.();
    },
    [],
  );

  useEffect(() => {
    if (state !== "recording") return;
    const started = performance.now();
    const t = window.setInterval(() => {
      setSeconds(Math.floor((performance.now() - started) / 1000));
      setLevel(rec.current?.level() ?? 0);
      // Recordings stop on their own at five minutes.
      if (performance.now() - started > 295_000) void stop();
    }, 100);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  const start = async () => {
    if ((speech || deepgram) && canRecord()) {
      try {
        rec.current = await startRecording();
        setSeconds(0);
        setState("recording");
      } catch (e) {
        d.toast(message(e), true);
      }
      return;
    }
    if (canRecognize()) {
      setState("listening");
      stopListening.current = startRecognition(
        (text) => text && onText(text),
        setInterim,
        (error) => {
          setState("idle");
          setInterim("");
          stopListening.current = null;
          if (error) d.toast(`${error} ${systemDictationHint()}`, true);
        },
      );
      return;
    }
    d.toast(tr("Voice input needs OpenAI or Gemini as your AI provider. {v0}", { v0: systemDictationHint() }));
  };

  const stop = async () => {
    if (state === "listening") {
      stopListening.current?.();
      return;
    }
    const r = rec.current;
    rec.current = null;
    if (!r) return;
    setState("transcribing");
    try {
      const clip = await r.stop();
      const res = deepgram ? await deepgramApi(clip.wav, clip.seconds) : await ai.transcribe(clip.wav, clip.seconds);
      if (res.text) onText(res.text);
      else d.toast(tr("Nothing was heard. Try again a little closer to the microphone."));
    } catch (e) {
      d.toast(message(e), true);
    } finally {
      setState("idle");
      onSpent?.();
    }
  };

  const busy = state !== "idle";
  const self = useRef<HTMLSpanElement>(null);
  const toggle = useRef<() => void>(() => {});
  toggle.current = () => {
    if (disabled || state === "transcribing") return;
    void (busy ? stop() : start());
  };
  useEffect(() => {
    const entry = { el: () => self.current, toggle: () => toggle.current() };
    mounted.push(entry);
    if (!listening) {
      window.addEventListener("keydown", onKey);
      listening = true;
    }
    return () => {
      mounted.splice(mounted.indexOf(entry), 1);
    };
  }, []);
  return (
    <span ref={self} className={`dictate${busy ? ` is-${state}` : ""}`}>
      <button
        type="button"
        className="icon-button dictate-button"
        disabled={disabled || state === "transcribing"}
        aria-pressed={state === "recording" || state === "listening"}
        aria-label={busy ? tr("Stop and add what you said") : tr("Talk instead of typing")}
        title={busy ? tr("Stop and add what you said (Ctrl+D)") : tr("Talk instead of typing (Ctrl+D)")}
        onClick={() => void (busy ? stop() : start())}
      >
        {state === "transcribing" ? "…" : busy ? "■" : "🎙"}
      </button>
      {state === "recording" && (
        <span className="dictate-status small">
          <span className="dictate-level" style={{ transform: `scaleX(${0.15 + level * 0.85})` }} />
          {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
        </span>
      )}
      {state === "listening" && <span className="dictate-status small muted">{interim || tr("Listening…")}</span>}
      {state === "transcribing" && <span className="dictate-status small muted">{tr("Writing it down…")}</span>}
    </span>
  );
}
