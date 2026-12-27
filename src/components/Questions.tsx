// Practice questions: answering one (shared by quizzes and exams), the
// question editor, the list on a topic page, and quiz mode.

import { useCallback, useEffect, useRef, useState } from "react";
import { ai, api, newSeed } from "../lib/api";
import { baseName, examOwner } from "../lib/paths";
import type { Choice, Grade, Instance, Question, QuestionFields, QuestionKind, Response } from "../lib/types";
import { CODE_LANGUAGES, QUESTION_KINDS } from "../lib/types";
import CodeBox, { languageLabel } from "./CodeBox";
import { QuizStart, WorksheetGrader } from "./Worksheet";
import { ProjectBuilder } from "./Projects";
import { useDialogs } from "./Dialogs";
import Markdown from "./Markdown";
import type { WorkspaceActions } from "./Workspace";

import FolderPicker from "./FolderPicker";
import { pathPicks } from "../lib/pickers";
import { tr, N_ } from "../i18n";
export const KIND_LABEL: Record<QuestionKind, string> = {
  "multiple-choice": N_("Multiple choice"),
  "true-false": N_("True or false"),
  "short-answer": N_("Short answer"),
  "fill-blank": N_("Fill in the blank"),
  template: N_("Math problem"),
  code: N_("Write code"),
};

export const emptyResponse = (): Response => ({ choices: [], text: "", blanks: [] });

/** Question text without its {{…}} markup, for lists. */
export function readablePrompt(kind: QuestionKind, text: string) {
  return text.replace(/\{\{(.*?)\}\}/g, (_m, inner: string) => (kind === "fill-blank" ? "\\_\\_\\_" : inner.trim()));
}

export function hasAnswer(kind: QuestionKind, r: Response, inst: Instance) {
  switch (kind) {
    case "multiple-choice":
    case "true-false":
      return r.choices.length > 0;
    case "fill-blank":
      return r.blanks.filter((b) => b?.trim()).length === inst.blanks;
    default:
      return r.text.trim().length > 0;
  }
}

/** What the student answered, as text (for AI grading and explanations). */
export function describeAnswer(kind: QuestionKind, r: Response, inst: Instance) {
  if (kind === "multiple-choice" || kind === "true-false") return r.choices.map((i) => inst.choices[i]).join("; ");
  if (kind === "fill-blank") return r.blanks.map((b, i) => `(${i + 1}) ${b}`).join("; ");
  return r.text;
}

/** A blank or number that was marked wrong because it doesn't match exactly.
 *  It may still be the right answer (a typo, a synonym, units, rounding), so
 *  the AI can take a second look at it. */
export function nearMiss(kind: QuestionKind, r: Response, g: Grade) {
  if (g.correct !== false) return false;
  return kind === "fill-blank" ? r.blanks.some((b) => b.trim()) : kind === "template" && !!r.text.trim();
}

/** An answer as the AI grades it. */
export function toGrade(q: Question, inst: Instance, r: Response, g: Grade) {
  return {
    question: inst.prompt,
    expected: g.expected,
    given: describeAnswer(q.kind, r, inst),
    language: q.kind === "code" ? (q.language ?? null) : null,
    recheck: g.correct === false,
  };
}

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

