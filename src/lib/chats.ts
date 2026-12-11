// Importing a study chat held with another AI (ChatGPT walking you through
// an assignment, say). The chat is saved as a note in a topic, and your AI
// reads it for what you struggled with and what you got right, which then
// count in the weak-areas view.

import { ai, api } from "./api";
import type { ChatPoint, ChatReview, TreeNode } from "./types";
import { newNote, today, yaml } from "./web";

import { tr } from "../i18n";
/** Characters of chat read in one request (matches the desktop side). */
export const PART_CHARS = 60_000;

export interface Turn {
  role: "you" | "ai";
  text: string;
}

export interface Chat {
  /** Who the other AI is, for the note ("ChatGPT", or "AI" when unknown). */
  with: string;
  /** The chat as turns, when who said what could be told apart. */
  turns: Turn[] | null;
  /** The chat as text, as sent to the AI. */
  text: string;
  title?: string;
  source?: string;
}

// ---- Reading what was pasted -------------------------------------------

const SPEAKER = /^(?:(you|user|me|student)|(chatgpt|assistant|gpt-?[\w.-]*|claude|gemini|copilot|ai|tutor))(?: said)?:\s*(.*)$/i;

/** A chat copied from the AI's app or website. Lines like "You said:" and
 *  "ChatGPT said:" (what ChatGPT's site gives when you copy the whole
 *  chat) or "User:" / "Assistant:" split it into turns. */
export function parsePastedChat(input: string): Chat {
  const text = input.replace(/\r\n?/g, "\n").trim();
  const turns: Turn[] = [];
  let names = new Set<string>();
  for (const line of text.split("\n")) {
    const m = SPEAKER.exec(line.trim());
    if (m) {
      turns.push({ role: m[1] ? "you" : "ai", text: m[3] });
      if (m[2]) names.add(m[2]);
      continue;
    }
    if (turns.length) turns[turns.length - 1].text += `\n${line}`;
    else turns.push({ role: "you", text: line });
  }
  const clean = turns.map((t) => ({ ...t, text: t.text.trim() })).filter((t) => t.text);
  const split = clean.some((t) => t.role === "ai") && clean.some((t) => t.role === "you");
  names = new Set([...names].map((n) => n.toLowerCase()));
  const who = names.has("chatgpt") || [...names].some((n) => n.startsWith("gpt")) ? "ChatGPT" : names.has("claude") ? "Claude" : names.has("gemini") ? "Gemini" : names.has("copilot") ? "Copilot" : "AI";
  return split ? withText({ with: who, turns: clean }) : { with: "AI", turns: null, text };
}

function withText(c: Omit<Chat, "text">): Chat {
  const text = (c.turns ?? []).map((t) => `${t.role === "you" ? "Student" : c.with}: ${t.text}`).join("\n\n");
  return { ...c, text };
}

/** Whether what was pasted is just a link. */
export function pastedLink(input: string): string | null {
  const t = input.trim();
  return /^https?:\/\/\S+$/i.test(t) ? t : null;
}

export function isChatGptShare(url: string) {
  try {
    const u = new URL(url);
    return /(^|\.)(chatgpt\.com|chat\.openai\.com)$/.test(u.hostname) && /^\/(?:g\/[^/]+\/)?share\//.test(u.pathname);
  } catch {
    return false;
  }
}

// ---- Reading a ChatGPT share link ---------------------------------------

/** Turns a React Router "turbo-stream" (how ChatGPT's pages carry their
 *  data) back into values: a flat list where objects and arrays refer to
 *  other entries by position. Every entry is returned, so the messages can
 *  be found wherever they sit. */
export function decodeTurboStream(stream: string): unknown[] {
  const values: unknown[] = [];
  for (const raw of stream.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    // Later chunks (deferred data) look like P12:[...].
    const body = line.replace(/^[A-Z]\d+:/, "");
    try {
      const v = JSON.parse(body);
      if (Array.isArray(v)) values.push(...v);
    } catch {
      // Not data.
    }
  }
  const memo = new Map<number, unknown>();
  const at = (i: unknown, depth: number): unknown => {
    if (typeof i !== "number" || !Number.isInteger(i)) return null;
    if (i < 0) return null; // undefined, null, NaN and the like
    if (memo.has(i)) return memo.get(i);
    const v = values[i];
    if (v === null || typeof v !== "object") return v;
    if (depth > 200) return null;
    if (Array.isArray(v)) {
      if (typeof v[0] === "string") {
        // A typed value: ["D", ms] is a date; the rest aren't needed.
        const out = v[0] === "D" ? Number(v[1]) / 1000 : null;
        memo.set(i, out);
        return out;
      }
      const arr: unknown[] = [];
      memo.set(i, arr);
      for (const j of v) arr.push(at(j, depth + 1));
      return arr;
    }
    const obj: Record<string, unknown> = {};
    memo.set(i, obj);
    for (const [k, j] of Object.entries(v as Record<string, unknown>)) {
      const key = k.startsWith("_") ? values[Number(k.slice(1))] : k;
      if (typeof key === "string") obj[key] = at(j, depth + 1);
    }
    return obj;
  };
  return values.map((_, i) => at(i, 0));
}

