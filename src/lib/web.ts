// Saving web pages and YouTube videos into the library as notes, so they can
// be read, searched and studied offline. A page keeps its readable part (as
// Firefox's reader view finds it) with its pictures; a video keeps its
// details, an embedded player and, when it has captions, its transcript with
// a link to each moment.

import { api } from "./api";
import { joinPath } from "./paths";
import { htmlToMarkdown } from "./office";
import {
  clock,
  type Cue,
  paragraphs,
  parseCaptions,
  pickTrack,
  playerFromPage,
  readPlayer,
  watchUrl,
  youtubeId,
} from "./youtube";

import { tr } from "../i18n";
/** Most pictures kept from one page. */
const MAX_PICTURES = 40;

export interface Saved {
  path: string;
  kind: "note" | "pdf";
  /** For a video: whether captions were found. */
  transcript?: boolean;
  /** Pictures that couldn't be saved. */
  skipped?: number;
}

export function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Adds https:// when it was left off. */
export function normalizeUrl(input: string): string {
  const t = input.trim();
  if (!t) return t;
  return /^[a-z][a-z0-9+.-]*:/i.test(t) ? t : `https://${t}`;
}

/** A title as a note name: no characters files can't have, not too long. */
export function noteName(title: string) {
  const clean = title
    .replace(/[\\/:*?"<>|#^[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100)
    .trim();
  return clean || "Saved page";
}

/** Creates a note, adding a number to the name when it's taken. */
export async function newNote(topic: string, title: string, text: string) {
  const base = noteName(title);
  for (let n = 1; n < 50; n++) {
    const name = n === 1 ? base : `${base} ${n}`;
    try {
      const path = await api.createNote(topic, name);
      await api.writeNote(path, text);
      return path;
    } catch (e) {
      if (!/exists/i.test(e instanceof Error ? e.message : String(e))) throw e;
    }
  }
  throw new Error(tr("There are too many notes with that name already."));
}

export const yaml = (s: string) => (/^[\w .,()'&-]*$/.test(s) && !/^\s|\s$/.test(s) ? s : JSON.stringify(s));

/** A picture's file type from its first bytes. */
function pictureType(b: Uint8Array): string | null {
  if (b[0] === 0x89 && b[1] === 0x50) return "png";
  if (b[0] === 0xff && b[1] === 0xd8) return "jpg";
  if (b[0] === 0x47 && b[1] === 0x49) return "gif";
  if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 && b[9] === 0x45) return "webp";
  const head = new TextDecoder().decode(b.slice(0, 200)).trimStart();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) return "svg";
  return null;
}

/** The best address for a picture: the largest in its srcset, or its src. */
function pictureUrl(img: HTMLImageElement, base: string): string | null {
  const candidates: { url: string; w: number }[] = [];
  const srcset = img.getAttribute("srcset") ?? img.getAttribute("data-srcset") ?? "";
  for (const part of srcset.split(/,\s+/)) {
    const [u, size] = part.trim().split(/\s+/);
    if (u) candidates.push({ url: u, w: parseFloat(size) || 1 });
  }
  candidates.sort((a, b) => b.w - a.w);
  const src = candidates[0]?.url ?? img.getAttribute("data-src") ?? img.getAttribute("src");
  if (!src || src.startsWith("data:")) return null;
  try {
    return new URL(src, base).toString();
  } catch {
    return null;
  }
}

/** "Osmosis | Science Hub" → "Osmosis": a title without the site's name. */
export function withoutSite(title: string, site: string, url: string): string {
  const parts = title.split(/\s+[|–—·•:-]\s+/);
  if (parts.length < 2) return title;
  const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const host = squash(new URL(url).hostname.replace(/^www\./, "").replace(/\.[a-z]+$/, ""));
  const isSite = (s: string) => {
    const q = squash(s);
    return !!q && (q === squash(site) || host.includes(q) || (q.length > 3 && q.includes(host)));
  };
  const kept = parts.filter((s) => !isSite(s));
  return kept.length && kept.length < parts.length ? kept.join(" - ") : title;
}

/** Saves a web page, a PDF link or a YouTube video into a topic. */
export async function saveLink(topic: string, input: string, onStep?: (what: string) => void): Promise<Saved> {
  const url = normalizeUrl(input);
  const video = youtubeId(url);
  if (video) return saveVideo(topic, video, onStep);
  onStep?.("Loading the page…");
  const res = await api.webFetch({ url });
  if (res.status >= 400) throw new Error(tr("The site answered {status}{v1}.", { status: res.status, v1: res.status === 404 ? " (page not found)" : "" }));
  const type = res.contentType.toLowerCase();
  if (type.includes("pdf") || (!type && /\.pdf($|\?)/i.test(res.url))) {
    onStep?.("Saving the PDF…");
    const bytes = await api.webFetchBytes(res.url);
    const name = decodeURIComponent(new URL(res.url).pathname.split("/").pop() || "Downloaded") .replace(/\.pdf$/i, "");
    const path = await api.addFile(topic, `${noteName(name)}.pdf`, bytes);
    return { path, kind: "pdf" };
  }
  if (type && !/html|xml|text\/plain/.test(type)) throw new Error(tr("That link isn't a web page or a PDF."));
  return savePage(topic, res.url, res.text, onStep);
}

async function savePage(topic: string, url: string, html: string, onStep?: (what: string) => void): Promise<Saved> {
  const { Readability } = await import("@mozilla/readability");
  const doc = new DOMParser().parseFromString(html, "text/html");
  const base = doc.createElement("base");
  base.href = url;
  doc.head.prepend(base);
  const pageTitle = doc.title;
  const article = new Readability(doc, { keepClasses: false }).parse();
  if (!article?.content) throw new Error(tr("Couldn't find the readable part of that page."));
  const site = article.siteName?.trim() || new URL(url).hostname.replace(/^www\./, "");
  const title = withoutSite(article.title?.trim() || pageTitle.trim(), site, url) || new URL(url).hostname;

  const body = new DOMParser().parseFromString(article.content, "text/html").body;
  // Keep the pictures.
  const imgs = [...body.querySelectorAll("img")];
  let skipped = 0;
  let saved = 0;
  for (const img of imgs) {
    const src = pictureUrl(img, url);
    if (!src || saved >= MAX_PICTURES) {
      img.remove();
      if (src) skipped++;
      continue;
    }
    onStep?.(`Saving pictures (${saved + 1})…`);
    try {
      const bytes = await api.webFetchBytes(src);
      const ext = pictureType(bytes);
      if (!ext || bytes.length < 200) throw new Error("not a picture");
      const path = await api.addFile(joinPath(topic, "Attachments"), `${noteName(title)} ${saved + 1}.${ext}`, bytes);
      img.setAttribute("src", `studyaid-embed:${encodeURIComponent(path.split("/").pop()!)}`);
      saved++;
    } catch {
      img.remove();
      skipped++;
    }
  }
  // Links within the page itself don't lead anywhere in a note.
  body.querySelectorAll<HTMLAnchorElement>("a[href]").forEach((a) => {
    const href = a.getAttribute("href") ?? "";
    if (href.startsWith("#") || href.startsWith("javascript:")) a.replaceWith(...a.childNodes);
  });
  onStep?.("Saving the note…");
  const markdown = await htmlToMarkdown(body.innerHTML);
  const byline = article.byline?.trim();
  const text = [
    "---",
    `source: ${url}`,
    `saved: ${today()}`,
    "---",
    `# ${title}`,
    "",
    `*Saved from [${site}](${url}) on ${today()}${byline ? ` · ${byline.replace(/[*_[\]]/g, "")}` : ""}*`,
    "",
    markdown,
    "",
  ].join("\n");
  const path = await newNote(topic, title, text);
  return { path, kind: "note", skipped };
}

// ---- YouTube -------------------------------------------------------------------

/** Reads a video's details and captions, trying YouTube's app interface
 *  first and the watch page second. */
export async function fetchVideo(id: string): Promise<{ cues: Cue[]; title?: string; author?: string; auto?: boolean }> {
  let info: ReturnType<typeof readPlayer> = { tracks: [] };
  try {
    const res = await api.webFetch({
      url: "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip",
      },
      body: JSON.stringify({ context: { client: { clientName: "ANDROID", clientVersion: "20.10.38", androidSdkVersion: 34, hl: "en" } }, videoId: id }),
    });
    if (res.status < 400) info = readPlayer(JSON.parse(res.text));
  } catch {
    // Try the page.
  }
  if (!info.tracks.length) {
    try {
      const page = await api.webFetch({ url: `${watchUrl(id)}&hl=en` });
      const fromPage = readPlayer(playerFromPage(page.text));
      info = { ...fromPage, title: info.title ?? fromPage.title, author: info.author ?? fromPage.author };
    } catch {
      // No captions, then.
    }
  }
  const track = pickTrack(info.tracks);
  let cues: Cue[] = [];
  if (track) {
    for (const fmt of ["json3", ""]) {
      try {
        const u = new URL(track.baseUrl);
        if (fmt) u.searchParams.set("fmt", fmt);
        else u.searchParams.delete("fmt");
        const res = await api.webFetch({ url: u.toString() });
        cues = parseCaptions(res.text);
        if (cues.length) break;
      } catch {
        // Next format.
      }
    }
  }
  return { cues, title: info.title, author: info.author, auto: track?.kind === "asr" };
}

/** Transcript paragraphs, each starting with a link to its moment. */
export function transcriptMarkdown(id: string, cues: Cue[]) {
  return paragraphs(cues)
    .map((p) => `[${clock(p.start)}](${watchUrl(id, p.start)}) ${p.text}`)
    .join("\n\n");
}

async function saveVideo(topic: string, id: string, onStep?: (what: string) => void): Promise<Saved> {
  onStep?.("Loading the video's details…");
  let title: string | undefined;
  let author: string | undefined;
  try {
    const res = await api.webFetch({ url: `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl(id))}&format=json` });
    if (res.status < 400) {
      const o = JSON.parse(res.text) as { title?: string; author_name?: string };
      title = o.title;
      author = o.author_name;
    }
  } catch {
    // The player answer has them too.
  }
  onStep?.("Loading the transcript…");
  const v = await fetchVideo(id).catch(() => ({ cues: [] as Cue[], title: undefined, author: undefined, auto: false }));
  title = title ?? v.title ?? `YouTube video ${id}`;
  author = author ?? v.author;
  const url = watchUrl(id);
  const lines = [
    "---",
    `video: ${url}`,
    ...(author ? [`channel: ${yaml(author)}`] : []),
    `saved: ${today()}`,
    "---",
    `# ${title}`,
    "",
    `![](${url})`,
    "",
    `*${author ? `${author.replace(/[*_[\]]/g, "")} · ` : ""}[Watch on YouTube](${url})*`,
    "",
    "## Transcript",
    "",
    v.cues.length
      ? (v.auto ? "*Captions made automatically by YouTube, so some words may be wrong.*\n\n" : "") + transcriptMarkdown(id, v.cues)
      : NO_TRANSCRIPT,
    "",
  ];
  const path = await newNote(topic, title, lines.join("\n"));
  return { path, kind: "note", transcript: v.cues.length > 0 };
}

export const NO_TRANSCRIPT = "*No captions could be loaded for this video.*";

/** Puts a pasted transcript into a video note, in place of the "no captions" line. */
export async function addTranscript(path: string, id: string, cues: Cue[]) {
  const text = await api.readText(path);
  const md = transcriptMarkdown(id, cues);
  const next = text.includes(NO_TRANSCRIPT) ? text.replace(NO_TRANSCRIPT, md) : `${text.trimEnd()}\n\n## Transcript\n\n${md}\n`;
  await api.writeNote(path, next);
}
