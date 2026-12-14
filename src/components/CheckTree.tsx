// Ticking topics in a long library: subjects and topics as folders you open
// and close, each with a checkbox. Folders holding a ticked topic start open.

import { useState, type ReactElement } from "react";
import type { TreeNode } from "../lib/types";

import { tr } from "../i18n";

export default function CheckTree({
  tree,
  checked,
  disabled,
  onToggle,
  className,
}: {
  tree: TreeNode[];
  checked: (path: string) => boolean;
  /** Ticked because a folder holding it is (so it can't be unticked alone). */
  disabled?: (path: string) => boolean;
  onToggle: (path: string) => void;
  className?: string;
}) {
  const [open, setOpen] = useState<Set<string>>(() => {
    // Open the folders above anything ticked.
    const out = new Set<string>();
    const walk = (nodes: TreeNode[]) =>
      nodes.forEach((n) => {
        if (n.kind !== "topic") return;
        if (checked(n.path)) {
          const parts = n.path.split("/");
          for (let i = 1; i < parts.length; i++) out.add(parts.slice(0, i).join("/"));
        }
        walk(n.children);
      });
    walk(tree);
    return out;
  });
  const toggleOpen = (path: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (s.has(path)) {
        for (const k of s) if (k === path || k.startsWith(`${path}/`)) n.delete(k);
      } else n.add(path);
      return n;
    });

  const render = (nodes: TreeNode[], depth: number): ReactElement[] =>
    nodes
      .filter((n) => n.kind === "topic")
      .flatMap((n) => {
        const kids = n.children.some((c) => c.kind === "topic");
        const isOpen = open.has(n.path);
        return [
          <div key={n.path} className="check-tree-row" style={{ paddingLeft: depth * 16 }}>
            {kids ? (
              <button type="button" className={`tree-caret${isOpen ? " is-open" : ""}`} aria-label={isOpen ? tr("Collapse") : tr("Expand")} onClick={() => toggleOpen(n.path)}>
                ›
              </button>
            ) : (
              <span className="folder-picker-caret-space" />
            )}
            <label className="checkbox">
              <input type="checkbox" checked={checked(n.path)} disabled={disabled?.(n.path)} onChange={() => onToggle(n.path)} />
              <span>{n.name}</span>
            </label>
          </div>,
          ...(kids && isOpen ? render(n.children, depth + 1) : []),
        ];
      });

  return <div className={`check-tree${className ? ` ${className}` : ""}`}>{render(tree, 0)}</div>;
}