/** The inputs for one question. */
export function AnswerArea({
  kind,
  instance,
  value,
  onChange,
  disabled = false,
  onSubmit,
  sourcePath,
  autoFocus = false,
  language,
}: {
  kind: QuestionKind;
  instance: Instance;
  value: Response;
  onChange: (r: Response) => void;
  disabled?: boolean;
  onSubmit?: () => void;
  sourcePath: string;
  autoFocus?: boolean;
  /** For a code question: its language. */
  language?: string | null;
}) {
  const enter = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey && onSubmit) {
      e.preventDefault();
      onSubmit();
    }
  };
  if (kind === "multiple-choice" || kind === "true-false") {
    const pick = (i: number) => {
      if (disabled) return;
      if (instance.multiple) {
        const has = value.choices.includes(i);
        onChange({ ...value, choices: has ? value.choices.filter((c) => c !== i) : [...value.choices, i].sort() });
      } else {
        onChange({ ...value, choices: [i] });
      }
    };
    return (
      <div className={`choices${kind === "true-false" ? " is-tf" : ""}`} role={instance.multiple ? "group" : "radiogroup"}>
        {instance.multiple && <p className="muted small">{tr("Select all that apply.")}</p>}
        {instance.choices.map((c, i) => (
          <button
            key={i}
            type="button"
            role={instance.multiple ? "checkbox" : "radio"}
            aria-checked={value.choices.includes(i)}
            className={`choice${value.choices.includes(i) ? " is-picked" : ""}`}
            disabled={disabled}
            onClick={() => pick(i)}
          >
            {kind === "multiple-choice" && <span className="choice-letter">{String.fromCharCode(65 + i)}</span>}
            <Markdown text={kind === "true-false" ? tr(c) : c} sourcePath={sourcePath} />
          </button>
        ))}
      </div>
    );
  }
  if (kind === "fill-blank") {
    return (
      <div className="blanks">
        {Array.from({ length: instance.blanks }, (_, i) => (
          <label key={i} className="field inline">
            <span>({i + 1})</span>
            <input
              autoFocus={autoFocus && i === 0}
              value={value.blanks[i] ?? ""}
              disabled={disabled}
              onKeyDown={enter}
              onChange={(e) => {
                const blanks = [...value.blanks];
                while (blanks.length < instance.blanks) blanks.push("");
                blanks[i] = e.target.value;
                onChange({ ...value, blanks });
              }}
            />
          </label>
        ))}
      </div>
    );
  }
  if (kind === "template") {
    return (
      <label className="field inline answer-number">
        <span>{tr("Answer")}</span>
        <input
          autoFocus={autoFocus}
          value={value.text}
          disabled={disabled}
          inputMode="decimal"
          placeholder={tr("A number, such as 12.5 or 3/4")}
          onKeyDown={enter}
          onChange={(e) => onChange({ ...value, text: e.target.value })}
        />
        {instance.unit && <span className="muted">{instance.unit}</span>}
      </label>
    );
  }
  if (kind === "code") {
    return (
      <CodeBox
        value={value.text}
        language={language}
        disabled={disabled}
        autoFocus={autoFocus}
        onSubmit={onSubmit}
        onChange={(text) => onChange({ ...value, text })}
      />
    );
  }
  return (
    <textarea
      className="written-answer"
      autoFocus={autoFocus}
      rows={4}
      value={value.text}
      disabled={disabled}
      placeholder={tr("Write your answer")}
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && onSubmit) {
          e.preventDefault();
          onSubmit();
        }
      }}
      onChange={(e) => onChange({ ...value, text: e.target.value })}
    />
  );
}

/** Right or wrong, the right answer, and the explanation. */
export function GradeBox({
  grade,
  explanation,
  sourcePath,
  onExplain,
  transcription,
  transcriptionLabel,
}: {
  grade: Grade;
  explanation: string;
  sourcePath: string;
  onExplain?: () => void;
  transcription?: string;
  transcriptionLabel?: string;
}) {
  const partial = grade.correct === false && grade.score > 0;
  const label =
    tr(grade.correct === null ? N_("Not marked") : grade.correct ? (grade.score < 1 ? N_("Mostly right") : N_("Right")) : partial ? N_("Partly right") : N_("Not quite"));
  return (
    <div className={`grade-box ${grade.correct ? "is-right" : grade.correct === false ? "is-wrong" : ""}`}>
      <div className="grade-head">
        <strong>{label}</strong>
        {grade.score > 0 && grade.score < 1 && <span className="muted small">{Math.round(grade.score * 100)}%</span>}
      </div>
      {transcription && (
        <details className="transcription">
          <summary className="muted small">{transcriptionLabel ?? tr("What the AI read from your photo")}</summary>
          <Markdown text={transcription} sourcePath={sourcePath} />
        </details>
      )}
      {grade.feedback && <Markdown text={grade.feedback} sourcePath={sourcePath} />}
      {!grade.correct && grade.expected && (
        <div className="expected">
          <span className="muted small">{grade.correct === null ? tr("Model answer") : tr("Answer")}</span>
          <Markdown text={grade.expected} sourcePath={sourcePath} />
        </div>
      )}
      {explanation && (!grade.correct || grade.score < 1) && (
        <div className="explanation">
          <Markdown text={explanation} sourcePath={sourcePath} />
        </div>
      )}
      {onExplain && !grade.correct && (
        <button className="link ai-link" onClick={onExplain}>
          {tr("✦ Explain this")}</button>
      )}
    </div>
  );
}

