// Shows rendered Markdown and makes its links and embeds work.

import { useEffect, useMemo, useRef } from "react";
import { api } from "../lib/api";
import { openExternal } from "../lib/external";
import { renderMarkdown } from "../lib/markdown";
import { extOf } from "../lib/paths";
import type { WorkspaceActions } from "./Workspace";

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
}: {
  text: string;
  /** The file the Markdown came from, for resolving relative links. */
  sourcePath: string;
  actions?: WorkspaceActions;
  className?: string;
}) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  const ref = useRef<HTMLDivElement>(null);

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
    return () => {
      cancelled = true;
      urls.forEach(URL.revokeObjectURL);
    };
  }, [html, sourcePath]);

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
        } else {
          openExternal(a.href);
        }
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
