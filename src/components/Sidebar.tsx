import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { AiStatus, TreeNode, VaultInfo } from "../lib/types";
import { isInside, parentOf, stripExt } from "../lib/paths";
import type { WorkspaceActions } from "./Workspace";
import { ContextMenu, type MenuEntry } from "./ContextMenu";
import { SpendingBar } from "./Ai";
import { api } from "../lib/api";

/** Flashcards in a topic and every topic inside it. */
const cardTotals = new WeakMap<TreeNode, number>();
function totalCards(node: TreeNode): number {
  let n = cardTotals.get(node);
  if (n === undefined) {
    n = node.cardCount + node.children.reduce((sum, c) => sum + (c.kind === "topic" ? totalCards(c) : 0), 0);
    cardTotals.set(node, n);
  }
  return n;
}

const ICONS: Record<TreeNode["kind"], string> = {
  topic: "",
  note: "📝",
  pdf: "📕",
  image: "🖼",
  other: "📄",
};

/** Where a dragged item would land: inside `newParent`, before the topic
 *  named `before` (or last). `row` and `zone` say which line to highlight. */
interface Drop {
  newParent: string;
  before: string | null;
  row: string | null;
  zone: "before" | "after" | "inside" | "end";
}

interface Drag {
  node: TreeNode;
  x: number;
  y: number;
  started: boolean;
}

interface Place {
  node: TreeNode;
  parent: string;
  /** The topics next to it, in sidebar order (itself included). */
  siblings: TreeNode[];
}

function indexTree(tree: TreeNode[]): Map<string, Place> {
  const out = new Map<string, Place>();
  const walk = (nodes: TreeNode[], parent: string) => {
    const siblings = nodes.filter((n) => n.kind === "topic");
    for (const n of nodes) {
      out.set(n.path, { node: n, parent, siblings });
      walk(n.children, n.path);
    }
  };
  walk(tree, "");
  return out;
}

function describeDrop(d: Drop): string {
  const name = (p: string) => p.slice(p.lastIndexOf("/") + 1);
  if (d.zone === "inside") return `into ${name(d.newParent)}`;
  if (d.zone === "end") return "top level";
  return d.before ? `before ${d.before}` : "last";
}

/** Drag distance in pixels before a press becomes a drag. */
const DRAG_START = 5;
/** How long to hover over a closed topic before it opens. */
const OPEN_DELAY = 700;

/** Only folders whose parents are open too: a folder inside a closed one
 *  starts closed when its parent is opened again. */
function openChain(paths: Iterable<string>): Set<string> {
  const all = new Set(paths);
  const out = new Set<string>();
  for (const p of all) {
    const parts = p.split("/");
    let ok = true;
    for (let i = 1; i < parts.length && ok; i++) ok = all.has(parts.slice(0, i).join("/"));
    if (ok) out.add(p);
  }
  return out;
}

