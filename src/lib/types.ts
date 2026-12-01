export type NodeKind = "topic" | "note" | "pdf" | "image" | "other";

export interface TreeNode {
  name: string;
  path: string;
  kind: NodeKind;
  note?: string;
  cardCount: number;
  children: TreeNode[];
}

export interface Schedule {
  due: string | null;
  interval: number;
  ease: number;
  reps: number;
  lapses: number;
  last_reviewed: string | null;
}

export interface Card {
  id: string;
  path: string;
  topic: string;
  front: string;
  back: string;
  source: string | null;
  created: string | null;
  schedule: Schedule;
}

export interface CardInput {
  path?: string | null;
  topic: string;
  front: string;
  back: string;
  source?: string | null;
}

export interface DeckSummary {
  total: number;
  new: number;
  due: number;
}

export type Rating = "again" | "hard" | "good" | "easy";

export interface Hit {
  path: string;
  title: string;
  kind: "note" | "card" | "file";
  snippet: string;
  score: number;
  /** For a PDF, the page with the match. */
  page?: number;
}

export interface Settings {
  lastVault?: string | null;
  theme: "dark" | "light" | "system";
  accent: string;
  fontSize: number;
  lineHeight: number;
  newCardsPerSession: number;
  /** Default number of questions in a new exam. */
  examQuestions: number;
  checkForUpdates: boolean;
}

export interface VaultInfo {
  name: string;
  path: string;
}

export interface KnownVault {
  path: string;
  name: string;
  /** When StudyAid last opened it; null for vaults only Obsidian knows about. */
  lastOpened: string | null;
  source: "studyaid" | "obsidian";
  /** False when the folder was moved or deleted. */
  exists: boolean;
}

export interface Startup {
  settings: Settings;
  vault: VaultInfo | null;
}

export const DEFAULT_SETTINGS: Settings = {
  lastVault: null,
  theme: "dark",
  accent: "#8b6cef",
  fontSize: 16,
  lineHeight: 1.6,
  newCardsPerSession: 20,
  examQuestions: 20,
  checkForUpdates: true,
};

// ---- AI ---------------------------------------------------------------------

export type ProviderKind = "anthropic" | "openai" | "gemini" | "openrouter" | "ollama";

/** Dollars per million tokens. */
export interface Price {
  input: number;
  output: number;
  longPrompt?: [number, number, number];
}

export interface AiSettings {
  provider: ProviderKind | null;
  baseUrl: string;
  fastModel: string;
  smartModel: string;
  monthlyCap: number;
  dailyLimit: number | null;
  prices: Record<string, Price>;
}

export interface ProviderInfo {
  id: ProviderKind;
  label: string;
  needsKey: boolean;
  free: boolean;
  defaultBaseUrl: string;
  suggestedFast: string | null;
  suggestedSmart: string | null;
}

export type KeyStorage = "system" | "sessionOnly";

export interface AiStatus {
  settings: AiSettings;
  keyStorage: KeyStorage | null;
  spentMonth: number;
  spentToday: number;
  paused: string | null;
  ready: boolean;
  problem: string | null;
  fastPrice: Price | null;
  smartPrice: Price | null;
  providers: ProviderInfo[];
}

export interface ModelInfo {
  id: string;
  name: string;
  vision: boolean | null;
  price: Price | null;
}

export interface GeneratedCard {
  front: string;
  back: string;
}

export type ExplainStyle = "simpler" | "example" | "analogy";

export type QuestionKind = "multiple-choice" | "true-false" | "short-answer" | "fill-blank" | "template";

export const QUESTION_KINDS: { id: QuestionKind; label: string }[] = [
  { id: "multiple-choice", label: "Multiple choice" },
  { id: "true-false", label: "True or false" },
  { id: "short-answer", label: "Short answer" },
  { id: "fill-blank", label: "Fill in the blank" },
  { id: "template", label: "Math problem (new numbers each time)" },
];

export interface Choice {
  text: string;
  correct: boolean;
}

/** The editable fields of a question, as the editor and the AI write them. */
export interface QuestionFields {
  kind: QuestionKind;
  prompt: string;
  choices: Choice[];
  answer: string;
  explanation: string;
  variables: string[];
  conditions: string[];
  decimals: number | null;
  unit: string | null;
}

