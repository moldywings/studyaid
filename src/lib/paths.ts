export const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
export const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);
export const extOf = (p: string) => {
  const b = baseName(p);
  const i = b.lastIndexOf(".");
  return i > 0 ? b.slice(i + 1).toLowerCase() : "";
};
export const stripExt = (name: string) => (name.toLowerCase().endsWith(".md") ? name.slice(0, -3) : name);
export const joinPath = (a: string, b: string) => (a ? `${a}/${b}` : b);

/** For a card file `Topic/Cards/x.md`, the topic. */
export const topicOfCard = (p: string) => parentOf(parentOf(p));

/** Replaces a renamed path prefix. */
export function movePath(path: string, from: string, to: string): string | null {
  if (path === from) return to;
  if (path.startsWith(`${from}/`)) return to + path.slice(from.length);
  return null;
}

export function isInside(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

/** When `location` is an uploaded exam's folder, the topic it belongs to. */
export function examOwner(location: string): string | null {
  const m = /^(.+)\/Exams\/(My exams|Past exams)\/[^/]+$/.exec(location);
  return m ? m[1] : null;
}
