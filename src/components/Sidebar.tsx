import { useCallback, useEffect, useState, type MouseEvent } from "react";
import type { AiStatus, TreeNode, VaultInfo } from "../lib/types";
import { stripExt } from "../lib/paths";
import type { WorkspaceActions } from "./Workspace";
import { ContextMenu, type MenuEntry } from "./ContextMenu";
import { SpendingBar } from "./Ai";

const ICONS: Record<TreeNode["kind"], string> = {
  topic: "",
  note: "📝",
  pdf: "📕",
  image: "🖼",
  other: "📄",
};

function loadExpanded(vault: string): Set<string> {
  try {
    const raw = localStorage.getItem(`studyaid.expanded:${vault}`);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

export default function Sidebar({
  vault,
  tree,
  activePath,
  actions,
  onSearch,
  onSettings,
  onCloseVault,
  canSwitchVault,
  aiStatus,
}: {
  vault: VaultInfo;
  tree: TreeNode[];
  activePath: string | null;
  actions: WorkspaceActions;
  onSearch: () => void;
  onSettings: () => void;
  onCloseVault: () => void;
  canSwitchVault: boolean;
  aiStatus: AiStatus | null;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(() => loadExpanded(vault.path));
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuEntry[] } | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(`studyaid.expanded:${vault.path}`, JSON.stringify([...expanded]));
    } catch {
      /* storage may be unavailable */
    }
  }, [expanded, vault.path]);

  // Reveal the open item in the tree.
  useEffect(() => {
    if (!activePath) return;
    const parts = activePath.split("/");
    setExpanded((prev) => {
      const next = new Set(prev);
      let changed = false;
      for (let i = 1; i < parts.length; i++) {
        const p = parts.slice(0, i).join("/");
        if (!next.has(p)) {
          next.add(p);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [activePath]);

  const toggle = useCallback((path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const openMenu = (e: MouseEvent, node: TreeNode) => {
    e.preventDefault();
    e.stopPropagation();
    const items: MenuEntry[] =
      node.kind === "topic"
        ? [
            { label: "New topic inside", onClick: () => actions.newTopic(node.path) },
            { label: "New note", onClick: () => actions.newNote(node.path) },
            { label: "Add flashcard", onClick: () => actions.editCard({ topic: node.path }) },
            { label: "Add question", onClick: () => actions.editQuestion({ topic: node.path }) },
            { label: "Import PDFs or images…", onClick: () => actions.importInto(node.path) },
            "separator",
            { label: "Study flashcards", onClick: () => actions.study(node.path) },
            { label: "Practice all cards", onClick: () => actions.practice(node.path) },
            { label: "Quiz", onClick: () => actions.quiz(node.path) },
            { label: "Exam on this topic", onClick: () => actions.exam([node.path]) },
            { label: "Open in new tab", onClick: () => actions.open(node.path, { newTab: true, kind: "topic" }) },
            "separator",
            { label: "Rename", onClick: () => actions.rename(node.path) },
            { label: "Move to trash", danger: true, onClick: () => actions.trash(node.path) },
          ]
        : [
            { label: "Open in new tab", onClick: () => actions.open(node.path, { newTab: true }) },
            { label: "Rename", onClick: () => actions.rename(node.path) },
            "separator",
            { label: "Move to trash", danger: true, onClick: () => actions.trash(node.path) },
          ];
    setMenu({ x: e.clientX, y: e.clientY, items });
  };

  const renderNode = (node: TreeNode, depth: number) => {
    const isTopic = node.kind === "topic";
    const isOpen = expanded.has(node.path);
    const isActive = activePath === node.path;
    const label = node.kind === "note" ? stripExt(node.name) : node.name;
    return (
      <li key={node.path}>
        <div
          className={`tree-row${isActive ? " is-active" : ""}${isTopic ? " is-topic" : ""}`}
          style={{ paddingLeft: 8 + depth * 14 }}
          data-drop-topic={isTopic ? node.path : undefined}
          onClick={(e) => {
            if (isTopic && !isOpen) toggle(node.path);
            actions.open(node.path, { newTab: e.ctrlKey || e.metaKey, kind: isTopic ? "topic" : undefined });
          }}
          onAuxClick={(e) => e.button === 1 && actions.open(node.path, { newTab: true })}
          onContextMenu={(e) => openMenu(e, node)}
          title={node.path}
        >
          {isTopic ? (
            <button
              className={`tree-caret${isOpen ? " is-open" : ""}`}
              aria-label={isOpen ? "Collapse" : "Expand"}
              onClick={(e) => {
                e.stopPropagation();
                toggle(node.path);
              }}
            >
              ›
            </button>
          ) : (
            <span className="tree-icon">{ICONS[node.kind]}</span>
          )}
          <span className="tree-label">{label}</span>
          {isTopic && node.cardCount > 0 && (
            <span className="tree-badge" title={`${node.cardCount} flashcards`}>
              {node.cardCount}
            </span>
          )}
          {isTopic && (
            <button
              className="tree-more"
              aria-label="More"
              onClick={(e) => openMenu(e, node)}
            >
              ⋯
            </button>
          )}
        </div>
        {isTopic && isOpen && node.children.length > 0 && (
          <ul className="tree">{node.children.map((c) => renderNode(c, depth + 1))}</ul>
        )}
      </li>
    );
  };

  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <span className="vault-name" title={vault.path}>
          {vault.name}
        </span>
        <div className="sidebar-buttons">
          <button className="icon-button" title="Search (Ctrl+K)" onClick={onSearch}>
            ⌕
          </button>
          <button className="icon-button" title="New subject" onClick={() => actions.newTopic("")}>
            ＋
          </button>
        </div>
      </div>
      <div className="sidebar-modes">
        <button onClick={() => actions.exam()} title="Take an exam on the topics you choose">
          📝 Exam
        </button>
        <button onClick={() => actions.weakAreas()} title="See which topics and questions you miss most">
          ◎ Weak areas
        </button>
      </div>
      <nav className="sidebar-tree" onContextMenu={(e) => {
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY, items: [{ label: "New subject", onClick: () => actions.newTopic("") }] });
      }}>
        {tree.length === 0 ? (
          <p className="muted small sidebar-empty">No subjects yet.</p>
        ) : (
          <ul className="tree">{tree.map((n) => renderNode(n, 0))}</ul>
        )}
      </nav>
      {aiStatus?.settings.provider && aiStatus.settings.provider !== "ollama" && (
        <button className="sidebar-spending" onClick={onSettings} title="AI spending this month">
          <SpendingBar status={aiStatus} compact />
        </button>
      )}
      <div className="sidebar-footer">
        <button className="link" onClick={onSettings} title="Settings (Ctrl+,)">
          ⚙ Settings
        </button>
        {canSwitchVault && (
          <button className="link" onClick={onCloseVault} title="Open a different vault">
            Switch vault
          </button>
        )}
      </div>
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
    </aside>
  );
}
