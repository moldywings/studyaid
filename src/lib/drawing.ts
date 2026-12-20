// Draws a CAD project's drawing (views made of lines, rectangles, circles and
// arcs, with dimensions) as an SVG file, laid out in third-angle projection:
// the top view above the front view, the right view to its right.

import type { DrawingDim, DrawingShape, DrawingView } from "./types";

const FONT = 13;
const GAP = 56;
const MARGIN = 28;
const ARROW = 9;
/** How big the largest view is drawn, in pixels. */
const TARGET = 420;

interface Box {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function num(x: number) {
  const r = Math.round(x * 100) / 100;
  return Number.isInteger(r) ? String(r) : String(r);
}

function esc(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function grow(b: Box, x: number, y: number) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  b.minX = Math.min(b.minX, x);
  b.minY = Math.min(b.minY, y);
  b.maxX = Math.max(b.maxX, x);
  b.maxY = Math.max(b.maxY, y);
}

function shapeBox(shapes: DrawingShape[]): Box {
  const b: Box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const s of shapes) {
    switch (s.kind) {
      case "rect":
        grow(b, s.x, s.y);
        grow(b, s.x + s.w, s.y + s.h);
        break;
      case "circle":
      case "arc":
        grow(b, s.x - s.r, s.y - s.r);
        grow(b, s.x + s.r, s.y + s.r);
        break;
      case "line":
        grow(b, s.x, s.y);
        grow(b, s.x2, s.y2);
        break;
      case "polyline":
        for (let i = 0; i + 1 < s.points.length; i += 2) grow(b, s.points[i], s.points[i + 1]);
        break;
    }
  }
  if (!Number.isFinite(b.minX)) return { minX: 0, minY: 0, maxX: 1, maxY: 1 };
  return b;
}

/** A view drawn at the origin in pixels, with how much room it takes. */
interface Drawn {
  shapes: string;
  dims: string;
  title: string;
  /** Pixel box of everything drawn, relative to the view's own origin. */
  box: Box;
}

