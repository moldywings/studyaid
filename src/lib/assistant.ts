// The assistant's side of the app: what it's told about the library, a dry
// run of the steps it proposes (so problems show before anything changes),
// and carrying steps out with a record that undoes them.

import { isExamFile } from "./kinds";
import { api } from "./api";
import { readPdfText } from "./searchable";
import { baseName, extOf, joinPath, parentOf, stripExt } from "./paths";
import type { AssistantOp, AssistantStep, QuestionFields, TreeNode } from "./types";

const CHANGES: AssistantOp[] = ["create_topic", "create_note", "append_note", "edit_note", "rename", "move", "reorder", "trash", "add_card", "add_question"];

/** Steps that change the library, which need the student's OK. */
export const changesLibrary = (s: AssistantStep) => CHANGES.includes(s.op);

/** Folder names a topic can't take (they hold StudyAid's own items). */
const RESERVED = ["cards", "questions", "attachments"];
const BAD_NAME = /[\\/:*?"<>|#^[\]]/;

// ---- What the assistant is told -----------------------------------------

/** The library as an indented outline with full paths. */
export function outline(tree: TreeNode[]): string {
  const lines: string[] = [];
  const walk = (nodes: TreeNode[], depth: number) => {
    for (const n of nodes) {
      const pad = "  ".repeat(depth);
      if (n.kind === "topic") {
        const what = depth === 0 ? "subject" : "topic";
        const cards = n.cardCount ? `, ${n.cardCount} card${n.cardCount === 1 ? "" : "s"}` : "";
        const note = n.note ? `, its note: ${n.note}` : "";
        lines.push(`${pad}${n.path}/  (${what}${cards}${note})`);
        walk(n.children, depth + 1);
      } else if (isExamFile(n.path)) {
        // Kept with an uploaded exam; it moves with the exam, not on its own.
        continue;
      } else {
        lines.push(`${pad}${n.path}  (${n.kind}${n.group && n.group !== "other" ? `, ${n.group}` : ""})`);
      }
    }
  };
  walk(tree, 0);
  return lines.length ? lines.join("\n") : "(The library is empty.)";
}

/** What the assistant sees of a note, topic, PDF or text file. A PDF whose
 *  text hasn't been read yet is read here first. */
export async function lookAt(path: string, opts: LookOptions = {}): Promise<string> {
  const seen = await api.look(path, opts.pages);
  if (extOf(path) !== "pdf" || !/hasn't read its text yet/.test(seen)) return seen;
  try {
    const pages = await readPdfText(await api.readBytes(path), opts.onPage, opts.signal);
    await api.savePdfText(path, pages);
    return await api.look(path, opts.pages);
  } catch (e) {
    if (opts.signal?.aborted) throw e;
    return seen;
  }
}

export interface LookOptions {
  /** Called while a PDF's text is read for the first time. */
  onPage?: (done: number, total: number) => void;
  /** Stops reading a PDF. */
  signal?: AbortSignal;
  /** For a PDF, the pages to show ("59-73"). */
  pages?: string;
}

/** What the student has open, with a note's text. */
export async function describeOpen(kind: string | null, path: string | null, opts: LookOptions = {}): Promise<string> {
  if (!kind || path === null) return "";
  switch (kind) {
    case "note":
    case "topic":
    case "pdf":
      // The same view the assistant gets when it looks at something.
      return lookAt(path, opts).catch((e) => {
        if (opts.signal?.aborted) throw e;
        return kind === "topic" ? `The topic page for ${path}/` : `The file ${path}`;
      });
    case "image":
      return `The picture ${path}`;
    case "file":
      return lookAt(path, opts).catch((e) => {
        if (opts.signal?.aborted) throw e;
        return `The file ${path}`;
      });
    case "study":
    case "practice":
      return `Reviewing flashcards in ${path || "all topics"}`;
    case "quiz":
      return `A quiz on ${path}`;
    default:
      return `The ${kind} page`;
  }
}

// ---- Dry run ------------------------------------------------------------

export interface PlannedStep {
  step: AssistantStep;
  /** Plain description, e.g. "Move DNA into Biology/Genetics". */
  label: string;
  /** Why it can't be done, if it can't. */
  problem: string | null;
}

/** A model of the library's paths that steps can be tried against. */
class Library {
  /** Path → whether it's a topic. */
  items = new Map<string, boolean>();
  /** Parent → its topics' names, in sidebar order. */
  order = new Map<string, string[]>();

  constructor(tree: TreeNode[]) {
    const walk = (nodes: TreeNode[], parent: string) => {
      this.order.set(parent, nodes.filter((n) => n.kind === "topic").map((n) => n.name));
      for (const n of nodes) {
        this.items.set(n.path, n.kind === "topic");
        if (n.note) this.items.set(n.note, false);
        if (n.kind === "topic") walk(n.children, n.path);
      }
    };
    walk(tree, "");
  }

  isTopic = (p: string) => p === "" || this.items.get(p) === true;
  exists = (p: string) => this.items.has(p);
  /** Exists, ignoring letter case (the file systems people use mostly do). */
  taken(p: string, except?: string) {
    const low = p.toLowerCase();
    for (const k of this.items.keys()) if (k.toLowerCase() === low && k !== except) return true;
    return false;
  }

  add(p: string, topic: boolean) {
    this.items.set(p, topic);
    if (topic) {
      this.order.set(p, []);
      this.order.set(parentOf(p), [...(this.order.get(parentOf(p)) ?? []), baseName(p)]);
    }
  }

  remove(p: string) {
    for (const k of [...this.items.keys()]) if (k === p || k.startsWith(`${p}/`)) this.items.delete(k);
    for (const k of [...this.order.keys()]) if (k === p || k.startsWith(`${p}/`)) this.order.delete(k);
    const siblings = this.order.get(parentOf(p));
    if (siblings) this.order.set(parentOf(p), siblings.filter((n) => n !== baseName(p)));
  }

  /** Moves or renames, keeping orders. */
  relocate(from: string, to: string, before: string | null) {
    const topic = this.isTopic(from);
    const moved = new Map<string, boolean>();
    const ownNote = `${from}/${baseName(from)}.md`;
    for (const [k, v] of this.items) {
      if (k === ownNote) moved.set(`${to}/${baseName(to)}.md`, v);
      else if (k === from || k.startsWith(`${from}/`)) moved.set(to + k.slice(from.length), v);
    }
    const orders = new Map<string, string[]>();
    for (const [k, v] of this.order) if (k === from || k.startsWith(`${from}/`)) orders.set(to + k.slice(from.length), v);
    const samePlace = parentOf(from) === parentOf(to);
    const oldSiblings = this.order.get(parentOf(from)) ?? [];
    this.remove(from);
    for (const [k, v] of moved) this.items.set(k, v);
    for (const [k, v] of orders) this.order.set(k, v);
    if (!topic) return;
    if (samePlace && before === null) {
      // A rename keeps its place.
      this.order.set(parentOf(to), oldSiblings.map((n) => (n === baseName(from) ? baseName(to) : n)));
      return;
    }
    const names = (this.order.get(parentOf(to)) ?? []).filter((n) => n !== baseName(to));
    const at = before && names.includes(before) ? names.indexOf(before) : names.length;
    names.splice(at, 0, baseName(to));
    this.order.set(parentOf(to), names);
  }
}

/** A topic's own note (Topic/Topic.md), which goes wherever its topic goes. */
const isOwnNote = (p: string) => extOf(p) === "md" && stripExt(baseName(p)) === baseName(parentOf(p));

const shown = (p: string) => (p ? stripExt(p) : "the top level");
const nameOf = (p: string) => stripExt(baseName(p));

function checkName(name: string): string | null {
  if (!name.trim()) return "it has no name";
  if (BAD_NAME.test(name)) return `"${name}" has characters a file name can't have`;
  return null;
}

/** Tries each step in order against the library, describing it and saying
 *  why it can't be done. Steps that can't be done are skipped, and later
 *  steps are tried as if they didn't happen. */
export function plan(steps: AssistantStep[], tree: TreeNode[]): PlannedStep[] {
  const lib = new Library(tree);
  return steps.map((step) => {
    const { path, parent, name } = step;
    let label = "";
    let problem: string | null = null;
    const needs = (p: string, what: "topic" | "item" | "note") => {
      if (problem) return;
      if (what === "topic" ? !lib.isTopic(p) : !lib.exists(p)) problem = `${shown(p)} isn't in your library`;
      else if (what === "note" && extOf(p) !== "md") problem = `${baseName(p)} isn't a note`;
    };
    switch (step.op) {
      case "create_topic": {
        const to = joinPath(parent, name);
        label = parent ? `Create topic ${name} in ${shown(parent)}` : `Create subject ${name}`;
        needs(parent, "topic");
        problem ??= checkName(name);
        if (!problem && RESERVED.includes(name.toLowerCase())) problem = `"${name}" is reserved for StudyAid's own items`;
        if (!problem && lib.taken(to)) problem = `${shown(to)} already exists`;
        if (!problem) lib.add(to, true);
        break;
      }
      case "create_note": {
        const note = name.replace(/\.md$/i, "");
        const to = joinPath(parent, `${note}.md`);
        label = `Create note ${note} in ${shown(parent)}`;
        if (!parent) problem = "notes go inside a subject or topic";
        needs(parent, "topic");
        problem ??= checkName(note);
        if (!problem && lib.taken(to)) problem = `${shown(to)} already exists`;
        if (!problem) lib.add(to, false);
        break;
      }
      case "append_note":
        label = `Add to the note ${nameOf(path)}`;
        needs(path, "note");
        break;
      case "edit_note":
        label = step.text.trim() ? `Change text in the note ${nameOf(path)}` : `Rewrite the note ${nameOf(path)}`;
        needs(path, "note");
        break;
      case "rename": {
        const topic = lib.isTopic(path);
        const e = extOf(path);
        const newName = !topic && e && extOf(name) !== e ? `${name}.${e}` : name;
        const to = joinPath(parentOf(path), newName);
        label = `Rename ${nameOf(path)} to ${stripExt(newName)}`;
        needs(path, "item");
        if (!problem && isOwnNote(path)) problem = "that's its topic's own note; rename the topic instead";
        problem ??= checkName(name);
        if (!problem && to !== path && lib.taken(to, path)) problem = `${shown(to)} already exists`;
        if (!problem) lib.relocate(path, to, null);
        break;
      }
      case "move": {
        const to = joinPath(parent, baseName(path));
        const where = step.before ? `, before ${step.before}` : "";
        label = parent ? `Move ${nameOf(path)} into ${shown(parent)}${where}` : `Make ${nameOf(path)} a subject${where}`;
        needs(path, "item");
        needs(parent, "topic");
        if (!problem && isOwnNote(path)) problem = "that's its topic's own note; it moves with the topic";
        if (!problem && (parent === path || parent.startsWith(`${path}/`))) problem = "a topic can't go inside itself";
        if (!problem && !parent && !lib.isTopic(path)) problem = "files belong inside a subject or topic";
        if (!problem && to !== path && lib.taken(to, path)) problem = `${shown(to)} already exists`;
        if (!problem) lib.relocate(path, to, step.before || null);
        break;
      }
      case "reorder": {
        label = `Put the topics in ${parent ? shown(parent) : "your library"} in this order: ${step.names.join(", ")}`;
        needs(parent, "topic");
        if (!problem) {
          const current = lib.order.get(parent) ?? [];
          const names = step.names.map(baseName).filter((n) => current.includes(n));
          if (!names.length) problem = "none of those topics are there";
          else lib.order.set(parent, [...new Set([...names, ...current])]);
        }
        break;
      }
      case "trash":
        label = `Move ${nameOf(path)} to the trash`;
        needs(path, "item");
        if (!problem && isOwnNote(path)) problem = "that's its topic's own note";
        if (!problem) lib.remove(path);
        break;
      case "open":
        label = `Open ${nameOf(path)}`;
        needs(path, "item");
        break;
      case "study":
        label = path ? `Study the flashcards in ${nameOf(path)}` : "Study all your flashcards";
        needs(path, "topic");
        break;
      case "quiz":
        label = `Start a quiz on ${nameOf(path)}`;
        needs(path, "topic");
        break;
      case "exam":
        label = `Set up an exam on ${step.names.map(nameOf).join(", ")}`;
        for (const t of step.names) needs(t, "topic");
        break;
      case "make_cards":
      case "make_questions":
        label = `Write ${step.op === "make_cards" ? "flashcards" : "practice questions"} from ${nameOf(path)}`;
        needs(path, "note");
        break;
      case "add_card":
        label = `Add a flashcard to ${nameOf(parent)}`;
        if (!parent) problem = "cards go inside a subject or topic";
        needs(parent, "topic");
        if (!problem && !step.answer.trim()) problem = "it has no back";
        break;
      case "add_question":
        label = `Add a practice question to ${nameOf(parent)}`;
        if (!parent) problem = "questions go inside a subject or topic";
        needs(parent, "topic");
        if (!problem && !step.answer.trim()) problem = "it has no answer";
        if (!problem && step.names.length && !step.names.includes(step.answer)) problem = "its answer isn't one of the choices";
        break;
    }
    return { step, label, problem };
  });
}

// ---- Changing a note's text ---------------------------------------------

/** Whether `at` falls inside a [[link]] on its line. */
function inLink(text: string, at: number): boolean {
  const lineStart = text.lastIndexOf("\n", at - 1) + 1;
  const before = text.slice(lineStart, at);
  return before.lastIndexOf("[[") > before.lastIndexOf("]]");
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Replaces every place `find` appears in `text` with `replace`, leaving
 *  places inside an existing [[link]] alone (unless `find` is itself part of
 *  a link). An empty `find` replaces the whole text. When `find` isn't there
 *  exactly, it's tried again with any run of spaces and line breaks matching
 *  any other, since a model copying a passage often changes those. */
export function editText(text: string, find: string, replace: string): { text: string; count: number } {
  if (!find.trim()) return { text: replace.endsWith("\n") ? replace : `${replace}\n`, count: 1 };
  const linky = find.includes("[[") || find.includes("]]");
  const run = (re: RegExp) => {
    let count = 0;
    const out = text.replace(re, (hit: string, ...rest: unknown[]) => {
      const at = rest[rest.length - 2] as number;
      if (!linky && inLink(text, at)) return hit;
      count++;
      return replace;
    });
    return { text: out, count };
  };
  const exact = run(new RegExp(escapeRe(find), "g"));
  if (exact.count) return exact;
  const words = find.trim().split(/\s+/).map(escapeRe);
  return run(new RegExp(words.join("\\s+"), "g"));
}

/** Tries each edit_note step against the notes' current text, in order with
 *  the other steps that write notes, saying how many places change or why it
 *  can't be done. Expects the steps the student has ticked, already planned. */
export async function checkEdits(steps: PlannedStep[]): Promise<PlannedStep[]> {
  if (!steps.some((s) => s.step.op === "edit_note" && !s.problem)) return steps;
  const notes = new Map<string, string | null>();
  const current = async (p: string) => {
    if (!notes.has(p)) notes.set(p, await api.readText(p).catch(() => null));
    return notes.get(p)!;
  };
  const out: PlannedStep[] = [];
  for (const planned of steps) {
    const s = planned.step;
    if (planned.problem) {
      out.push(planned);
      continue;
    }
    if (s.op === "create_note") {
      const name = s.name.replace(/\.md$/i, "");
      notes.set(joinPath(s.parent, `${name}.md`), s.text.trim() ? `# ${name}\n\n${s.text.trim()}\n` : "");
    } else if (s.op === "append_note") {
      const old = await current(s.path);
      if (old !== null) notes.set(s.path, `${old.trimEnd()}\n\n${s.text.trim()}\n`);
    } else if (s.op === "edit_note") {
      const old = await current(s.path);
      if (old === null) {
        // Can't read it now (say, it's renamed by an earlier step); carrying it out will tell.
        out.push(planned);
        continue;
      }
      const r = editText(old, s.text, s.answer);
      if (!r.count) {
        const linked = s.text.trim() && new RegExp(escapeRe(s.text.trim())).test(old);
        out.push({ ...planned, problem: linked ? "that text is only inside links already" : "the note doesn't have that text" });
        continue;
      }
      notes.set(s.path, r.text);
      out.push(r.count > 1 ? { ...planned, label: `${planned.label} (${r.count} places)` } : planned);
      continue;
    }
    out.push(planned);
  }
  return out;
}

// ---- Carrying steps out --------------------------------------------------

/** How to reverse one change. */
export type UndoEntry =
  | { kind: "trash"; path: string }
  | { kind: "write"; path: string; content: string }
  | { kind: "rename"; path: string; name: string }
  | { kind: "move"; path: string; parent: string; before: string | null }
  | { kind: "order"; parent: string; names: string[] }
  | { kind: "restore"; trashed: string; to: string };

export interface ApplyResult {
  undo: UndoEntry[];
  done: number;
  /** The first step that failed, and why; the rest weren't tried. */
  error: string | null;
  /** Paths renamed or moved, in order, so open tabs can follow. */
  moves: { from: string; to: string }[];
  /** Paths moved to the trash. */
  trashed: string[];
}

async function topicsIn(parent: string): Promise<string[]> {
  const find = (nodes: TreeNode[], p: string): TreeNode[] | null => {
    if (p === "") return nodes;
    for (const n of nodes) {
      if (n.path === p) return n.children;
      const hit = find(n.children, p);
      if (hit) return hit;
    }
    return null;
  };
  return (find(await api.tree(), parent) ?? []).filter((n) => n.kind === "topic").map((n) => n.name);
}

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

/** A practice question from an add_question step: multiple choice when it
 *  lists choices, true/false for a true or false answer, else short answer. */
export function questionFields(s: AssistantStep): QuestionFields {
  const base = { prompt: s.text.trim(), choices: [], answer: "", explanation: "", variables: [], conditions: [], decimals: null, unit: null };
  const answer = s.answer.trim();
  if (s.names.length) return { ...base, kind: "multiple-choice", choices: s.names.map((text) => ({ text, correct: text === answer })) };
  if (/^(true|false)$/i.test(answer)) return { ...base, kind: "true-false", answer: answer.toLowerCase() };
  return { ...base, kind: "short-answer", answer };
}

/** Carries out the library changes in order. Stops at the first failure;
 *  the undo record covers everything done before it. */
export async function applyChanges(steps: AssistantStep[]): Promise<ApplyResult> {
  const r: ApplyResult = { undo: [], done: 0, error: null, moves: [], trashed: [] };
  for (const s of steps) {
    try {
      switch (s.op) {
        case "create_topic": {
          const p = await api.createTopic(s.parent, s.name);
          r.undo.push({ kind: "trash", path: p });
          break;
        }
        case "create_note": {
          const name = s.name.replace(/\.md$/i, "");
          const p = await api.createNote(s.parent, name);
          r.undo.push({ kind: "trash", path: p });
          if (s.text.trim()) await api.writeNote(p, `# ${name}\n\n${s.text.trim()}\n`);
          break;
        }
        case "append_note": {
          const old = await api.readText(s.path);
          await api.writeNote(s.path, `${old.trimEnd()}\n\n${s.text.trim()}\n`);
          r.undo.push({ kind: "write", path: s.path, content: old });
          break;
        }
        case "edit_note": {
          const old = await api.readText(s.path);
          const e = editText(old, s.text, s.answer);
          if (!e.count) throw new Error(`${nameOf(s.path)} no longer has the text to change`);
          await api.writeNote(s.path, e.text);
          r.undo.push({ kind: "write", path: s.path, content: old });
          break;
        }
        case "rename": {
          const to = await api.rename(s.path, s.name);
          if (to !== s.path) {
            r.undo.push({ kind: "rename", path: to, name: stripExt(baseName(s.path)) });
            r.moves.push({ from: s.path, to });
          }
          break;
        }
        case "move": {
          const from = parentOf(s.path);
          const siblings = await topicsIn(from);
          const next = siblings[siblings.indexOf(baseName(s.path)) + 1] ?? null;
          const order = await topicsIn(s.parent);
          const to = await api.move(s.path, s.parent, s.before || null);
          if (to === s.path) {
            // Only its place among its siblings changed.
            r.undo.push({ kind: "order", parent: s.parent, names: order });
          } else {
            r.undo.push({ kind: "move", path: to, parent: from, before: next });
            r.moves.push({ from: s.path, to });
          }
          break;
        }
        case "reorder": {
          const old = await topicsIn(s.parent);
          const names = s.names.map(baseName).filter((n) => old.includes(n));
          await api.setOrder(s.parent, [...new Set([...names, ...old])]);
          r.undo.push({ kind: "order", parent: s.parent, names: old });
          break;
        }
        case "add_card": {
          const card = await api.saveCard({ path: null, topic: s.parent, front: s.text.trim(), back: s.answer.trim(), source: null });
          r.undo.push({ kind: "trash", path: card.path });
          break;
        }
        case "add_question": {
          const q = await api.saveQuestion({ ...questionFields(s), path: null, topic: s.parent, source: null });
          r.undo.push({ kind: "trash", path: q.path });
          break;
        }
        case "trash": {
          const t = await api.trash(s.path);
          r.undo.push({ kind: "restore", trashed: t, to: s.path });
          r.trashed.push(s.path);
          break;
        }
        default:
          continue;
      }
      r.done++;
    } catch (e) {
      r.error = message(e);
      break;
    }
  }
  return r;
}

/** Reverses changes, newest first. Carries on past a failure and returns
 *  what couldn't be undone. */
export async function undoChanges(undo: UndoEntry[]): Promise<{ errors: string[]; moves: { from: string; to: string }[] }> {
  const errors: string[] = [];
  const moves: { from: string; to: string }[] = [];
  for (const u of [...undo].reverse()) {
    try {
      switch (u.kind) {
        case "trash":
          await api.trash(u.path);
          break;
        case "write":
          await api.writeNote(u.path, u.content);
          break;
        case "rename":
          moves.push({ from: u.path, to: await api.rename(u.path, u.name) });
          break;
        case "move":
          moves.push({ from: u.path, to: await api.move(u.path, u.parent, u.before) });
          break;
        case "order":
          await api.setOrder(u.parent, u.names);
          break;
        case "restore":
          await api.restoreTrashed(u.trashed, u.to);
          break;
      }
    } catch (e) {
      errors.push(message(e));
    }
  }
  return { errors, moves };
}
