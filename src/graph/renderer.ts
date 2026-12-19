// Draws the graph on one canvas and handles the mouse: pan, zoom toward the
// cursor (with a short glide), drag dots, hover, click, double-click and
// right-click. It also runs the physics, one step per frame, so drawing
// and movement can never get out of step.
//
// Nothing is drawn while nothing changes: a frame is only scheduled when
// the camera moves, the physics is running, a hover fades, or new data or
// settings arrive.
//
// Layers, bottom to top: the soft group colors, lines, dots (with the hover
// glow), group names, then dot names. Dot names show once zoomed in far
// enough; group names show below that zoom, fading across the same span,
// so the two never pile up.

import type { Simulation } from "d3-force";
import type { EdgeKind, GraphNodeKind } from "../lib/types";
import { applyForces, makeSimulation, type LayoutLink, type LayoutNode } from "./layout";
import type { GraphSettings } from "./settings";

export interface DrawNode {
  id: string;
  name: string;
  kind: GraphNodeKind;
  group: string | null;
  color: string;
  /** World radius before the dot-size setting. */
  r: number;
  level: number;
}

export interface DrawEdge {
  source: string;
  target: string;
  kind: EdgeKind;
  weight: number;
  label?: string;
}

export interface DrawGroup {
  id: string;
  name: string;
  color: string;
}

export interface Pt {
  x: number;
  y: number;
}

export interface Callbacks {
  /** A click on a dot (null: on empty space), with where it was, in page coordinates. */
  select(id: string | null, at: Pt): void;
  open(id: string): void;
  context(id: string | null, at: Pt): void;
  /** The view was panned or zoomed. */
  cameraMoved(): void;
  /** The dots stopped moving after moving: a good time to save where they are. */
  settled(): void;
}

type SimNode = LayoutNode & DrawNode;
type SimLink = LayoutLink & { label?: string; source: SimNode | string; target: SimNode | string };

const CLICK_SLOP = 4;
const HOVER_FADE_MS = 180;
const ZOOM_GLIDE_MS = 60;
const SETTLED_ALPHA = 0.005;
const REGION_BITMAP = 256;
/** Smallest the group-color picture gets while dots are moving, if a full one is too slow. */
const REGION_BITMAP_MIN = 96;
/** How long one group-color redraw may take while dots move before it gets coarser. */
const REGION_BUDGET_MS = 5;
const MIN_K = 0.04;
const MAX_K = 8;
/** The zoom at which names are fully shown, at the "1×" setting. */
const NAME_ZOOM = 0.8;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** A number from 0 to 1 that's always the same for the same text. */
function unit(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

function rgb(color: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(color.trim());
  if (m) {
    const n = parseInt(m[1], 16);
    return [n >> 16, (n >> 8) & 255, n & 255];
  }
  const p = /rgba?\(([^)]+)\)/.exec(color);
  if (p) {
    const [r, g, b] = p[1].split(/[ ,]+/).map(Number);
    return [r || 0, g || 0, b || 0];
  }
  return [128, 128, 128];
}

/** Blurs in place: three box-blur passes each way, which look like a Gaussian. */
export function blur(a: Float32Array, w: number, h: number, radius: number) {
  const r = Math.max(1, Math.round(radius));
  const tmp = new Float32Array(Math.max(w, h));
  const pass = (len: number, count: number, at: (line: number, i: number) => number) => {
    for (let line = 0; line < count; line++) {
      let sum = 0;
      for (let i = -r; i <= r; i++) if (i >= 0 && i < len) sum += a[at(line, i)];
      for (let i = 0; i < len; i++) {
        tmp[i] = sum / (2 * r + 1);
        const add = i + r + 1;
        const drop = i - r;
        if (add < len) sum += a[at(line, add)];
        if (drop >= 0) sum -= a[at(line, drop)];
      }
      for (let i = 0; i < len; i++) a[at(line, i)] = tmp[i];
    }
  };
  for (let k = 0; k < 3; k++) {
    pass(w, h, (y, x) => y * w + x);
    pass(h, w, (x, y) => y * w + x);
  }
}

export class GraphRenderer {
  private canvas: HTMLCanvasElement;
  private cb: Callbacks;
  private settings: GraphSettings;
  private nodes: SimNode[] = [];
  private links: SimLink[] = [];
  private byId = new Map<string, SimNode>();
  private groups = new Map<string, DrawGroup>();
  private sim: Simulation<LayoutNode, LayoutLink> | null = null;
  private moving = false;

