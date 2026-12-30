import { N_ } from "../i18n";
export type NodeKind = "topic" | "note" | "pdf" | "image" | "other";

export interface TreeNode {
  name: string;
  path: string;
  kind: NodeKind;
  note?: string;
  cardCount: number;
  children: TreeNode[];
  /** For PDFs: what kind of material it is, for showing it in its folder. */
  group?: FileKind;
  /** For topics: marked to show as a circle around what's inside it in the graph. */
  circle?: boolean;
}

/** What kind of material a PDF is. */
export type FileKind = "textbook" | "slides" | "worksheet" | "exam" | "graded" | "other";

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
  /** Back the vault up automatically. */
  backups: boolean;
  backupEveryHours: number;
  backupsKept: number;
  /** The app's language, as a code from LANGUAGES in src/i18n ("en", "ja"). */
  language: string;
  /** Ask the AI to answer in the app's language. */
  aiFollowsLanguage: boolean;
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
  backups: true,
  backupEveryHours: 24,
  backupsKept: 14,
  language: "en",
  aiFollowsLanguage: true,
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
  /** Pause AI when the same request keeps repeating (off by default). */
  pauseOnRepeat: boolean;
  /** How strict grading is: "understanding" (wording and slips don't matter,
   *  gaps do) or "exact" (precise terms, notation and results). */
  grading: "understanding" | "exact";
  prices: Record<string, Price>;
  tutor: TutorSettings;
}

export interface TutorSettings {
  /** The model that probes and teaches: "smart" (or ""), "fast" or a model id. */
  model: string;
  /** The model for side questions and condensing: "fast" (or ""), "smart" or a model id. */
  sideModel: string;
  cache: "none" | "short" | "long";
  effort: "low" | "medium" | "high";
  quizStyle: "mixed" | "multiple_choice" | "free_recall";
  condenseAfter: number;
  maxTokens: number;
  /** Take the ideas taught into the graph. */
  extractIdeas: boolean;
  chemistry: boolean;
  music: boolean;
  tikz: boolean;
  /** Let the tutor search the web and read pages. */
  research: boolean;
  search: "tavily" | "brave" | "exa";
  /** "" for the AI provider (or the system's speech recognition), or "deepgram". */
  dictation: "" | "deepgram";
}

export const DEFAULT_TUTOR: TutorSettings = {
  model: "",
  sideModel: "",
  cache: "short",
  effort: "medium",
  quizStyle: "mixed",
  condenseAfter: 60000,
  maxTokens: 4096,
  extractIdeas: true,
  chemistry: false,
  music: false,
  tikz: false,
  research: false,
  search: "tavily",
  dictation: "",
};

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
  /** Whether the provider can turn speech into text. */
  speech: boolean;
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

export type QuestionKind = "multiple-choice" | "true-false" | "short-answer" | "fill-blank" | "template" | "code";

export const QUESTION_KINDS: { id: QuestionKind; label: string }[] = [
  { id: "multiple-choice", label: N_("Multiple choice") },
  { id: "true-false", label: N_("True or false") },
  { id: "short-answer", label: N_("Short answer") },
  { id: "fill-blank", label: N_("Fill in the blank") },
  { id: "template", label: N_("Math problem (new numbers each time)") },
  { id: "code", label: N_("Write code (programming topics)") },
];

/** Languages offered for code questions (any other name works too). */
export const CODE_LANGUAGES: { id: string; label: string }[] = [
  { id: "python", label: "Python" },
  { id: "cpp", label: "C++" },
  { id: "c", label: "C" },
  { id: "java", label: "Java" },
  { id: "javascript", label: "JavaScript" },
  { id: "typescript", label: "TypeScript" },
  { id: "csharp", label: "C#" },
  { id: "go", label: "Go" },
  { id: "rust", label: "Rust" },
  { id: "sql", label: "SQL" },
  { id: "bash", label: "Bash" },
  { id: "r", label: "R" },
  { id: "matlab", label: "MATLAB" },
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
  /** For a code question: its programming language, such as "python". */
  language?: string | null;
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
  /** For a graded paper: the exam you uploaded earlier that holds its answer key and problems. */
  keyExam: string | null;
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
  /** For graded work: why marks were lost, when they were. */
  why?: string;
  /** For graded work with an earlier answer key: the key's problem number this is the same as. */
  sameAs?: string;
}

