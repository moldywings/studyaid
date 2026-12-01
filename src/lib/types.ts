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
}

export interface QuestionInput extends QuestionFields {
  path: string | null;
  topic: string;
  source: string | null;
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
  kind: "card" | "question";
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