// ---- Editor --------------------------------------------------------------------

export interface QuestionDraft {
  /** Where it's kept: a topic, or an uploaded exam's folder. */
  topic: string;
  question?: Question;
  fields?: Partial<QuestionFields>;
  source?: string;
  /** For an exam question: the topics it can be filed under. */
  topics?: string[];
}

const blankFields = (): QuestionFields => ({
  kind: "multiple-choice",
  prompt: "",
  choices: [
    { text: "", correct: true },
    { text: "", correct: false },
    { text: "", correct: false },
  ],
  answer: "",
  explanation: "",
  variables: [],
  conditions: [],
  decimals: 2,
  unit: null,
});

const PROMPT_HINT: Record<QuestionKind, string> = {
  "multiple-choice": N_("The question"),
  "true-false": N_("A statement that is either true or false"),
  "short-answer": N_("The question"),
  "fill-blank": N_("Write the sentence and put each blank in double braces, like: Cells divide by {{mitosis}}. Separate accepted spellings with |, like {{color|colour}}."),
  template: N_("Use {{name}} for each number that changes, like: A car travels {{d}} km in {{t}} hours. What is its speed?"),
  code: N_("What to write, like: Write a function is_even(n) that returns True when n is even. Put example code in a fenced block (```python ... ```)."),
};