/** A problem already saved from an answer key, for matching a graded paper against. */
export interface KeyQuestion {
  number: string;
  prompt: string;
  answer: string;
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
  /** "chat" is a point from an imported chat (its path is the note's, with #n);
   *  "lesson" a question or problem in a tutor lesson (the lesson's note, with #id). */
  kind: "card" | "question" | "chat" | "lesson" | "project";
  topic: string;
  label: string;
  answers: number;
  misses: number;
  lastCorrect: boolean;
  last: string;
  /** For graded work: why it lost marks the last time it was missed. */
  why?: string;
  /** The graded paper it was last missed on. */
  paper?: string;
}

/** A graded paper you uploaded, and how you did on it. */
export interface PaperStat {
  exam: string;
  topic: string;
  date: string;
  problems: number;
  missed: number;
  /** Share of the marks you got, 0 to 1. */
  score: number;
}

export interface WeakAreas {
  since: string;
  topics: WeakTopic[];
  items: WeakItem[];
  /** Graded papers, newest first. */
  papers: PaperStat[];
}

// ---- Shared topics -------------------------------------------------------

export interface PackCounts {
  topics: number;
  notes: number;
  files: number;
  cards: number;
  questions: number;
  exams: number;
}

/** What a shared-topic file holds. */
export interface PackInfo {
  format: number;
  name: string;
  exported: string;
  counts: PackCounts;
  order: Record<string, string[]>;
}

export interface ExportResult {
  info: PackInfo;
  gradedLeftOut: number;
  chatsLeftOut: number;
  embedsAdded: number;
  bytes: number;
}

// ---- Graph and prerequisites ----------------------------------------------

/** "idea" dots are a topic's key ideas, added in the graph view. */
export type GraphNodeKind = "topic" | "note" | "file" | "idea" | "prop";

export interface GraphNode {
  /** The topic's or file's path. */
  id: string;
  name: string;
  kind: GraphNodeKind;
  /** The top-level subject it's in. */
  subject: string;
  /** The topic it's directly in. */
  parent: string | null;
  /** How much material it holds. */
  size: number;
  /** A topic marked to show as a circle around what's inside it. */
  circle?: boolean;
}

export type EdgeKind = "parent" | "link" | "related" | "prerequisite" | "suggested" | "idea" | "chain";