  private cam = { x: 0, y: 0, k: 1 };
  private zoomGoal: { k: number; ax: number; ay: number } | null = null;
  private camGoal: { x: number; y: number; k: number } | null = null;
  private sized = false;
  private wantFit = true;

  private selected: string | null = null;
  private lit: { source: string; target: string; kind: EdgeKind } | null = null;
  private hover: string | null = null;
  private hoverAt = 0;
  private propNamesByZoom = false;

  private regions: { canvas: HTMLCanvasElement; x: number; y: number; w: number; h: number } | null = null;
  private regionsStale = true;
  private regionMask: HTMLCanvasElement | null = null;
  /** Picture size used while dots move; shrinks when redraws are slow, grows back when fast. */
  private regionLive = REGION_BITMAP;

  private press: { id: string | null; x: number; y: number; camX: number; camY: number; moved: boolean } | null = null;
  private raf = 0;
  private last = 0;
  private ro: ResizeObserver;

  constructor(canvas: HTMLCanvasElement, settings: GraphSettings, cb: Callbacks) {
    this.canvas = canvas;
    this.settings = settings;
    this.cb = cb;
    canvas.addEventListener("pointerdown", this.onDown);
    canvas.addEventListener("pointermove", this.onMove);
    canvas.addEventListener("pointerup", this.onUp);
    canvas.addEventListener("pointerleave", this.onLeave);
    canvas.addEventListener("wheel", this.onWheel, { passive: false });
    canvas.addEventListener("dblclick", this.onDouble);
    canvas.addEventListener("contextmenu", this.onContext);
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(canvas.parentElement ?? canvas);
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    this.sim?.stop();
    const c = this.canvas;
    c.removeEventListener("pointerdown", this.onDown);
    c.removeEventListener("pointermove", this.onMove);
    c.removeEventListener("pointerup", this.onUp);
    c.removeEventListener("pointerleave", this.onLeave);
    c.removeEventListener("wheel", this.onWheel);
    c.removeEventListener("dblclick", this.onDouble);
    c.removeEventListener("contextmenu", this.onContext);
  }

  // ---- Data and settings ----------------------------------------------------

  /**
   * New dots and lines. Dots already on screen keep their place; others
   * start at `saved`, or next to a dot they're linked to. `heat` (0 to 1)
   * sets the physics going; dots that are new always do. `fresh` ignores
   * where the dots on screen are (another view of the graph is coming in).
   * `propNames` says whether taught ideas are named on hover only, or also
   * once zoomed in like other dots (when they're what the graph is about).
   */
  setData(
    nodes: DrawNode[],
    edges: DrawEdge[],
    groups: DrawGroup[],
    saved: Map<string, Pt>,
    opts: { fit?: boolean; heat?: number; fresh?: boolean; propNames?: "hover" | "zoom" } = {},
  ) {
    this.propNamesByZoom = opts.propNames === "zoom";
    const before = new Map((opts.fresh ? [] : this.nodes).map((n) => [n.id, n]));
    const placed = new Map<string, Pt>();
    for (const n of nodes) {
      const old = before.get(n.id);
      const p = old && old.x !== undefined ? { x: old.x, y: old.y! } : saved.get(n.id);
      if (p) placed.set(n.id, p);
    }
    // Seed new dots next to something they're linked to, the same way each time.
    const neighbor = new Map<string, string>();
    for (const e of edges) {
      if (placed.has(e.source) && !placed.has(e.target)) neighbor.set(e.target, e.source);
      if (placed.has(e.target) && !placed.has(e.source)) neighbor.set(e.source, e.target);
    }
    const fresh = nodes.filter((n) => !placed.has(n.id)).length;
    const spread = Math.max(80, Math.sqrt(nodes.length) * 30);
    this.nodes = nodes.map((n) => {
      const old = before.get(n.id);
      const angle = unit(n.id) * Math.PI * 2;
      let p = placed.get(n.id);
      if (!p) {
        const near = placed.get(neighbor.get(n.id) ?? "");
        const d = near ? this.settings.physics.linkLength * (0.6 + unit(n.id + "~") * 0.6) : spread * Math.sqrt(unit(n.id + "~"));
        p = { x: (near?.x ?? 0) + Math.cos(angle) * d, y: (near?.y ?? 0) + Math.sin(angle) * d };
      }
      return { ...n, x: p.x, y: p.y, vx: old?.vx ?? 0, vy: old?.vy ?? 0 } as SimNode;
    });
    this.byId = new Map(this.nodes.map((n) => [n.id, n]));
    this.links = edges
      .filter((e) => this.byId.has(e.source) && this.byId.has(e.target))
      .map((e) => ({ ...e, source: this.byId.get(e.source)!, target: this.byId.get(e.target)! }));
    this.groups = new Map(groups.map((g) => [g.id, g]));
    this.sim?.stop();
    this.sim = makeSimulation(this.nodes, this.links as LayoutLink[], this.settings);
    if (fresh && fresh === nodes.length) {
      // Nothing to start from: settle most of the way before showing it.
      this.sim.alpha(1);
      const until = performance.now() + 150;
      for (let i = 0; i < 300 && performance.now() < until && this.sim.alpha() > 0.05; i++) this.sim.tick();
      this.wantFit = true;
    }
    const heat = Math.max(opts.heat ?? 0, fresh ? 0.3 : 0);
    this.sim.alpha(fresh === nodes.length && fresh ? this.sim.alpha() : heat);
    this.moving = this.sim.alpha() >= SETTLED_ALPHA;
    if (opts.fit) this.wantFit = true;
    if (this.selected && !this.byId.has(this.selected)) this.selected = null;
    if (this.hover && !this.byId.has(this.hover)) this.hover = null;
    this.regionsStale = true;
    this.kick();
  }