interface FoundMessage {
  id: string;
  role: "you" | "ai";
  text: string;
  time: number | null;
  order: number;
}

/** Finds chat messages (objects with an author's role and content parts)
 *  anywhere in some data. */
function collectMessages(root: unknown, out: Map<string, FoundMessage>) {
  const seen = new Set<object>();
  const walk = (v: unknown, depth: number) => {
    if (!v || typeof v !== "object" || seen.has(v) || depth > 60) return;
    seen.add(v);
    if (Array.isArray(v)) {
      v.forEach((x) => walk(x, depth + 1));
      return;
    }
    const o = v as Record<string, unknown>;
    const author = o.author as { role?: unknown } | undefined;
    const content = o.content as { parts?: unknown; text?: unknown; content_type?: unknown } | undefined;
    const role = typeof author?.role === "string" ? author.role : null;
    if (role && content && typeof content === "object") {
      const meta = o.metadata as { is_visually_hidden_from_conversation?: unknown } | undefined;
      const parts = Array.isArray(content.parts) ? content.parts.filter((p): p is string => typeof p === "string") : typeof content.text === "string" ? [content.text] : [];
      const text = parts.join("\n\n").trim();
      if ((role === "user" || role === "assistant") && text && !meta?.is_visually_hidden_from_conversation && (content.content_type ?? "text") !== "code") {
        const id = typeof o.id === "string" ? o.id : `${role}:${text.slice(0, 200)}`;
        if (!out.has(id))
          out.set(id, { id, role: role === "user" ? "you" : "ai", text, time: typeof o.create_time === "number" ? o.create_time : null, order: out.size });
      }
    }
    for (const x of Object.values(o)) walk(x, depth + 1);
  };
  walk(root, 0);
}

