import { locale, tr } from "../i18n";

export function formatInterval(days: number): string {
  if (days <= 0) return tr("<1d");
  if (days < 30) return tr("{n}d", { n: days });
  if (days < 365) return tr("{n}mo", { n: Math.round(days / 30) });
  return tr("{n}y", { n: (days / 365).toFixed(1).replace(/\.0$/, "") });
}

export function dueLabel(due: string | null, today = new Date()): string {
  if (!due) return tr("New");
  const t = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const [y, m, d] = due.split("-").map(Number);
  const diff = Math.round((new Date(y, m - 1, d).getTime() - t.getTime()) / 86_400_000);
  if (diff <= 0) return tr("Due");
  if (diff === 1) return tr("Tomorrow");
  return tr("In {interval}", { interval: formatInterval(diff) });
}

/** "today", "yesterday", "3 days ago" or a date, for an ISO timestamp. */
export function openedLabel(iso: string, now = new Date()): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((day(now) - day(t)) / 86_400_000);
  if (diff <= 0) return tr("today");
  if (diff === 1) return tr("yesterday");
  if (diff < 7) return tr("{n} days ago", { n: diff });
  return t.toLocaleDateString(locale(), { month: "short", day: "numeric", year: t.getFullYear() === now.getFullYear() ? undefined : "numeric" });
}
