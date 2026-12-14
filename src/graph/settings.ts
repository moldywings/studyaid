// The graph's settings: how it looks, how its dots are grouped and
// colored, its physics, and its orientation. One set per library, saved in
// `.studyaid/graph.json` with the dots' positions (see GraphView). Every
// view of the graph (topics, notes, key ideas, and later the tutor's
// knowledge) shares them.
//
// Each knob is a slider over a fixed range whose default sits in the
// middle. Display knobs step through hand-picked round values; physics
// knobs are finer, on a log scale. Whatever is read from disk goes through
// `cleanSettings`, so a missing, old or hand-edited file can't break the view.

import { tr } from "../i18n";

export type Orientation = "free" | "vertical" | "radial";
export type GroupBy = "subject" | "topic" | "none";
/** Which lines decide a dot's level when the graph is oriented. */
export type LevelsFrom = "both" | "prerequisites" | "inside";

export interface GraphSettings {
  display: {
    /** Multipliers of the normal sizes. */
    dotSize: number;
    lineWidth: number;
    arrowSize: number;
    labelSize: number;
    /** Names show once zoomed in to this much of the "fit everything" zoom; group names show below it. */
    labelZoom: number;
  };
  groups: {
    by: GroupBy;
    /** A soft background color behind each group. */
    colors: boolean;
    /** How far the color spreads around the dots, in graph units. */
    spread: number;
    /** How soft its edge is, in graph units. */
    softness: number;
    /** How strong the color is, 0 to 1. */
    strength: number;
    /** Group names when zoomed out. */
    labels: boolean;
    /** Their size on screen, in pixels. */
    labelSize: number;
  };
  /**
   * Which kinds of dot show their names. A hidden name keeps its dot; the
   * name shows only while that dot is under the mouse or selected.
   */
  names: {
    topic: boolean;
    /** Notes and PDFs. */
    file: boolean;
    /** A topic's key ideas. */
    idea: boolean;
    /** Ideas taught in lessons (named around the one in focus). */
    prop: boolean;
  };
  physics: {
    /** How hard dots push each other apart. */
    repulsion: number;
    /** How hard lines pull their dots together (1 = normal). */
    linkPull: number;
    /** How long lines like to be, in graph units. */
    linkLength: number;
    /** Pull toward the middle. */
    centerPull: number;
    /** Pull toward the middle of the dot's group. 0 = off. */
    groupPull: number;
    /** How quickly movement dies down. */
    friction: number;
  };
  orientation: {
    mode: Orientation;
    levels: LevelsFrom;
    /** How hard dots are pulled onto their level. */
    strength: number;
    /** Distance between levels, in graph units. */
    spacing: number;
    /** Radius of the innermost ring (radial only), in graph units. */
    innerRadius: number;
  };
}

// ---- Sliders ----------------------------------------------------------------

/** A slider over fixed values (positions 0..n-1). */
export interface Steps {
  kind: "steps";
  values: readonly number[];
}
/** A slider over a log range (positions 0..100); `off` adds 0 at the far left. */
export interface LogRange {
  kind: "log";
  min: number;
  max: number;
  off?: boolean;
}
export type Knob = Steps | LogRange;

const steps = (...values: number[]): Steps => ({ kind: "steps", values });
const log = (min: number, max: number, off = false): LogRange => ({ kind: "log", min, max, off });

const TIMES = steps(0.25, 0.4, 0.5, 0.65, 0.8, 1, 1.25, 1.5, 2, 3, 4);

export const KNOBS = {
  display: {
    dotSize: TIMES,
    lineWidth: TIMES,
    arrowSize: TIMES,
    labelSize: steps(0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.15, 1.3, 1.5, 1.75, 2),
    labelZoom: steps(0.25, 0.35, 0.5, 0.65, 0.8, 1, 1.25, 1.5, 2, 3, 4),
  },
  groups: {
    spread: steps(5, 10, 15, 20, 25, 30, 40, 50, 60, 80, 100),
    softness: steps(4, 6, 8, 12, 16, 20, 25, 30, 40, 50, 60),
    strength: steps(0.03, 0.05, 0.07, 0.09, 0.11, 0.14, 0.18, 0.22, 0.3, 0.4, 0.5),
    labelSize: steps(9, 10, 11, 12, 13, 15, 17, 19, 22, 25, 28),
  },
  physics: {
    repulsion: log(60, 960),
    linkPull: log(0.25, 4),
    linkLength: log(15, 240),
    centerPull: log(0.0125, 0.2),
    groupPull: log(0.0125, 0.8, true),
    friction: log(0.15, 0.9),
  },
  orientation: {
    strength: log(0.2, 3.2),
    spacing: log(20, 320),
    innerRadius: log(25, 400),
  },
} as const;