  setSettings(s: GraphSettings) {
    const prev = this.settings;
    this.settings = s;
    const physics = JSON.stringify([prev.physics, prev.orientation, prev.display.dotSize]) !== JSON.stringify([s.physics, s.orientation, s.display.dotSize]);
    if (physics && this.sim) {
      applyForces(this.sim, this.links as LayoutLink[], s, s.display.dotSize);
      this.heat(0.5);
    }
    if (JSON.stringify(prev.groups) !== JSON.stringify(s.groups) || prev.display.dotSize !== s.display.dotSize) this.regionsStale = true;
    this.kick();
  }

  /** Sets the physics going (0 to 1). */
  heat(alpha: number) {
    if (!this.sim) return;
    this.sim.alpha(Math.max(this.sim.alpha(), alpha));
    this.moving = true;
    this.kick();
  }

  /** Forgets every position and lays the graph out again. */
  relayout() {
    const groups = [...this.groups.values()];
    const nodes: DrawNode[] = this.nodes.map(({ id, name, kind, group, color, r, level }) => ({ id, name, kind, group, color, r, level }));
    const edges: DrawEdge[] = this.links.map((l) => ({ source: (l.source as SimNode).id, target: (l.target as SimNode).id, kind: l.kind, weight: l.weight, label: l.label }));
    this.nodes = [];
    this.setData(nodes, edges, groups, new Map(), { fit: true, propNames: this.propNamesByZoom ? "zoom" : "hover" });
  }

  setHighlight(selected: string | null, lit: { source: string; target: string; kind: EdgeKind } | null) {
    this.selected = selected;
    this.lit = lit;
    this.kick();
  }

  /** Where every dot is now, in graph units. */
  positions(): Map<string, Pt> {
    return new Map(this.nodes.map((n) => [n.id, { x: n.x!, y: n.y! }]));
  }

  // ---- Camera -----------------------------------------------------------------

  private size() {
    return { w: this.canvas.clientWidth, h: this.canvas.clientHeight };
  }

