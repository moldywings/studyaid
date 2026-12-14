// A small code editor for answering programming questions: monospaced, with
// line numbers, Tab to indent, and Enter keeping the indentation.

import { useLayoutEffect, useRef } from "react";
import { CODE_LANGUAGES } from "../lib/types";

import { tr } from "../i18n";

const INDENT = "    ";

/** "cpp" → "C++", for labels. */
export function languageLabel(lang: string | null | undefined) {
  if (!lang) return "";
  return CODE_LANGUAGES.find((l) => l.id === lang)?.label ?? lang;
}

/** Whether a line opens a block, so the next one is indented further. */
function opensBlock(line: string, lang: string | null | undefined) {
  const t = line.replace(/\s+$/, "");
  if (["python", "py"].includes(lang ?? "") || (!lang && /:\s*$/.test(t))) return /:\s*(#.*)?$/.test(t);
  return /[{[(]\s*$/.test(t);
}

export default function CodeBox({
  value,
  onChange,
  language,
  disabled = false,
  autoFocus = false,
  onSubmit,
  rows = 8,
  placeholder,
  label,
}: {
  value: string;
  onChange: (text: string) => void;
  language?: string | null;
  disabled?: boolean;
  autoFocus?: boolean;
  onSubmit?: () => void;
  rows?: number;
  placeholder?: string;
  /** Accessible name, such as "Your code". */
  label?: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);
  /** After Escape, Tab moves focus on instead of indenting. */
  const escaped = useRef(false);
  /** Where the caret goes once an edit made here has been rendered. */
  const caretAfter = useRef<[number, number] | null>(null);
  const lines = Math.max(rows, value.split("\n").length);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el && caretAfter.current) {
      [el.selectionStart, el.selectionEnd] = caretAfter.current;
      caretAfter.current = null;
    }
  }, [value]);

  const replace = (el: HTMLTextAreaElement, start: number, end: number, text: string, caret: number, caretEnd = caret) => {
    caretAfter.current = [caret, caretEnd];
    onChange(el.value.slice(0, start) + text + el.value.slice(end));
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    const { selectionStart: a, selectionEnd: b, value: v } = el;
    if (e.key === "Escape") {
      escaped.current = true;
      return;
    }
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && onSubmit) {
      e.preventDefault();
      onSubmit();
      return;
    }
    if (e.key === "Tab" && !escaped.current) {
      e.preventDefault();
      const lineStart = v.lastIndexOf("\n", a - 1) + 1;
      if (a === b && !e.shiftKey) {
        replace(el, a, b, INDENT, a + INDENT.length);
        return;
      }
      // Indent or dedent every selected line.
      const block = v.slice(lineStart, b);
      const changed = block
        .split("\n")
        .map((l) => (e.shiftKey ? l.replace(new RegExp(`^ {1,${INDENT.length}}|^\\t`), "") : INDENT + l))
        .join("\n");
      const firstShift = e.shiftKey ? -Math.min(INDENT.length, (/^ */.exec(v.slice(lineStart)) ?? [""])[0].length) : INDENT.length;
      replace(el, lineStart, b, changed, Math.max(lineStart, a + firstShift), b + (changed.length - block.length));
      return;
    }
    escaped.current = false;
    if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      const lineStart = v.lastIndexOf("\n", a - 1) + 1;
      const line = v.slice(lineStart, a);
      let indent = (/^[ \t]*/.exec(line) ?? [""])[0];
      if (opensBlock(line, language)) indent += INDENT;
      const insert = `\n${indent}`;
      // Between brackets, put the closing one on its own line.
      const closer = /^[}\])]/.test(v.slice(b)) && /[{[(]\s*$/.test(line);
      if (closer) {
        const back = `\n${indent.slice(INDENT.length)}`;
        replace(el, a, b, insert + back, a + insert.length);
      } else {
        replace(el, a, b, insert, a + insert.length);
      }
    }
  };

  return (
    <div className={`code-box${disabled ? " is-disabled" : ""}`}>
      {language && <span className="code-box-lang">{languageLabel(language)}</span>}
      <div className="code-box-body">
        <div className="code-box-gutter" ref={gutter} aria-hidden="true">
          {Array.from({ length: lines }, (_, i) => (
            <div key={i}>{i + 1}</div>
          ))}
        </div>
        <textarea
          ref={ref}
          className="code-box-input"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          wrap="off"
          rows={lines}
          value={value}
          disabled={disabled}
          autoFocus={autoFocus}
          aria-label={label ?? tr("Your code")}
          placeholder={placeholder ?? tr("Write your code here. Tab indents; press Escape, then Tab, to move on.")}
          onKeyDown={onKeyDown}
          onScroll={(e) => {
            if (gutter.current) gutter.current.scrollTop = e.currentTarget.scrollTop;
          }}
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
    </div>
  );
}