export const DEFAULT_SETTINGS: GraphSettings = {
  display: { dotSize: 1, lineWidth: 1, arrowSize: 1, labelSize: 1, labelZoom: 1 },
  groups: { by: "subject", colors: true, spread: 30, softness: 20, strength: 0.14, labels: true, labelSize: 15 },
  names: { topic: true, file: true, idea: true, prop: true },
  physics: { repulsion: 240, linkPull: 1, linkLength: 60, centerPull: 0.05, groupPull: 0.1, friction: 0.4 },
  orientation: { mode: "free", levels: "both", strength: 0.8, spacing: 80, innerRadius: 100 },
};

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function sliderMax(k: Knob): number {
  return k.kind === "steps" ? k.values.length - 1 : 100;
}

export function toPosition(k: Knob, value: number): number {
  if (k.kind === "steps") {
    let best = 0;
    k.values.forEach((v, i) => {
      if (Math.abs(v - value) < Math.abs(k.values[best] - value)) best = i;
    });
    return best;
  }
  if (k.off && value <= 0) return 0;
  const p = (100 * Math.log(clamp(value, k.min, k.max) / k.min)) / Math.log(k.max / k.min);
  return k.off ? Math.max(1, Math.round(p)) : Math.round(p);
}

export function fromPosition(k: Knob, pos: number): number {
  if (k.kind === "steps") return k.values[clamp(Math.round(pos), 0, k.values.length - 1)];
  if (k.off && pos <= 0) return 0;
  const v = k.min * Math.exp((clamp(pos, 0, 100) / 100) * Math.log(k.max / k.min));
  // Three significant figures: no 0.1234567 in the file or on screen.
  return Number(v.toPrecision(3));
}

/** Snaps a value onto its slider (nearest step, or into the range). */
function snap(k: Knob, v: unknown, dflt: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return dflt;
  if (k.kind === "steps") return k.values[toPosition(k, v)];
  if (k.off && v <= 0) return 0;
  return clamp(v, k.min, k.max);
}

const pick = <T extends string>(v: unknown, options: readonly T[], dflt: T): T => (options.includes(v as T) ? (v as T) : dflt);

type Section = Record<string, unknown>;
const section = (raw: unknown): Section => (raw && typeof raw === "object" ? (raw as Section) : {});

/** Any JSON into valid settings: missing values get their default, numbers snap onto their slider. */
export function cleanSettings(raw: unknown): GraphSettings {
  const r = section(raw);
  const d = DEFAULT_SETTINGS;
  const num = <S extends keyof typeof KNOBS>(s: S, key: keyof (typeof KNOBS)[S] & keyof GraphSettings[S]) => {
    const knob = KNOBS[s][key] as Knob;
    return snap(knob, section(r[s])[key as string], d[s][key] as number);
  };
  const g = section(r.groups);
  const o = section(r.orientation);
  const nm = section(r.names);
  const flag = (k: keyof GraphSettings["names"]) => (typeof nm[k] === "boolean" ? (nm[k] as boolean) : d.names[k]);
  return {
    display: {
      dotSize: num("display", "dotSize"),
      lineWidth: num("display", "lineWidth"),
      arrowSize: num("display", "arrowSize"),
      labelSize: num("display", "labelSize"),
      labelZoom: num("display", "labelZoom"),
    },
    groups: {
      by: pick(g.by, ["subject", "topic", "none"], d.groups.by),
      colors: typeof g.colors === "boolean" ? g.colors : d.groups.colors,
      spread: num("groups", "spread"),
      softness: num("groups", "softness"),
      strength: num("groups", "strength"),
      labels: typeof g.labels === "boolean" ? g.labels : d.groups.labels,
      labelSize: num("groups", "labelSize"),
    },
    names: { topic: flag("topic"), file: flag("file"), idea: flag("idea"), prop: flag("prop") },
    physics: {
      repulsion: num("physics", "repulsion"),
      linkPull: num("physics", "linkPull"),
      linkLength: num("physics", "linkLength"),
      centerPull: num("physics", "centerPull"),
      groupPull: num("physics", "groupPull"),
      friction: num("physics", "friction"),
    },
    orientation: {
      mode: pick(o.mode, ["free", "vertical", "radial"], d.orientation.mode),
      levels: pick(o.levels, ["both", "prerequisites", "inside"], d.orientation.levels),
      strength: num("orientation", "strength"),
      spacing: num("orientation", "spacing"),
      innerRadius: num("orientation", "innerRadius"),
    },
  };
}

/** How a value reads next to its slider. */
export function showValue(section: keyof GraphSettings, key: string, v: number): string {
  if (section === "display") return `${v}×`;
  if (section === "groups" && key === "strength") return `${Math.round(v * 100)}%`;
  if (section === "groups" && key === "labelSize") return `${v}px`;
  if (section === "physics" && key === "groupPull" && v === 0) return tr("off");
  if (v >= 100) return String(Math.round(v));
  if (v >= 10) return String(Math.round(v * 10) / 10);
  return String(Number(v.toPrecision(2)));
}
