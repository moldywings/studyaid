// Function graphs and data charts, drawn from short text blocks in notes:
//
//   ```plot                         ```chart
//   y = a*x^2 - 3                   type: bar
//   sin(x)                          ```           (charts the table above it)
//   a = 1 from -5 to 5
//   x: -10 to 10
//   ```
//
// Plots can be panned, zoomed and traced, show intercepts and intersections,
// and get a slider for each letter other than x.

import { compile, plainMath, type Env } from "./mathexpr";

// ---- Reading a plot block --------------------------------------------------

export interface PlotFunction {
  label: string;
  fn: (env: Env) => number;
}

export interface Slider {
  name: string;
  value: number;
  min: number;
  max: number;
  step: number;
}

export interface PlotSpec {
  title: string;
  functions: PlotFunction[];
  points: { x: number; y: number; label: string }[];
  sliders: Slider[];
  x: [number, number] | null;
  y: [number, number] | null;
  grid: boolean;
  errors: string[];
}

const num = (s: string) => {
  const t = s.trim().replace(/−/g, "-");
  if (/^-?(\d+\.?\d*|\.\d+)(e-?\d+)?$/i.test(t)) return Number(t);
  // Allow pi and simple expressions such as 2pi.
  try {
    const c = compile(t);
    if (!c.vars.length) return c.fn({});
  } catch {
    // not a number
  }
  return NaN;
};

function range(rest: string): [number, number] | null {
  const m = /^\s*(?::|from)?\s*\[?\s*(.+?)\s*(?:to|,|\.\.)\s*(.+?)\s*\]?\s*$/i.exec(rest);
  if (!m) return null;
  const a = num(m[1]);
  const b = num(m[2]);
  return Number.isFinite(a) && Number.isFinite(b) && a !== b ? [Math.min(a, b), Math.max(a, b)] : null;
}