/** The chat on a ChatGPT share page, or null when it can't be found. */
export function sharedChat(html: string): { title?: string; turns: Turn[] } | null {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const title = (doc.querySelector('meta[property="og:title"]')?.getAttribute("content") ?? doc.title ?? "")
    .replace(/^ChatGPT\s*[-–|:]\s*/i, "")
    .replace(/\s*[-–|]\s*ChatGPT$/i, "")
    .trim();
  const named = (turns: Turn[]) => ({ title: title && !/^chatgpt$/i.test(title) ? title : undefined, turns });

  // The data the page is built from.
  const found = new Map<string, FoundMessage>();
  const chunks: string[] = [];
  doc.querySelectorAll("script").forEach((s) => {
    const text = s.textContent ?? "";
    if (s.id === "__NEXT_DATA__" || s.type === "application/json") {
      try {
        collectMessages(JSON.parse(text), found);
      } catch {
        // Not JSON.
      }
    }
    for (const m of text.matchAll(/\.enqueue\(\s*("(?:[^"\\]|\\.)*")\s*\)/g)) {
      try {
        chunks.push(JSON.parse(m[1]) as string);
      } catch {
        // Not a string.
      }
    }
  });
  if (chunks.length) collectMessages(decodeTurboStream(chunks.join("\n")), found);
  if (found.size) {
    const list = [...found.values()];
    if (list.every((m) => m.time !== null)) list.sort((a, b) => a.time! - b.time! || a.order - b.order);
    return named(list.map((m) => ({ role: m.role, text: m.text })));
  }

  // Messages shown on the page.
  const shown = [...doc.querySelectorAll("[data-message-author-role]")]
    .map((el) => ({ role: el.getAttribute("data-message-author-role") === "user" ? ("you" as const) : ("ai" as const), text: (el as HTMLElement).innerText ?? el.textContent ?? "" }))
    .map((t) => ({ ...t, text: t.text.trim() }))
    .filter((t) => t.text);
  return shown.length ? named(shown) : null;
}

const CANT_READ_LINK =
  "That link's chat couldn't be read. In ChatGPT, open the chat, select everything from your first message to the last answer, copy it, and paste it here instead.";

/** Reads a chat from what was pasted: a ChatGPT share link or the text. */
export async function readChat(input: string): Promise<Chat> {
  const link = pastedLink(input);
  if (!link) return parsePastedChat(input);
  if (!isChatGptShare(link)) throw new Error(tr("Only ChatGPT share links can be read. For other AIs, copy the chat itself and paste it here."));
  let page;
  try {
    page = await api.webFetch({ url: link });
  } catch {
    throw new Error(CANT_READ_LINK);
  }
  if (page.status === 404) throw new Error(tr("ChatGPT says that shared chat doesn't exist. Check the link, or whether sharing was turned off."));
  const got = page.status < 400 ? sharedChat(page.text) : null;
  if (!got?.turns.length) throw new Error(CANT_READ_LINK);
  return { ...withText({ with: "ChatGPT", turns: got.turns }), title: got.title, source: link };
}

// ---- The library, for the AI --------------------------------------------

/** Every topic's path. */
export function topicPaths(tree: TreeNode[]): string[] {
  const out: string[] = [];
  const walk = (nodes: TreeNode[]) =>
    nodes.forEach((n) => {
      if (n.kind !== "topic") return;
      out.push(n.path);
      walk(n.children);
    });
  walk(tree);
  return out;
}

/** The subjects and topics as an indented outline (no files). */
export function topicOutline(tree: TreeNode[]): string {
  const lines: string[] = [];
  const walk = (nodes: TreeNode[], depth: number) =>
    nodes.forEach((n) => {
      if (n.kind !== "topic") return;
      lines.push(`${"  ".repeat(depth)}${n.path}/`);
      walk(n.children, depth + 1);
    });
  walk(tree, 0);
  return lines.length ? lines.join("\n") : "(The library has no topics yet.)";
}

/** The chat in parts the AI can read in one go each, cut between turns
 *  where possible. */
export function chatParts(text: string): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > PART_CHARS) {
    let end = rest.lastIndexOf("\n\n", PART_CHARS);
    if (end < PART_CHARS / 2) end = rest.lastIndexOf("\n", PART_CHARS);
    if (end < PART_CHARS / 2) end = PART_CHARS;
    out.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/** Puts the AI's readings of each part together. */
export function mergeReviews(parts: ChatReview[]): ChatReview {
  const topics = new Map<string, number>();
  parts.forEach((p) => p.topic && topics.set(p.topic, (topics.get(p.topic) ?? 0) + 1));
  const topic = [...topics.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
  const seen = new Set<string>();
  const points: ChatPoint[] = [];
  for (const p of parts.flatMap((r) => r.points)) {
    const key = `${p.kind}:${p.point.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    points.push(p);
  }
  return {
    title: parts.find((p) => p.title)?.title ?? "",
    topic,
    summary: parts
      .map((p) => p.summary)
      .filter(Boolean)
      .join(" "),
    points,
  };
}

// ---- Saving --------------------------------------------------------------

/** A heading in the other AI's answer, demoted so it sits under the note's
 *  own headings. */
const demote = (s: string) => s.replace(/^(#{1,6})\s/gm, (_, h: string) => `${"#".repeat(Math.min(6, h.length + 3))} `);

export function chatNote(chat: Chat, review: ChatReview, topic: string): string {
  const fm = ["---", `chat: ${yaml(chat.with)}`];
  if (chat.source) fm.push(`source: ${chat.source}`);
  fm.push(`imported: ${today()}`, "---");
  const title = review.title || chat.title || "Study chat";
  const lines = [...fm, `# ${title}`, ""];
  if (review.summary) lines.push(review.summary, "");
  const where = (p: ChatPoint) => (p.topic && p.topic !== topic ? ` *(${p.topic.split("/").pop()})*` : "");
  const struggles = review.points.filter((p) => p.kind === "struggle");
  const strengths = review.points.filter((p) => p.kind === "strength");
  if (struggles.length) {
    lines.push("## Where I struggled", "");
    struggles.forEach((p) => lines.push(`- **${p.point}**${where(p)}${p.detail ? `: ${p.detail}` : ""}`));
    lines.push("");
  }
  if (strengths.length) {
    lines.push("## What went well", "");
    strengths.forEach((p) => lines.push(`- **${p.point}**${where(p)}${p.detail ? `: ${p.detail}` : ""}`));
    lines.push("");
  }
  lines.push(`## The chat${chat.with !== "AI" ? ` with ${chat.with}` : ""}`, "");
  if (chat.turns) {
    for (const t of chat.turns) lines.push(`**${t.role === "you" ? "Me" : chat.with}:** ${demote(t.text)}`, "");
  } else lines.push(demote(chat.text), "");
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

/** What the weak points are, as material for making cards or questions. */
export function weakMaterial(review: ChatReview): string {
  return review.points
    .filter((p) => p.kind === "struggle")
    .map((p) => `${p.point}${p.detail ? `: ${p.detail}` : ""}`)
    .join("\n\n");
}

/** Saves the chat as a note in `topic` and logs its points. Points the AI
 *  couldn't place go under `topic`. */
export async function saveChat(chat: Chat, review: ChatReview, topic: string): Promise<string> {
  const points = review.points.map((p) => ({ ...p, topic: p.topic || topic }));
  const fixed = { ...review, points };
  const path = await newNote(topic, fixed.title || chat.title || `Chat ${today()}`, chatNote(chat, fixed, topic));
  await api.logChatPoints(path, points);
  return path;
}

/** Works out the most a chat could cost to read, part by part. */
export async function estimateChat(parts: string[], library: string, topic: string) {
  let cost = 0;
  let remaining: number | null = null;
  for (let i = 0; i < parts.length; i++) {
    const est = await ai.estimateReviewChat(parts[i], library, topic, i + 1, parts.length);
    cost += est.maxCostUsd;
    remaining = est.remainingUsd;
  }
  return { cost, remaining };
}
