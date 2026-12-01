// YouTube links: recognising them, reading a video's captions, and the
// timestamp links notes use to point at a moment in a video.

/** The video's id, for any of YouTube's link shapes, or null. */
export function youtubeId(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^(www|m|music)\./, "");
  let id: string | null = null;
  if (host === "youtu.be") id = u.pathname.slice(1).split("/")[0];
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    if (u.pathname === "/watch") id = u.searchParams.get("v");
    else {
      const m = /^\/(?:embed|shorts|live|v)\/([^/?#]+)/.exec(u.pathname);
      id = m?.[1] ?? null;
    }
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

/** Seconds from a link's `t` or `start` (like 95, 95s or 1m35s), or 0. */
export function youtubeStart(url: string): number {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return 0;
  }
  const t = u.searchParams.get("t") ?? u.searchParams.get("start") ?? /(?:^|&)t=([^&]+)/.exec(u.hash.slice(1))?.[1] ?? "";
  if (/^\d+$/.test(t)) return Number(t);
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(t);
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : 0;
}

export function watchUrl(id: string, seconds = 0) {
  return `https://www.youtube.com/watch?v=${id}${seconds > 0 ? `&t=${Math.floor(seconds)}` : ""}`;
}

/** 75 → "1:15", 3725 → "1:02:05". */
export function clock(seconds: number) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

export interface Cue {
  start: number;
  text: string;
}

function decodeEntities(s: string) {
  const el = document.createElement("textarea");
  el.innerHTML = s;
  return el.value;
}

/** Captions in any of the formats YouTube serves (json3, srv3, srv1). */
export function parseCaptions(body: string): Cue[] {
  const t = body.trim();
  if (!t) return [];
  if (t.startsWith("{")) {
    const data = JSON.parse(t) as { events?: { tStartMs?: number; segs?: { utf8?: string }[] }[] };
    return (data.events ?? [])
      .filter((e) => e.segs?.length)
      .map((e) => ({ start: (e.tStartMs ?? 0) / 1000, text: e.segs!.map((s) => s.utf8 ?? "").join("") }))
      .map((c) => ({ ...c, text: c.text.replace(/\s+/g, " ").trim() }))
      .filter((c) => c.text);
  }
  const doc = new DOMParser().parseFromString(t, "text/xml");
  const out: Cue[] = [];
  // srv3: <p t="ms" d="ms">text or <s>words</s></p>
  doc.querySelectorAll("p[t]").forEach((p) => out.push({ start: Number(p.getAttribute("t")) / 1000, text: p.textContent ?? "" }));
  // srv1: <text start="s" dur="s">text</text>
  if (!out.length) doc.querySelectorAll("text[start]").forEach((p) => out.push({ start: Number(p.getAttribute("start")), text: p.textContent ?? "" }));
  return out.map((c) => ({ ...c, text: decodeEntities(c.text).replace(/\s+/g, " ").trim() })).filter((c) => c.text && !/^\[[^\]]*\]$/.test(c.text));
}

/** A transcript pasted from YouTube's "Show transcript" panel: lines of
 *  times ("1:15") each followed by what's said. */
export function parsePastedTranscript(text: string): Cue[] {
  const out: Cue[] = [];
  let current: Cue | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:\s+(.*))?$/.exec(line);
    if (m) {
      current = { start: Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]), text: m[4] ?? "" };
      out.push(current);
    } else if (current) {
      current.text = current.text ? `${current.text} ${line}` : line;
    } else {
      current = { start: 0, text: line };
      out.push(current);
    }
  }
  return out.filter((c) => c.text);
}

/** Captions grouped into paragraphs of about half a minute, ending at a
 *  sentence where possible. */
export function paragraphs(cues: Cue[]): Cue[] {
  const out: Cue[] = [];
  let cur: Cue | null = null;
  for (const c of cues) {
    if (!cur) {
      cur = { start: c.start, text: c.text };
      continue;
    }
    const long = c.start - cur.start;
    if ((long >= 25 && /[.?!]["')\]]?$/.test(cur.text)) || long >= 60) {
      out.push(cur);
      cur = { start: c.start, text: c.text };
    } else cur.text += ` ${c.text}`;
  }
  if (cur) out.push(cur);
  return out;
}

export interface CaptionTrack {
  baseUrl: string;
  languageCode?: string;
  kind?: string;
  name?: { simpleText?: string; runs?: { text: string }[] };
}

/** The track to use: English made by people, then any English, then made
 *  by people in any language, then the first. */
export function pickTrack(tracks: CaptionTrack[], lang = navigator.language || "en"): CaptionTrack | null {
  if (!tracks.length) return null;
  const want = lang.slice(0, 2).toLowerCase();
  const isLang = (t: CaptionTrack, l: string) => (t.languageCode ?? "").toLowerCase().startsWith(l);
  return (
    tracks.find((t) => isLang(t, want) && t.kind !== "asr") ??
    tracks.find((t) => isLang(t, "en") && t.kind !== "asr") ??
    tracks.find((t) => isLang(t, want)) ??
    tracks.find((t) => isLang(t, "en")) ??
    tracks.find((t) => t.kind !== "asr") ??
    tracks[0]
  );
}

/** Caption tracks and details from a player answer (or the
 *  `ytInitialPlayerResponse` on a watch page). */
export function readPlayer(player: unknown): { tracks: CaptionTrack[]; title?: string; author?: string; seconds?: number } {
  const p = player as {
    captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: CaptionTrack[] } };
    videoDetails?: { title?: string; author?: string; lengthSeconds?: string };
  };
  return {
    tracks: p?.captions?.playerCaptionsTracklistRenderer?.captionTracks?.filter((t) => t.baseUrl) ?? [],
    title: p?.videoDetails?.title,
    author: p?.videoDetails?.author,
    seconds: p?.videoDetails?.lengthSeconds ? Number(p.videoDetails.lengthSeconds) : undefined,
  };
}

/** The `ytInitialPlayerResponse` object on a watch page, if any. */
export function playerFromPage(html: string): unknown {
  const at = html.indexOf("ytInitialPlayerResponse");
  if (at < 0) return null;
  const start = html.indexOf("{", at);
  if (start < 0) return null;
  // Find the matching brace, minding strings.
  let depth = 0;
  let inString = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      try {
        return JSON.parse(html.slice(start, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

// A moment to start at, for the next player of that video to appear (set
// when a timestamp link opens the video's note).
let pending: { id: string; seconds: number } | null = null;

/** Sent so a player that's already open jumps to the moment. */
export const SEEK_EVENT = "studyaid-seek";

export function setSeek(id: string, seconds: number) {
  pending = { id, seconds };
  // An open player takes it now; a new one takes it when it appears.
  setTimeout(() => window.dispatchEvent(new CustomEvent(SEEK_EVENT, { detail: { id, seconds } })), 250);
}

export function takeSeek(id: string): number | null {
  if (pending?.id !== id) return null;
  const s = pending.seconds;
  pending = null;
  return s;
}
