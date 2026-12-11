// Talking instead of typing. Two ways, best first:
// 1. Record a clip and have the AI provider transcribe it (OpenAI, Gemini).
// 2. The system's own speech recognition, where the web view has it.
// Without either, the operating system's dictation still works in any text
// box (Win+H on Windows, Fn twice or the Dictation key on a Mac).

import { tr } from "../i18n";

type Recognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
};

function recognitionClass(): (new () => Recognition) | null {
  const w = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export const canRecord = () => typeof MediaRecorder !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
export const canRecognize = () => recognitionClass() !== null;

/** How to dictate with the operating system instead. */
export function systemDictationHint(): string {
  const p = navigator.platform.toLowerCase();
  if (p.includes("mac")) return tr("Press Fn twice (or the Dictation key) to dictate into any text box.");
  if (p.includes("win")) return tr("Press Windows+H to dictate into any text box.");
  return tr("Your system's dictation, if it has one, works in any text box.");
}

export interface Clip {
  /** Base64 WAV, 16 kHz mono. */
  wav: string;
  seconds: number;
}

/** Records from the microphone until `stop` resolves with the clip. */
export async function startRecording(): Promise<{ stop: () => Promise<Clip>; cancel: () => void; level: () => number }> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const rec = new MediaRecorder(stream);
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const ctx = new AudioContext();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const buf = new Uint8Array(analyser.fftSize);
  const started = performance.now();
  rec.start(250);
  const release = () => {
    stream.getTracks().forEach((t) => t.stop());
    void ctx.close();
  };
  return {
    level() {
      analyser.getByteTimeDomainData(buf);
      let peak = 0;
      for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
      return Math.min(1, peak / 64);
    },
    cancel() {
      rec.onstop = null;
      if (rec.state !== "inactive") rec.stop();
      release();
    },
    stop: () =>
      new Promise<Clip>((resolve, reject) => {
        rec.onstop = async () => {
          release();
          try {
            const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
            const wav = await toWav(await blob.arrayBuffer());
            resolve({ wav: base64(wav), seconds: Math.max(0.5, (performance.now() - started) / 1000) });
          } catch (e) {
            reject(e);
          }
        };
        rec.stop();
      }),
  };
}

/** Decodes any recording and writes it as 16 kHz mono 16-bit WAV. */
async function toWav(data: ArrayBuffer): Promise<Uint8Array> {
  const decoder = new AudioContext();
  const audio = await decoder.decodeAudioData(data);
  void decoder.close();
  const rate = 16000;
  const length = Math.max(1, Math.ceil(audio.duration * rate));
  const off = new OfflineAudioContext(1, length, rate);
  const src = off.createBufferSource();
  src.buffer = audio;
  src.connect(off.destination);
  src.start();
  const mono = (await off.startRendering()).getChannelData(0);
  const out = new DataView(new ArrayBuffer(44 + mono.length * 2));
  const text = (at: number, s: string) => [...s].forEach((c, i) => out.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF");
  out.setUint32(4, 36 + mono.length * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  out.setUint32(16, 16, true);
  out.setUint16(20, 1, true);
  out.setUint16(22, 1, true);
  out.setUint32(24, rate, true);
  out.setUint32(28, rate * 2, true);
  out.setUint16(32, 2, true);
  out.setUint16(34, 16, true);
  text(36, "data");
  out.setUint32(40, mono.length * 2, true);
  mono.forEach((v, i) => out.setInt16(44 + i * 2, Math.max(-1, Math.min(1, v)) * 0x7fff, true));
  return new Uint8Array(out.buffer);
}

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Live recognition with the system's speech service. `onText` gets the
 *  final text of each phrase; call the returned function to stop. */
export function startRecognition(onText: (text: string) => void, onInterim: (text: string) => void, onEnd: (error?: string) => void): () => void {
  const R = recognitionClass();
  if (!R) {
    onEnd("Speech recognition isn't available here.");
    return () => {};
  }
  const r = new R();
  r.lang = navigator.language || "en-US";
  r.continuous = true;
  r.interimResults = true;
  r.onresult = (e) => {
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const res = e.results[i];
      if (res.isFinal) onText(res[0].transcript.trim());
      else interim += res[0].transcript;
    }
    onInterim(interim);
  };
  r.onerror = (e) => onEnd(e.error === "not-allowed" ? "StudyAid wasn't allowed to use the microphone." : `Speech recognition stopped (${e.error}).`);
  r.onend = () => onEnd();
  r.start();
  return () => r.stop();
}