function loadExpanded(vault: string): Set<string> {
  try {
    const raw = localStorage.getItem(`studyaid.expanded:${vault}`);
    return openChain(raw ? (JSON.parse(raw) as string[]) : []);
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
  const [streak, setStreak] = useState<{ days: number; today: boolean } | null>(null);
  useEffect(() => {
    api
      .studyStats(1)
      .then((s) => setStreak({ days: s.streak, today: s.studiedToday }))
      .catch(() => {});
  }, [actions.version]);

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

  // ---- Drag to reorder or move -------------------------------------------
  // Pointer events rather than HTML drag and drop, which the desktop window
  // reserves for files dropped in from the computer.
  const index = useMemo(() => indexTree(tree), [tree]);
  const indexRef = useRef(index);
  indexRef.current = index;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const navRef = useRef<HTMLElement>(null);
  const drag = useRef<Drag | null>(null);
  const suppressClick = useRef(false);
  const [dragging, setDragging] = useState<{ node: TreeNode; x: number; y: number; drop: Drop | null } | null>(null);
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  const onRowPointerDown = (e: ReactPointerEvent, node: TreeNode) => {
    suppressClick.current = false;
    if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
    drag.current = { node, x: e.clientX, y: e.clientY, started: false };
  };

  useEffect(() => {
    let openTimer: number | undefined;
    let openFor: string | null = null;

    const findDrop = (node: TreeNode, x: number, y: number): Drop | null => {
      const idx = indexRef.current;
      const isTopic = node.kind === "topic";
      const el = document.elementFromPoint(x, y);
      const rowEl = el?.closest<HTMLElement>(".tree-row[data-path]");
      let drop: Drop | null = null;
      if (!rowEl) {
        // Empty space below the tree: the end of the top level.
        if (isTopic && el && navRef.current?.contains(el)) drop = { newParent: "", before: null, row: null, zone: "end" };
      } else {
        const target = idx.get(rowEl.dataset.path!);
        if (!target || target.node.path === node.path) return null;
        if (target.node.kind !== "topic") {
          // Over a file: into the topic that holds it.
          drop = target.parent
            ? { newParent: target.parent, before: null, row: target.parent, zone: "inside" }
            : isTopic
              ? { newParent: "", before: null, row: null, zone: "end" }
              : null;
        } else if (!isTopic) {
          drop = { newParent: target.node.path, before: null, row: target.node.path, zone: "inside" };
        } else {
          const r = rowEl.getBoundingClientRect();
          const at = (y - r.top) / r.height;
          const name = target.node.name;
          const open = expandedRef.current.has(target.node.path);
          const kids = target.node.children.filter((c) => c.kind === "topic" && c.path !== node.path);
          if (at < 0.3) {
            drop = { newParent: target.parent, before: name, row: target.node.path, zone: "before" };
          } else if (at > 0.7 && open && kids.length) {
            // The row's lower edge touches its first child, so it means "first inside".
            drop = { newParent: target.node.path, before: kids[0].name, row: kids[0].path, zone: "before" };
          } else if (at > 0.7) {
            const sibs = target.siblings.filter((n) => n.path !== node.path);
            const next = sibs[sibs.findIndex((n) => n.path === target.node.path) + 1];
            drop = { newParent: target.parent, before: next?.name ?? null, row: target.node.path, zone: "after" };
          } else {
            drop = { newParent: target.node.path, before: null, row: target.node.path, zone: "inside" };
          }
        }
      }
      if (!drop) return null;
      // Never into itself, and files can only move to another topic.
      if (isTopic && isInside(drop.newParent, node.path)) return null;
      if (!isTopic && drop.newParent === parentOf(node.path)) return null;
      return drop;
    };

    const onMove = (e: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      if (!d.started) {
        if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < DRAG_START) return;
        d.started = true;
        window.getSelection()?.removeAllRanges();
      }
      const drop = findDrop(d.node, e.clientX, e.clientY);
      setDragging({ node: d.node, x: e.clientX, y: e.clientY, drop });
      // Keep the tree scrolling near its edges.
      const nav = navRef.current;
      if (nav) {
        const r = nav.getBoundingClientRect();
        if (e.clientY < r.top + 24) nav.scrollTop -= 8;
        else if (e.clientY > r.bottom - 24) nav.scrollTop += 8;
      }
      // Open a closed topic after a short hover, so you can drop deeper.
      const hover = drop?.zone === "inside" && drop.row && !expandedRef.current.has(drop.row) ? drop.row : null;
      if (hover !== openFor) {
        window.clearTimeout(openTimer);
        openFor = hover;
        if (hover)
          openTimer = window.setTimeout(() => setExpanded((prev) => new Set(prev).add(hover)), OPEN_DELAY);
      }
    };

    const finish = (e: PointerEvent | null) => {
      const d = drag.current;
      drag.current = null;
      window.clearTimeout(openTimer);
      openFor = null;
      if (!d?.started) return;
      suppressClick.current = true;
      setDragging(null);
      const drop = e && findDrop(d.node, e.clientX, e.clientY);
      if (!drop) return;
      actionsRef.current.move(d.node.path, drop.newParent, drop.before).then((to) => {
        if (to && drop.newParent) setExpanded((prev) => new Set(prev).add(drop.newParent));
      });
    };
    const onUp = (e: PointerEvent) => finish(e);
    const onCancel = () => finish(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && drag.current?.started) finish(null);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(openTimer);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  // Closing a folder closes everything inside it, so opening it again shows
  // its subfolders closed. Open folders stay open until then.
  const toggle = useCallback((path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        for (const p of prev) if (p === path || p.startsWith(`${path}/`)) next.delete(p);
      } else next.add(path);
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
            { label: "Import files (PDFs, photos, slides, Word)…", onClick: () => actions.importInto(node.path) },
            { label: "Add a web page or video…", onClick: () => actions.addLink(node.path) },
            { label: "Import a chat from another AI…", onClick: () => actions.importChat(node.path) },
            ...(node.children.some((c) => c.kind === "image")
              ? [{ label: "Photos to a searchable PDF…", onClick: () => actions.photosToPdf(node.path) }]
              : []),
            "separator",
            { label: "Study flashcards", onClick: () => actions.study(node.path) },
            { label: "Practice all cards", onClick: () => actions.practice(node.path) },
            { label: "Quiz", onClick: () => actions.quiz(node.path) },
            { label: "Exam on this topic", onClick: () => actions.exam([node.path]) },
            { label: "Upload an exam…", onClick: () => actions.uploadExam(node.path) },
            { label: "Open in new tab", onClick: () => actions.open(node.path, { newTab: true, kind: "topic" }) },
            { label: "Share as a file…", onClick: () => void actions.sharePack(node.path) },
            { label: "Add a shared topic here…", onClick: () => void actions.addSharedTopic(null, node.path) },
            "separator",
            { label: "Rename", onClick: () => actions.rename(node.path) },
            { label: "Move to trash", danger: true, onClick: () => actions.trash(node.path) },
          ]
        : [
            { label: "Open in new tab", onClick: () => actions.open(node.path, { newTab: true }) },
            ...(node.kind === "image"
              ? [{ label: "Make a searchable PDF…", onClick: () => actions.photosToPdf(parentOf(node.path), [node.path]) }]
              : node.kind === "pdf"
                ? [{ label: "Read scanned pages…", onClick: () => actions.makeSearchable(node.path) }]
                : /\.(pptx|docx)$/i.test(node.path)
                  ? [{ label: "Make a note from it", onClick: () => void actions.convertOffice(node.path) }]
                  : []),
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
    const drop = dragging?.drop?.row === node.path ? ` drop-${dragging.drop.zone}` : "";
    const isDragged = dragging?.node.path === node.path;
    return (
      <li key={node.path}>
        <div
          className={`tree-row${isActive ? " is-active" : ""}${isTopic ? " is-topic" : ""}${drop}${isDragged ? " is-dragging" : ""}`}
          style={{ paddingLeft: 8 + depth * 14 }}
          data-path={node.path}
          data-drop-topic={isTopic ? node.path : undefined}
          onPointerDown={(e) => onRowPointerDown(e, node)}
          onClick={(e) => {
            if (isTopic && !isOpen) toggle(node.path);
            actions.open(node.path, { newTab: e.ctrlKey || e.metaKey, kind: isTopic ? "topic" : undefined });
          }}
          onAuxClick={(e) => e.button === 1 && actions.open(node.path, { newTab: true })}
          onContextMenu={(e) => openMenu(e, node)}
          title={dragging ? undefined : node.path}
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
          {isTopic && totalCards(node) > 0 && (
            <span
              className="tree-badge"
              title={
                totalCards(node) === node.cardCount
                  ? `${node.cardCount} flashcard${node.cardCount === 1 ? "" : "s"}`
                  : `${totalCards(node)} flashcards in all, ${node.cardCount} directly in ${node.name}`
              }
            >
              {totalCards(node)}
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
        <button onClick={() => actions.exams()} title="Take an exam made from your questions, or one you uploaded">
          📝 Exam
        </button>
        <button onClick={() => actions.weakAreas()} title="See which topics and questions you miss most">
          ◎ Weak areas
        </button>
        <button onClick={() => actions.graph()} title="See how your topics connect (Ctrl+G)">
          ⬡ Graph
        </button>
      </div>
      <nav
        ref={navRef}
        className={`sidebar-tree${dragging ? " is-dragging" : ""}${dragging?.drop?.zone === "end" ? " drop-end" : ""}`}
        onClickCapture={(e) => {
          if (suppressClick.current) {
            suppressClick.current = false;
            e.stopPropagation();
            e.preventDefault();
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY, items: [
              { label: "New subject", onClick: () => actions.newTopic("") },
              { label: "Add a shared topic…", onClick: () => void actions.addSharedTopic() },
            ],
          });
        }}
      >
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
        <button
          className="link sidebar-streak"
          onClick={() => actions.stats()}
          title={streak?.days ? `${streak.days} day${streak.days === 1 ? "" : "s"} in a row${streak.today ? "" : ". Study today to keep it going"}. See your stats.` : "Time studied, cards reviewed and accuracy"}
        >
          {streak?.days ? `🔥 ${streak.days} day${streak.days === 1 ? "" : "s"}` : "📈 Stats"}
        </button>
        {canSwitchVault && (
          <button className="link" onClick={onCloseVault} title="Open a different vault">
            Switch vault
          </button>
        )}
      </div>
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
      {dragging && (
        <div className="drag-ghost" style={{ left: dragging.x + 14, top: dragging.y + 10 }}>
          {dragging.node.kind === "note" ? stripExt(dragging.node.name) : dragging.node.name}
          {dragging.drop && <span className="muted small"> → {describeDrop(dragging.drop)}</span>}
        </div>
      )}
    </aside>
  );
}
