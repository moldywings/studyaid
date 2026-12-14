// Choices for the folder pickers (see components/FolderPicker.tsx): topics,
// PDFs and exams placed in the folders they're kept in.

import type { PickOption } from "../components/FolderPicker";
import { byKind, KIND_ICON, kindLabel, wantsFolders } from "./kinds";
import type { ExamSet, TreeNode } from "./types";

/** Topics as folders, each one pickable. `only` leaves some out (their
 *  topics inside still show, under their folder). */
export function topicPicks(tree: TreeNode[], only?: (path: string) => boolean): PickOption[] {
  const out: PickOption[] = [];
  const walk = (nodes: TreeNode[]) =>
    nodes.forEach((n) => {
      if (n.kind !== "topic") return;
      if (!only || only(n.path)) out.push({ value: n.path, path: n.path.split("/") });
      walk(n.children);
    });
  walk(tree);
  return out;
}

/** Plain paths (like "Biology/Cells") as folders. `base` is cut off the front. */
export function pathPicks(paths: string[], base = ""): PickOption[] {
  return paths.map((p) => {
    const rel = base && p.startsWith(`${base}/`) ? p.slice(base.length + 1) : p === base && base ? p.split("/").pop()! : p;
    return { value: p, path: rel.split("/") };
  });
}

/** Every PDF, in its topic's folder, and in folders by kind (Textbooks,
 *  Worksheets, ...) where a topic has a few. */
export function pdfPicks(tree: TreeNode[], hint?: (path: string) => string | undefined): PickOption[] {
  const out: PickOption[] = [];
  const walk = (nodes: TreeNode[], where: string[]) => {
    const pdfs = nodes.filter((n) => n.kind === "pdf");
    const add = (n: TreeNode, folders: string[]) => out.push({ value: n.path, path: [...folders, n.name], icon: "📕", hint: hint?.(n.path) });
    nodes.forEach((n) => n.kind === "topic" && walk(n.children, [...where, n.name]));
    if (wantsFolders(pdfs)) for (const g of byKind(pdfs, (p) => p.group)) g.items.forEach((n) => add(n, [...where, `${KIND_ICON[g.kind]} ${kindLabel(g.kind)}`]));
    else pdfs.forEach((n) => add(n, where));
  };
  walk(tree, []);
  return out;
}

/** Uploaded exams, in the folders of their topics. */
export function examPicks(exams: ExamSet[], hint?: (e: ExamSet) => string): PickOption[] {
  return exams.map((e) => ({ value: e.path, path: [...e.topic.split("/"), e.name], icon: e.graded ? "✅" : "📝", hint: hint?.(e) }));
}

