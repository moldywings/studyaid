import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import type { DayStats, StudyStats } from "../lib/types";
import type { WorkspaceActions } from "./Workspace";

import { tr, N_, plural, locale } from "../i18n";
const RANGES = [
  { days: 30, label: N_("30 days") },
  { days: 90, label: N_("90 days") },
  { days: 365, label: N_("Year") },
];

const minutesOf = (d: DayStats) => d.minutes.notes + d.minutes.practice;
const answersOf = (d: DayStats) => d.cards + d.questions;
const rightOf = (d: DayStats) => d.cards - d.cardsMissed + d.questionsRight;

export function duration(min: number): string {
  if (min < 60) return tr("{m} min", { m: min });
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? tr("{h} h {m} min", { h, m }) : tr("{h} h", { h });
}

/** "10h 36m": short enough for a tile. */
function short(min: number): string {
  if (min < 60) return tr("{m}m", { m: min });
  return min % 60 ? tr("{h}h {m}m", { h: Math.floor(min / 60), m: min % 60 }) : tr("{h}h", { h: min / 60 });
}

function dayLabel(date: string, long = false): string {
  const d = new Date(`${date}T12:00:00`);
  return d.toLocaleDateString(locale(), long ? { weekday: "short", month: "short", day: "numeric" } : { month: "short", day: "numeric" });
}

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map((m) => m * p).find((m) => m >= v) ?? 10 * p;
}

type Tip = { x: number; y: number; lines: string[]; flip?: boolean } | null;