export interface GraphEdge {
  /** For a prerequisite, the prerequisite; the target is the topic that needs it. */
  source: string;
  target: string;
  kind: EdgeKind;
  weight: number;
  /** For a suggestion: words both topics use a lot. */
  shared?: string[];
  /** For a suggestion: how alike the topics are, 0 to 1. */
  score?: number;
  /** For a line between key ideas: how they connect. */
  label?: string;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface LinkRef {
  /** The link as written. */
  text: string;
  /** The topic it points at, if it exists. */
  topic: string | null;
}

export interface TopicLinks {
  topic: string;
  prerequisites: LinkRef[];
  /** Prerequisites of the topics this one is in. */
  inherited: { topic: string; from: string }[];
  related: LinkRef[];
  /** Topics that list this one (or a topic it's in) as a prerequisite. */
  neededBy: string[];
}

export interface ChainStep {
  topic: string;
  /** 1 for a direct prerequisite. */
  depth: number;
  neededBy: string[];
}

export interface Idea {
  name: string;
  summary: string;
}

export interface IdeaLink {
  from: string;
  to: string;
  /** Read as "from label to", like "comes before". */
  label: string;
}

/** A topic's key ideas and how they connect (its `Key ideas.md` note). */
export interface ConceptMap {
  ideas: Idea[];
  links: IdeaLink[];
}

// ---- Assistant ----------------------------------------------------------

export type AssistantOp =
  | "create_topic"
  | "create_note"
  | "append_note"
  | "edit_note"
  | "rename"
  | "move"
  | "reorder"
  | "trash"
  | "open"
  | "study"
  | "quiz"
  | "exam"
  | "make_cards"
  | "make_questions"
  | "look"
  | "add_card"
  | "add_question";

/** A step the assistant proposes. Unused fields are empty. */
export interface AssistantStep {
  op: AssistantOp;
  path: string;
  parent: string;
  name: string;
  before: string;
  names: string[];
  text: string;
  /** A new card's back, a new question's answer (for multiple choice, the correct choice from `names`), or for edit_note the text that replaces `text`. */
  answer: string;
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

/** A saved earlier version of a note. */
export interface NoteVersion {
  id: string;
  at: string;
  chars: number;
  preview: string;
}

/** A backup of the whole library. */
export interface BackupInfo {
  format: number;
  vault: string;
  at: string;
  reason: "auto" | "manual" | "before-restore";
  files: number;
  size: number;
  file: string;
  bytes: number;
}

export interface DayStats {
  date: string;
  minutes: { notes: number; practice: number };
  cards: number;
  cardsMissed: number;
  questions: number;
  questionsRight: number;
}

export interface StudyStats {
  days: DayStats[];
  streak: number;
  bestStreak: number;
  studiedToday: boolean;
  subjects: { subject: string; answers: number; right: number }[];
}

// ---- Tutor -------------------------------------------------------------

export type LessonPhase = "probe" | "teach" | "practice" | "done";

export type LessonStatus =
  | { kind: "working" }
  | { kind: "question" }
  | { kind: "reply" }
  | { kind: "stopped" }
  | { kind: "interrupted" }
  | { kind: "failed"; error: string }
  | { kind: "done" };

export interface LessonAnswer {
  choice?: number | null;
  text?: string | null;
  dontKnow?: boolean;
  confidence?: number | null;
  thinking?: string | null;
  /** Photos or PDF pages of their work, in the lesson's Media folder. */
  attachments?: string[];
}

export interface LessonQuestion {
  id: string;
  kind: "multiple_choice" | "free_recall" | "choose";
  purpose: string;
  prompt: string;
  options: string[];
  /** Shown once answered. */
  correct: number | null;
  modelAnswer: string;
  why: string;
  step: string | null;
  answer: LessonAnswer | null;
  right: boolean | null;
}

export type LessonEntry =
  | { type: "tutor"; text: string }
  | ({ type: "question" } & LessonQuestion)
  | { type: "learner"; text: string }
  | { type: "activity"; text: string }
  | { type: "divider"; text: string }
  | { type: "error"; text: string }
  | { type: "figure"; id: string; svg: string; media: string; caption: string; alt: string }
  | { type: "demo"; id: string; title: string; html: string; caption: string; problem: string | null }
  | ({ type: "problem" } & LessonProblem)
  | {
      type: "image";
      id: string;
      media: string;
      source: string;
      page: number | null;
      region: Region | null;
      marks: Mark[];
      caption: string;
      width: number;
      height: number;
    };

export interface CodeTest {
  name: string;
  expr: string;
  expected: unknown;
}

/** Work handed in on a practice problem. */
export interface ProblemWork {
  text: string;
  /** The drawing's file in the lesson's Media folder. */
  drawing: string | null;
  code: string | null;
  /** What the tests said. */
  results: string | null;
  /** Photos or PDF pages of the work, in the lesson's Media folder. */
  attachments?: string[];
}

export interface LessonProblem {
  /** Like "p3". */
  id: string;
  call: string;
  mode: "recall" | "discrimination" | "composition";
  template: "plain" | "reverse" | "discriminate" | "probe_premises";
  ideas: string[];
  prompt: string;
  answerKind: "text" | "drawing" | "code";
  background: { media: string; region: Region | null } | null;
  code: { language: string; starter: string; tests: CodeTest[] } | null;
  /** Empty until the problem is concluded. */
  solution: string;
  work: ProblemWork[];
  hints: number;
  verdict: "solved" | "partly" | "missed" | "gave_up" | null;
  feedback: string;
  /** The recorded ideas and flashcards it tests, and when they come back. */
  reviews?: Reviewed[];
}

/** Something a review session goes over. */
export interface ReviewItem {
  id: string;
  kind: "idea" | "card";
  topic: string;
  /** The idea, or the card's front. */
  text: string;
  answer: string;
  path: string;
  /** The lesson, note or topic it came from. */
  from: string;
  due: string | null;
  /** Items to review before this one (from prerequisite topics). */
  after: string[];
}

/** An item a problem tested; rated once the problem is concluded. */
export interface Reviewed {
  id: string;
  kind: "idea" | "card";
  topic: string;
  text: string;
  path: string;
  rating: Rating | null;
  /** Days until it comes back. */
  days: number | null;
  /** It wasn't due yet, so a right answer changed nothing. */
  early: boolean;
  /** Days until it would come back for each rating. */
  options: Record<Rating, number> | null;
}

/** What's waiting to be reviewed in one topic, without its subtopics. */
export interface TopicReview {
  topic: string;
  due: number;
  fresh: number;
  cards: number;
  next: string | null;
}

export interface ReviewChoice {
  topics: string[];
  exclude: string[];
  size: number;
  cards: boolean;
}

export interface ReviewPlan {
  items: ReviewItem[];
  due: number;
  fresh: number;
  sources: number;
}

/** Part of an image, as fractions of its size. */
export interface Region {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A mark on an image, on a 0 to 1000 grid over the shown part. */
export interface Mark {
  kind: "arrow" | "box" | "circle" | "label";
  x: number;
  y: number;
  x2: number | null;
  y2: number | null;
  text: string;
}

export interface KnowledgeSource {
  path: string;
  kind: "lesson" | "note" | "pdf";
  quote: string;
}

export interface Proposition {
  id: string;
  text: string;
  topic: string;
  sources: KnowledgeSource[];
  created: string;
}

export interface Chain {
  id: string;
  label: string;
  steps: string[];
  topic: string;
  sources: KnowledgeSource[];
}

export interface Knowledge {
  propositions: Proposition[];
  chains: Chain[];
}

export interface KnowledgeAdded {
  propositions: number;
  merged: number;
  chains: number;
}

export type StepState = "todo" | "current" | "done" | "shaky" | "known";

export interface PlanStep {
  id: string;
  label: string;
  needs: string[];
  foundation: boolean;
  state: StepState;
}

export interface SideQuestion {
  quote: string;
  question: string;
  answer: string;
}

export interface LessonUsage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export interface LessonStats {
  usage: LessonUsage;
  costMicros: number;
  calls: number;
  context: number;
  contextLimit: number;
  condensed: number;
}

export interface Lesson {
  id: string;
  note: string;
  topic: string;
  goal: string;
  phase: LessonPhase;
  status: LessonStatus;
  running: boolean;
  transcript: LessonEntry[];
  plan: PlanStep[];
  sideQuestions: SideQuestion[];
  steers: string[];
  summary: string;
  stats: LessonStats;
  /** What the learner chose to be taught from. */
  sources: string[];
  draft: string;
  /** A practice session rather than a lesson. */
  practice: boolean;
  /** A review session: how much it goes over, and how much is still to get right. */
  reviewTotal: number;
  reviewLeft: number;
}

export interface Material {
  path: string;
  kind: "note" | "pdf" | "text";
  pages: number | null;
  overview: boolean;
  /** Pages the topic's overview links to, like "40-48". */
  range: string | null;
  /** For a PDF: what kind of material it is. */
  group?: FileKind;
}

export interface LessonInfo {
  id: string;
  note: string;
  goal: string;
  created: string;
  updated: string;
  phase: LessonPhase;
  status: LessonStatus;
  summary: string;
  steps: number;
  stepsDone: number;
  practice: boolean;
  problems: number;
  solved: number;
}

export interface TutorPrompt {
  name: string;
  label: string;
  text: string;
  defaultText: string;
  changed: boolean;
}

export interface ServiceKey {
  name: "tavily" | "brave" | "exa" | "deepgram";
  label: string;
  storage: "system" | "sessionOnly" | null;
}

/** One question on a worksheet, and the version of it that was printed. */
export interface WorksheetItem {
  path: string;
  seed: number;
}

/** A quiz printed to solve on paper, kept in `<topic>/Exams/Worksheets/<name>/`. */
export interface Worksheet {
  path: string;
  name: string;
  topic: string;
  created: string | null;
  note: string;
  items: WorksheetItem[];
  /** The blank worksheet PDF, once made. */
  pdf: string | null;
  /** Solved work that was uploaded. */
  solved: string[];
  graded: string | null;
  /** "7.5 / 10" from the last grading. */
  score: string | null;
}

/** A worksheet question as printed, sent with the solved pages for grading. */
export interface WorksheetQuestion {
  number: string;
  kind: QuestionKind;
  prompt: string;
  choices: string[];
  blanks: number;
  expected: string;
  language: string | null;
}

/** What the AI read on the solved worksheet for one question, and its grade. */
export interface WorksheetAnswer extends Grade {
  number: string;
  answer: string;
  working: string;
  choices: string[];
  blanks: string[];
}

/** A practice problem copied out of a textbook. */
export interface TextbookProblem extends QuestionFields {
  number: string;
  page: number;
  topic: string;
}

/** An uploaded file, as the AI sees it when sorting (see sort_notes.rs). */
export interface SortFile {
  id: number;
  name: string;
  /** The start of its text ("" for a picture or a scan). */
  text: string;
  /** A small picture of it, base64. */
  image?: { mediaType: string; data: string } | null;
}

/** Where the AI would put one uploaded file. */
export interface Placement {
  id: number;
  /** A topic's path (maybe a new one), or "" when it gave none that can be used. */
  topic: string;
  kind: FileKind;
  why: string;
}

// ---- Projects -------------------------------------------------------------------

export type ProjectKind = "programming" | "cad" | "other";

export interface RubricItem {
  criterion: string;
  points: number;
  description: string;
}

export interface DrawingShape {
  kind: "rect" | "circle" | "line" | "arc" | "polyline";
  x: number;
  y: number;
  w: number;
  h: number;
  r: number;
  x2: number;
  y2: number;
  points: number[];
  start: number;
  end: number;
  style: "visible" | "hidden" | "center";
}

export interface DrawingDim {
  kind: "horizontal" | "vertical" | "aligned" | "diameter" | "radius";
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  offset: number;
  label: string;
}

export interface DrawingView {
  name: string;
  shapes: DrawingShape[];
  dims: DrawingDim[];
}

/** A project's assignment, as the AI wrote it. */
export interface ProjectBrief {
  title: string;
  kind: ProjectKind;
  tool: string;
  difficulty: string;
  hours: number;
  summary: string;
  requirements: string[];
  deliverables: string[];
  rubric: RubricItem[];
  starterFiles: { name: string; content: string }[];
  tests: { name: string; input: string; expected: string }[];
  units: string;
  specs: { feature: string; value: string; tolerance: string }[];
  envelope: { length: number; width: number; height: number } | null;
  holes: { diameter: number; count: number }[];
  drawing: { views: DrawingView[] } | null;
  hints: string[];
}

/** What the student asks the AI for. */
export interface ProjectAsk {
  topic: string;
  request: string;
  kind: "auto" | ProjectKind;
  tool: string;
  difficulty: string;
  size: "small" | "medium" | "large";
  extras: string[];
  units: "mm" | "in";
  material: string;
  earlier: string[];
}

export interface Project {
  /** The project's folder: `<topic>/Exams/Projects/<name>`. */
  path: string;
  name: string;
  topic: string;
  note: string;
  created: string | null;
  brief: ProjectBrief;
  /** The drawing (SVG), once made. */
  drawing: string | null;
  starter: string[];
  submitted: string[];
  /** Every grading, oldest first: "2026-12-20 62 / 100". */
  grades: string[];
  graded: string | null;
  score: string | null;
  best: string | null;
}

export interface SpecCheck {
  feature: string;
  expected: string;
  found: string;
  ok: boolean;
  source: string;
  note: string;
}

export interface ProjectGrade {
  criteria: { criterion: string; earned: number; possible: number; feedback: string }[];
  specChecks: SpecCheck[];
  summary: string;
  strengths: string[];
  improvements: string[];
  files: string[];
}

/** What the app measured in an exported STL or STEP file. */
export interface CadMeasure {
  format: "stl" | "step";
  units: string;
  size: [number, number, number];
  volume: number | null;
  area: number | null;
  triangles: number | null;
  faces: number | null;
  diameters: { diameter: number; faces: number }[];
  solids: number | null;
}