export interface Question extends QuestionFields {
  id: string;
  path: string;
  topic: string;
  decimals: number;
  source: string | null;
  created: string | null;
  /** For a question in an uploaded exam: the exam's folder. `topic` is then
   *  the topic it tests. */
  exam: string | null;
  /** Its number on the exam paper. */
  number: string | null;
}

export interface QuestionInput extends QuestionFields {
  path: string | null;
  /** Where it's kept: a topic, or an uploaded exam's folder. */
  topic: string;
  source: string | null;
  /** For an exam question: the topic it tests. */
  covers?: string | null;
  number?: string | null;
}

export type ExamGroup = "mine" | "past";

/** One time an exam was taken. */
export interface ExamRun {
  id: string;
  /** The uploaded exam it was a run of; null for a generated exam. */
  exam: string | null;
  date: string;
  score: number;
  total: number;
  questions: string[];
  topics: string[];
}

/** An exam you uploaded, with its paper, answer key and questions. */
export interface ExamSet {
  path: string;
  name: string;
  topic: string;
  group: ExamGroup;
  created: string | null;
  note: string | null;
  files: string[];
  /** Which of `files` are the exam paper, and which its answer key. */
  paper: string[];
  key: string[];
  questions: number;
  /** The paper is your own graded work (your answers and marks are on it). */
  graded: boolean;
  runs: ExamRun[];
}

/** A question the AI read from an uploaded exam. */
export interface ExamQuestion extends QuestionFields {
  number: string;
  /** The topic it tests, or "". */
  topic: string;
  /** For graded work: what you wrote, your marks and the grader's comments. */
  myAnswer?: string;
  earned?: number | null;
  possible?: number | null;
  feedback?: string;
}

/** Text from an exam paper or answer key; scanned pages go as pictures. */
export interface ExamPart {
  text: string;
  images: { mediaType: string; data: string }[];
}

/** A version of a question as shown: values filled in, choices shuffled. */
export interface Instance {
  seed: number;
  prompt: string;
  choices: string[];
  multiple: boolean;
  blanks: number;
  explanation: string;
  unit: string | null;
}

export interface Response {
  choices: number[];
  text: string;
  blanks: string[];
}

export interface Grade {
  /** null when it couldn't be marked offline (short answers). */
  correct: boolean | null;
  score: number;
  expected: string;
  feedback: string;
}

export interface WeakTopic {
  topic: string;
  answers: number;
  misses: number;
  accuracy: number;
  last: string;
}

export interface WeakItem {
  path: string;
  /** "chat" is a point from an imported chat (its path is the note's, with #n). */
  kind: "card" | "question" | "chat";
  topic: string;
  label: string;
  answers: number;
  misses: number;
  lastCorrect: boolean;
  last: string;
}

export interface WeakAreas {
  since: string;
  topics: WeakTopic[];
  items: WeakItem[];
}

// ---- Assistant ----------------------------------------------------------

export type AssistantOp =
  | "create_topic"
  | "create_note"
  | "append_note"
  | "rename"
  | "move"
  | "reorder"
  | "trash"
  | "open"
  | "study"
  | "quiz"
  | "exam"
  | "make_cards"
  | "make_questions";

/** A step the assistant proposes. Unused fields are empty. */
export interface AssistantStep {
  op: AssistantOp;
  path: string;
  parent: string;
  name: string;
  before: string;
  names: string[];
  text: string;
}

export interface AssistantTurn {
  speaker: "student" | "assistant";
  text: string;
}

/** What the AI suggests marking in a PDF (see `src/lib/annotations.ts`). */
export interface AiHighlight {
  page: number;
  quote: string;
  kind: "key" | "definition" | "example";
  note: string;
}

export interface AiSummary {
  page: number;
  heading: string;
  summary: string;
}

export interface PageText {
  page: number;
  text: string;
}

export interface ChatPoint {
  kind: "struggle" | "strength";
  topic: string;
  point: string;
  detail: string;
}

export interface ChatReview {
  title: string;
  topic: string;
  summary: string;
  points: ChatPoint[];
}

/** A problem from an uploaded or past exam, as an example for new ones. */
export interface ExampleQuestion {
  /** Where it's from, such as "Midterm 2025, question 3". */
  label: string;
  topic: string;
  kind: QuestionKind;
  prompt: string;
  answer: string;
}
