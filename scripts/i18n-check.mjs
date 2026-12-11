// Lists the app's strings that a translation table is missing, and entries
// the code no longer uses.
//
//   node scripts/i18n-check.mjs            check every language
//   node scripts/i18n-check.mjs --keys     print every string, one JSON per line
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const root = new URL("../src/", import.meta.url).pathname;
const files = [];
(function walk(dir) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(ts|tsx)$/.test(f) && !p.includes("/i18n/")) files.push(p);
  }
})(root);

const keys = new Set();
const ctxRe = /\btrc\(\s*("(?:[^"\\]|\\.)*")\s*,\s*("(?:[^"\\]|\\.)*")/g;
const re = /\b(?:tr|N_)\(\s*("(?:[^"\\]|\\.)*")/g;
const pluralRe = /\bplural\([^,()]*(?:\([^()]*\))?[^,()]*,\s*("(?:[^"\\]|\\.)*")\s*,\s*("(?:[^"\\]|\\.)*")/g;
for (const f of files) {
  const src = readFileSync(f, "utf8");
  for (const m of src.matchAll(ctxRe)) keys.add(`${JSON.parse(m[1])}|${JSON.parse(m[2])}`);
  for (const m of src.matchAll(re)) keys.add(JSON.parse(m[1]));
  for (const m of src.matchAll(pluralRe)) {
    keys.add(JSON.parse(m[1]));
    keys.add(JSON.parse(m[2]));
  }
}

if (process.argv.includes("--keys")) {
  for (const k of [...keys].sort()) console.log(JSON.stringify(k));
  process.exit(0);
}

let bad = false;
for (const f of readdirSync(join(root, "i18n"))) {
  if (f === "index.ts") continue;
  const text = readFileSync(join(root, "i18n", f), "utf8");
  const have = new Set();
  for (const m of text.matchAll(/^\s*("(?:[^"\\]|\\.)*")\s*:/gm)) have.add(JSON.parse(m[1]));
  const missing = [...keys].filter((k) => !have.has(k) && /[A-Za-z]/.test(k));
  const unused = [...have].filter((k) => !keys.has(k));
  console.log(`${f}: ${have.size} entries, ${missing.length} missing, ${unused.length} unused`);
  for (const k of missing) console.log(`  missing: ${JSON.stringify(k)}`);
  for (const k of unused) console.log(`  unused:  ${JSON.stringify(k)}`);
  if (missing.length) bad = true;
}
process.exit(bad ? 1 : 0);
