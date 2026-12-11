// The app's own words in other languages.
//
// Every string shown to the user is written in English in the code and passed
// through tr(). The English text is the key: tr() looks it up in the chosen
// language's table and falls back to the English when there's no entry, so a
// missing translation never shows a blank or a key name.
//
// To add a language: copy ja.ts to <code>.ts, translate the values, and add it
// to LANGUAGES and TABLES below. `node scripts/i18n-check.mjs` lists strings a
// table is missing.

import ja from "./ja";

export type LangCode = "en" | "ja";

/** Languages offered in Settings, each named in its own language. */
export const LANGUAGES: { code: LangCode; name: string; english: string }[] = [
  { code: "en", name: "English", english: "English" },
  { code: "ja", name: "日本語", english: "Japanese" },
];

const TABLES: Partial<Record<LangCode, Record<string, string>>> = { ja };

let current: LangCode = "en";
let table: Record<string, string> | undefined;

export function setLanguage(code: string | undefined) {
  const c = (LANGUAGES.find((l) => l.code === code)?.code ?? "en") as LangCode;
  current = c;
  table = TABLES[c];
  if (typeof document !== "undefined") document.documentElement.lang = c;
}

export function language(): LangCode {
  return current;
}

/** The language to format dates and numbers in. */
export function locale(): string {
  return current === "ja" ? "ja-JP" : "en-US";
}

/**
 * The user's words for `english`. `{name}` placeholders are filled from
 * `vars`, in whatever order the translation puts them.
 */
export function tr(english: string, vars?: Record<string, unknown>): string {
  const s = table?.[english] ?? english;
  if (!vars) return s;
  return s.replace(/\{([^{}]+)\}/g, (m, k) => (k in vars ? String(vars[k] ?? "") : m));
}

/**
 * Marks a string that is defined outside a component (so it can't be
 * translated yet) for the translation check. Pass it through tr() where it's
 * shown.
 */
export function N_(english: string): string {
  return english;
}

/** "1 card" / "3 cards": English needs the plural, Japanese doesn't. */
export function plural(n: number, one: string, many: string): string {
  return tr(n === 1 ? one : many, { n });
}

/**
 * Like tr(), for an English word that needs a different translation in one
 * place, such as "Back" (of a card) and "Back" (go back). The table key is
 * "context|english"; English shows `english`.
 */
export function trc(context: string, english: string, vars?: Record<string, unknown>): string {
  const key = `${context}|${english}`;
  return table?.[key] !== undefined ? tr(key, vars) : tr(english, vars);
}
