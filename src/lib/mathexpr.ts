// A small math expression language for graphs: numbers, + - * / ^, unary
// minus, implicit multiplication (2x, 3sin(x), (x+1)(x-1)), the usual
// functions and the constants pi and e. Compiled once into a function of
// its variables.

import { tr } from "../i18n";

export type Env = Record<string, number>;
export type Compiled = { fn: (env: Env) => number; vars: string[] };

const FUNCS: Record<string, (...a: number[]) => number> = {
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  arcsin: Math.asin,
  arccos: Math.acos,
  arctan: Math.atan,
  sinh: Math.sinh,
  cosh: Math.cosh,
  tanh: Math.tanh,
  sec: (x) => 1 / Math.cos(x),
  csc: (x) => 1 / Math.sin(x),
  cot: (x) => 1 / Math.tan(x),
  sqrt: Math.sqrt,
  cbrt: Math.cbrt,
  abs: Math.abs,
  ln: Math.log,
  log: Math.log10,
  log2: Math.log2,
  exp: Math.exp,
  floor: Math.floor,
  ceil: Math.ceil,
  round: Math.round,
  sign: Math.sign,
  min: Math.min,
  max: Math.max,
};
const CONSTS: Record<string, number> = { pi: Math.PI, π: Math.PI, e: Math.E, tau: 2 * Math.PI };

type Tok = { t: "num"; v: number } | { t: "id"; v: string } | { t: "op"; v: string };

/** Reads a {...} group starting at s[i] (which must be "{"); returns its
 *  inside and the index just past it. */
function braceGroup(s: string, i: number): [string, number] | null {
  if (s[i] !== "{") return null;
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === "{") depth++;
    else if (s[j] === "}" && --depth === 0) return [s.slice(i + 1, j), j + 1];
  }
  return null;
}

/** LaTeX that an AI (or a student) may write in a graph, turned into plain
 *  math: \frac{a}{b}, \sqrt{x}, \sqrt[3]{x}, x^{2}, \sin x, \pi, \cdot,
 *  \left( ... \right) and $ signs. Plain math passes through unchanged. */
export function plainMath(src: string): string {
  if (!/[\\{}$]/.test(src)) return src;
  let s = src.replace(/\$/g, "").replace(/\\(left|right|big|Big|bigg|Bigg)\b/g, "").replace(/\\[,;:! ]/g, " ");
  for (let guard = 0; guard < 50; guard++) {
    const m = /\\[dt]?frac\s*(?=\{)|\\sqrt\s*(\[[^\]]*\])?\s*(?=\{)/.exec(s);
    if (!m) break;
    let i = m.index + m[0].length;
    const a = braceGroup(s, i);
    if (!a) break;
    if (m[0].includes("frac")) {
      const b = braceGroup(s, a[1]);
      if (!b) break;
      s = `${s.slice(0, m.index)}((${a[0]})/(${b[0]}))${s.slice(b[1])}`;
    } else {
      const root = m[1] ? m[1].slice(1, -1).trim() : "";
      i = a[1];
      s = `${s.slice(0, m.index)}${root ? `((${a[0]})^(1/(${root})))` : `sqrt(${a[0]})`}${s.slice(i)}`;
    }
  }
  s = s.replace(/\\(cdot|times|ast)\b/g, "*").replace(/\\div\b/g, "/").replace(/\\(theta|vartheta)\b/g, "θ");
  s = s.replace(/\\operatorname\s*\{(\w+)\}/g, "$1").replace(/\\mathrm\s*\{(\w+)\}/g, "$1");
  // \sin x and \ln x: the function applies to the next simple term.
  s = s.replace(/\\([a-zA-Z]+)(?![a-zA-Z])(?:\s*([a-zA-Z0-9.]+))?/g, (_m, name: string, arg?: string) =>
    FUNCS[name] && arg ? `${name}(${arg})` : `${name}${arg ? ` ${arg}` : ""}`,
  );
  return s.replace(/\{/g, "(").replace(/\}/g, ")");
}

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  const s = plainMath(src).replace(/\\cdot|·|×/g, "*").replace(/−/g, "-").replace(/\*\*/g, "^");
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) {
      i++;
    } else if (/[0-9.]/.test(c)) {
      const m = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(s.slice(i))!;
      if (!m) throw new Error(tr("Can't read the number at \"{v0}\"", { v0: s.slice(i, i + 6) }));
      out.push({ t: "num", v: Number(m[0]) });
      i += m[0].length;
    } else if (/[a-zA-Zπθ_]/.test(c)) {
      const m = /^[a-zA-Zπθ_][a-zA-Z0-9_]*/.exec(s.slice(i))!;
      // "xsin" is x * sin; split a run of letters into known names.
      out.push(...splitName(m[0]));
      i += m[0].length;
    } else if ("+-*/^(),|!".includes(c)) {
      out.push({ t: "op", v: c });
      i++;
    } else {
      throw new Error(tr("Can't read \"{c}\"", { c }));
    }
  }
  return out;
}

