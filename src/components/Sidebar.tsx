import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { AiStatus, TreeNode, VaultInfo } from "../lib/types";
import { isInside, parentOf, stripExt } from "../lib/paths";
import type { WorkspaceActions } from "./Workspace";
import { ContextMenu, type MenuEntry } from "./ContextMenu";
import { SpendingBar } from "./Ai";
import { api } from "../lib/api";
import { byKind, FILE_KINDS, isExamFile, KIND_ICON, kindLabel, kindName, wantsFolders } from "../lib/kinds";

import { tr, plural } from "../i18n";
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
  if (d.zone === "inside") return tr("into {name}", { name: name(d.newParent) });
  if (d.zone === "end") return tr("top level");
  return d.before ? tr("before {name}", { name: d.before }) : tr("last");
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
    // Files kept with an exam stay with it.
    if (isExamFile(node.path)) return;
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

  /** Choices for which folder a PDF shows in. */
  const fileAsMenu = (e: MouseEvent, node: TreeNode) => {
    const setKind = (kind: (typeof FILE_KINDS)[number] | null) =>
      api
        .setFileKind(node.path, kind)
        .then(() => actions.refresh())
        .catch(() => undefined);
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        ...FILE_KINDS.map((k) => ({
          label: `${node.group === k ? "✓ " : ""}${KIND_ICON[k]} ${kindName(k)}`,
          onClick: () => void setKind(k),
        })),
        "separator",
        { label: tr("Let the app decide"), hint: tr("From its name and where it's kept"), onClick: () => void setKind(null) },
      ],
    });
  };

  const openMenu = (e: MouseEvent, node: TreeNode) => {
    e.preventDefault();
    e.stopPropagation();
    const items: MenuEntry[] =
      node.kind === "topic"
        ? [
            { label: tr("New topic inside"), onClick: () => actions.newTopic(node.path) },
            { label: tr("New note"), onClick: () => actions.newNote(node.path) },
            { label: tr("Add flashcard"), onClick: () => actions.editCard({ topic: node.path }) },
            { label: tr("Add question"), onClick: () => actions.editQuestion({ topic: node.path }) },
            { label: tr("Import files (PDFs, photos, slides, Word)…"), onClick: () => actions.importInto(node.path) },
            { label: tr("✦ Upload notes and sort them…"), onClick: () => actions.sortUploads(node.path) },
            { label: tr("Add a web page or video…"), onClick: () => actions.addLink(node.path) },
            { label: tr("Import a chat from another AI…"), onClick: () => actions.importChat(node.path) },
            ...(node.children.some((c) => c.kind === "image")
              ? [{ label: tr("Photos to a searchable PDF…"), onClick: () => actions.photosToPdf(node.path) }]
              : []),
            "separator",
            { label: tr("Study flashcards"), onClick: () => actions.study(node.path) },
            { label: tr("Practice all cards"), onClick: () => actions.practice(node.path) },
            { label: tr("Quiz"), onClick: () => actions.quiz(node.path) },
            { label: tr("Exam on this topic"), onClick: () => actions.exam([node.path]) },
            { label: tr("Upload an exam…"), onClick: () => actions.uploadExam(node.path) },
            { label: tr("Open in new tab"), onClick: () => actions.open(node.path, { newTab: true, kind: "topic" }) },
            { label: tr("Share as a file…"), onClick: () => void actions.sharePack(node.path) },
            { label: tr("Add a shared topic here…"), onClick: () => void actions.addSharedTopic(null, node.path) },
            "separator",
            { label: tr("Rename"), onClick: () => actions.rename(node.path) },
            { label: tr("Move to trash"), danger: true, onClick: () => actions.trash(node.path) },
          ]
        : isExamFile(node.path)
          ? [
              { label: tr("Open in new tab"), onClick: () => actions.open(node.path, { newTab: true }) },
              ...(node.kind === "pdf" ? [{ label: tr("File as…"), onClick: () => fileAsMenu(e, node) }] : []),
              "separator",
              { label: tr("Exams…"), hint: tr("Kept with an uploaded exam"), onClick: () => actions.exams() },
            ]
          : [
            { label: tr("Open in new tab"), onClick: () => actions.open(node.path, { newTab: true }) },
            ...(node.kind === "image"
              ? [{ label: tr("Make a searchable PDF…"), onClick: () => actions.photosToPdf(parentOf(node.path), [node.path]) }]
              : node.kind === "pdf"
                ? [
                    { label: tr("File as…"), onClick: () => fileAsMenu(e, node) },
                    { label: tr("Read scanned pages…"), onClick: () => actions.makeSearchable(node.path) },
                  ]
                : /\.(pptx|docx)$/i.test(node.path)
                  ? [{ label: tr("Make a note from it"), onClick: () => void actions.convertOffice(node.path) }]
                  : []),
            { label: tr("Rename"), onClick: () => actions.rename(node.path) },
            "separator",
            { label: tr("Move to trash"), danger: true, onClick: () => actions.trash(node.path) },
          ];
    setMenu({ x: e.clientX, y: e.clientY, items });
  };

  /** A topic's contents, with its PDFs in folders by kind when it has a few. */
  const renderChildren = (node: TreeNode, depth: number) => {
    const pdfs = node.children.filter((c) => c.kind === "pdf");
    if (!wantsFolders(pdfs)) return node.children.map((c) => renderNode(c, depth));
    const topics = node.children.filter((c) => c.kind === "topic");
    const files = node.children.filter((c) => c.kind !== "topic" && c.kind !== "pdf");
    return [
      ...topics.map((c) => renderNode(c, depth)),
      ...byKind(pdfs, (p) => p.group).map(({ kind, items }) => {
        const key = `${node.path}/#${kind}`;
        const isOpen = expanded.has(key);
        return (
          <li key={key}>
            <div
              className="tree-row is-folder"
              style={{ paddingLeft: 8 + depth * 14 }}
              onClick={() => toggle(key)}
              title={kindLabel(kind)}
            >
              <button
                className={`tree-caret${isOpen ? " is-open" : ""}`}
                aria-label={isOpen ? tr("Collapse") : tr("Expand")}
                onClick={(e) => {
                  e.stopPropagation();
                  toggle(key);
                }}
              >
                ›
              </button>
              <span className="tree-icon">{KIND_ICON[kind]}</span>
              <span className="tree-label">{kindLabel(kind)}</span>
              <span className="tree-badge" title={plural(items.length, "{n} PDF", "{n} PDFs")}>
                {items.length}
              </span>
            </div>
            {isOpen && <ul className="tree">{items.map((c) => renderNode(c, depth + 1))}</ul>}
          </li>
        );
      }),
      ...files.map((c) => renderNode(c, depth)),
    ];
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
              aria-label={isOpen ? tr("Collapse") : tr("Expand")}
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
                  ? plural(node.cardCount, "{n} flashcard", "{n} flashcards")
                  : tr("{v0} flashcards in all, {cardCount} directly in {name}", { v0: totalCards(node), cardCount: node.cardCount, name: node.name })
              }
            >
              {totalCards(node)}
            </span>
          )}
          {isTopic && (
            <button
              className="tree-more"
              aria-label={tr("More")}
              onClick={(e) => openMenu(e, node)}
            >
              ⋯
            </button>
          )}
        </div>
        {isTopic && isOpen && node.children.length > 0 && <ul className="tree">{renderChildren(node, depth + 1)}</ul>}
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
          <button className="icon-button" title={tr("Search (Ctrl+K)")} onClick={onSearch}>
            ⌕
          </button>
          <button className="icon-button" title={tr("Upload notes and have your AI sort them into topics")} onClick={() => actions.sortUploads(null)}>
            ⇪
          </button>
          <button className="icon-button" title={tr("New subject")} onClick={() => actions.newTopic("")}>
            ＋
          </button>
        </div>
      </div>
      <div className="sidebar-modes">
        <button onClick={() => actions.exams()} title={tr("Take an exam made from your questions, or one you uploaded")}>
          {tr("📝 Exam")}</button>
        <button onClick={() => actions.weakAreas()} title={tr("See which topics and questions you miss most")}>
          {tr("◎ Weak areas")}</button>
        <button onClick={() => actions.graph()} title={tr("See how your topics connect (Ctrl+G)")}>
          {tr("⬡ Graph")}</button>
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
              { label: tr("New subject"), onClick: () => actions.newTopic("") },
              { label: tr("✦ Upload notes and sort them…"), onClick: () => actions.sortUploads(null) },
              { label: tr("Add a shared topic…"), onClick: () => void actions.addSharedTopic() },
            ],
          });
        }}
      >
        {tree.length === 0 ? (
          <p className="muted small sidebar-empty">{tr("No subjects yet.")}</p>
        ) : (
          <ul className="tree">{tree.map((n) => renderNode(n, 0))}</ul>
        )}
      </nav>
      {aiStatus?.settings.provider && aiStatus.settings.provider !== "ollama" && (
        <button className="sidebar-spending" onClick={onSettings} title={tr("AI spending this month")}>
          <SpendingBar status={aiStatus} compact />
        </button>
      )}
      <div className="sidebar-footer">
        <button className="link" onClick={onSettings} title={tr("Settings (Ctrl+,)")}>
          {tr("⚙ Settings")}</button>
        <button
          className="link sidebar-streak"
          onClick={() => actions.stats()}
          title={streak?.days ? tr("{days} day{v1} in a row{v2}. See your stats.", { days: streak.days, v1: streak.days === 1 ? "" : "s", v2: streak.today ? "" : ". Study today to keep it going" }) : tr("Time studied, cards reviewed and accuracy")}
        >
          {streak?.days ? tr("🔥 {days} day{v1}", { days: streak.days, v1: streak.days === 1 ? "" : "s" }) : tr("📈 Stats")}
        </button>
        {canSwitchVault && (
          <button className="link" onClick={onCloseVault} title={tr("Open a different vault")}>
            {tr("Switch vault")}</button>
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