function drawView(v: DrawingView, scale: number, units: string): Drawn {
  const geo = shapeBox(v.shapes);
  // Model to pixels: y flips so up is up.
  const X = (x: number) => (x - geo.minX) * scale;
  const Y = (y: number) => (geo.maxY - y) * scale;
  const out: string[] = [];
  const dims: string[] = [];
  const px: Box = { minX: 0, minY: 0, maxX: X(geo.maxX), maxY: Y(geo.minY) };
  const dash = (s: DrawingShape) =>
    s.style === "hidden"
      ? ' stroke-dasharray="7 4" stroke-width="1.3"'
      : s.style === "center"
        ? ' stroke-dasharray="16 4 3 4" stroke-width="0.9" stroke="#b5403a"'
        : ' stroke-width="2"';

  for (const s of v.shapes) {
    const d = dash(s);
    switch (s.kind) {
      case "rect": {
        const x = Math.min(s.w, 0) + s.x;
        const y = Math.min(s.h, 0) + s.y;
        out.push(`<rect x="${X(x).toFixed(2)}" y="${Y(y + Math.abs(s.h)).toFixed(2)}" width="${(Math.abs(s.w) * scale).toFixed(2)}" height="${(Math.abs(s.h) * scale).toFixed(2)}"${d}/>`);
        break;
      }
      case "circle":
        out.push(`<circle cx="${X(s.x).toFixed(2)}" cy="${Y(s.y).toFixed(2)}" r="${(Math.abs(s.r) * scale).toFixed(2)}"${d}/>`);
        break;
      case "line":
        out.push(`<line x1="${X(s.x).toFixed(2)}" y1="${Y(s.y).toFixed(2)}" x2="${X(s.x2).toFixed(2)}" y2="${Y(s.y2).toFixed(2)}"${d}/>`);
        break;
      case "arc": {
        const r = Math.abs(s.r);
        let sweep = (((s.end - s.start) % 360) + 360) % 360;
        if (sweep === 0) sweep = 360;
        const a0 = (s.start * Math.PI) / 180;
        const a1 = ((s.start + Math.min(sweep, 359.99)) * Math.PI) / 180;
        const p0 = [X(s.x + r * Math.cos(a0)), Y(s.y + r * Math.sin(a0))];
        const p1 = [X(s.x + r * Math.cos(a1)), Y(s.y + r * Math.sin(a1))];
        // Counterclockwise in model space is clockwise on screen (y flips): sweep-flag 0.
        out.push(
          `<path d="M${p0[0].toFixed(2)} ${p0[1].toFixed(2)} A${(r * scale).toFixed(2)} ${(r * scale).toFixed(2)} 0 ${sweep > 180 ? 1 : 0} 0 ${p1[0].toFixed(2)} ${p1[1].toFixed(2)}"${d}/>`,
        );
        break;
      }
      case "polyline": {
        const pts: string[] = [];
        for (let i = 0; i + 1 < s.points.length; i += 2) pts.push(`${X(s.points[i]).toFixed(2)},${Y(s.points[i + 1]).toFixed(2)}`);
        if (pts.length >= 2) out.push(`<polyline points="${pts.join(" ")}"${d}/>`);
        break;
      }
    }
  }

  const arrow = (x: number, y: number, angle: number) => {
    const a = 0.35;
    const p1 = [x + ARROW * Math.cos(angle + a), y + ARROW * Math.sin(angle + a)];
    const p2 = [x + ARROW * Math.cos(angle - a), y + ARROW * Math.sin(angle - a)];
    return `<path class="dim-arrow" d="M${x.toFixed(2)} ${y.toFixed(2)} L${p1[0].toFixed(2)} ${p1[1].toFixed(2)} L${p2[0].toFixed(2)} ${p2[1].toFixed(2)} Z"/>`;
  };
  const text = (x: number, y: number, s: string, rotate = 0) => {
    const w = s.length * FONT * 0.6;
    if (rotate) {
      grow(px, x - FONT, y - w / 2);
      grow(px, x + 2, y + w / 2);
      return `<text x="${x.toFixed(2)}" y="${y.toFixed(2)}" transform="rotate(-90 ${x.toFixed(2)} ${y.toFixed(2)})" text-anchor="middle">${esc(s)}</text>`;
    }
    grow(px, x - w / 2, y - FONT);
    grow(px, x + w / 2, y + 3);
    return `<text x="${x.toFixed(2)}" y="${y.toFixed(2)}" text-anchor="middle">${esc(s)}</text>`;
  };
  const line = (x1: number, y1: number, x2: number, y2: number) => {
    grow(px, x1, y1);
    grow(px, x2, y2);
    return `<line class="dim-line" x1="${x1.toFixed(2)}" y1="${y1.toFixed(2)}" x2="${x2.toFixed(2)}" y2="${y2.toFixed(2)}"/>`;
  };

  for (const d of v.dims) dims.push(drawDim(d));

  function drawDim(d: DrawingDim): string {
    const parts: string[] = [];
    if (d.kind === "diameter" || d.kind === "radius") {
      const cx = X(d.x1);
      const cy = Y(d.y1);
      const r = Math.abs(d.x2) * scale;
      const label = d.label || (d.kind === "diameter" ? `Ø${num(Math.abs(d.x2) * 2)}` : `R${num(Math.abs(d.x2))}`);
      // A leader up and to the right at 45°, then a short shoulder.
      const a = -Math.PI / 4;
      const ex = cx + r * Math.cos(a);
      const ey = cy + r * Math.sin(a);
      const len = Math.max(26, r * 0.6);
      const kx = ex + len * Math.cos(a);
      const ky = ey + len * Math.sin(a);
      const shoulder = label.length * FONT * 0.6 + 8;
      if (d.kind === "radius") parts.push(line(cx, cy, ex, ey));
      parts.push(line(ex, ey, kx, ky), line(kx, ky, kx + shoulder, ky));
      parts.push(arrow(ex, ey, a));
      parts.push(text(kx + shoulder / 2, ky - 4, label));
      return parts.join("");
    }
    const p1 = [X(d.x1), Y(d.y1)];
    const p2 = [X(d.x2), Y(d.y2)];
    const off = d.offset * scale;
    let a: number[];
    let b: number[];
    if (d.kind === "horizontal") {
      // Positive offset is up in the model, so up on screen.
      const base = off >= 0 ? Math.min(p1[1], p2[1]) : Math.max(p1[1], p2[1]);
      const y = base - off;
      a = [p1[0], y];
      b = [p2[0], y];
    } else if (d.kind === "vertical") {
      const base = off >= 0 ? Math.max(p1[0], p2[0]) : Math.min(p1[0], p2[0]);
      const x = base + off;
      a = [x, p1[1]];
      b = [x, p2[1]];
    } else {
      const dx = p2[0] - p1[0];
      const dy = p2[1] - p1[1];
      const l = Math.hypot(dx, dy) || 1;
      const n = [dy / l, -dx / l];
      a = [p1[0] + n[0] * off, p1[1] + n[1] * off];
      b = [p2[0] + n[0] * off, p2[1] + n[1] * off];
    }
    // Extension lines: from just off the part to just past the dimension line.
    for (const [p, q] of [
      [p1, a],
      [p2, b],
    ]) {
      const dx = q[0] - p[0];
      const dy = q[1] - p[1];
      const l = Math.hypot(dx, dy);
      if (l > 4) parts.push(line(p[0] + (dx / l) * 3, p[1] + (dy / l) * 3, q[0] + (dx / l) * 5, q[1] + (dy / l) * 5));
    }
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
    parts.push(line(a[0], a[1], b[0], b[1]), arrow(a[0], a[1], ang), arrow(b[0], b[1], ang + Math.PI));
    const length = d.kind === "horizontal" ? Math.abs(d.x2 - d.x1) : d.kind === "vertical" ? Math.abs(d.y2 - d.y1) : Math.hypot(d.x2 - d.x1, d.y2 - d.y1);
    const label = d.label || num(length);
    const mx = (a[0] + b[0]) / 2;
    const my = (a[1] + b[1]) / 2;
    if (d.kind === "vertical") parts.push(text(mx - 5, my, label, 90));
    else if (d.kind === "aligned") {
      const deg = (ang * 180) / Math.PI;
      const upright = deg > 90 || deg < -90 ? deg + 180 : deg;
      grow(px, mx - 30, my - 20);
      grow(px, mx + 30, my + 4);
      parts.push(`<text x="${mx.toFixed(2)}" y="${(my - 5).toFixed(2)}" transform="rotate(${upright.toFixed(1)} ${mx.toFixed(2)} ${my.toFixed(2)})" text-anchor="middle">${esc(label)}</text>`);
    } else parts.push(text(mx, my - 5, label));
    return parts.join("");
  }

  const title = `${v.name || "View"}`.toUpperCase();
  const titleY = px.maxY + 26;
  grow(px, X(geo.maxX) / 2 - 40, titleY + 4);
  void units;
  return {
    shapes: out.join(""),
    dims: dims.join(""),
    title: `<text class="view-title" x="${(X(geo.maxX) / 2).toFixed(2)}" y="${titleY.toFixed(2)}" text-anchor="middle">${esc(title)}</text>`,
    box: px,
  };
}