/** "2xy" style runs: a known function or constant, else single letters. */
function splitName(name: string): Tok[] {
  if (FUNCS[name] || CONSTS[name] || name.length === 1 || /\d|_/.test(name)) return [{ t: "id", v: name }];
  const out: Tok[] = [];
  let rest = name;
  while (rest) {
    const known = [...Object.keys(FUNCS), ...Object.keys(CONSTS)].filter((k) => rest.startsWith(k)).sort((a, b) => b.length - a.length)[0];
    if (known) {
      out.push({ t: "id", v: known });
      rest = rest.slice(known.length);
    } else {
      out.push({ t: "id", v: rest[0] });
      rest = rest.slice(1);
    }
  }
  return out;
}

type Node =
  | { k: "num"; v: number }
  | { k: "var"; v: string }
  | { k: "neg"; a: Node }
  | { k: "fact"; a: Node }
  | { k: "bin"; op: string; a: Node; b: Node }
  | { k: "call"; f: string; args: Node[] };

class Parser {
  i = 0;
  constructor(public toks: Tok[]) {}
  peek() {
    return this.toks[this.i];
  }
  eat(v?: string) {
    const t = this.toks[this.i];
    if (v !== undefined && !(t?.t === "op" && t.v === v)) throw new Error(tr("Expected \"{v}\"", { v }));
    this.i++;
    return t;
  }
  isOp(v: string) {
    const t = this.peek();
    return t?.t === "op" && t.v === v;
  }
  /** Something that can start a factor right after another, for implicit multiplication. */
  startsFactor() {
    const t = this.peek();
    return !!t && (t.t === "num" || t.t === "id" || (t.t === "op" && (t.v === "(" || t.v === "|")));
  }
  expr(): Node {
    let a = this.term();
    while (this.isOp("+") || this.isOp("-")) {
      const op = (this.eat() as { v: string }).v;
      a = { k: "bin", op, a, b: this.term() };
    }
    return a;
  }
  term(): Node {
    let a = this.unary();
    for (;;) {
      if (this.isOp("*") || this.isOp("/")) {
        const op = (this.eat() as { v: string }).v;
        a = { k: "bin", op, a, b: this.unary() };
      } else if (this.startsFactor() && !this.inAbs()) {
        a = { k: "bin", op: "*", a, b: this.power() };
      } else return a;
    }
  }
  absDepth = 0;
  /** Inside |...|, a "|" closes rather than starts a factor. */
  inAbs() {
    return this.absDepth > 0 && this.isOp("|");
  }
  unary(): Node {
    if (this.isOp("-")) {
      this.eat();
      return { k: "neg", a: this.unary() };
    }
    if (this.isOp("+")) {
      this.eat();
      return this.unary();
    }
    return this.power();
  }
  power(): Node {
    const base = this.postfix();
    if (this.isOp("^")) {
      this.eat();
      // Right-associative, and -x^2 is -(x^2) while 2^-1 works.
      return { k: "bin", op: "^", a: base, b: this.unary() };
    }
    return base;
  }
  postfix(): Node {
    let a = this.atom();
    while (this.isOp("!")) {
      this.eat();
      a = { k: "fact", a };
    }
    return a;
  }
  atom(): Node {
    const t = this.eat();
    if (!t) throw new Error(tr("The expression ends too soon"));
    if (t.t === "num") return { k: "num", v: t.v };
    if (t.t === "op" && t.v === "(") {
      const e = this.expr();
      this.eat(")");
      return e;
    }
    if (t.t === "op" && t.v === "|") {
      this.absDepth++;
      const e = this.expr();
      this.absDepth--;
      this.eat("|");
      return { k: "call", f: "abs", args: [e] };
    }
    if (t.t === "id") {
      if (FUNCS[t.v]) {
        // sin x, sin^2 x and sin(x) all work.
        let pow: Node | null = null;
        if (this.isOp("^")) {
          this.eat();
          pow = this.postfix();
        }
        let args: Node[];
        if (this.isOp("(")) {
          this.eat();
          args = [this.expr()];
          while (this.isOp(",")) {
            this.eat();
            args.push(this.expr());
          }
          this.eat(")");
        } else {
          args = [this.power()];
        }
        const call: Node = { k: "call", f: t.v, args };
        return pow ? { k: "bin", op: "^", a: call, b: pow } : call;
      }
      if (t.v in CONSTS) return { k: "num", v: CONSTS[t.v] };
      return { k: "var", v: t.v };
    }
    throw new Error(tr("Unexpected \"{v}\"", { v: t.v }));
  }
}

