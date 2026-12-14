// Renders Obsidian-flavoured Markdown: [[wikilinks]], ![[embeds]],
// ==highlights==, %%comments%%, #nested/tags, callouts, $math$, footnotes,
// task lists and tables. Raw HTML in notes is not rendered, so a note copied
// from the web can't run scripts inside the app.

import MarkdownIt from "markdown-it";
import type StateInline from "markdown-it/lib/rules_inline/state_inline.mjs";
import type StateBlock from "markdown-it/lib/rules_block/state_block.mjs";
import footnote from "markdown-it-footnote";
import katex from "katex";
import { youtubeId, youtubeStart } from "./youtube";

export interface Frontmatter {
  /** Each property with its values (a list has several). */
  props: [string, string[]][];
  body: string;
}

const unquote = (s: string) => s.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");

/** Splits off the properties block. Values are kept as text. */
export function splitFrontmatter(text: string): Frontmatter {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { props: [], body: text };
  const props: [string, string[]][] = [];
  let current: [string, string[]] | null = null;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([^\s:#-][^:]*):\s*(.*)$/.exec(line);
    if (kv) {
      const v = kv[2].trim();
      const list = /^\[(.*)\]$/.exec(v);
      current = [kv[1].trim(), list ? list[1].split(",").map(unquote).filter(Boolean) : v ? [unquote(v)] : []];
      props.push(current);
    } else if (current && /^\s*-\s+/.test(line)) {
      current[1].push(unquote(line.replace(/^\s*-\s+/, "")));
    }
  }
  return { props, body: text.slice(m[0].length) };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function renderMath(tex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(tex, { displayMode, throwOnError: false, trust: false, strict: "ignore" });
  } catch {
    return `<code class="math-error">${escapeHtml(tex)}</code>`;
  }
}

/** "Book, pages 40–48" for `Book.pdf#page=40-48`. */
export function pageLabel(target: string): string | null {
  const m = /^(.*?)\.pdf#pages?=\s*([0-9][0-9 ,\-–]*)$/i.exec(target.trim());
  if (!m) return null;
  const name = m[1].split("/").pop();
  const range = m[2].trim().replace(/\s*[-–]\s*/g, "–").replace(/\s*,\s*/g, ", ");
  return `${name}, ${/[–,]/.test(range) ? "pages" : "page"} ${range}`;
}

// [[Target#heading|Alias]] and ![[file.png|300]]
function wikilinks(md: MarkdownIt) {
  md.inline.ruler.before("link", "wikilink", (state: StateInline, silent: boolean) => {
    const src = state.src;
    let pos = state.pos;
    const embed = src.charCodeAt(pos) === 0x21; /* ! */
    if (embed) pos++;
    if (src.charCodeAt(pos) !== 0x5b || src.charCodeAt(pos + 1) !== 0x5b) return false;
    const end = src.indexOf("]]", pos + 2);
    if (end < 0) return false;
    const inner = src.slice(pos + 2, end);
    if (!inner.trim() || inner.includes("\n") || inner.includes("[[")) return false;
    if (!silent) {
      const bar = inner.indexOf("|");
      const target = (bar >= 0 ? inner.slice(0, bar) : inner).trim();
      const alias = bar >= 0 ? inner.slice(bar + 1).trim() : "";
      const token = state.push(embed ? "wikiembed" : "wikilink", "", 0);
      token.meta = { target, alias };
    }
    state.pos = end + 2;
    return true;
  });
  md.renderer.rules.wikilink = (tokens, idx) => {
    const { target, alias } = tokens[idx].meta as { target: string; alias: string };
    const label = alias || pageLabel(target) || target.replace(/#\^?/, " › ");
    return `<a class="internal-link" href="#" data-target="${escapeHtml(target)}">${escapeHtml(label)}</a>`;
  };
  md.renderer.rules.wikiembed = (tokens, idx) => {
    const { target, alias } = tokens[idx].meta as { target: string; alias: string };
    return `<span class="embed" data-embed="${escapeHtml(target)}" data-size="${escapeHtml(alias)}">${escapeHtml(target)}</span>`;
  };
}

// ==highlight==
function highlights(md: MarkdownIt) {
  md.inline.ruler.before("emphasis", "highlight", (state: StateInline, silent: boolean) => {
    const src = state.src;
    const start = state.pos;
    if (src.charCodeAt(start) !== 0x3d || src.charCodeAt(start + 1) !== 0x3d) return false;
    const end = src.indexOf("==", start + 2);
    if (end < 0 || end === start + 2) return false;
    const content = src.slice(start + 2, end);
    if (/^\s|\s$/.test(content)) return false;
    if (!silent) {
      state.push("mark_open", "mark", 1);
      const oldMax = state.posMax;
      state.pos = start + 2;
      state.posMax = end;
      state.md.inline.tokenize(state);
      state.posMax = oldMax;
      state.push("mark_close", "mark", -1);
    }
    state.pos = end + 2;
    return true;
  });
}

// #tag and #nested/tag (not inside words, not pure numbers)
function tags(md: MarkdownIt) {
  md.inline.ruler.push("tag", (state: StateInline, silent: boolean) => {
    const src = state.src;
    const start = state.pos;
    if (src.charCodeAt(start) !== 0x23) return false;
    if (start > 0 && !/\s|\(/.test(src[start - 1])) return false;
    const m = /^#([\p{L}\p{N}_\-/]+)/u.exec(src.slice(start));
    if (!m || /^\d+$/.test(m[1])) return false;
    if (!silent) {
      const t = state.push("tag", "", 0);
      t.content = m[1];
    }
    state.pos += m[0].length;
    return true;
  });
  md.renderer.rules.tag = (tokens, idx) =>
    `<span class="tag" data-tag="${escapeHtml(tokens[idx].content)}">#${escapeHtml(tokens[idx].content)}</span>`;
}

// $inline$ and $$display$$ math
function math(md: MarkdownIt) {
  md.inline.ruler.after("escape", "math_inline", (state: StateInline, silent: boolean) => {
    const src = state.src;
    const start = state.pos;
    if (src.charCodeAt(start) !== 0x24) return false;
    const display = src.charCodeAt(start + 1) === 0x24;
    const open = display ? 2 : 1;
    let end = start + open;
    for (;;) {
      end = src.indexOf(display ? "$$" : "$", end);
      if (end < 0) return false;
      if (src.charCodeAt(end - 1) === 0x5c) {
        end++;
        continue;
      }
      break;
    }
    const tex = src.slice(start + open, end);
    if (!tex.trim()) return false;
    if (!display && (/^\s/.test(tex) || /\s$/.test(tex) || /^\d/.test(src.slice(end + 1)))) return false;
    if (!silent) {
      const t = state.push(display ? "math_display_inline" : "math_inline", "", 0);
      t.content = tex;
    }
    state.pos = end + open;
    return true;
  });
  md.block.ruler.after("blockquote", "math_block", (state: StateBlock, startLine: number, endLine: number, silent: boolean) => {
    let pos = state.bMarks[startLine] + state.tShift[startLine];
    let max = state.eMarks[startLine];
    if (pos + 2 > max || state.src.slice(pos, pos + 2) !== "$$") return false;
    const firstLine = state.src.slice(pos + 2, max);
    if (silent) return true;
    let content: string;
    let line = startLine;
    if (firstLine.trim().endsWith("$$") && firstLine.trim().length > 2) {
      content = firstLine.trim().slice(0, -2);
    } else {
      const lines = [firstLine];
      let found = false;
      while (++line < endLine) {
        pos = state.bMarks[line] + state.tShift[line];
        max = state.eMarks[line];
        const text = state.src.slice(pos, max);
        if (text.trim().endsWith("$$")) {
          lines.push(text.trim().slice(0, -2));
          found = true;
          break;
        }
        lines.push(text);
      }
      if (!found) return false;
      content = lines.join("\n");
    }
    state.line = line + 1;
    const t = state.push("math_block", "math", 0);
    t.block = true;
    t.content = content;
    t.map = [startLine, state.line];
    return true;
  });
  md.renderer.rules.math_inline = (tokens, idx) => renderMath(tokens[idx].content, false);
  md.renderer.rules.math_display_inline = (tokens, idx) => renderMath(tokens[idx].content, true);
  md.renderer.rules.math_block = (tokens, idx) =>
    `<div class="math-block">${renderMath(tokens[idx].content, true)}</div>\n`;
}

// Single line breaks show as new lines, like Obsidian's default ("strict line breaks" off).
const md = new MarkdownIt({ html: false, linkify: true, breaks: true, typographer: false })
  .use(wikilinks)
  .use(highlights)
  .use(tags)
  .use(math)
  .use(footnote as unknown as (md: MarkdownIt) => void);

// ![](YouTube link) embeds the video, as in Obsidian. Markdown.tsx turns the
// placeholder into a player (or an offline notice).
const defaultImage = md.renderer.rules.image!;
md.renderer.rules.image = (tokens, idx, options, env, self) => {
  const src = tokens[idx].attrGet("src") ?? "";
  const id = youtubeId(src);
  if (id) return `<span class="video-embed" data-video="${id}" data-start="${youtubeStart(src)}"></span>`;
  return defaultImage(tokens, idx, options, env, self);
};

// Code blocks: plugin blocks (such as Dataview) are kept as text, with a
// label so it's clear what they are.
const defaultFence = md.renderer.rules.fence!;
const PLOT_ALIASES = ["graph", "function", "functions", "function-plot", "functionplot", "desmos", "plots"];
md.renderer.rules.fence = (tokens, idx, options, env, self) => {
  const info = tokens[idx].info.trim().split(/\s+/)[0].toLowerCase();
  // Names other tools use for a graph of functions are read as "plot".
  const mermaidLike = /^\s*(graph|flowchart)\s+(TD|TB|LR|RL|BT)\b/.test(tokens[idx].content);
  const lang = PLOT_ALIASES.includes(info) ? (mermaidLike ? "mermaid" : "plot") : info;
  // Graphs: Markdown.tsx draws these. The text stays in the note.
  if (lang === "plot" || lang === "chart")
    return `<div class="${lang}-block" data-src="${escapeHtml(tokens[idx].content)}"><pre class="graph-source">${escapeHtml(tokens[idx].content)}</pre></div>`;
  // Diagrams, molecules, music and TikZ: drawn by Markdown.tsx.
  if (["mermaid", "smiles", "abc", "tikz"].includes(lang))
    return `<div class="rich-block" data-lang="${lang}" data-src="${escapeHtml(tokens[idx].content)}"><pre class="rich-source">${escapeHtml(tokens[idx].content)}</pre></div>`;
  const html = defaultFence(tokens, idx, options, env, self);
  return lang ? `<div class="code-block" data-lang="${escapeHtml(lang)}">${html}</div>` : html;
};

const CALLOUT_ICONS: Record<string, string> = {
  note: "✎", abstract: "≡", summary: "≡", tldr: "≡", info: "ℹ", todo: "☐", tip: "✦", hint: "✦",
  important: "✦", success: "✓", check: "✓", done: "✓", question: "?", help: "?", faq: "?",
  warning: "⚠", caution: "⚠", attention: "⚠", failure: "✗", fail: "✗", missing: "✗",
  danger: "⚡", error: "⚡", bug: "🐞", example: "▤", quote: "❝", cite: "❝",
};

/** Turns `> [!type] Title` blockquotes into callouts and `[ ]` items into checkboxes. */
function enhance(html: string): string {
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, "text/html");
  const root = doc.body.firstElementChild as HTMLElement;
  root.querySelectorAll("blockquote").forEach((bq) => {
    const p = bq.firstElementChild;
    if (!p || p.tagName !== "P") return;
    const m = /^\[!([\w-]+)\]([+-]?)[ \t]*([^\n]*)/.exec(p.innerHTML);
    if (!m) return;
    const type = m[1].toLowerCase();
    const callout = doc.createElement("div");
    callout.className = "callout";
    callout.dataset.callout = type;
    const foldable = m[2] !== "";
    const title = doc.createElement(foldable ? "summary" : "div");
    title.className = "callout-title";
    title.innerHTML = `<span class="callout-icon">${CALLOUT_ICONS[type] ?? "✎"}</span><span>${
      m[3].trim() || type.charAt(0).toUpperCase() + type.slice(1)
    }</span>`;
    const rest = p.innerHTML.slice(m[0].length).replace(/^\n/, "");
    const content = doc.createElement("div");
    content.className = "callout-content";
    if (rest.trim()) {
      const first = doc.createElement("p");
      first.innerHTML = rest;
      content.appendChild(first);
    }
    p.remove();
    while (bq.firstChild) content.appendChild(bq.firstChild);
    if (foldable) {
      const details = doc.createElement("details");
      details.className = "callout";
      details.dataset.callout = type;
      if (m[2] === "+") details.open = true;
      details.append(title, content);
      bq.replaceWith(details);
    } else {
      callout.append(title, content);
      bq.replaceWith(callout);
    }
  });
  root.querySelectorAll("li").forEach((li) => {
    const target = li.firstElementChild?.tagName === "P" ? li.firstElementChild : li;
    const first = target.firstChild;
    if (!first || first.nodeType !== Node.TEXT_NODE) return;
    const m = /^\[([ xX])\]\s/.exec(first.textContent ?? "");
    if (!m) return;
    first.textContent = (first.textContent ?? "").slice(m[0].length);
    const box = doc.createElement("input");
    box.type = "checkbox";
    box.disabled = true;
    if (m[1] !== " ") box.setAttribute("checked", "");
    target.insertBefore(box, target.firstChild);
    li.classList.add("task-list-item");
    if (m[1] !== " ") li.classList.add("is-checked");
  });
  return root.innerHTML;
}

/** Renders a note body (without its properties block) to HTML. */
export function renderMarkdown(text: string): string {
  const withoutComments = text.replace(/%%[\s\S]*?%%/g, "");
  return enhance(md.render(withoutComments));
}

/** Renders a short piece of Markdown, such as one side of a flashcard. */
export function renderSnippet(text: string): string {
  return renderMarkdown(text);
}

/** A Mermaid diagram's place in a note: where its text starts and ends. */
export interface DiagramSpan {
  start: number;
  end: number;
  source: string;
}

/** The Mermaid blocks in a note, in order (including "graph" blocks that hold Mermaid, as they're drawn). */
export function diagramsIn(text: string): DiagramSpan[] {
  const out: DiagramSpan[] = [];
  const re = /^([ \t]*)(`{3,}|~{3,})[ \t]*([\w-]*)[^\n]*\n([\s\S]*?)^[ \t]*\2[ \t]*$/gm;
  for (let m: RegExpExecArray | null; (m = re.exec(text)); ) {
    const lang = m[3].toLowerCase();
    const body = m[4];
    const mermaidLike = /^\s*(graph|flowchart)\s+(TD|TB|LR|RL|BT)\b/.test(body);
    if (lang !== "mermaid" && !(PLOT_ALIASES.includes(lang) && mermaidLike)) continue;
    const start = m.index + m[0].indexOf("\n") + 1;
    out.push({ start, end: start + body.length, source: body });
  }
  return out;
}