/** One measure per day (or week) as bars, with a hover tooltip. */
function Bars({
  points,
  value,
  format,
  describe,
  label,
}: {
  points: { key: string; label: string }[];
  value: (i: number) => number;
  format: (v: number) => string;
  describe: (i: number) => string[];
  label: string;
}) {
  const [tip, setTip] = useState<Tip>(null);
  const W = 640;
  const H = 180;
  const pad = { l: 44, r: 8, t: 10, b: 24 };
  const max = niceMax(Math.max(...points.map((_, i) => value(i))));
  const iw = W - pad.l - pad.r;
  const ih = H - pad.t - pad.b;
  const slot = iw / Math.max(points.length, 1);
  const bw = Math.max(1, slot - 2);
  const ticks = [0, max / 2, max];
  const every = Math.ceil(points.length / 6);
  return (
    <div className="stats-chart" onMouseLeave={() => setTip(null)}>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label}>
        {ticks.map((t) => {
          const y = pad.t + ih - (t / max) * ih;
          return (
            <g key={t}>
              <line x1={pad.l} x2={W - pad.r} y1={y} y2={y} className="stats-grid" />
              <text x={pad.l - 6} y={y + 4} textAnchor="end" className="stats-axis">
                {format(t)}
              </text>
            </g>
          );
        })}
        {points.map((p, i) => {
          const v = value(i);
          const h = (v / max) * ih;
          const x = pad.l + i * slot + (slot - bw) / 2;
          const r = Math.min(4, bw / 2, h);
          const y = pad.t + ih - h;
          return (
            <g key={p.key}>
              {v > 0 && (
                <path
                  className="stats-bar"
                  d={`M${x},${pad.t + ih} V${y + r} Q${x},${y} ${x + r},${y} H${x + bw - r} Q${x + bw},${y} ${x + bw},${y + r} V${pad.t + ih} Z`}
                />
              )}
              <rect
                x={pad.l + i * slot}
                y={pad.t}
                width={slot}
                height={ih}
                fill="transparent"
                onMouseEnter={(e) => {
                  const box = (e.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
                  setTip({ x: ((pad.l + (i + 0.5) * slot) / W) * box.width, y: (y / H) * box.height, lines: describe(i), flip: i > points.length * 0.75 });
                }}
              />
              {i % every === 0 && (
                <text x={pad.l + (i + 0.5) * slot} y={H - 6} textAnchor="middle" className="stats-axis">
                  {p.label}
                </text>
              )}
            </g>
          );
        })}
        <line x1={pad.l} x2={W - pad.r} y1={pad.t + ih} y2={pad.t + ih} className="stats-baseline" />
      </svg>
      {tip && (
        <div className={`stats-tip${tip.flip ? " is-flipped" : ""}`} style={{ left: tip.x, top: tip.y }}>
          {tip.lines.map((l, i) => (
            <div key={i} className={i === 0 ? "stats-tip-title" : ""}>
              {l}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Accuracy per week as a line, 0 to 100%. Weeks without answers leave a gap. */
function AccuracyLine({ weeks }: { weeks: { key: string; label: string; answers: number; right: number }[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 640;
  const H = 180;
  const pad = { l: 44, r: 12, t: 10, b: 24 };
  const iw = W - pad.l - pad.r;
  const ih = H - pad.t - pad.b;
  const x = (i: number) => pad.l + (weeks.length === 1 ? iw / 2 : (i / (weeks.length - 1)) * iw);
  const y = (v: number) => pad.t + ih - v * ih;
  const pts = weeks.map((w, i) => (w.answers ? { i, v: w.right / w.answers } : null));
  let d = "";
  let pen = false;
  for (const p of pts) {
    if (!p) {
      pen = false;
      continue;
    }
    d += `${pen ? "L" : "M"}${x(p.i)},${y(p.v)} `;
    pen = true;
  }
  const every = Math.ceil(weeks.length / 6);
  const h = hover !== null ? weeks[hover] : null;
  return (
    <div className="stats-chart" onMouseLeave={() => setHover(null)}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={tr("Accuracy by week")}
        onMouseMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          const px = ((e.clientX - box.left) / box.width) * W;
          const i = Math.round(((px - pad.l) / iw) * (weeks.length - 1));
          setHover(Math.max(0, Math.min(weeks.length - 1, i)));
        }}
      >
        {[0, 0.5, 1].map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} className="stats-grid" />
            <text x={pad.l - 6} y={y(t) + 4} textAnchor="end" className="stats-axis">
              {Math.round(t * 100)}%
            </text>
          </g>
        ))}
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={pad.t + ih} className="stats-crosshair" />}
        <path d={d} className="stats-line" />
        {pts.map((p) => p && <circle key={p.i} cx={x(p.i)} cy={y(p.v)} r={hover === p.i ? 5 : 3} className="stats-dot" />)}
        {weeks.map(
          (w, i) =>
            i % every === 0 && (
              <text key={w.key} x={x(i)} y={H - 6} textAnchor="middle" className="stats-axis">
                {w.label}
              </text>
            ),
        )}
      </svg>
      {h && hover !== null && (
        <div className={`stats-tip${hover > weeks.length * 0.75 ? " is-flipped" : ""}`} style={{ left: `${(x(hover) / W) * 100}%`, top: `${((h.answers ? y(h.right / h.answers) : y(0.5)) / H) * 100}%` }}>
          <div className="stats-tip-title">{tr("Week of {label}", { label: h.label })}</div>
          <div>{h.answers ? tr("{v0}% right ({right} of {answers})", { v0: Math.round((h.right / h.answers) * 100), right: h.right, answers: h.answers }) : tr("No answers")}</div>
        </div>
      )}
    </div>
  );
}

/** Every day of the last 26 weeks as a square, darker for more study. */
function Calendar({ days }: { days: DayStats[] }) {
  const [tip, setTip] = useState<Tip>(null);
  const last = days.slice(-26 * 7);
  // Start on a Monday so each column is a week.
  const lead = (new Date(`${last[0].date}T12:00:00`).getDay() + 6) % 7;
  const cells: (DayStats | null)[] = [...Array(lead).fill(null), ...last];
  const score = (d: DayStats) => minutesOf(d) + answersOf(d) / 2;
  const top = Math.max(1, ...last.map(score));
  const level = (d: DayStats) => {
    const s = score(d);
    if (s <= 0) return 0;
    return Math.min(4, 1 + Math.floor((s / top) * 3.999));
  };
  const size = 13;
  const gap = 3;
  const cols = Math.ceil(cells.length / 7);
  const W = cols * (size + gap) + 28;
  const H = 7 * (size + gap) + 18;
  return (
    <div className="stats-chart stats-calendar" onMouseLeave={() => setTip(null)}>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={tr("Days studied, last 26 weeks")} style={{ maxWidth: W * 1.4 }}>
        {[N_("Mon"), N_("Wed"), N_("Fri")].map((l, i) => (
          <text key={l} x={0} y={18 + (i * 2) * (size + gap) + size - 3} className="stats-axis">
            {tr(l)}
          </text>
        ))}
        {cells.map((d, i) => {
          if (!d) return null;
          const c = Math.floor(i / 7);
          const r = i % 7;
          const x = 28 + c * (size + gap);
          const y = 18 + r * (size + gap);
          const first = new Date(`${d.date}T12:00:00`).getDate() <= 7 && r === 0;
          return (
            <g key={d.date}>
              {first && (
                <text x={x} y={11} className="stats-axis">
                  {new Date(`${d.date}T12:00:00`).toLocaleDateString(locale(), { month: "short" })}
                </text>
              )}
              <rect
                x={x}
                y={y}
                width={size}
                height={size}
                rx={3}
                className={`stats-cell level-${level(d)}`}
                onMouseEnter={(e) => {
                  const box = (e.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
                  const s = box.width / W;
                  setTip({
                    x: (x + size / 2) * s,
                    y: y * s,
                    lines: [
                      dayLabel(d.date, true),
                      minutesOf(d) ? tr("{time} studied", { time: duration(minutesOf(d)) }) : tr("No time recorded"),
                      `${plural(d.cards, "{n} card", "{n} cards")}${tr(", ")}${plural(d.questions, "{n} question", "{n} questions")}`,
                    ],
                  });
                }}
              />
            </g>
          );
        })}
      </svg>
      <div className="stats-legend muted small">
        {tr("Less")}{[0, 1, 2, 3, 4].map((l) => (
          <span key={l} className={`stats-swatch level-${l}`} />
        ))}
        {tr("More")}</div>
      {tip && (
        <div className={`stats-tip${tip.flip ? " is-flipped" : ""}`} style={{ left: tip.x, top: tip.y }}>
          {tip.lines.map((l, i) => (
            <div key={i} className={i === 0 ? "stats-tip-title" : ""}>
              {l}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Study stats and streaks. */
export default function StatsView({ actions }: { actions: WorkspaceActions }) {
  const [stats, setStats] = useState<StudyStats | null>(null);
  const [range, setRange] = useState(30);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .studyStats(365)
      .then(setStats)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [actions.version]);

  const view = useMemo(() => {
    if (!stats) return null;
    const days = stats.days.slice(-range);
    const sum = (f: (d: DayStats) => number) => days.reduce((n, d) => n + f(d), 0);
    // Weeks for the accuracy line, Monday first.
    const weeks: { key: string; label: string; answers: number; right: number }[] = [];
    for (const d of days) {
      const dt = new Date(`${d.date}T12:00:00`);
      const monday = new Date(dt);
      monday.setDate(dt.getDate() - ((dt.getDay() + 6) % 7));
      const key = monday.toISOString().slice(0, 10);
      let w = weeks[weeks.length - 1];
      if (!w || w.key !== key) {
        w = { key, label: dayLabel(key), answers: 0, right: 0 };
        weeks.push(w);
      }
      w.answers += answersOf(d);
      w.right += rightOf(d);
    }
    return {
      days,
      weeks,
      minutes: sum(minutesOf),
      cards: sum((d) => d.cards),
      questions: sum((d) => d.questions),
      answers: sum(answersOf),
      right: sum(rightOf),
      daysStudied: days.filter((d) => answersOf(d) > 0 || minutesOf(d) >= 5).length,
    };
  }, [stats, range]);

  if (error) return <div className="stats-view"><p className="ai-error">{error}</p></div>;
  if (!stats || !view) return <div className="stats-view loading" />;
  const today = stats.days[stats.days.length - 1];
  const empty = !stats.days.some((d) => answersOf(d) > 0 || minutesOf(d) > 0);
  // Past two months, a bar per week reads better than a sliver per day.
  const weekly = range > 60;
  const per = weekly ? tr("week") : tr("day");
  const buckets: { key: string; title: string; label: string; d: DayStats }[] = [];
  for (const d of view.days) {
    const dt = new Date(`${d.date}T12:00:00`);
    dt.setDate(dt.getDate() - (weekly ? (dt.getDay() + 6) % 7 : 0));
    const key = dt.toISOString().slice(0, 10);
    let b = buckets[buckets.length - 1];
    if (!b || b.key !== key) {
      b = {
        key,
        title: weekly ? tr("Week of {v0}", { v0: dayLabel(key) }) : dayLabel(d.date, true),
        label: dayLabel(key),
        d: { date: key, minutes: { notes: 0, practice: 0 }, cards: 0, cardsMissed: 0, questions: 0, questionsRight: 0 },
      };
      buckets.push(b);
    }
    b.d.minutes.notes += d.minutes.notes;
    b.d.minutes.practice += d.minutes.practice;
    b.d.cards += d.cards;
    b.d.cardsMissed += d.cardsMissed;
    b.d.questions += d.questions;
    b.d.questionsRight += d.questionsRight;
  }
  const points = buckets.map((b) => ({ key: b.key, label: b.label }));

  return (
    <div className="stats-view">
      <div className="stats-head">
        <h1>{tr("Stats")}</h1>
        <div className="segmented" role="group" aria-label={tr("Range")}>
          {RANGES.map((r) => (
            <button key={r.days} className={range === r.days ? "is-active" : ""} onClick={() => setRange(r.days)}>
              {tr(r.label)}
            </button>
          ))}
        </div>
      </div>

      <div className="stats-tiles">
        <div className="stats-tile">
          <div className="stats-tile-label">{tr("Streak")}</div>
          <div className="stats-tile-value">
            {plural(stats.streak, "{n} day", "{n} days")}
          </div>
          <div className="muted small">
            {stats.streak && !stats.studiedToday ? tr("Study today to keep it going. ") : ""}{tr("Best: {bestStreak}", { bestStreak: stats.bestStreak })}
          </div>
        </div>
        <div className="stats-tile">
          <div className="stats-tile-label">{tr("Today")}</div>
          <div className="stats-tile-value">{short(minutesOf(today))}</div>
          <div className="muted small">
            {tr("{cards} cards, {questions} questions", { cards: today.cards, questions: today.questions })}</div>
        </div>
        <div className="stats-tile">
          <div className="stats-tile-label">{tr("Time studied")}</div>
          <div className="stats-tile-value">{short(view.minutes)}</div>
          <div className="muted small">
            {tr("on {daysStudied} of the last {length} days", { daysStudied: view.daysStudied, length: view.days.length })}</div>
        </div>
        <div className="stats-tile">
          <div className="stats-tile-label">{tr("Answered")}</div>
          <div className="stats-tile-value">{view.answers.toLocaleString()}</div>
          <div className="muted small">
            {tr("{v0} cards, {v1} questions", { v0: view.cards.toLocaleString(), v1: view.questions.toLocaleString() })}</div>
        </div>
        <div className="stats-tile">
          <div className="stats-tile-label">{tr("Accuracy")}</div>
          <div className="stats-tile-value">{view.answers ? `${Math.round((view.right / view.answers) * 100)}%` : "–"}</div>
          <div className="muted small">{view.answers ? tr("{n} right", { n: view.right.toLocaleString() }) : tr("No answers yet")}</div>
        </div>
      </div>

      {empty && (
        <p className="muted stats-empty">
          {tr("Nothing to show yet. Time counts while you read, write and practice in StudyAid, and every flashcard and question you answer is added here.")}</p>
      )}

      <section>
        <h2>{tr("Days studied")}</h2>
        <Calendar days={stats.days} />
      </section>

      <section>
        <h2>{tr("Time studied per {per}", { per })}</h2>
        <Bars
          label={tr("Minutes studied per {per}", { per })}
          points={points}
          value={(i) => minutesOf(buckets[i].d)}
          format={(v) => (v >= 60 ? tr("{h}h", { h: +(v / 60).toFixed(1) }) : tr("{m}m", { m: Math.round(v) }))}
          describe={(i) => {
            const d = buckets[i].d;
            return [buckets[i].title, tr("{time} in all", { time: duration(minutesOf(d)) }), tr("Notes {notes} min, practice {practice} min", { notes: d.minutes.notes, practice: d.minutes.practice })];
          }}
        />
      </section>

      <section>
        <h2>{tr("Cards and questions answered per {per}", { per })}</h2>
        <Bars
          label={tr("Answers per {per}", { per })}
          points={points}
          value={(i) => answersOf(buckets[i].d)}
          format={(v) => String(Math.round(v))}
          describe={(i) => {
            const d = buckets[i].d;
            return [
              buckets[i].title,
              tr("{cards} ({n} remembered)", { cards: plural(d.cards, "{n} card", "{n} cards"), n: d.cards - d.cardsMissed }),
              tr("{questions} ({n} right)", { questions: plural(d.questions, "{n} question", "{n} questions"), n: d.questionsRight }),
            ];
          }}
        />
      </section>

      <section>
        <h2>{tr("Accuracy by week")}</h2>
        <AccuracyLine weeks={view.weeks} />
      </section>

      {stats.subjects.length > 0 && (
        <section>
          <h2>{tr("By subject, last year")}</h2>
          <table className="stats-table">
            <thead>
              <tr>
                <th>{tr("Subject")}</th>
                <th>{tr("Answered")}</th>
                <th>{tr("Right")}</th>
                <th aria-label={tr("Accuracy bar")} />
              </tr>
            </thead>
            <tbody>
              {stats.subjects.map((s) => {
                const pct = s.answers ? Math.round((s.right / s.answers) * 100) : 0;
                return (
                  <tr key={s.subject}>
                    <td>
                      <button className="link" data-nav onClick={() => actions.open(s.subject, { kind: "topic" })}>
                        {s.subject}
                      </button>
                    </td>
                    <td>{s.answers.toLocaleString()}</td>
                    <td>{pct}%</td>
                    <td className="stats-meter-cell">
                      <span className="stats-meter">
                        <span style={{ width: `${pct}%` }} />
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}