function factorial(n: number): number {
  if (n < 0 || !Number.isInteger(n)) return NaN;
  let r = 1;
  for (let i = 2; i <= n && r < Infinity; i++) r *= i;
  return r;
}

function build(n: Node, vars: Set<string>): (env: Env) => number {
  switch (n.k) {
    case "num": {
      const v = n.v;
      return () => v;
    }
    case "var": {
      vars.add(n.v);
      const name = n.v;
      return (env) => env[name] ?? NaN;
    }
    case "neg": {
      const a = build(n.a, vars);
      return (env) => -a(env);
    }
    case "fact": {
      const a = build(n.a, vars);
      return (env) => factorial(a(env));
    }
    case "bin": {
      const a = build(n.a, vars);
      const b = build(n.b, vars);
      switch (n.op) {
        case "+":
          return (env) => a(env) + b(env);
        case "-":
          return (env) => a(env) - b(env);
        case "*":
          return (env) => a(env) * b(env);
        case "/":
          return (env) => a(env) / b(env);
        default:
          return (env) => {
            const x = a(env);
            const y = b(env);
            // Odd roots of negatives: (-8)^(1/3) = -2.
            if (x < 0 && !Number.isInteger(y)) {
              const inv = 1 / y;
              if (Number.isInteger(Math.round(inv)) && Math.abs(inv - Math.round(inv)) < 1e-9 && Math.round(inv) % 2 !== 0) return -Math.pow(-x, y);
            }
            return Math.pow(x, y);
          };
      }
    }
    case "call": {
      const f = FUNCS[n.f];
      const args = n.args.map((x) => build(x, vars));
      return args.length === 1 ? (env) => f(args[0](env)) : (env) => f(...args.map((g) => g(env)));
    }
  }
}

/** Compiles an expression; throws with a plain message if it can't be read. */
export function compile(src: string): Compiled {
  const p = new Parser(tokenize(src));
  const ast = p.expr();
  if (p.i < p.toks.length) {
    const t = p.peek() as Tok;
    throw new Error(tr("Unexpected \"{v}\"", { v: t.v }));
  }
  const vars = new Set<string>();
  const fn = build(ast, vars);
  return { fn, vars: [...vars] };
}
