// The numbers shown beside an exam's questions. They're worked out here
// from the questions' order, never taken on trust from an AI:
//
// - A generated or mixed exam (practice questions, new AI problems and
//   problems pulled from past papers, shuffled together) is numbered
//   1, 2, 3 ... A problem's number on its original paper means nothing here,
//   and showing it gave numbers out of order, missing numbers and "3b"s
//   with no 3.
// - An uploaded exam taken as itself keeps the paper's numbers ("1", "2a",
//   "2b") when they're in order and each is used once, so it can be
//   followed alongside the paper; otherwise it's numbered 1, 2, 3 too.

export interface ShownNumber {
  /** What to show. */
  label: string;
  /** The number on the paper, when it differs from the label. */
  paper: string | null;
}

const WELL_FORMED = /^\d+(\.\d+)?([a-z]{1,2}|[ivx]{1,4})?$/i;

function key(n: string): [number, string] {
  const m = /^(\d+(?:\.\d+)?)(.*)$/.exec(n.trim());
  return m ? [Number(m[1]), m[2].toLowerCase()] : [Number.POSITIVE_INFINITY, n];
}

/** True when `numbers` read like a paper's: each well formed, used once,
 *  in order, and every part belongs to a problem that starts with its first
 *  part (2a before 2b) or follows the bare problem (2 then 2a). */
export function paperOrder(numbers: (string | null | undefined)[]): boolean {
  const seen = new Set<string>();
  let prev: [number, string] | null = null;
  for (const raw of numbers) {
    const n = (raw ?? "").trim().toLowerCase();
    if (!WELL_FORMED.test(n) || seen.has(n)) return false;
    seen.add(n);
    const k = key(n);
    if (prev) {
      if (k[0] < prev[0]) return false;
      if (k[0] === prev[0]) {
        // Same problem: parts must go forward (a, b, c or i, ii, iii).
        if (!k[1] || (prev[1] && k[1].localeCompare(prev[1], undefined, { numeric: true }) <= 0 && !(prev[1] === "i" && k[1] === "ii"))) return false;
      } else if (k[1] && k[1] !== "a" && k[1] !== "i") return false;
    } else if (k[1] && k[1] !== "a" && k[1] !== "i") return false;
    prev = k;
  }
  return true;
}

/** The number to show for each question, in order. `fromPaper` is true for
 *  an uploaded exam taken as itself. */
export function examNumbers(numbers: (string | null | undefined)[], fromPaper: boolean): ShownNumber[] {
  if (fromPaper && numbers.length && paperOrder(numbers)) return numbers.map((n) => ({ label: (n ?? "").trim(), paper: null }));
  return numbers.map((n, i) => {
    const paper = (n ?? "").trim();
    const label = String(i + 1);
    return { label, paper: fromPaper && paper && paper !== label ? paper : null };
  });
}