function role(name: string): "front" | "top" | "right" | "other" {
  const n = name.toLowerCase();
  if (n.includes("front")) return "front";
  if (n.includes("top") || n.includes("plan")) return "top";
  if (n.includes("right") || n.includes("side")) return "right";
  return "other";
}

/** The drawing as a standalone SVG document. */
export function drawingSvg(views: DrawingView[], opts: { title: string; units: string }): string {
  if (!views.length) return "";
  // One scale for every view, so they line up.
  const biggest = Math.max(
    ...views.map((v) => {
      const b = shapeBox(v.shapes);
      return Math.max(b.maxX - b.minX, b.maxY - b.minY);
    }),
    1e-6,
  );
  const scale = TARGET / biggest;
  const drawn = views.map((v) => ({ v, d: drawView(v, scale, opts.units), role: role(v.name) }));
  const pick = (r: string) => drawn.find((x) => x.role === r);
  const front = pick("front");
  const top = front && pick("top");
  const right = front && pick("right");
  const rest = drawn.filter((x) => x !== front && x !== top && x !== right);
  const w = (b: Box) => b.maxX - b.minX;
  const h = (b: Box) => b.maxY - b.minY;

  const placed: { d: Drawn; x: number; y: number }[] = [];
  let width = 0;
  let height = 0;
  if (front) {
    // The front view's own origin is its part's lower-left corner; line the
    // top view up with it above, and the right view beside it.
    const topH = top ? h(top.d.box) + GAP : 0;
    const leftPad = Math.max(-front.d.box.minX, top ? -top.d.box.minX : 0);
    const fy = MARGIN + topH - front.d.box.minY;
    const fx = MARGIN + leftPad;
    placed.push({ d: front.d, x: fx, y: fy });
    if (top) placed.push({ d: top.d, x: fx, y: MARGIN - top.d.box.minY });
    if (right) placed.push({ d: right.d, x: fx + front.d.box.maxX + GAP - right.d.box.minX, y: fy });
    width = Math.max(fx + front.d.box.maxX, top ? fx + top.d.box.maxX : 0, right ? fx + front.d.box.maxX + GAP + w(right.d.box) : 0);
    height = Math.max(fy + front.d.box.maxY, right ? fy + right.d.box.maxY : 0);
  }
  let x = MARGIN;
  const rowY = height ? height + GAP : MARGIN;
  let rowH = 0;
  for (const r of rest) {
    placed.push({ d: r.d, x: x - r.d.box.minX, y: rowY - r.d.box.minY });
    x += w(r.d.box) + GAP;
    rowH = Math.max(rowH, h(r.d.box));
  }
  width = Math.max(width, x - GAP);
  height = Math.max(height, rest.length ? rowY + rowH : height);

  // Title block.
  const blockW = 300;
  const blockH = 58;
  width = Math.max(width + MARGIN, blockW + 2 * MARGIN);
  const by = height + 30;
  const bx = width - blockW - MARGIN / 2;
  height = by + blockH + MARGIN / 2;
  const units = opts.units === "in" ? "INCHES" : "MILLIMETERS";

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil(width)}" height="${Math.ceil(height)}" viewBox="0 0 ${Math.ceil(width)} ${Math.ceil(height)}" font-family="Helvetica, Arial, sans-serif" font-size="${FONT}">
<style>
  .part { fill: none; stroke: #1d2733; stroke-linecap: round; stroke-linejoin: round; }
  .dims line, .dims .dim-line { stroke: #2b5ea8; stroke-width: 0.9; }
  .dims .dim-arrow { fill: #2b5ea8; stroke: none; }
  .dims text { fill: #1f4a87; }
  .view-title { font-size: 12px; font-weight: 700; letter-spacing: 1px; fill: #444; }
  .block text { fill: #222; }
</style>
<rect x="0" y="0" width="100%" height="100%" fill="#ffffff"/>
${placed
  .map((p) => `<g transform="translate(${p.x.toFixed(2)} ${p.y.toFixed(2)})"><g class="part">${p.d.shapes}</g><g class="dims">${p.d.dims}</g>${p.d.title}</g>`)
  .join("\n")}
<g class="block" transform="translate(${bx.toFixed(2)} ${by.toFixed(2)})">
  <rect width="${blockW}" height="${blockH}" fill="none" stroke="#1d2733" stroke-width="1.4"/>
  <line x1="0" y1="30" x2="${blockW}" y2="30" stroke="#1d2733" stroke-width="0.8"/>
  <text x="10" y="21" font-weight="700" font-size="15">${esc(opts.title.slice(0, 34))}</text>
  <text x="10" y="48" font-size="11">UNITS: ${units}</text>
  <text x="${blockW - 10}" y="48" font-size="11" text-anchor="end">THIRD-ANGLE PROJECTION</text>
</g>
</svg>
`;
}
