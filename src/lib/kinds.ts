// What kind of material a PDF is, so lists of PDFs can show them in folders
// (Textbooks, Worksheets, Graded work, ...). The folders are only shown in
// the app; the files stay where they are. See `crates/studyaid-core/src/kinds.rs`.

import { tr } from "../i18n";
import type { FileKind, TreeNode } from "./types";

export const FILE_KINDS: FileKind[] = ["textbook", "slides", "worksheet", "exam", "graded", "other"];

export function kindLabel(kind: FileKind): string {
  switch (kind) {
    case "textbook":
      return tr("Textbooks");
    case "slides":
      return tr("Lecture slides and notes");
    case "worksheet":
      return tr("Worksheets and homework");
    case "exam":
      return tr("Exams and quizzes");
    case "graded":
      return tr("Graded work");
    default:
      return tr("Other PDFs");
  }
}

/** The name of one kind, for "File as" choices. */
export function kindName(kind: FileKind): string {
  switch (kind) {
    case "textbook":
      return tr("Textbook");
    case "slides":
      return tr("Lecture slides or notes");
    case "worksheet":
      return tr("Worksheet or homework");
    case "exam":
      return tr("Exam or quiz");
    case "graded":
      return tr("Graded work");
    default:
      return tr("Other");
  }
}

export const KIND_ICON: Record<FileKind, string> = {
  textbook: "📚",
  slides: "🗂",
  worksheet: "✏️",
  exam: "📝",
  graded: "✅",
  other: "📁",
};

/** A file kept with an uploaded exam or a worksheet (inside a topic's Exams folder). */
export const isExamFile = (path: string) => /(^|\/)Exams\/(My exams|Past exams|Worksheets)\/[^/]+\/[^/]+$/.test(path);

/** Items in folders by kind, in the usual order, leaving out empty ones. */
export function byKind<T>(items: T[], kindOf: (item: T) => FileKind | undefined): { kind: FileKind; items: T[] }[] {
  return FILE_KINDS.map((kind) => ({ kind, items: items.filter((i) => (kindOf(i) ?? "other") === kind) })).filter((g) => g.items.length > 0);
}

/** Whether a topic's PDFs are worth showing in folders: two or more, or
 *  any kept with its exams (which have no other place in the sidebar). */
export function wantsFolders(pdfs: TreeNode[]): boolean {
  return pdfs.length >= 2 || pdfs.some((p) => isExamFile(p.path));
}
