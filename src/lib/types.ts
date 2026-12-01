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