/** Shows how a question will look, with fresh numbers on request. */
function QuestionPreview({ fields, sourcePath }: { fields: QuestionFields; sourcePath: string }) {
  const [seed, setSeed] = useState(1);
  const [state, setState] = useState<{ instance: Instance; expected: string } | { error: string } | null>(null);
  useEffect(() => {
    if (!fields.prompt.trim()) {
      setState(null);
      return;
    }
    const t = window.setTimeout(() => {
      api
        .previewQuestion(fields, seed)
        .then(setState)
        .catch((e) => setState({ error: message(e) }));
    }, 250);
    return () => window.clearTimeout(t);
  }, [fields, seed]);
  if (!state) return null;
  return (
    <div className="question-preview">
      <div className="question-preview-head">
        <span className="muted small">{tr("Preview")}</span>
        {fields.kind === "template" && "instance" in state && (
          <button className="link small" onClick={() => setSeed((s) => s + 1)}>
            {tr("New numbers")}</button>
        )}
      </div>
      {"error" in state ? (
        <p className="ai-error">{state.error}</p>
      ) : (
        <>
          <Markdown text={state.instance.prompt} sourcePath={sourcePath} />
          {state.instance.choices.length > 0 && fields.kind === "multiple-choice" && (
            <ol className="preview-choices" type="A">
              {state.instance.choices.map((c, i) => (
                <li key={i}>
                  <Markdown text={c} sourcePath={sourcePath} />
                </li>
              ))}
            </ol>
          )}
          {state.expected && (
            <div className="expected">
              <span className="muted small">{tr("Answer")}</span>
              <Markdown text={state.expected} sourcePath={sourcePath} />
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** Editing fields for any kind of question (used by the editor and the AI review). */
export function QuestionFieldsEditor({
  fields,
  onChange,
  sourcePath,
  compact = false,
}: {
  fields: QuestionFields;
  onChange: (f: QuestionFields) => void;
  sourcePath: string;
  compact?: boolean;
}) {
  const set = (patch: Partial<QuestionFields>) => onChange({ ...fields, ...patch });
  const setChoice = (i: number, patch: Partial<Choice>) =>
    set({ choices: fields.choices.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
  const lines = (s: string) => s.split("\n");
  return (
    <div className="question-fields">
      {!compact && (
        <label className="field">
          <span>{tr("Kind")}</span>
          <select
            value={fields.kind}
            onChange={(e) => {
              const kind = e.target.value as QuestionKind;
              set({
                kind,
                choices: kind === "multiple-choice" && fields.choices.length < 2 ? blankFields().choices : fields.choices,
                answer: kind === "true-false" ? "True" : kind === fields.kind ? fields.answer : "",
              });
            }}
          >
            {QUESTION_KINDS.map((k) => (
              <option key={k.id} value={k.id}>
                {tr(k.label)}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="field">
        <span>{fields.kind === "true-false" ? tr("Statement") : tr("Question")}</span>
        <textarea rows={compact ? 2 : 3} value={fields.prompt} placeholder={tr(PROMPT_HINT[fields.kind])} onChange={(e) => set({ prompt: e.target.value })} />
      </label>

      {fields.kind === "multiple-choice" && (
        <fieldset className="field choices-editor">
          <legend>{tr("Choices (tick the right one, or several for \"select all that apply\")")}</legend>
          {fields.choices.map((c, i) => (
            <div key={i} className="choice-row">
              <input
                type="checkbox"
                checked={c.correct}
                aria-label={tr("Choice {v0} is right", { v0: i + 1 })}
                onChange={(e) => setChoice(i, { correct: e.target.checked })}
              />
              <input value={c.text} placeholder={tr("Choice {v0}", { v0: i + 1 })} onChange={(e) => setChoice(i, { text: e.target.value })} />
              <button
                className="icon-button"
                aria-label={tr("Remove choice {v0}", { v0: i + 1 })}
                disabled={fields.choices.length <= 2}
                onClick={() => set({ choices: fields.choices.filter((_, j) => j !== i) })}
              >
                ×
              </button>
            </div>
          ))}
          {fields.choices.length < 8 && (
            <button className="link small" onClick={() => set({ choices: [...fields.choices, { text: "", correct: false }] })}>
              {tr("Add a choice")}</button>
          )}
        </fieldset>
      )}

      {fields.kind === "true-false" && (
        <div className="field">
          <span>{tr("The statement is")}</span>
          <div className="segmented">
            {[N_("True"), N_("False")].map((v) => (
              <button key={v} className={fields.answer === v ? "is-active" : ""} aria-pressed={fields.answer === v} onClick={() => set({ answer: v })}>
                {tr(v)}
              </button>
            ))}
          </div>
        </div>
      )}

      {fields.kind === "short-answer" && (
        <label className="field">
          <span>{tr("Model answer (used to grade written answers)")}</span>
          <textarea rows={2} value={fields.answer} onChange={(e) => set({ answer: e.target.value })} />
        </label>
      )}

      {fields.kind === "code" && (
        <div className="code-fields">
          <label className="field">
            <span>{tr("Language")}</span>
            <input
              list="code-languages"
              value={languageLabel(fields.language) || fields.language || ""}
              placeholder="Python"
              onChange={(e) => {
                const typed = e.target.value.trim();
                const known = CODE_LANGUAGES.find((l) => l.label.toLowerCase() === typed.toLowerCase() || l.id === typed.toLowerCase());
                set({ language: known ? known.id : typed.toLowerCase() || null });
              }}
            />
            <datalist id="code-languages">
              {CODE_LANGUAGES.map((l) => (
                <option key={l.id} value={l.label} />
              ))}
            </datalist>
          </label>
          <div className="field">
            <span>{tr("Model solution (used to grade the code)")}</span>
            <CodeBox
              value={fields.answer}
              language={fields.language}
              rows={compact ? 4 : 6}
              label={tr("Model solution")}
              placeholder={tr("A correct solution")}
              onChange={(answer) => set({ answer })}
            />
          </div>
        </div>
      )}

      {fields.kind === "template" && (
        <div className="template-fields">
          <label className="field">
            <span>{tr("Numbers that change, one per line")}</span>
            <textarea
              rows={3}
              className="mono"
              value={fields.variables.join("\n")}
              placeholder={tr("d: 50 to 300 step 10\nt: one of 2, 4, 5\nv = d / t")}
              onChange={(e) => set({ variables: lines(e.target.value) })}
            />
          </label>
          <label className="field">
            <span>{tr("Conditions (optional), one per line")}</span>
            <textarea
              rows={1}
              className="mono"
              value={fields.conditions.join("\n")}
              placeholder={tr("v < 100")}
              onChange={(e) => set({ conditions: lines(e.target.value) })}
            />
          </label>
          <div className="field-row">
            <label className="field grow">
              <span>{tr("Answer formula")}</span>
              <input className="mono" value={fields.answer} placeholder={tr("d / t")} onChange={(e) => set({ answer: e.target.value })} />
            </label>
            <label className="field">
              <span>{tr("Decimal places")}</span>
              <input
                type="number"
                min={0}
                max={10}
                value={fields.decimals ?? 2}
                onChange={(e) => set({ decimals: Math.max(0, Math.min(10, Number(e.target.value) || 0)) })}
              />
            </label>
            <label className="field">
              <span>{tr("Unit")}</span>
              <input value={fields.unit ?? ""} placeholder="km/h" onChange={(e) => set({ unit: e.target.value || null })} />
            </label>
          </div>
          {!compact && (
            <details className="help small">
              <summary>{tr("How to write these")}</summary>
              <ul>
                <li>
                  <code>{tr("n: 2 to 9")}</code> {" "}{tr("picks a whole number;")}{" "}<code>{tr("x: 0.5 to 5 step 0.5")}</code> {" "}{tr("uses steps;")}{" "}<code>{tr("k: one of 2, 3, 5")}</code> {" "}{tr("picks from a list;")}{" "}<code>{tr("v = d / t")}</code> {" "}{tr("works one out from the others.")}</li>
                <li>
                  {tr("Formulas use")}{" "}<code>+ - * / ^</code>{tr(", brackets and")}{" "}<code>{tr("sqrt, abs, sin, cos, tan, ln, log, exp, round(x, 2), min, max, pi")}</code>{tr(". Use")}{" "}<code>{tr("sind")}</code>/<code>{tr("cosd")}</code>/<code>{tr("tand")}</code> {" "}{tr("for degrees.")}</li>
                <li>
                  {tr("Placeholders can hold a formula, like")}{" "}<code>{"{{2*a}}"}</code>{tr(", in the question and the explanation.")}</li>
                <li>{tr("Conditions such as")}{" "}<code>{tr("a != b")}</code> {" "}{tr("or")}{" "}<code>{tr("b^2 - 4*a*c")}{" "}{">"}= 0</code> {" "}{tr("rule out values that don't make sense.")}</li>
              </ul>
            </details>
          )}
        </div>
      )}

      <label className="field">
        <span>{tr("Explanation (shown after a wrong answer)")}</span>
        <textarea rows={2} value={fields.explanation} onChange={(e) => set({ explanation: e.target.value })} />
      </label>

      <QuestionPreview fields={fields} sourcePath={sourcePath} />
    </div>
  );
}

export function QuestionEditor({ draft, onClose, onSaved }: { draft: QuestionDraft; onClose: () => void; onSaved: (q: Question) => void }) {
  const d = useDialogs();
  const q = draft.question;
  const [fields, setFields] = useState<QuestionFields>(() =>
    q
      ? { kind: q.kind, prompt: q.prompt, choices: q.choices, answer: q.answer, explanation: q.explanation, variables: q.variables, conditions: q.conditions, decimals: q.decimals, unit: q.unit }
      : { ...blankFields(), ...draft.fields },
  );
  const [source, setSource] = useState(q?.source ?? draft.source ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editing = !!q;
  // An exam question is kept in the exam's folder and files its mistakes
  // under the topic it tests.
  const examPath = q ? q.exam : examOwner(draft.topic) !== null ? draft.topic : null;
  const topic = examPath ?? q?.topic ?? draft.topic;
  const [number, setNumber] = useState(q?.number ?? "");
  const [covers, setCovers] = useState(q?.exam ? q.topic : (examPath && examOwner(examPath)) || "");

  const save = async (another: boolean) => {
    setSaving(true);
    setError(null);
    try {
      const saved = await api.saveQuestion({
        ...fields,
        variables: fields.variables.filter((v) => v.trim()),
        conditions: fields.conditions.filter((v) => v.trim()),
        choices: fields.kind === "multiple-choice" ? fields.choices.filter((c) => c.text.trim()) : [],
        path: q?.path ?? null,
        topic,
        source: source.trim() || null,
        ...(examPath ? { covers: covers || null, number: number.trim() || null } : {}),
      });
      onSaved(saved);
      if (another) {
        setFields({ ...blankFields(), kind: fields.kind });
        d.toast(tr("Question added"));
      } else {
        onClose();
      }
    } catch (e) {
      setError(message(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="modal question-editor"
        role="dialog"
        aria-label={editing ? tr("Edit question") : tr("New question")}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void save(!editing);
          }
        }}
      >
        <div className="modal-header">
          <h2>{editing ? tr("Edit question") : tr("New question")}</h2>
          <span className="muted small">{topic}</span>
        </div>
        {examPath && (
          <div className="exam-question-fields">
            <label className="field">
              <span>{tr("Number on the paper")}</span>
              <input value={number} onChange={(e) => setNumber(e.target.value)} placeholder="4b" />
            </label>
            <label className="field">
              <span>{tr("Topic it tests")}</span>
              <FolderPicker options={pathPicks([...new Set([examOwner(examPath)!, ...(draft.topics ?? []), covers].filter(Boolean))])} value={covers} onChange={setCovers} ariaLabel={tr("Topic it tests")} />
            </label>
          </div>
        )}
        <QuestionFieldsEditor fields={fields} onChange={setFields} sourcePath={topic} />
        <label className="field">
          <span>{tr("Source (optional)")}</span>
          <input value={source} onChange={(e) => setSource(e.target.value)} placeholder={tr("[[Lecture 3.pdf#page=4]]")} />
        </label>
        {error && <p className="ai-error">{error}</p>}
        <div className="dialog-buttons">
          <span className="muted small hint">{tr("Ctrl+Enter to save")}{editing ? "" : tr(" and add another")}</span>
          <button onClick={onClose}>{tr("Cancel")}</button>
          {!editing && (
            <button disabled={saving || !fields.prompt.trim()} onClick={() => save(true)}>
              {tr("Save and add another")}</button>
          )}
          <button className="primary" disabled={saving || !fields.prompt.trim()} onClick={() => save(false)}>
            {tr("Save")}</button>
        </div>
      </div>
    </div>
  );
}

// ---- List on a topic page -------------------------------------------------------

export function QuestionList({ topic, actions }: { topic: string; actions: WorkspaceActions }) {
  const [questions, setQuestions] = useState<Question[] | null>(null);
  const [includeSub, setIncludeSub] = useState(true);
  const [filter, setFilter] = useState("");

  useEffect(() => {
    api.listQuestions(topic, includeSub).then(setQuestions).catch(() => setQuestions([]));
  }, [topic, includeSub, actions.version]);

  if (!questions) return null;
  const f = filter.trim().toLowerCase();
  const shown = f ? questions.filter((q) => `${q.prompt}\n${q.answer}\n${q.choices.map((c) => c.text).join("\n")}`.toLowerCase().includes(f)) : questions;

  return (
    <div className="card-list">
      <div className="card-list-toolbar">
        <input className="filter" placeholder={tr("Filter questions")} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <label className="checkbox">
          <input type="checkbox" checked={includeSub} onChange={(e) => setIncludeSub(e.target.checked)} />
          {tr("Include subtopics")}</label>
        <button disabled={!questions.length} data-nav onClick={() => actions.quiz(topic)}>
          {tr("Quiz")}</button>
        <button className="primary" onClick={() => actions.editQuestion({ topic })}>
          {tr("Add question")}</button>
      </div>
      {questions.length === 0 ? (
        <div className="empty-state small">
          <p className="muted">{tr("No practice questions here yet.")}</p>
          <p className="muted small">
            {tr("Write one with \"Add question\", or open a note or PDF and choose \"✦ Questions\" to have your AI write some for you to review.")}</p>
        </div>
      ) : (
        <ul className="cards">
          {shown.map((q) => (
            <li key={q.path} className="card-row">
              <div className="card-meta">
                {q.topic !== topic && <span className="pill">{q.topic.slice(topic.length + 1)}</span>}
                <span className="pill">{tr(KIND_LABEL[q.kind])}</span>
                <button className="icon-button" title={tr("Move question to trash")} onClick={() => actions.trash(q.path)}>
                  🗑
                </button>
              </div>
              <div
                role="button"
                tabIndex={0}
                className="card-row-main"
                onClick={() => actions.editQuestion({ topic: q.topic, question: q })}
                onKeyDown={(e) => e.key === "Enter" && actions.editQuestion({ topic: q.topic, question: q })}
              >
                <div className="card-front">
                  <Markdown text={readablePrompt(q.kind, q.prompt)} sourcePath={q.path} />
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ---- Quiz mode ---------------------------------------------------------------------

function shuffle<T>(items: T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

interface QuizResult {
  question: Question;
  correct: boolean;
}

/** First a choice: the quiz on screen, or a worksheet to print. */
export function QuizView({ topic, actions, only }: { topic: string; actions: WorkspaceActions; only?: string[] }) {
  const [mode, setMode] = useState<"choose" | "quiz" | "project" | { grade: string }>(only ? "quiz" : "choose");
  if (mode === "quiz") return <OnScreenQuiz topic={topic} actions={actions} only={only} />;
  if (mode === "project") return <ProjectBuilder topic={topic} actions={actions} onBack={() => setMode("choose")} />;
  if (mode === "choose")
    return <QuizStart topic={topic} actions={actions} onQuiz={() => setMode("quiz")} onGrade={(w) => setMode({ grade: w })} onProject={() => setMode("project")} />;
  return <WorksheetGrader path={mode.grade} actions={actions} onBack={() => setMode("choose")} />;
}

/** Questions one at a time, checked as you go. */
function OnScreenQuiz({ topic, actions, only }: { topic: string; actions: WorkspaceActions; only?: string[] }) {
  const d = useDialogs();
  const [queue, setQueue] = useState<Question[] | null>(null);
  const [index, setIndex] = useState(0);
  const [instance, setInstance] = useState<Instance | null>(null);
  const [response, setResponse] = useState<Response>(emptyResponse());
  const [grade, setGrade] = useState<Grade | null>(null);
  const [selfMark, setSelfMark] = useState(false);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<QuizResult[]>([]);
  const [error, setError] = useState<string | null>(null);
  const nextRef = useRef<HTMLButtonElement>(null);

  const start = useCallback(
    (restrict?: string[]) => {
      setResults([]);
      setIndex(0);
      api
        .listQuestions(topic, true)
        .then((qs) => setQueue(shuffle(restrict ? qs.filter((q) => restrict.includes(q.path)) : qs)))
        .catch((e) => {
          setQueue([]);
          d.toast(message(e), true);
        });
    },
    [topic], // eslint-disable-line react-hooks/exhaustive-deps
  );
  useEffect(() => start(only), [start]); // eslint-disable-line react-hooks/exhaustive-deps

  const current = queue?.[index] ?? null;
  useEffect(() => {
    setInstance(null);
    setResponse(emptyResponse());
    setGrade(null);
    setSelfMark(false);
    setError(null);
    if (!current) return;
    api
      .questionInstance(current.path, newSeed())
      .then(setInstance)
      .catch((e) => setError(message(e)));
  }, [current]);

  useEffect(() => {
    if (grade) nextRef.current?.focus();
  }, [grade]);

  const record = async (correct: boolean, score?: number) => {
    if (!current) return;
    setResults((r) => [...r, { question: current, correct }]);
    api.logAttempt({ path: current.path, correct, score, mode: "quiz" }).catch(() => undefined);
  };

  const check = async () => {
    if (!current || !instance || grade || busy || !hasAnswer(current.kind, response, instance)) return;
    setBusy(true);
    setError(null);
    try {
      const g = await api.gradeAnswer(current.path, instance.seed, response);
      if (g.correct !== null) {
        let final = g;
        if (actions.ai.secondLook && nearMiss(current.kind, response, g)) {
          // If this fails, the exact check stands.
          const r = await ai.gradeWritten([toGrade(current, instance, response, g)]).catch(() => null);
          actions.aiSpent();
          if (r) final = { ...r.grades[0], expected: g.expected };
        }
        setGrade(final);
        await record(!!final.correct, final.score);
      } else if (actions.ai.ready) {
        const r = await ai.gradeWritten([toGrade(current, instance, response, g)]);
        actions.aiSpent();
        const ag = { ...r.grades[0], expected: g.expected };
        setGrade(ag);
        await record(!!ag.correct, ag.score);
      } else {
        // No AI: show the model answer and let the student mark it.
        setGrade(g);
        setSelfMark(true);
      }
    } catch (e) {
      setError(message(e));
      actions.aiSpent();
    } finally {
      setBusy(false);
    }
  };

  const mark = async (correct: boolean) => {
    if (!grade) return;
    setGrade({ ...grade, correct, score: correct ? 1 : 0 });
    setSelfMark(false);
    await record(correct);
  };

  const next = () => setIndex((i) => i + 1);

  if (!queue) return <div className="study-view loading" />;
  if (queue.length === 0)
    return (
      <div className="empty-state">
        <h2>{tr("No questions in {v0} yet", { v0: baseName(topic) })}</h2>
        <p className="muted">{tr("Add some on the topic's Questions tab, or have your AI write some from a note or PDF.")}</p>
        <button data-nav onClick={() => actions.open(topic, { kind: "topic" })}>{tr("Go to {v0}", { v0: baseName(topic) })}</button>
      </div>
    );

  if (!current) {
    const right = results.filter((r) => r.correct).length;
    const missed = results.filter((r) => !r.correct);
    return (
      <div className="study-view">
        <div className="study-done">
          <h2>{tr("Quiz finished")}</h2>
          <p className="big-score">
            {right} / {results.length}
          </p>
          {missed.length > 0 && (
            <>
              <p className="muted">{tr("You missed:")}</p>
              <ul className="missed-list">
                {missed.map((m) => (
                  <li key={m.question.path}>
                    <Markdown text={m.question.prompt.split("\n")[0]} sourcePath={m.question.path} />
                  </li>
                ))}
              </ul>
            </>
          )}
          <div className="dialog-buttons centered">
            {missed.length > 0 && <button onClick={() => start(missed.map((m) => m.question.path))}>{tr("Retry the ones I missed")}</button>}
            <button className="primary" onClick={() => start()}>
              {tr("Quiz again")}</button>
          </div>
        </div>
      </div>
    );
  }

  const explain = () =>
    instance &&
    actions.explain({
      passage: instance.prompt,
      context: `The correct answer is: ${grade?.expected ?? ""}\nThe student answered: ${describeAnswer(current.kind, response, instance)}\nExplain why the correct answer is right${grade?.correct === false ? " and where the student's answer goes wrong" : ""}.`,
      topic: current.topic,
      source: current.path,
    });

  return (
    <div className="study-view quiz-view">
      <div className="study-progress">
        <span>
          {tr("Question {v0} of {length}", { v0: index + 1, length: queue.length })}
        </span>
        <span className="muted">
          {tr("{length} right so far · {v1}", { length: results.filter((r) => r.correct).length, v1: tr(KIND_LABEL[current.kind]) })}
        </span>
      </div>
      <div className="question-card">
        {error && <p className="ai-error">{error}</p>}
        {instance && (
          <>
            <div className="question-prompt">
              <Markdown text={instance.prompt} sourcePath={current.path} actions={actions} />
            </div>
            <AnswerArea
              kind={current.kind}
              instance={instance}
              value={response}
              onChange={setResponse}
              disabled={!!grade || busy}
              onSubmit={check}
              sourcePath={current.path}
              language={current.language}
              autoFocus
            />
            {grade && (
              <GradeBox grade={grade} explanation={instance.explanation} sourcePath={current.path} onExplain={actions.ai.ready || !grade.correct ? explain : undefined} />
            )}
          </>
        )}
      </div>
      <div className="study-buttons">
        {!grade ? (
          <button className="primary big" disabled={!instance || busy || !hasAnswer(current.kind, response, instance)} onClick={check}>
            {busy ? (current.kind === "short-answer" || current.kind === "code" ? tr("Grading…") : tr("Checking…")) : tr("Check")}
          </button>
        ) : selfMark ? (
          <>
            <span className="muted small">{tr("AI grading isn't set up, so mark this one yourself:")}</span>
            <button onClick={() => mark(false)}>{tr("I got it wrong")}</button>
            <button className="primary" onClick={() => mark(true)}>
              {tr("I got it right")}</button>
          </>
        ) : (
          <button ref={nextRef} className="primary big" onClick={next}>
            {index + 1 < queue.length ? tr("Next") : tr("See results")}
          </button>
        )}
      </div>
    </div>
  );
}