export function parsePlot(src: string): PlotSpec {
  const spec: PlotSpec = { title: "", functions: [], points: [], sliders: [], x: null, y: null, grid: true, errors: [] };
  const named = new Map<string, Slider>();
  const wanted = new Set<string>();
  for (const raw of src.split("\n")) {
    // Math delimiters ($...$, \(...\)) are dropped: the whole block is math.
    const line = raw.replace(/\s+(\/\/|#).*$/, "").replace(/\$|\\[()[\]]/g, "").trim();
    if (!line || line.startsWith("//") || line.startsWith("#")) continue;
    let m: RegExpExecArray | null;
    if ((m = /^title\s*:\s*(.*)$/i.exec(line))) {
      spec.title = /\\[a-z]/i.test(m[1]) ? plainMath(m[1]) : m[1];
    } else if ((m = /^grid\s*:\s*(\w+)$/i.exec(line))) {
      spec.grid = !/^(off|no|false|none)$/i.test(m[1]);
    } else if ((m = /^([xy])\s*(?::|from|\s)\s*(.*\b(?:to|\.\.)\b.*|\[.*\]|.*,.*)$/i.exec(line)) && !/=/.test(line)) {
      const r = range(m[2]);
      if (r) spec[m[1].toLowerCase() as "x" | "y"] = r;
      else spec.errors.push(`Can't read the range "${line}"`);
    } else if ((m = /^(?:point\s*)?\(\s*([^,()]+)\s*,\s*([^,()]+)\s*\)\s*(.*)$/i.exec(line))) {
      const x = num(m[1]);
      const y = num(m[2]);
      if (Number.isFinite(x) && Number.isFinite(y)) spec.points.push({ x, y, label: m[3].trim() });
      else spec.errors.push(`Can't read the point "${line}"`);
    } else if ((m = /^([a-wzA-WZ]|[a-zA-Z]\w*?)\s*=\s*([-+\d.eπpi\s*/()]+?)(?:\s+from\s+(.+?)\s+to\s+(.+?))?(?:\s+step\s+(\S+))?$/.exec(line)) && Number.isFinite(num(m[2])) && !/^(y|f\(x\))$/i.test(m[1])) {
      const value = num(m[2]);
      const min = m[3] !== undefined ? num(m[3]) : Math.min(-10, value * 2 || -10);
      const max = m[4] !== undefined ? num(m[4]) : Math.max(10, value * 2 || 10);
      const step = m[5] !== undefined ? num(m[5]) : niceStep(Math.max(max, value) - Math.min(min, value), 200);
      named.set(m[1], { name: m[1], value, min: Math.min(min, value), max: Math.max(max, value), step: step > 0 ? step : 0.01 });
    } else {
      // y = ..., f(x) = ..., or just an expression in x.
      const fm = /^(?:y|[a-zA-Z]\w*\s*\(\s*x\s*\))\s*=\s*(.+)$/.exec(line);
      const body = fm ? fm[1] : line;
      try {
        const c = compile(body);
        c.vars.filter((v) => v !== "x").forEach((v) => wanted.add(v));
        spec.functions.push({ label: plainMath(line), fn: c.fn });
      } catch (e) {
        spec.errors.push(`Can't read "${line}": ${e instanceof Error ? e.message : e}`);
      }
    }
  }
  for (const v of wanted) if (!named.has(v)) named.set(v, { name: v, value: 1, min: -10, max: 10, step: 0.05 });
  spec.sliders = [...named.values()].filter((s) => wanted.has(s.name));
  return spec;
}

// ---- Numbers on axes ---------------------------------------------------------

/** A tidy grid step for a span: 1, 2 or 5 times a power of ten. */
function niceStep(span: number, target: number) {
  const raw = span / target;
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const f = raw / p;
  return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * p;
}

export function fmt(v: number) {
  if (!Number.isFinite(v)) return "undefined";
  if (Math.abs(v) < 1e-10) return "0";
  const a = Math.abs(v);
  if (a >= 1e6 || a < 1e-4) return v.toExponential(2).replace(/\.?0+e/, "e");
  return String(+v.toFixed(a >= 100 ? 1 : a >= 1 ? 3 : 4));
}

function cssVar(el: Element, name: string, fallback: string) {
  return getComputedStyle(el).getPropertyValue(name).trim() || fallback;
}

const PALETTE = ["--plot-1", "--plot-2", "--plot-3", "--plot-4", "--plot-5", "--plot-6"];
const FALLBACK = ["#7c6cf0", "#e0699a", "#3fae8c", "#e09a3e", "#4a9be0", "#b0b04a"];

// ---- Special points ----------------------------------------------------------

export interface Marked {
  x: number;
  y: number;
  kind: "x-intercept" | "y-intercept" | "intersection";
}

/** Roots of g in [a, b] found by sign changes and bisection. */
function roots(g: (x: number) => number, a: number, b: number, n = 400): number[] {
  const out: number[] = [];
  let px = a;
  let py = g(a);
  for (let i = 1; i <= n; i++) {
    const x = a + ((b - a) * i) / n;
    const y = g(x);
    if (Number.isFinite(py) && Number.isFinite(y)) {
      if (py === 0) out.push(px);
      else if (Math.sign(py) !== Math.sign(y) && y !== 0) {
        let lo = px;
        let hi = x;
        let flo = py;
        for (let k = 0; k < 50; k++) {
          const mid = (lo + hi) / 2;
          const fm = g(mid);
          if (Math.sign(fm) === Math.sign(flo)) {
            lo = mid;
            flo = fm;
          } else hi = mid;
        }
        const r = (lo + hi) / 2;
        // A jump across an asymptote isn't a root.
        if (Math.abs(g(r)) < 1e-6 * Math.max(1, Math.abs(py), Math.abs(y))) out.push(r);
      }
    }
    px = x;
    py = y;
  }
  return out;
}

export function specialPoints(fns: ((x: number) => number)[], a: number, b: number): Marked[] {
  const out: Marked[] = [];
  fns.forEach((f, i) => {
    for (const r of roots(f, a, b)) out.push({ x: r, y: 0, kind: "x-intercept" });
    const y0 = f(0);
    if (a <= 0 && b >= 0 && Number.isFinite(y0)) out.push({ x: 0, y: y0, kind: "y-intercept" });
    for (let j = i + 1; j < fns.length; j++) {
      const g = fns[j];
      for (const r of roots((x) => f(x) - g(x), a, b)) out.push({ x: r, y: f(r), kind: "intersection" });
    }
  });
  // Drop near-duplicates.
  return out.filter((p, i) => out.findIndex((q) => Math.abs(q.x - p.x) < 1e-7 && Math.abs(q.y - p.y) < 1e-7) === i).slice(0, 60);
}

// ---- The interactive plot ------------------------------------------------------

const HEIGHT = 320;

/** Draws a plot block into `host`; returns a function that removes it. */
export function mountPlot(host: HTMLElement, src: string): () => void {
  const spec = parsePlot(src);
  host.replaceChildren();
  host.classList.add("plot");
  if (spec.title) {
    const t = document.createElement("div");
    t.className = "plot-title";
    t.textContent = spec.title;
    host.append(t);
  }
  const env: Env = {};
  for (const s of spec.sliders) env[s.name] = s.value;

  const sliders = document.createElement("div");
  sliders.className = "plot-sliders";
  for (const s of spec.sliders) {
    const row = document.createElement("label");
    row.className = "plot-slider";
    const name = document.createElement("span");
    name.className = "plot-slider-name";
    name.textContent = `${s.name} =`;
    const input = document.createElement("input");
    input.type = "range";
    input.min = String(s.min);
    input.max = String(s.max);
    input.step = String(s.step);
    input.value = String(s.value);
    input.setAttribute("aria-label", s.name);
    const value = document.createElement("span");
    value.className = "plot-slider-value";
    value.textContent = fmt(s.value);
    input.addEventListener("input", () => {
      env[s.name] = Number(input.value);
      value.textContent = fmt(env[s.name]);
      draw();
    });
    row.append(name, input, value);
    sliders.append(row);
  }
  if (spec.sliders.length) host.append(sliders);

  const canvas = document.createElement("canvas");
  canvas.className = "plot-canvas";
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", `Graph of ${spec.functions.map((f) => f.label).join(", ")}`);
  host.append(canvas);

  const foot = document.createElement("div");
  foot.className = "plot-foot";
  const legend = document.createElement("div");
  legend.className = "plot-legend";
  const readout = document.createElement("div");
  readout.className = "plot-readout";
  const reset = document.createElement("button");
  reset.className = "link small plot-reset";
  reset.textContent = "Reset view";
  foot.append(legend, readout, reset);
  host.append(foot);

  if (spec.errors.length) {
    const err = document.createElement("div");
    err.className = "plot-errors small";
    err.textContent = spec.errors.join(" · ");
    host.append(err);
  }

  const colors = spec.functions.map((_, i) => cssVar(host, PALETTE[i % PALETTE.length], FALLBACK[i % FALLBACK.length]));
  spec.functions.forEach((f, i) => {
    const item = document.createElement("span");
    item.className = "plot-legend-item";
    const sw = document.createElement("i");
    sw.style.background = colors[i];
    item.append(sw, document.createTextNode(f.label));
    legend.append(item);
  });

  // The view: x range, and y range (worked out from the functions unless given).
  const initial = () => {
    const x = spec.x ?? [-10, 10];
    let y = spec.y;
    if (!y) {
      const vals: number[] = [];
      for (const f of spec.functions)
        for (let i = 0; i <= 200; i++) {
          const v = f.fn({ ...env, x: x[0] + ((x[1] - x[0]) * i) / 200 });
          if (Number.isFinite(v)) vals.push(v);
        }
      for (const p of spec.points) vals.push(p.y);
      vals.sort((a, b) => a - b);
      // Ignore the wildest 5% (asymptotes).
      const lo = vals.length ? vals[Math.floor(vals.length * 0.03)] : -5;
      const hi = vals.length ? vals[Math.ceil(vals.length * 0.97) - 1] : 5;
      const pad = Math.max((hi - lo) * 0.12, 1);
      y = [Math.min(lo - pad, -1), Math.max(hi + pad, 1)];
      if (lo >= 0) y[0] = Math.min(-pad / 2, -0.5);
    }
    return { x0: x[0], x1: x[1], y0: y[0], y1: y[1] };
  };
  let view = initial();
  let width = 0;
  let hover: { px: number; py: number } | null = null;
  let marks: Marked[] = [];

  const sx = (x: number) => ((x - view.x0) / (view.x1 - view.x0)) * width;
  const sy = (y: number) => HEIGHT - ((y - view.y0) / (view.y1 - view.y0)) * HEIGHT;
  const wx = (px: number) => view.x0 + (px / width) * (view.x1 - view.x0);
  const wy = (py: number) => view.y0 + ((HEIGHT - py) / HEIGHT) * (view.y1 - view.y0);
  const fx = (i: number) => (x: number) => spec.functions[i].fn({ ...env, x });

  let frame = 0;
  function draw() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(paint);
  }

  function paint() {
    const cs = getComputedStyle(host);
    width = Math.max(200, host.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(HEIGHT * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(HEIGHT * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${HEIGHT}px`;
    }
    const c = canvas.getContext("2d")!;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    const text = cssVar(host, "--text", "#ddd");
    const muted = cssVar(host, "--text-muted", "#999");
    const border = cssVar(host, "--border", "#444");
    const bg = cssVar(host, "--bg", "#1e1e1e");
    c.fillStyle = bg;
    c.fillRect(0, 0, width, HEIGHT);

    // Grid and axes.
    const stepX = niceStep(view.x1 - view.x0, Math.max(4, width / 90));
    const stepY = niceStep(view.y1 - view.y0, 6);
    c.font = "11px system-ui, sans-serif";
    c.lineWidth = 1;
    if (spec.grid) {
      c.strokeStyle = border;
      c.globalAlpha = 0.55;
      c.beginPath();
      for (let x = Math.ceil(view.x0 / stepX) * stepX; x <= view.x1; x += stepX) {
        c.moveTo(Math.round(sx(x)) + 0.5, 0);
        c.lineTo(Math.round(sx(x)) + 0.5, HEIGHT);
      }
      for (let y = Math.ceil(view.y0 / stepY) * stepY; y <= view.y1; y += stepY) {
        c.moveTo(0, Math.round(sy(y)) + 0.5);
        c.lineTo(width, Math.round(sy(y)) + 0.5);
      }
      c.stroke();
      c.globalAlpha = 1;
    }
    const ax = Math.min(Math.max(sx(0), 0), width);
    const ay = Math.min(Math.max(sy(0), 0), HEIGHT);
    c.strokeStyle = muted;
    c.beginPath();
    c.moveTo(Math.round(ax) + 0.5, 0);
    c.lineTo(Math.round(ax) + 0.5, HEIGHT);
    c.moveTo(0, Math.round(ay) + 0.5);
    c.lineTo(width, Math.round(ay) + 0.5);
    c.stroke();
    c.fillStyle = muted;
    c.textAlign = "center";
    c.textBaseline = "top";
    for (let x = Math.ceil(view.x0 / stepX) * stepX; x <= view.x1; x += stepX) {
      if (Math.abs(x) < stepX / 2 || sx(x) < 10 || sx(x) > width - 10) continue;
      c.fillText(fmt(x), sx(x), Math.min(ay + 3, HEIGHT - 14));
    }
    c.textAlign = "right";
    c.textBaseline = "middle";
    for (let y = Math.ceil(view.y0 / stepY) * stepY; y <= view.y1; y += stepY) {
      if (Math.abs(y) < stepY / 2 || sy(y) < 8 || sy(y) > HEIGHT - 8) continue;
      c.fillText(fmt(y), Math.max(ax - 4, 28), sy(y));
    }

    // Curves, broken at gaps and asymptotes.
    const n = Math.ceil(width * 1.5);
    spec.functions.forEach((_, i) => {
      const f = fx(i);
      c.strokeStyle = colors[i];
      c.lineWidth = 2;
      c.beginPath();
      let pen = false;
      let prev = NaN;
      for (let k = 0; k <= n; k++) {
        const x = view.x0 + ((view.x1 - view.x0) * k) / n;
        const y = f(x);
        const py = sy(y);
        if (!Number.isFinite(y) || Math.abs(py) > HEIGHT * 20 || (pen && Math.abs(py - prev) > HEIGHT * 3)) {
          pen = false;
          prev = NaN;
          continue;
        }
        if (pen) c.lineTo(sx(x), py);
        else c.moveTo(sx(x), py);
        pen = true;
        prev = py;
      }
      c.stroke();
    });

    // Intercepts and intersections.
    marks = specialPoints(spec.functions.map((_, i) => fx(i)), view.x0, view.x1);
    c.lineWidth = 1.5;
    for (const m of marks) {
      c.beginPath();
      c.arc(sx(m.x), sy(m.y), 3.5, 0, Math.PI * 2);
      c.fillStyle = bg;
      c.fill();
      c.strokeStyle = text;
      c.stroke();
    }
    for (const p of spec.points) {
      c.beginPath();
      c.arc(sx(p.x), sy(p.y), 4, 0, Math.PI * 2);
      c.fillStyle = text;
      c.fill();
      if (p.label) {
        c.textAlign = "left";
        c.textBaseline = "bottom";
        c.fillText(p.label, sx(p.x) + 6, sy(p.y) - 4);
      }
    }

    // Tracing: snap to a marked point near the pointer, else follow the
    // nearest curve at the pointer's x.
    readout.textContent = "";
    if (hover) {
      const near = marks.find((m) => Math.hypot(sx(m.x) - hover!.px, sy(m.y) - hover!.py) < 9);
      if (near) {
        readout.textContent = `${near.kind.replace("-", " ")}: (${fmt(near.x)}, ${fmt(near.y)})`;
        c.beginPath();
        c.arc(sx(near.x), sy(near.y), 6, 0, Math.PI * 2);
        c.strokeStyle = text;
        c.stroke();
      } else if (spec.functions.length) {
        const x = wx(hover.px);
        let best = -1;
        let dist = Infinity;
        spec.functions.forEach((_, i) => {
          const y = fx(i)(x);
          const d = Math.abs(sy(y) - hover!.py);
          if (Number.isFinite(y) && d < dist) {
            dist = d;
            best = i;
          }
        });
        c.strokeStyle = muted;
        c.setLineDash([3, 3]);
        c.beginPath();
        c.moveTo(hover.px + 0.5, 0);
        c.lineTo(hover.px + 0.5, HEIGHT);
        c.stroke();
        c.setLineDash([]);
        if (best >= 0) {
          const y = fx(best)(x);
          c.beginPath();
          c.arc(hover.px, sy(y), 4.5, 0, Math.PI * 2);
          c.fillStyle = colors[best];
          c.fill();
          readout.textContent = `x = ${fmt(x)}, y = ${fmt(y)}${spec.functions.length > 1 ? `  (${spec.functions[best].label})` : ""}`;
        } else readout.textContent = `x = ${fmt(x)}`;
      }
    }
  }

  // Pan, zoom and trace.
  let drag: { x: number; y: number; v: typeof view } | null = null;
  const pos = (e: PointerEvent | WheelEvent) => {
    const r = canvas.getBoundingClientRect();
    return { px: e.clientX - r.left, py: e.clientY - r.top };
  };
  canvas.addEventListener("pointerdown", (e) => {
    drag = { x: e.clientX, y: e.clientY, v: { ...view } };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    hover = pos(e);
    if (drag) {
      const dx = ((e.clientX - drag.x) / width) * (drag.v.x1 - drag.v.x0);
      const dy = ((e.clientY - drag.y) / HEIGHT) * (drag.v.y1 - drag.v.y0);
      view = { x0: drag.v.x0 - dx, x1: drag.v.x1 - dx, y0: drag.v.y0 + dy, y1: drag.v.y1 + dy };
    }
    draw();
  });
  canvas.addEventListener("pointerup", () => (drag = null));
  canvas.addEventListener("pointerleave", () => {
    hover = null;
    draw();
  });
  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const { px, py } = pos(e);
      const k = Math.exp(Math.sign(e.deltaY) * Math.min(Math.abs(e.deltaY), 120) * 0.0025);
      const cx = wx(px);
      const cy = wy(py);
      view = { x0: cx + (view.x0 - cx) * k, x1: cx + (view.x1 - cx) * k, y0: cy + (view.y0 - cy) * k, y1: cy + (view.y1 - cy) * k };
      draw();
    },
    { passive: false },
  );
  const resetView = () => {
    view = initial();
    draw();
  };
  canvas.addEventListener("dblclick", resetView);
  reset.addEventListener("click", resetView);

  const ro = new ResizeObserver(() => draw());
  ro.observe(host);
  draw();
  return () => {
    ro.disconnect();
    cancelAnimationFrame(frame);
  };
}

// ---- Charts from tables ----------------------------------------------------------

export interface ChartSpec {
  type: "bar" | "line" | "scatter";
  title: string;
  /** Column names to chart, or all numeric ones. */
  columns: string[] | null;
}

export function parseChart(src: string): ChartSpec {
  const spec: ChartSpec = { type: "bar", title: "", columns: null };
  for (const line of src.split("\n")) {
    const m = /^\s*(\w+)\s*:\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (key === "type" && /^(bar|line|scatter)$/i.test(m[2])) spec.type = m[2].toLowerCase() as ChartSpec["type"];
    else if (key === "title") spec.title = m[2];
    else if (key === "columns" || key === "series") spec.columns = m[2].split(",").map((s) => s.trim()).filter(Boolean);
  }
  return spec;
}

export interface TableData {
  head: string[];
  rows: string[][];
}

export function readTable(table: HTMLTableElement): TableData {
  const cells = (tr: Element) => [...tr.querySelectorAll("th, td")].map((c) => (c.textContent ?? "").trim());
  const trs = [...table.querySelectorAll("tr")];
  const head = trs.length ? cells(trs[0]) : [];
  return { head, rows: trs.slice(1).map(cells) };
}

const toNum = (s: string) => {
  const t = s.replace(/[,$%\s]/g, "").replace(/−/g, "-");
  return t && !Number.isNaN(Number(t)) ? Number(t) : NaN;
};

/** Draws a chart of a table's numeric columns against its first column, as SVG. */
export function mountChart(host: HTMLElement, src: string, data: TableData | null): void {
  const spec = parseChart(src);
  host.replaceChildren();
  host.classList.add("chart");
  const note = (msg: string) => {
    const p = document.createElement("div");
    p.className = "plot-errors small";
    p.textContent = msg;
    host.append(p);
  };
  if (!data || !data.rows.length) return note("A chart shows the table just above it. Put a table before this block.");
  const series = data.head
    .map((name, i) => ({ name, i }))
    .slice(1)
    .filter((c) => (!spec.columns || spec.columns.some((n) => n.toLowerCase() === c.name.toLowerCase())) && data.rows.some((r) => Number.isFinite(toNum(r[c.i] ?? ""))));
  if (!series.length) return note("The table above has no columns of numbers to chart.");
  const labels = data.rows.map((r) => r[0] ?? "");
  const xs = labels.map(toNum);
  const numericX = spec.type !== "bar" && xs.every(Number.isFinite);
  const W = 640;
  const H = 300;
  const L = 48;
  const R = 12;
  const T = spec.title ? 28 : 12;
  const B = 36;
  const vals = series.flatMap((s) => data.rows.map((r) => toNum(r[s.i] ?? ""))).filter(Number.isFinite);
  let y0 = Math.min(0, ...vals);
  let y1 = Math.max(0, ...vals);
  if (y0 === y1) y1 = y0 + 1;
  const stepY = niceStep(y1 - y0, 5);
  y0 = Math.floor(y0 / stepY) * stepY;
  y1 = Math.ceil(y1 / stepY) * stepY;
  const x0 = numericX ? Math.min(...xs) : 0;
  const x1 = numericX ? Math.max(...xs) : labels.length;
  const px = (i: number) =>
    numericX ? L + ((xs[i] - x0) / (x1 - x0 || 1)) * (W - L - R) : L + ((i + 0.5) / labels.length) * (W - L - R);
  const py = (v: number) => T + (1 - (v - y0) / (y1 - y0)) * (H - T - B);
  const colors = series.map((_, k) => cssVar(host, PALETTE[k % PALETTE.length], FALLBACK[k % FALLBACK.length]));
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  const parts: string[] = [];
  if (spec.title) parts.push(`<text x="${W / 2}" y="18" text-anchor="middle" class="chart-title">${esc(spec.title)}</text>`);
  for (let v = y0; v <= y1 + stepY / 2; v += stepY) {
    parts.push(`<line x1="${L}" x2="${W - R}" y1="${py(v)}" y2="${py(v)}" class="chart-grid"/>`);
    parts.push(`<text x="${L - 6}" y="${py(v) + 4}" text-anchor="end" class="chart-tick">${esc(fmt(v))}</text>`);
  }
  const every = Math.ceil(labels.length / 12);
  labels.forEach((l, i) => {
    if (i % every) return;
    parts.push(`<text x="${px(i)}" y="${H - B + 16}" text-anchor="middle" class="chart-tick">${esc(l.length > 12 ? `${l.slice(0, 11)}…` : l)}</text>`);
  });
  parts.push(`<line x1="${L}" x2="${W - R}" y1="${py(0)}" y2="${py(0)}" class="chart-axis"/>`);
  if (spec.type === "bar") {
    const slot = (W - L - R) / labels.length;
    const bw = Math.min(40, (slot * 0.8) / series.length);
    series.forEach((s, k) => {
      data.rows.forEach((r, i) => {
        const v = toNum(r[s.i] ?? "");
        if (!Number.isFinite(v)) return;
        const x = px(i) - (bw * series.length) / 2 + k * bw;
        const top = Math.min(py(v), py(0));
        parts.push(
          `<rect x="${x}" y="${top}" width="${Math.max(1, bw - 2)}" height="${Math.abs(py(v) - py(0))}" rx="2" fill="${colors[k]}"><title>${esc(`${labels[i]}, ${s.name}: ${fmt(v)}`)}</title></rect>`,
        );
      });
    });
  } else {
    series.forEach((s, k) => {
      const pts = data.rows.map((r, i) => ({ i, v: toNum(r[s.i] ?? "") })).filter((p) => Number.isFinite(p.v) && (!numericX || Number.isFinite(xs[p.i])));
      if (spec.type === "line" && pts.length > 1) {
        const order = numericX ? [...pts].sort((a, b) => xs[a.i] - xs[b.i]) : pts;
        parts.push(`<polyline fill="none" stroke="${colors[k]}" stroke-width="2" points="${order.map((p) => `${px(p.i)},${py(p.v)}`).join(" ")}"/>`);
      }
      for (const p of pts)
        parts.push(`<circle cx="${px(p.i)}" cy="${py(p.v)}" r="${spec.type === "scatter" ? 4 : 3}" fill="${colors[k]}"><title>${esc(`${labels[p.i]}, ${s.name}: ${fmt(p.v)}`)}</title></circle>`);
    });
  }
  const svg = `<svg viewBox="0 0 ${W} ${H}" class="chart-svg" role="img" aria-label="${esc(`${spec.type} chart of ${series.map((s) => s.name).join(", ")}`)}">${parts.join("")}</svg>`;
  const wrap = document.createElement("div");
  wrap.innerHTML = svg;
  host.append(wrap.firstElementChild!);
  if (series.length > 1) {
    const legend = document.createElement("div");
    legend.className = "plot-legend";
    series.forEach((s, k) => {
      const item = document.createElement("span");
      item.className = "plot-legend-item";
      const sw = document.createElement("i");
      sw.style.background = colors[k];
      item.append(sw, document.createTextNode(s.name));
      legend.append(item);
    });
    host.append(legend);
  }
}