  private fitView(): { x: number; y: number; k: number } | null {
    const { w, h } = this.size();
    if (!this.nodes.length || !w || !h) return null;
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const n of this.nodes) {
      const r = n.r * this.settings.display.dotSize;
      x0 = Math.min(x0, n.x! - r);
      y0 = Math.min(y0, n.y! - r);
      x1 = Math.max(x1, n.x! + r);
      y1 = Math.max(y1, n.y! + r);
    }
    const pad = 60;
    const k = clamp(Math.min((w - pad * 2) / Math.max(1, x1 - x0), (h - pad * 2) / Math.max(1, y1 - y0)), MIN_K, 2.5);
    return { k, x: w / 2 - ((x0 + x1) / 2) * k, y: h / 2 - ((y0 + y1) / 2) * k };
  }

  /** Fits everything in view (gliding there unless `now`). */
  fit(now = false) {
    const v = this.fitView();
    if (!v) {
      this.wantFit = true;
      return;
    }
    this.wantFit = false;
    this.zoomGoal = null;
    if (now) {
      this.cam = v;
      this.camGoal = null;
    } else this.camGoal = v;
    this.kick();
  }

  zoomBy(f: number) {
    const { w, h } = this.size();
    const goal = this.zoomGoal?.k ?? this.cam.k;
    this.camGoal = null;
    this.zoomGoal = { k: clamp(goal * f, MIN_K, MAX_K), ax: w / 2, ay: h / 2 };
    this.cb.cameraMoved();
    this.kick();
  }

  /** Glides to a dot, zooming in so its name shows. */
  centerOn(id: string) {
    const n = this.byId.get(id);
    if (!n) return;
    const { w, h } = this.size();
    const k = Math.max(this.cam.k, this.settings.display.labelZoom * NAME_ZOOM * 1.25);
    this.zoomGoal = null;
    this.camGoal = { k, x: w / 2 - n.x! * k, y: h / 2 - n.y! * k };
    this.kick();
  }

  /** Where a dot is in page coordinates (for cards and tests). */
  screenOf(id: string): (Pt & { r: number }) | null {
    const n = this.byId.get(id);
    if (!n) return null;
    const rect = this.canvas.getBoundingClientRect();
    const { x, y, k } = this.cam;
    return { x: rect.left + x + n.x! * k, y: rect.top + y + n.y! * k, r: n.r * this.settings.display.dotSize * k };
  }

  /** Every dot on screen, for tests. */
  dots() {
    return this.nodes.map((n) => ({ id: n.id, ...this.screenOf(n.id)!, level: n.level, group: n.group }));
  }

  /** Runs the physics until the dots stop (for tests). */
  settle() {
    if (!this.sim) return;
    for (let i = 0; i < 600 && this.sim.alpha() > SETTLED_ALPHA; i++) this.sim.tick();
    this.regionsStale = true;
    this.kick();
  }

  zoom() {
    return this.cam.k;
  }

  hasRegions() {
    return !!this.regions;
  }

  private resize() {
    const dpr = window.devicePixelRatio || 1;
    const host = this.canvas.parentElement ?? this.canvas;
    const w = host.clientWidth;
    const h = host.clientHeight;
    if (!w || !h) return;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    if (!this.sized) {
      this.sized = true;
      this.wantFit = true;
    }
    this.kick();
  }

  // ---- Pointer ------------------------------------------------------------------

  private local(e: { clientX: number; clientY: number }): Pt {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private toWorld(p: Pt): Pt {
    return { x: (p.x - this.cam.x) / this.cam.k, y: (p.y - this.cam.y) / this.cam.k };
  }

  /** The dot under a point on the canvas, if any (its glow counts). */
  private pick(p: Pt): SimNode | null {
    const { x, y, k } = this.cam;
    let best: SimNode | null = null;
    let bestD = Infinity;
    for (const n of this.nodes) {
      const d = Math.hypot(n.x! * k + x - p.x, n.y! * k + y - p.y);
      const reach = n.r * this.settings.display.dotSize * k + 6;
      if (d < reach && d < bestD) {
        best = n;
        bestD = d;
      }
    }
    return best;
  }

  private onDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const p = this.local(e);
    const n = this.pick(p);
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      // Fine without it.
    }
    this.press = { id: n?.id ?? null, x: p.x, y: p.y, camX: this.cam.x, camY: this.cam.y, moved: false };
    this.zoomGoal = null;
    this.camGoal = null;
  };

  private onMove = (e: PointerEvent) => {
    const p = this.local(e);
    const pr = this.press;
    if (pr) {
      if (!pr.moved && Math.hypot(p.x - pr.x, p.y - pr.y) > CLICK_SLOP) {
        pr.moved = true;
        if (pr.id) {
          this.sim?.alphaTarget(0.3);
          this.moving = true;
          this.canvas.style.cursor = "grabbing";
        }
      }
      if (!pr.moved) return;
      if (pr.id) {
        const n = this.byId.get(pr.id);
        if (n) {
          const w = this.toWorld(p);
          n.fx = w.x;
          n.fy = w.y;
        }
      } else {
        this.cam = { ...this.cam, x: pr.camX + p.x - pr.x, y: pr.camY + p.y - pr.y };
        this.cb.cameraMoved();
      }
      this.kick();
      return;
    }
    const n = this.pick(p);
    this.setHover(n?.id ?? null);
  };

  private onUp = (e: PointerEvent) => {
    const pr = this.press;
    this.press = null;
    if (!pr || e.button !== 0) return;
    try {
      this.canvas.releasePointerCapture(e.pointerId);
    } catch {
      // Already released.
    }
    this.canvas.style.cursor = this.hover ? "pointer" : "";
    if (pr.id && pr.moved) {
      const n = this.byId.get(pr.id);
      if (n) {
        n.fx = null;
        n.fy = null;
      }
      this.sim?.alphaTarget(0);
      this.kick();
      return;
    }
    if (!pr.moved) this.cb.select(pr.id, { x: e.clientX, y: e.clientY });
  };

  private onLeave = () => {
    if (!this.press) this.setHover(null);
  };

  private onDouble = (e: MouseEvent) => {
    const n = this.pick(this.local(e));
    if (n) this.cb.open(n.id);
  };

  private onContext = (e: MouseEvent) => {
    e.preventDefault();
    const n = this.pick(this.local(e));
    this.cb.context(n?.id ?? null, { x: e.clientX, y: e.clientY });
  };

  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const p = this.local(e);
    // Pinches on a touchpad arrive as wheel events with Ctrl held, in smaller steps.
    const step = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    const f = Math.exp(-step * (e.ctrlKey ? 0.01 : 0.0018));
    const goal = this.zoomGoal?.k ?? this.cam.k;
    this.camGoal = null;
    this.zoomGoal = { k: clamp(goal * f, MIN_K, MAX_K), ax: p.x, ay: p.y };
    this.cb.cameraMoved();
    this.kick();
  };

  private setHover(id: string | null) {
    if (id === this.hover) return;
    this.hover = id;
    this.hoverAt = performance.now();
    if (!this.press) this.canvas.style.cursor = id ? "pointer" : "";
    this.kick();
  }

  // ---- The loop ---------------------------------------------------------------------

  private kick() {
    if (!this.raf) this.raf = requestAnimationFrame(this.frame);
  }

  private frame = (t: number) => {
    this.raf = 0;
    const dt = this.last ? Math.min(64, t - this.last) : 16;
    this.last = t;
    let again = false;
    if (this.wantFit && this.sized && this.nodes.length) this.fit(true);
    const ease = 1 - Math.exp(-dt / ZOOM_GLIDE_MS);
    if (this.zoomGoal) {
      const g = this.zoomGoal;
      const k = Math.abs(g.k - this.cam.k) < g.k * 0.002 ? g.k : this.cam.k + (g.k - this.cam.k) * ease;
      // Keep the point under the cursor where it is.
      const wx = (g.ax - this.cam.x) / this.cam.k;
      const wy = (g.ay - this.cam.y) / this.cam.k;
      this.cam = { k, x: g.ax - wx * k, y: g.ay - wy * k };
      if (k === g.k) this.zoomGoal = null;
      else again = true;
    }
    if (this.camGoal) {
      const g = this.camGoal;
      const close = Math.abs(g.k - this.cam.k) < g.k * 0.002 && Math.hypot(g.x - this.cam.x, g.y - this.cam.y) < 0.5;
      const e2 = 1 - Math.exp(-dt / 90);
      this.cam = close ? g : { k: this.cam.k + (g.k - this.cam.k) * e2, x: this.cam.x + (g.x - this.cam.x) * e2, y: this.cam.y + (g.y - this.cam.y) * e2 };
      if (close) this.camGoal = null;
      else again = true;
    }
    if (this.sim && this.moving) {
      this.sim.tick();
      // The group colors follow the dots on every frame they move.
      this.regionsStale = true;
      if (this.sim.alpha() < SETTLED_ALPHA && this.sim.alphaTarget() === 0) {
        this.moving = false;
        this.cb.settled();
      } else again = true;
    }
    if (this.hover && t - this.hoverAt < HOVER_FADE_MS) again = true;
    if (this.regionsStale) {
      if (!this.moving) this.buildRegions(REGION_BITMAP);
      else {
        // Keep dragging smooth on big graphs: draw a coarser picture while moving
        // (it is blurred anyway), and the full one once everything stops.
        const start = performance.now();
        this.buildRegions(this.regionLive);
        const ms = performance.now() - start;
        if (ms > REGION_BUDGET_MS) this.regionLive = Math.max(REGION_BITMAP_MIN, Math.round(this.regionLive * 0.8));
        else if (ms < REGION_BUDGET_MS / 2) this.regionLive = Math.min(REGION_BITMAP, Math.round(this.regionLive * 1.1));
      }
    }
    this.draw(t);
    if (again) this.kick();
  };

  // ---- Group colors -------------------------------------------------------------------

  private members(): Map<string, SimNode[]> {
    const m = new Map<string, SimNode[]>();
    for (const n of this.nodes) {
      if (!n.group || !this.groups.has(n.group)) continue;
      const list = m.get(n.group) ?? [];
      list.push(n);
      m.set(n.group, list);
    }
    for (const [g, list] of m) if (list.length < 2) m.delete(g);
    return m;
  }

  /** Paints each group's soft color into one small picture, redrawn only when dots move. */
  private buildRegions(size: number) {
    this.regionsStale = false;
    const s = this.settings.groups;
    const members = this.members();
    if (!s.colors || s.by === "none" || !members.size) {
      this.regions = null;
      return;
    }
    const dot = this.settings.display.dotSize;
    const margin = s.spread + s.softness * 3 + 30;
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const list of members.values())
      for (const n of list) {
        x0 = Math.min(x0, n.x!);
        y0 = Math.min(y0, n.y!);
        x1 = Math.max(x1, n.x!);
        y1 = Math.max(y1, n.y!);
      }
    x0 -= margin;
    y0 -= margin;
    x1 += margin;
    y1 += margin;
    const scale = size / Math.max(x1 - x0, y1 - y0);
    const W = Math.max(1, Math.ceil((x1 - x0) * scale));
    const H = Math.max(1, Math.ceil((y1 - y0) * scale));
    const mask = (this.regionMask ??= document.createElement("canvas"));
    if (mask.width !== W) mask.width = W;
    if (mask.height !== H) mask.height = H;
    const mctx = mask.getContext("2d", { willReadFrequently: true });
    if (!mctx) return;
    const out = new Float32Array(W * H * 4);
    const pad = (s.spread + s.softness * 3 + 4) * scale;
    for (const [g, list] of members) {
      const color = rgb(this.groups.get(g)!.color);
      // Work only on the part of the picture around this group.
      let [gx0, gy0, gx1, gy1] = [Infinity, Infinity, -Infinity, -Infinity];
      for (const n of list) {
        const r = n.r * dot * scale;
        gx0 = Math.min(gx0, (n.x! - x0) * scale - r);
        gy0 = Math.min(gy0, (n.y! - y0) * scale - r);
        gx1 = Math.max(gx1, (n.x! - x0) * scale + r);
        gy1 = Math.max(gy1, (n.y! - y0) * scale + r);
      }
      const bx = Math.max(0, Math.floor(gx0 - pad));
      const by = Math.max(0, Math.floor(gy0 - pad));
      const bw = Math.min(W, Math.ceil(gx1 + pad)) - bx;
      const bh = Math.min(H, Math.ceil(gy1 + pad)) - by;
      if (bw <= 0 || bh <= 0) continue;
      mctx.setTransform(1, 0, 0, 1, 0, 0);
      mctx.clearRect(bx, by, bw, bh);
      mctx.setTransform(scale, 0, 0, scale, -x0 * scale, -y0 * scale);
      mctx.fillStyle = mctx.strokeStyle = "#fff";
      mctx.lineCap = "round";
      mctx.lineWidth = s.spread * 1.2;
      const inGroup = new Set(list.map((n) => n.id));
      mctx.beginPath();
      for (const l of this.links) {
        const a = l.source as SimNode;
        const b = l.target as SimNode;
        if (l.kind === "suggested" || !inGroup.has(a.id) || !inGroup.has(b.id)) continue;
        mctx.moveTo(a.x!, a.y!);
        mctx.lineTo(b.x!, b.y!);
      }
      mctx.stroke();
      for (const n of list) {
        mctx.beginPath();
        mctx.arc(n.x!, n.y!, n.r * dot + s.spread, 0, Math.PI * 2);
        mctx.fill();
      }
      const px = mctx.getImageData(bx, by, bw, bh).data;
      const alpha = new Float32Array(bw * bh);
      for (let i = 0; i < bw * bh; i++) alpha[i] = px[i * 4 + 3] / 255;
      blur(alpha, bw, bh, (s.softness * scale) / 1.7);
      for (let y = 0; y < bh; y++)
        for (let x = 0; x < bw; x++) {
          const a = alpha[y * bw + x] * s.strength;
          if (a < 0.002) continue;
          // Paint over what's there ("source-over"), kept unpremultiplied.
          const o = ((by + y) * W + bx + x) * 4;
          const oa = out[o + 3];
          const na = a + oa * (1 - a);
          for (let c = 0; c < 3; c++) out[o + c] = (color[c] * a + out[o + c] * oa * (1 - a)) / na;
          out[o + 3] = na;
        }
    }
    const img = mctx.createImageData(W, H);
    for (let i = 0; i < out.length; i += 4) {
      img.data[i] = out[i];
      img.data[i + 1] = out[i + 1];
      img.data[i + 2] = out[i + 2];
      img.data[i + 3] = out[i + 3] * 255;
    }
    mctx.setTransform(1, 0, 0, 1, 0, 0);
    mctx.putImageData(img, 0, 0);
    this.regions = { canvas: mask, x: x0, y: y0, w: W / scale, h: H / scale };
  }

  // ---- Drawing --------------------------------------------------------------------------

  private draw(t: number) {
    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;
    const style = getComputedStyle(this.canvas);
    const css = (v: string) => style.getPropertyValue(v).trim() || "#888";
    /** Colors can be theme variables ("--success"), so they follow the theme. */
    const paint = (c: string) => (c.startsWith("--") ? css(c) : c);
    const font = css("--font-ui");
    const dpr = window.devicePixelRatio || 1;
    const { w, h } = this.size();
    const { x: cx, y: cy, k } = this.cam;
    const S = this.settings;
    const dot = S.display.dotSize;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.setTransform(dpr * k, 0, 0, dpr * k, dpr * cx, dpr * cy);

    if (this.regions && S.groups.colors) {
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(this.regions.canvas, this.regions.x, this.regions.y, this.regions.w, this.regions.h);
    }

    const focus = this.hover ?? this.selected;
    const near = new Set<string>();
    if (focus) {
      near.add(focus);
      for (const l of this.links) {
        const a = (l.source as SimNode).id;
        const b = (l.target as SimNode).id;
        if (a === focus) near.add(b);
        if (b === focus) near.add(a);
      }
    }
    if (this.lit) {
      near.add(this.lit.source);
      near.add(this.lit.target);
    }
    const accent = css("--accent");
    const faint = css("--text-faint");
    const muted = css("--text-muted");
    const prereq = css("--warning");
    const zoomFeel = clamp(Math.sqrt(k), 0.5, 1.6);
    // Names fade in with the zoom itself (like Obsidian), so a small graph
    // shows them right away and a big one shows its group names first.
    const gate = S.display.labelZoom * NAME_ZOOM;
    const nameAlpha = clamp((k - gate * 0.6) / (gate * 0.4), 0, 1);

    // Lines.
    for (const l of this.links) {
      const a = l.source as SimNode;
      const b = l.target as SimNode;
      const kind = l.kind;
      const lit =
        (focus && (a.id === focus || b.id === focus)) || (this.lit && this.lit.source === a.id && this.lit.target === b.id && this.lit.kind === kind);
      ctx.globalAlpha = near.size && !lit ? 0.1 : kind === "parent" ? 0.45 : 0.8;
      ctx.strokeStyle = lit ? accent : kind === "prerequisite" ? prereq : kind === "idea" || kind === "chain" ? muted : faint;
      const base = kind === "prerequisite" ? 1.6 : kind === "parent" ? 0.8 : Math.min(3, 0.9 + l.weight * 0.25);
      ctx.lineWidth = Math.max(0.35, base * S.display.lineWidth * zoomFeel) / k;
      ctx.setLineDash(kind === "suggested" ? [4 / k, 4 / k] : kind === "related" ? [1.5 / k, 2.5 / k] : []);
      ctx.beginPath();
      ctx.moveTo(a.x!, a.y!);
      ctx.lineTo(b.x!, b.y!);
      ctx.stroke();
      if (kind === "prerequisite" || kind === "idea" || kind === "chain") {
        const dx = b.x! - a.x!;
        const dy = b.y! - a.y!;
        const len = Math.hypot(dx, dy) || 1;
        const ux = dx / len;
        const uy = dy / len;
        const tipX = b.x! - ux * (b.r * dot + 2 / k);
        const tipY = b.y! - uy * (b.r * dot + 2 / k);
        const size = ((kind === "idea" || kind === "chain" ? 5 : 7) * S.display.arrowSize * zoomFeel) / k;
        ctx.setLineDash([]);
        ctx.fillStyle = ctx.strokeStyle;
        ctx.beginPath();
        ctx.moveTo(tipX, tipY);
        ctx.lineTo(tipX - ux * size - uy * size * 0.55, tipY - uy * size + ux * size * 0.55);
        ctx.lineTo(tipX - ux * size + uy * size * 0.55, tipY - uy * size - ux * size * 0.55);
        ctx.closePath();
        ctx.fill();
      }
      const chainLit = kind === "chain" && !!focus?.startsWith("prop:") && (a.id === focus || b.id === focus);
      if (l.label && ((kind === "idea" && (nameAlpha > 0.5 || lit)) || (kind === "chain" && (lit || chainLit)))) {
        ctx.setLineDash([]);
        ctx.globalAlpha = near.size && !lit ? 0.15 : 0.85;
        ctx.fillStyle = muted;
        ctx.font = `${(10.5 * S.display.labelSize * zoomFeel) / k}px ${font}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(l.label, (a.x! + b.x!) / 2, (a.y! + b.y!) / 2 - 6 / k);
      }
    }
    ctx.setLineDash([]);

    // Dots, with a soft glow around the one under the mouse.
    const glow = this.hover ? clamp((t - this.hoverAt) / HOVER_FADE_MS, 0, 1) : 0;
    for (const n of this.nodes) {
      const r = n.r * dot;
      const faded = near.size > 0 && !near.has(n.id);
      if (n.id === this.hover && glow > 0) {
        const halo = r * 1.8 + 8 / k;
        const [R, G, B] = rgb(paint(n.color));
        const grad = ctx.createRadialGradient(n.x!, n.y!, r, n.x!, n.y!, halo);
        grad.addColorStop(0, `rgba(${R},${G},${B},${0.35 * glow})`);
        grad.addColorStop(1, `rgba(${R},${G},${B},0)`);
        ctx.globalAlpha = 1;
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(n.x!, n.y!, halo, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = faded ? 0.15 : 1;
      ctx.fillStyle = n.id === this.selected ? accent : paint(n.color);
      ctx.beginPath();
      ctx.arc(n.x!, n.y!, r, 0, Math.PI * 2);
      ctx.fill();
      if (n.kind === "idea" || n.kind === "prop") {
        ctx.strokeStyle = css("--bg");
        ctx.lineWidth = 1.5 / k;
        ctx.stroke();
      }
      if (n.id === this.selected) {
        ctx.strokeStyle = accent;
        ctx.lineWidth = 2 / k;
        ctx.beginPath();
        ctx.arc(n.x!, n.y!, r + 3 / k, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // Group names, on screen at a fixed size, while zoomed out.
    const groupAlpha = S.groups.labels && S.groups.by !== "none" ? 1 - nameAlpha : 0;
    if (groupAlpha > 0.02) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.font = `600 ${S.groups.labelSize}px ${font}`;
      for (const [g, list] of this.members()) {
        const sx = list.reduce((s, n) => s + n.x!, 0) / list.length;
        const sy = list.reduce((s, n) => s + n.y!, 0) / list.length;
        ctx.globalAlpha = groupAlpha * (near.size ? 0.35 : 0.9);
        ctx.fillStyle = this.groups.get(g)!.color;
        ctx.lineWidth = 3;
        ctx.strokeStyle = css("--bg");
        ctx.strokeText(this.groups.get(g)!.name, sx * k + cx, sy * k + cy);
        ctx.fillText(this.groups.get(g)!.name, sx * k + cx, sy * k + cy);
      }
      ctx.setTransform(dpr * k, 0, 0, dpr * k, dpr * cx, dpr * cy);
    }

    // Dot names. The one in focus is drawn last, over the others, with an
    // outline in the background color so it reads even in a crowd.
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const text = css("--text");
    let focused: SimNode | null = null;
    for (const n of this.nodes) {
      if (n.id === focus) {
        focused = n;
        continue;
      }
      // A kind whose names are turned off keeps its dots, and only names
      // the one under the mouse (or selected).
      if (!S.names[n.kind === "note" ? "file" : n.kind]) continue;
      // A topic in focus doesn't name all its taught ideas; a focused idea
      // names the ones next to it in its chains.
      const always = n.kind === "prop" ? near.has(n.id) && !!focus?.startsWith("prop:") : near.has(n.id) || n.kind === "idea";
      const faded = near.size > 0 && !near.has(n.id);
      // Taught ideas have long names: among your material they're shown on
      // hover, not by zoom; in the learned graph they're named like the rest.
      const zoomed = n.kind === "prop" && !this.propNamesByZoom ? 0 : nameAlpha;
      const a = faded ? Math.min(0.15, zoomed) : always ? 1 : zoomed;
      if (a < 0.02) continue;
      ctx.globalAlpha = a;
      ctx.fillStyle = text;
      ctx.font = `${(12 * S.display.labelSize * zoomFeel) / k}px ${font}`;
      ctx.fillText(n.name, n.x!, n.y! + n.r * dot + 3 / k);
    }
    if (focused) {
      const n = focused;
      const y = n.y! + n.r * dot + 3 / k;
      ctx.globalAlpha = 1;
      ctx.font = `600 ${(14 * S.display.labelSize * zoomFeel) / k}px ${font}`;
      ctx.lineJoin = "round";
      ctx.lineWidth = 4 / k;
      ctx.strokeStyle = css("--bg");
      ctx.strokeText(n.name, n.x!, y);
      ctx.fillStyle = text;
      ctx.fillText(n.name, n.x!, y);
    }
    ctx.globalAlpha = 1;
  }
}
