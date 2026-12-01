export function formatInterval(days: number): string {
  if (days <= 0) return "<1d";
  if (days < 30) return `${days}d`;
  if (days < 365) return `${Math.round(days / 30)}mo`;
  return `${(days / 365).toFixed(1).replace(/\.0$/, "")}y`;
}

export function dueLabel(due: string | null, today = new Date()): string {
  if (!due) return "New";
  const t = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const [y, m, d] = due.split("-").map(Number);
  const diff = Math.round((new Date(y, m - 1, d).getTime() - t.getTime()) / 86_400_000);
  if (diff <= 0) return "Due";
  if (diff === 1) return "Tomorrow";
  return `In ${formatInterval(diff)}`;
}
