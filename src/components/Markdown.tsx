// Shows rendered Markdown and makes its links and embeds work.

import { useEffect, useMemo, useRef } from "react";
import { api } from "../lib/api";
import { openExternal } from "../lib/external";
import { renderMarkdown } from "../lib/markdown";
import { extOf } from "../lib/paths";
import { mountChart, mountPlot, readTable } from "../lib/plot";
import { mountRich } from "../lib/richBlocks";
import { clock, SEEK_EVENT, takeSeek, watchUrl, youtubeId, youtubeStart } from "../lib/youtube";
import type { WorkspaceActions } from "./Workspace";

import { tr } from "../i18n";

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
};

export default function Markdown({
  text,
  sourcePath,
  actions,
  className = "",
  onEditDiagram,
}: {
  text: string;
  /** The file the Markdown came from, for resolving relative links. */
  sourcePath: string;
  actions?: WorkspaceActions;
  className?: string;
  /** Shows an Edit button on each diagram; gets the diagram's text and its place among the diagrams. */
  onEditDiagram?: (source: string, index: number) => void;
}) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  const ref = useRef<HTMLDivElement>(null);
  const editDiagram = useRef(onEditDiagram);
  editDiagram.current = onEditDiagram;
  const canEditDiagrams = !!onEditDiagram;

  // Mark links whose target doesn't exist, and load embedded images.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let cancelled = false;
    const urls: string[] = [];
    el.querySelectorAll<HTMLAnchorElement>("a.internal-link").forEach((a) => {
      api
        .resolveLink(a.dataset.target ?? "", sourcePath)
        .then((p) => !cancelled && a.classList.toggle("is-unresolved", !p))
        .catch(() => {});
    });
    el.querySelectorAll<HTMLElement>(".embed").forEach(async (span) => {
      const target = span.dataset.embed ?? "";
      const path = await api.resolveLink(target, sourcePath).catch(() => null);
      if (cancelled) return;
      if (!path) {
        span.classList.add("is-unresolved");
        return;
      }
      const type = IMAGE_TYPES[extOf(path)];
      if (type) {
        const bytes = await api.readBytes(path).catch(() => null);
        if (!bytes || cancelled) return;
        const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
        urls.push(url);
        const img = document.createElement("img");
        img.src = url;
        img.alt = target;
        const size = /^(\d+)(?:x(\d+))?$/.exec(span.dataset.size ?? "");
        if (size) {
          img.width = Number(size[1]);
          if (size[2]) img.height = Number(size[2]);
        }
        span.replaceChildren(img);
        span.classList.add("is-image");
      } else {
        const link = document.createElement("a");
        link.href = "#";
        link.className = "internal-link embed-link";
        link.dataset.target = target;
        link.textContent = `↳ ${target}`;
        span.replaceChildren(link);
      }
    });
    const stopVideos = [...el.querySelectorAll<HTMLElement>(".video-embed")].map((span) => videoPlayer(span));
    // Function graphs, and charts of the table just above.
    const stopPlots = [...el.querySelectorAll<HTMLElement>(".plot-block")].map((b) => mountPlot(b, b.dataset.src ?? ""));
    const stopRich = [...el.querySelectorAll<HTMLElement>(".rich-block")].map((b) => mountRich(b, b.dataset.lang ?? "", b.dataset.src ?? ""));
    const edits: HTMLElement[] = [];
    if (canEditDiagrams)
      el.querySelectorAll<HTMLElement>('.rich-block[data-lang="mermaid"]').forEach((b, i) => {
        const edit = document.createElement("button");
        edit.className = "small rich-edit";
        edit.textContent = tr("Edit diagram");
        edit.onclick = (e) => {
          e.stopPropagation();
          editDiagram.current?.(b.dataset.src ?? "", i);
        };
        edit.ondblclick = (e) => e.stopPropagation();
        b.append(edit);
        edits.push(edit);
      });
    el.querySelectorAll<HTMLElement>(".chart-block").forEach((b) => {
      let prev = b.previousElementSibling;
      while (prev && prev.tagName !== "TABLE" && !prev.querySelector("table") && !prev.matches(".plot-block, h1, h2, h3, h4, h5, h6, hr")) prev = prev.previousElementSibling;
      const table = prev?.tagName === "TABLE" ? (prev as HTMLTableElement) : (prev?.querySelector("table") ?? null);
      mountChart(b, b.dataset.src ?? "", table ? readTable(table) : null);
    });
    return () => {
      cancelled = true;
      urls.forEach(URL.revokeObjectURL);
      stopVideos.forEach((stop) => stop());
      stopPlots.forEach((stop) => stop());
      stopRich.forEach((stop) => stop());
      edits.forEach((b) => b.remove());
    };
  }, [html, sourcePath, canEditDiagrams]);

  return (
    <div
      ref={ref}
      className={`markdown ${className}`}
      onClick={(e) => {
        const a = (e.target as HTMLElement).closest("a");
        if (!a) return;
        e.preventDefault();
        if (a.classList.contains("internal-link")) {
          actions?.openLink(a.dataset.target ?? "", sourcePath, e.ctrlKey || e.metaKey);
        } else if (a.getAttribute("href")?.startsWith("#")) {
          const id = decodeURIComponent(a.getAttribute("href")!.slice(1));
          ref.current?.querySelector(`[id="${CSS.escape(id)}"]`)?.scrollIntoView({ behavior: "smooth" });
        } else if (youtubeId(a.href) && !a.classList.contains("video-open") && (youtubeStart(a.href) > 0 || /^\d+:\d\d(:\d\d)?$/.test(a.textContent?.trim() ?? ""))) {
          // A link to a moment in a video: play it here when the video is
          // on this page, else in its note, else on YouTube.
          const id = youtubeId(a.href)!;
          const at = youtubeStart(a.href);
          const frame = ref.current?.querySelector<HTMLIFrameElement>(`.video-embed[data-video="${id}"] iframe`);
          if (frame) {
            seekTo(frame, at);
            frame.scrollIntoView({ behavior: "smooth", block: "nearest" });
          } else if (actions) void actions.openVideo(id, at);
          else openExternal(a.href);
        } else {
          openExternal(a.href);
        }
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

function command(frame: HTMLIFrameElement, func: string, args: unknown[] = []) {
  frame.contentWindow?.postMessage(JSON.stringify({ event: "command", func, args }), "*");
}

function seekTo(frame: HTMLIFrameElement, seconds: number) {
  command(frame, "seekTo", [seconds, true]);
  command(frame, "playVideo");
}

/** Turns a video placeholder into a YouTube player with a "link to this
 *  moment" button, or an offline notice. Returns a clean-up function. */
function videoPlayer(span: HTMLElement): () => void {
  const id = span.dataset.video ?? "";
  const start = takeSeek(id) ?? Number(span.dataset.start ?? 0);
  span.replaceChildren();
  if (!navigator.onLine) {
    const p = document.createElement("span");
    p.className = "video-offline";
    p.textContent = "This video needs an internet connection. Its transcript works offline.";
    span.append(p);
    return () => {};
  }
  const frame = document.createElement("iframe");
  const params = new URLSearchParams({ enablejsapi: "1", rel: "0", modestbranding: "1", origin: location.origin });
  if (start > 0) params.set("start", String(Math.floor(start)));
  frame.src = `https://www.youtube-nocookie.com/embed/${id}?${params}`;
  frame.title = "YouTube video";
  frame.allow = "encrypted-media; picture-in-picture; fullscreen";
  frame.allowFullscreen = true;
  frame.referrerPolicy = "strict-origin-when-cross-origin";
  const bar = document.createElement("span");
  bar.className = "video-bar";
  const copy = document.createElement("button");
  copy.className = "small";
  copy.type = "button";
  let now = start;
  const label = () => (copy.textContent = `Copy link to ${clock(now)}`);
  label();
  copy.title = "Copy a link to this moment, to paste into a note, card or question";
  copy.onclick = async (e) => {
    e.stopPropagation();
    const md = `[${clock(now)}](${watchUrl(id, now)})`;
    try {
      await navigator.clipboard.writeText(md);
      copy.textContent = "Copied";
      setTimeout(label, 1200);
    } catch {
      copy.textContent = md;
    }
  };
  const open = document.createElement("a");
  open.href = watchUrl(id, start);
  open.textContent = "Open on YouTube ↗";
  open.className = "small video-open";
  bar.append(copy, open);
  span.append(frame, bar);
  // The player reports where it is once asked to.
  const onMessage = (e: MessageEvent) => {
    if (e.source !== frame.contentWindow || typeof e.data !== "string") return;
    try {
      const data = JSON.parse(e.data) as { event?: string; info?: { currentTime?: number } };
      if (data.event === "infoDelivery" && typeof data.info?.currentTime === "number") {
        now = data.info.currentTime;
        if (copy.textContent !== "Copied") label();
      }
    } catch {
      // Not the player's.
    }
  };
  window.addEventListener("message", onMessage);
  frame.addEventListener("load", () => frame.contentWindow?.postMessage(JSON.stringify({ event: "listening", id, channel: "widget" }), "*"));
  // A timestamp link elsewhere asked for this video while it's open.
  const onSeek = (e: Event) => {
    const { id: want, seconds } = (e as CustomEvent<{ id: string; seconds: number }>).detail;
    if (want !== id || !frame.isConnected) return;
    takeSeek(id);
    frame.dataset.seekedTo = String(seconds);
    seekTo(frame, seconds);
    frame.scrollIntoView({ block: "nearest" });
  };
  window.addEventListener(SEEK_EVENT, onSeek);
  return () => {
    window.removeEventListener("message", onMessage);
    window.removeEventListener(SEEK_EVENT, onSeek);
  };
}
