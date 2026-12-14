// A drop-down for picking a topic, a PDF or an exam from a long library:
// the choices are shown as folders you open and close (like the sidebar),
// with a search box, instead of one long list of full paths.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";

import { tr } from "../i18n";

export interface PickOption {
  value: string;
  /** Where it sits: the folders it's in, then its own name. */
  path: string[];
  icon?: string;
  /** Shown after the name, muted. */
  hint?: string;
}

interface PickNode {
  key: string;
  label: string;
  depth: number;
  option: PickOption | null;
  children: PickNode[];
}

function build(options: PickOption[]): PickNode[] {
  const root: PickNode = { key: "", label: "", depth: -1, option: null, children: [] };
  const index = new Map<string, PickNode>([["", root]]);
  for (const o of options) {
    let parent = root;
    o.path.forEach((seg, i) => {
      const key = o.path.slice(0, i + 1).join("\u0000");
      let n = index.get(key);
      if (!n) {
        n = { key, label: seg, depth: i, option: null, children: [] };
        index.set(key, n);
        parent.children.push(n);
      }
      if (i === o.path.length - 1) n.option = o;
      parent = n;
    });
  }
  return root.children;
}

/** The folders that hold `value`, so they start open. */
function ancestors(options: PickOption[], value: string): Set<string> {
  const o = options.find((x) => x.value === value);
  const out = new Set<string>();
  if (o) for (let i = 1; i < o.path.length; i++) out.add(o.path.slice(0, i).join("\u0000"));
  return out;
}

type Row = { node: PickNode; open: boolean } | { flat: PickOption };

export default function FolderPicker({
  options,
  value,
  onChange,
  placeholder,
  empty,
  disabled,
  ariaLabel,
  className,
}: {
  options: PickOption[];
  value: string;
  onChange: (value: string) => void;
  /** Shown when nothing is picked. */
  placeholder?: string;
  /** A choice for "none" (value ""), listed first. */
  empty?: string;
  disabled?: boolean;
  ariaLabel?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<{ left: number; top: number; width: number; maxHeight: number; up: boolean } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const tree = useMemo(() => build(options), [options]);
  const picked = options.find((o) => o.value === value) ?? null;

  const show = () => {
    if (disabled) return;
    setQuery("");
    setExpanded(ancestors(options, value));
    setOpen(true);
  };

  // Place it under the button (or above, when there's no room below).
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const r = button.current!.getBoundingClientRect();
      const below = window.innerHeight - r.bottom - 12;
      const above = r.top - 12;
      const up = below < 240 && above > below;
      const width = Math.min(Math.max(r.width, 340), window.innerWidth - 16);
      setPos({
        left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)),
        top: up ? r.top - 4 : r.bottom + 4,
        width,
        maxHeight: Math.min(420, up ? above : below),
        up,
      });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (pop.current?.contains(e.target as globalThis.Node) || button.current?.contains(e.target as globalThis.Node)) return;
      setOpen(false);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);

  const rows: Row[] = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q) {
      const words = q.split(/\s+/);
      return options.filter((o) => words.every((w) => o.path.join(" ").toLowerCase().includes(w))).map((o) => ({ flat: o }));
    }
    const out: Row[] = [];
    const walk = (nodes: PickNode[]) =>
      nodes.forEach((n) => {
        const isOpen = expanded.has(n.key);
        out.push({ node: n, open: isOpen });
        if (isOpen) walk(n.children);
      });
    walk(tree);
    return out;
  }, [query, options, tree, expanded]);

  // Start on the picked row.
  useEffect(() => {
    if (!open) return;
    const i = rows.findIndex((r) => ("flat" in r ? r.flat.value : r.node.option?.value) === value);
    setActive(Math.max(0, i) + (empty !== undefined && !query ? 1 : 0));
  }, [open, query]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-row="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  const choose = (v: string) => {
    onChange(v);
    setOpen(false);
    button.current?.focus();
  };
  const toggle = (key: string) =>
    setExpanded((s) => {
      const n = new Set(s);
      if (s.has(key)) {
        for (const k of s) if (k === key || k.startsWith(`${key}\u0000`)) n.delete(k);
      } else n.add(key);
      return n;
    });

  const offset = empty !== undefined && !query.trim() ? 1 : 0;
  const total = rows.length + offset;
  const onKey = (e: KeyboardEvent) => {
    const row = rows[active - offset];
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      button.current?.focus();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(total - 1, a + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === "ArrowRight" && row && "node" in row && row.node.children.length && !row.open) {
      e.preventDefault();
      toggle(row.node.key);
    } else if (e.key === "ArrowLeft" && row && "node" in row) {
      e.preventDefault();
      if (row.open) toggle(row.node.key);
      else {
        const parentKey = row.node.key.split("\u0000").slice(0, -1).join("\u0000");
        const i = rows.findIndex((r) => "node" in r && r.node.key === parentKey);
        if (i >= 0) setActive(i + offset);
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (active < offset) choose("");
      else if (row && "flat" in row) choose(row.flat.value);
      else if (row?.node.option) choose(row.node.option.value);
      else if (row) toggle(row.node.key);
    }
  };

  const label = picked ? picked.path.join(" › ") : value === "" && empty !== undefined ? empty : (placeholder ?? tr("Choose…"));

  return (
    <>
      <button
        ref={button}
        type="button"
        className={`folder-picker${className ? ` ${className}` : ""}${picked ? "" : " is-empty"}`}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="tree"
        aria-expanded={open}
        title={picked ? picked.path.join(" › ") : undefined}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={(e) => {
          if (!open && (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            show();
          }
        }}
      >
        <span className="folder-picker-value">
          {picked?.icon && <span className="folder-picker-icon">{picked.icon}</span>}
          <span>{picked ? picked.path[picked.path.length - 1] : label}</span>
          {picked && picked.path.length > 1 && <span className="muted folder-picker-where"> {tr("in {where}", { where: picked.path.slice(0, -1).join(" › ") })}</span>}
        </span>
        <span className="folder-picker-caret">▾</span>
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={pop}
            className="folder-picker-pop"
            style={{ left: pos.left, width: pos.width, maxHeight: pos.maxHeight, ...(pos.up ? { bottom: window.innerHeight - pos.top } : { top: pos.top }) }}
            onKeyDown={onKey}
          >
            <input
              autoFocus
              className="folder-picker-search"
              value={query}
              placeholder={tr("Search…")}
              aria-label={tr("Search")}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div ref={list} className="folder-picker-list" role="tree">
              {offset > 0 && (
                <div data-row={0} role="treeitem" aria-selected={value === ""} className={`folder-picker-row${active === 0 ? " is-active" : ""}${value === "" ? " is-picked" : ""}`} onMouseEnter={() => setActive(0)} onClick={() => choose("")}>
                  <span className="folder-picker-caret-space" />
                  <span className="folder-picker-label">{empty}</span>
                </div>
              )}
              {rows.length === 0 && <p className="muted small folder-picker-none">{tr("Nothing matches.")}</p>}
              {rows.map((r, i) => {
                const idx = i + offset;
                if ("flat" in r) {
                  const o = r.flat;
                  return (
                    <div key={o.value} data-row={idx} role="treeitem" aria-selected={o.value === value} className={`folder-picker-row${active === idx ? " is-active" : ""}${o.value === value ? " is-picked" : ""}`} onMouseEnter={() => setActive(idx)} onClick={() => choose(o.value)}>
                      {o.icon && <span className="folder-picker-icon">{o.icon}</span>}
                      <span className="folder-picker-label">
                        {o.path[o.path.length - 1]}
                        {o.path.length > 1 && <span className="muted small"> {tr("in {where}", { where: o.path.slice(0, -1).join(" › ") })}</span>}
                      </span>
                      {o.hint && <span className="muted small folder-picker-hint">{o.hint}</span>}
                    </div>
                  );
                }
                const n = r.node;
                const hasKids = n.children.length > 0;
                return (
                  <div
                    key={n.key}
                    data-row={idx}
                    role="treeitem"
                    aria-expanded={hasKids ? r.open : undefined}
                    aria-selected={n.option?.value === value}
                    className={`folder-picker-row${active === idx ? " is-active" : ""}${n.option && n.option.value === value ? " is-picked" : ""}${n.option ? "" : " is-folder"}`}
                    style={{ paddingLeft: 6 + n.depth * 16 }}
                    onMouseEnter={() => setActive(idx)}
                    onClick={() => (n.option ? choose(n.option.value) : toggle(n.key))}
                  >
                    {hasKids ? (
                      <button
                        type="button"
                        tabIndex={-1}
                        className={`tree-caret${r.open ? " is-open" : ""}`}
                        aria-label={r.open ? tr("Collapse") : tr("Expand")}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggle(n.key);
                        }}
                      >
                        ›
                      </button>
                    ) : (
                      <span className="folder-picker-caret-space" />
                    )}
                    {(n.option?.icon ?? (n.option ? null : "📁")) && <span className="folder-picker-icon">{n.option?.icon ?? "📁"}</span>}
                    <span className="folder-picker-label">{n.label}</span>
                    {n.option?.hint && <span className="muted small folder-picker-hint">{n.option.hint}</span>}
                  </div>
                );
              })}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
