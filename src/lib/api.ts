// One place for every call into the Rust side. When the UI runs in a normal
// browser (for development or a quick demo) the calls go to an in-memory
// sample vault instead, so the screens can be tried without the desktop app.

import type {
  AiHighlight,
  AiSettings,
  AiSummary,
  PageText,
  AssistantStep,
  AssistantTurn,
  AiStatus,
  Card,
  CardInput,
  DeckSummary,
  ExplainStyle,
  GeneratedCard,
  Grade,
  Hit,
  Instance,
  KeyStorage,
  KnownVault,
  ModelInfo,
  ProviderKind,
  ExamGroup,
  ExamPart,
  ExamQuestion,
  ExportResult,
  NoteVersion,
  BackupInfo,
  StudyStats,
  PackInfo,
  KeyQuestion,
  ExamRun,
  ExamSet,
  Question,
  QuestionFields,
  QuestionInput,
  QuestionKind,
  Rating,
  ReviewChoice,
  ReviewPlan,
  TopicReview,
  Response,
  Settings,
  Startup,
  TreeNode,
  VaultInfo,
  WeakAreas,
  ChatPoint,
  ExampleQuestion,
  ChatReview,
  ChainStep,
  ConceptMap,
  Graph,
  TopicLinks,
  Lesson,
  Knowledge,
  KnowledgeAdded,
  ProblemWork,
  ServiceKey,
  LessonAnswer,
  LessonInfo,
  Material,
  TutorPrompt,
  TextbookProblem,
  Worksheet,
  Project,
  ProjectAsk,
  ProjectBrief,
  ProjectGrade,
  SpecCheck,
  CadMeasure,
  WorksheetAnswer,
  WorksheetItem,
  WorksheetQuestion,
  FileKind,
  SortFile,
  Placement,
} from "./types";

export const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

let invokeImpl: Promise<Invoke> | null = null;

function backend(): Promise<Invoke> {
  if (!invokeImpl) {
    invokeImpl = inTauri
      ? import("@tauri-apps/api/core").then((m) => m.invoke as Invoke)
      : import("./mock").then((m) => m.mockInvoke as Invoke);
  }
  return invokeImpl;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const invoke = await backend();
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw new Error(typeof e === "string" ? e : e instanceof Error ? e.message : String(e));
  }
}

/** Sends file bytes as they are (not as JSON), with small text values as
 *  headers. */
async function callRaw<T>(cmd: string, bytes: Uint8Array, values: Record<string, string>): Promise<T> {
  try {
    if (inTauri) {
      const { invoke } = await import("@tauri-apps/api/core");
      const headers = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, encodeURIComponent(v)]));
      return await invoke<T>(cmd, bytes, { headers });
    }
    const { mockInvoke } = await import("./mock");
    return await mockInvoke<T>(cmd, { ...values, bytes });
  } catch (e) {
    throw new Error(typeof e === "string" ? e : e instanceof Error ? e.message : String(e));
  }
}

export const api = {
  startup: () => call<Startup>("startup"),
  saveSettings: (settings: Settings) => call<void>("save_settings", { settings }),
  openVault: (path: string, create: boolean) => call<VaultInfo>("open_vault", { path, create }),
  closeVault: () => call<void>("close_vault"),
  knownVaults: () => call<KnownVault[]>("known_vaults"),
  forgetVault: (path: string) => call<void>("forget_vault", { path }),

  tree: () => call<TreeNode[]>("tree"),
  readText: (path: string) => call<string>("read_text", { path }),
  /** Fetches a page or API answer from the web (for saving pages and videos). */
  webFetch: (request: { url: string; method?: "GET" | "POST"; headers?: Record<string, string>; body?: string }) =>
    call<{ status: number; url: string; contentType: string; text: string }>("web_fetch", { request }),
  webFetchBytes: async (url: string): Promise<Uint8Array> => {
    const data = await call<ArrayBuffer | number[] | Uint8Array>("web_fetch_bytes", { url });
    return data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
  },
  readBytes: async (path: string): Promise<Uint8Array> => {
    const data = await call<ArrayBuffer | number[] | Uint8Array>("read_bytes", { path });
    return data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
  },
  writeNote: (path: string, content: string) => call<void>("write_note", { path, content }),
  noteVersions: (path: string) => call<NoteVersion[]>("note_versions", { path }),
  readNoteVersion: (path: string, id: string) => call<string>("read_note_version", { path, id }),
  restoreNoteVersion: (path: string, id: string) => call<string>("restore_note_version", { path, id }),
  addSampleSubject: () => call<string>("add_sample_subject"),
  studyStats: (days: number) => call<StudyStats>("study_stats", { days }),
  addStudyMinutes: (kind: "notes" | "practice", minutes: number) => call<void>("add_study_minutes", { kind, minutes }),
  listBackups: () => call<{ folder: string; backups: BackupInfo[] }>("list_backups"),
  backupNow: () => call<BackupInfo>("backup_now"),
  restoreBackup: (file: string) => call<BackupInfo>("restore_backup", { file }),
  deleteBackup: (file: string) => call<void>("delete_backup", { file }),
  createTopic: (parent: string, name: string) => call<string>("create_topic", { parent, name }),
  createNote: (topic: string, name: string) => call<string>("create_note", { topic, name }),
  rename: (path: string, newName: string) => call<string>("rename_entry", { path, newName }),
  /** Moves a topic or file into `newParent` ("" = top level), just before the
   *  topic named `before` (or last). Returns the new path. */
  move: (path: string, newParent: string, before: string | null) =>
    call<string>("move_entry", { path, newParent, before }),
  trash: (path: string) => call<string>("trash_entry", { path }),
  /** Puts something back from the trash. */
  restoreTrashed: (trashed: string, to: string) => call<string>("restore_trashed", { trashed, to }),
  /** Saves a file the app made into a topic (never overwriting). Resolves to its path. */
  addFile: (topic: string, name: string, bytes: Uint8Array) => callRaw<string>("add_file", bytes, { topic, name }),
  /** Replaces a file, keeping the old version in the trash. Resolves to where the old one went. */
  replaceFile: (path: string, bytes: Uint8Array) => callRaw<string>("replace_file", bytes, { path }),
  /** Whether LibreOffice is installed (for exact PDF copies of slides and documents). */
  officeAvailable: () => call<boolean>("office_available"),
  /** Makes a PDF copy of a PowerPoint or Word file with LibreOffice; null without it. */
  officeToPdf: (path: string) => call<string | null>("office_to_pdf", { path }),
  /** Saves a new version of a file in place (such as a PDF with new highlights), keeping its saved PDF text. With keepCopy, the old version is copied to the trash first; resolves to where. */
  writeFile: (path: string, bytes: Uint8Array, keepCopy = false) =>
    callRaw<string | null>("write_file", bytes, keepCopy ? { path, "keep-copy": "1" } : { path }),
  /** PDFs whose text search doesn't have yet. */
  unreadPdfs: () => call<string[]>("unread_pdfs"),
  savePdfText: (path: string, pages: string[]) => call<void>("save_pdf_text", { path, pages }),
  /** Sets the sidebar order of the topics inside `parent` ("" for subjects). */
  setOrder: (parent: string, names: string[]) => call<void>("set_order", { parent, names }),
  importFiles: (topic: string, files: string[]) => call<string[]>("import_files", { topic, files }),
  /** Files a PDF as a kind of material; null goes back to the app's guess. */
  setFileKind: (path: string, kind: FileKind | null) => call<void>("set_file_kind", { path, kind }),
  setTopicCircle: (topic: string, on: boolean) => call<void>("set_topic_circle", { topic, on }),
  /** The bytes of a file picked in the file dialog, before it's copied into the library (desktop only). */
  readPickedFile: async (path: string): Promise<Uint8Array> => {
    const data = await call<ArrayBuffer | number[] | Uint8Array>("read_picked_file", { path });
    return data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
  },
  resolveLink: (target: string, from: string) => call<string | null>("resolve_link", { target, from }),
  openInSystem: (path: string) => call<void>("open_in_system", { path }),
  search: (query: string) => call<Hit[]>("search", { query }),

  listCards: (topic: string, recursive: boolean) => call<Card[]>("list_cards", { topic, recursive }),
  saveCard: (input: CardInput) => call<Card>("save_card", { input }),
  reviewCard: (path: string, rating: Rating) => call<Card>("review_card", { path, rating }),
  logPractice: (path: string, rating: Rating) => call<void>("log_practice", { path, rating }),
  reviewPreview: (path: string) => call<Record<Rating, number>>("review_preview", { path }),
  studyQueue: (topic: string, newLimit: number) => call<Card[]>("study_queue", { topic, newLimit }),
  deckSummary: (topic: string) => call<DeckSummary>("deck_summary", { topic }),

  listQuestions: (topic: string, recursive: boolean) => call<Question[]>("list_questions", { topic, recursive }),
  saveQuestion: (input: QuestionInput) => call<Question>("save_question", { input }),
  readQuestion: (path: string) => call<Question>("read_question", { path }),
  questionInstance: (path: string, seed: number) => call<Instance>("question_instance", { path, seed }),
  previewQuestion: (question: QuestionFields, seed: number) =>
    call<{ instance: Instance; expected: string }>("preview_question", { question, seed }),
  gradeAnswer: (path: string, seed: number, response: Response) => call<Grade>("grade_answer", { path, seed, response }),
  logAttempt: (attempt: {
    path: string;
    correct: boolean;
    score?: number;
    mode: "quiz" | "exam" | "graded" | "worksheet";
    exam?: string;
    /** The on-screen quiz it's part of, so scrapping the quiz can take it back. */
    quiz?: string;
    why?: string;
    myAnswer?: string;
  }) =>
    call<void>("log_attempt", { attempt }),
  /** Takes back every answer logged for a quiz. */
  forgetQuiz: (quiz: string) => call<void>("forget_quiz", { quiz }),
  examQuestions: (topics: string[], count: number, seed: number) =>
    call<Question[]>("exam_questions", { topics, count, seed }),
  weakAreas: (days: number, topic: string | null) => call<WeakAreas>("weak_areas", { days, topic }),
  logChatPoints: (note: string, points: ChatPoint[]) => call<void>("log_chat_points", { note, points }),

  listExams: () => call<ExamSet[]>("list_exams"),
  readExam: (path: string) => call<ExamSet>("read_exam", { path }),
  createExam: (topic: string, name: string, group: ExamGroup) => call<ExamSet>("create_exam", { topic, name, group }),
  setExamGroup: (path: string, group: ExamGroup) => call<string>("set_exam_group", { path, group }),
  setExamFiles: (path: string, paper: string[], key: string[]) => call<ExamSet>("set_exam_files", { path, paper, key }),
  setExamGraded: (path: string, graded: boolean) => call<ExamSet>("set_exam_graded", { path, graded }),
  /** For a graded paper: the exam uploaded earlier that holds its answer key (null for none). */
  setExamKeyExam: (path: string, keyExam: string | null) => call<ExamSet>("set_exam_key_exam", { path, keyExam }),
  examRuns: () => call<ExamRun[]>("exam_runs"),
  createWorksheet: (topic: string, name: string, items: WorksheetItem[]) => call<Worksheet>("create_worksheet", { topic, name, items }),
  listWorksheets: (topic: string) => call<Worksheet[]>("list_worksheets", { topic }),
  readWorksheet: (path: string) => call<Worksheet>("read_worksheet", { path }),
  /** Records a grading in the worksheet's note (results as Markdown). */
  saveWorksheetResults: (path: string, score: number, total: number, results: string) =>
    call<Worksheet>("save_worksheet_results", { path, score, total, results }),
  createProject: (topic: string, name: string, brief: ProjectBrief) => call<Project>("create_project", { topic, name, brief }),
  /** Projects in a topic and its subtopics, or everywhere with "". */
  listProjects: (topic: string) => call<Project[]>("list_projects", { topic }),
  readProject: (path: string) => call<Project>("read_project", { path }),
  /** Records a grading in the project's note and the weak-areas log. */
  saveProjectGrade: (path: string, grade: ProjectGrade) => call<Project>("save_project_grade", { path, grade }),
  /** Measures an exported STL or STEP file and checks it against the project's sizes. */
  measureCad: (project: string, path: string) => call<{ measure: CadMeasure; checks: SpecCheck[] }>("measure_cad", { project, path }),
  /** Copies a vault file to a place on the computer outside the vault. */
  exportFile: (path: string, dest: string) => call<void>("export_file", { path, dest }),

  /** Writes a topic, with everything in it, to a shared-topic file at `dest`. */
  exportPack: (topic: string, dest: string) => call<ExportResult>("export_pack", { topic, dest }),
  readPack: (file: string) => call<PackInfo>("read_pack", { file }),
  /** Adds a shared topic inside `parent` ("" for its own subject); returns its path. */
  installPack: (file: string, parent: string) => call<string>("install_pack", { file, parent }),
  /** A shared topic the app was opened with (double-clicked), once. */
  pendingPack: () => call<string | null>("pending_pack"),

  graph: (withNotes: boolean) => call<Graph>("graph", { withNotes }),
  /** The graph view's saved settings and dot positions for this library (null if none). */
  /** What the assistant sees of a note, topic or PDF. */
  look: (path: string, pages?: string) => call<string>("look", { path, pages: pages || null }),
  graphLayout: () => call<unknown>("graph_layout"),
  saveGraphLayout: (layout: unknown) => call<void>("save_graph_layout", { layout }),
  topicLinks: (topic: string) => call<TopicLinks>("topic_links", { topic }),
  /** Each entry is a topic's path, or a link kept as written. */
  setPrerequisites: (topic: string, prerequisites: string[]) => call<TopicLinks>("set_prerequisites", { topic, prerequisites }),
  prerequisiteChain: (topic: string, whole: boolean) => call<ChainStep[]>("prerequisite_chain", { topic, whole }),
  addRelated: (topic: string, other: string) => call<TopicLinks>("add_related", { topic, other }),
  removeRelated: (topic: string, other: string) => call<void>("remove_related", { topic, other }),
  dismissLink: (a: string, b: string) => call<void>("dismiss_link", { a, b }),
  /** A topic's notes, cards, questions and PDF text, for the AI. */
  topicMaterial: (topic: string) => call<string>("topic_material", { topic }),
  conceptMap: (topic: string) => call<ConceptMap | null>("concept_map", { topic }),
  saveConceptMap: (topic: string, map: ConceptMap) => call<string>("save_concept_map", { topic, map }),
};

/** A seed for a fresh version of a question (whole numbers JavaScript can hold exactly). */
export function newSeed() {
  return Math.floor(Math.random() * 2 ** 32);
}

/** Bring-your-own AI. Every request is checked against the spending limits first. */
export const ai = {
  status: () => call<AiStatus>("ai_status"),
  saveSettings: (settings: AiSettings) => call<void>("ai_save_settings", { ai: settings }),
  setKey: (provider: ProviderKind, key: string) => call<KeyStorage>("ai_set_key", { provider, key }),
  clearKey: (provider: ProviderKind) => call<void>("ai_clear_key", { provider }),
  listModels: (provider: ProviderKind, baseUrl: string) => call<ModelInfo[]>("ai_list_models", { provider, baseUrl }),
  test: () => call<{ reply: string; costUsd: number }>("ai_test"),
  resume: () => call<void>("ai_resume"),
  estimateCards: (material: string, topic: string, count: number) =>
    call<{ maxCostUsd: number; remainingUsd: number | null }>("ai_estimate_cards", { material, topic, count }),
  generateCards: (material: string, topic: string, count: number) =>
    call<{ cards: GeneratedCard[]; costUsd: number }>("ai_generate_cards", { material, topic, count }),
  estimateQuestions: (material: string, topic: string, count: number, kinds: QuestionKind[]) =>
    call<{ maxCostUsd: number; remainingUsd: number | null }>("ai_estimate_questions", { material, topic, count, kinds }),
  generateQuestions: (material: string, topic: string, count: number, kinds: QuestionKind[]) =>
    call<{ questions: QuestionFields[]; costUsd: number }>("ai_generate_questions", { material, topic, count, kinds }),
  gradeWritten: (answers: { question: string; expected: string; given: string; language?: string | null; recheck?: boolean }[]) =>
    call<{ grades: Grade[]; costUsd: number }>("ai_grade_written", { answers }),
  gradePhoto: (question: string, expected: string, photos: { mediaType: string; data: string }[]) =>
    call<Grade & { transcription: string; costUsd: number }>("ai_grade_photo", { question, expected, photos }),
  estimateExam: (owner: string, topics: string[], paper: ExamPart, key: ExamPart | null, graded = false, existing: KeyQuestion[] | null = null) =>
    call<{ maxCostUsd: number; remainingUsd: number | null }>("ai_estimate_exam", { owner, topics, paper, key, graded, existing }),
  readExam: (owner: string, topics: string[], paper: ExamPart, key: ExamPart | null, graded = false, existing: KeyQuestion[] | null = null) =>
    call<{ questions: ExamQuestion[]; costUsd: number }>("ai_read_exam", { owner, topics, paper, key, graded, existing }),
  estimateConcepts: (topic: string, material: string) =>
    call<{ maxCostUsd: number; remainingUsd: number | null }>("ai_estimate_concepts", { topic, material }),
  concepts: (topic: string, material: string) => call<ConceptMap & { costUsd: number }>("ai_concepts", { topic, material }),
  estimateModeled: (examples: ExampleQuestion[], topics: string[], count: number) =>
    call<{ maxCostUsd: number; remainingUsd: number | null }>("ai_estimate_modeled", { examples, topics, count }),
  modeledQuestions: (examples: ExampleQuestion[], topics: string[], count: number) =>
    call<{ questions: ExamQuestion[]; costUsd: number }>("ai_modeled_questions", { examples, topics, count }),
  estimateWorksheet: (questions: WorksheetQuestion[], work: ExamPart) =>
    call<{ maxCostUsd: number; remainingUsd: number | null }>("ai_estimate_worksheet", { questions, work }),
  gradeWorksheet: (questions: WorksheetQuestion[], work: ExamPart) =>
    call<{ answers: WorksheetAnswer[]; costUsd: number }>("ai_grade_worksheet", { questions, work }),
  estimateProject: (ask: ProjectAsk) => call<{ maxCostUsd: number; remainingUsd: number | null }>("ai_estimate_project", { ask }),
  writeProject: (ask: ProjectAsk) => call<{ brief: ProjectBrief; costUsd: number }>("ai_write_project", { ask }),
  estimateProjectGrade: (brief: ProjectBrief, work: ExamPart, measured: SpecCheck[], measuredText: string, unread: string[]) =>
    call<{ maxCostUsd: number; remainingUsd: number | null }>("ai_estimate_project_grade", { brief, work, measured, measuredText, unread }),
  gradeProject: (brief: ProjectBrief, work: ExamPart, measured: SpecCheck[], measuredText: string, unread: string[]) =>
    call<{ grade: ProjectGrade; costUsd: number }>("ai_grade_project", { brief, work, measured, measuredText, unread }),
  estimateTextbook: (book: string, topics: string[], pages: ExamPart, count: number) =>
    call<{ maxCostUsd: number; remainingUsd: number | null }>("ai_estimate_textbook", { book, topics, pages, count }),
  textbookProblems: (book: string, topics: string[], pages: ExamPart, count: number) =>
    call<{ problems: TextbookProblem[]; costUsd: number }>("ai_textbook_problems", { book, topics, pages, count }),
  estimateAssistant: (turns: AssistantTurn[], library: string, open: string, looked = "") =>
    call<{ maxCostUsd: number; remainingUsd: number | null }>("ai_estimate_assistant", { turns, library, open, looked }),
  /** `job` lets `cancel(job)` stop it and tags its `ai-progress` events. */
  assistant: (turns: AssistantTurn[], library: string, open: string, looked = "", job?: number) =>
    call<{ reply: string; steps: AssistantStep[]; costUsd: number }>("ai_assistant", { turns, library, open, looked, job }),
  /** Stops a job started with a job id; does nothing once it has ended. */
  cancel: (job: number) => call<void>("ai_cancel", { job }),
  estimateAnnotate: (title: string, pages: PageText[], highlights: boolean, summaries: boolean) =>
    call<{ maxCostUsd: number; remainingUsd: number | null }>("ai_estimate_annotate", { title, pages, highlights, summaries }),
  annotate: (title: string, pages: PageText[], highlights: boolean, summaries: boolean) =>
    call<{ highlights: AiHighlight[]; summaries: AiSummary[]; costUsd: number }>("ai_annotate", { title, pages, highlights, summaries }),
  estimateReviewChat: (chat: string, library: string, topic: string, part: number, of: number) =>
    call<{ maxCostUsd: number; remainingUsd: number | null }>("ai_estimate_review_chat", { chat, library, topic, part, of }),
  estimateSortNotes: (files: SortFile[], library: string, scopes: string[], allowNew: boolean) =>
    call<{ maxCostUsd: number; remainingUsd: number | null }>("ai_estimate_sort_notes", { files, library, scopes, allowNew }),
  sortNotes: (files: SortFile[], library: string, topics: string[], scopes: string[], allowNew: boolean) =>
    call<{ placements: Placement[]; costUsd: number }>("ai_sort_notes", { files, library, topics, scopes, allowNew }),
  reviewChat: (chat: string, library: string, topics: string[], topic: string, part: number, of: number) =>
    call<ChatReview & { costUsd: number }>("ai_review_chat", { chat, library, topics, topic, part, of }),
  /** Speech to text with the provider (base64 WAV). */
  transcribe: (wav: string, seconds: number) => call<{ text: string; costUsd: number }>("ai_transcribe", { wav, seconds }),
  explain: (passage: string, context: string, style: ExplainStyle) =>
    call<{ text: string; costUsd: number }>("ai_explain", { passage, context, style }),
  /** A Mermaid diagram from a description; `current` is one to change. */
  drawDiagram: (description: string, current: string, context: string) =>
    call<{ text: string; costUsd: number }>("ai_diagram", { description, current, context }),
};

/** The tutor. Lessons run on their own once started; `lesson-updated` and
 *  `lesson-delta` events say what happens. */
export const tutor = {
  start: (topic: string, goal: string, sources: string[] | null = null, focus: string[] | null = null) =>
    call<Lesson>("tutor_start", { topic, goal, sources, focus }),
  /** What a topic has to teach from. */
  material: (topic: string) => call<Material[]>("tutor_material", { topic }),
  get: (note: string) => call<Lesson>("tutor_get", { note }),
  list: (topic: string) => call<LessonInfo[]>("tutor_list", { topic }),
  /** `pictures`: base64 JPEGs of the learner's work (photos or PDF pages). */
  answer: (note: string, answer: LessonAnswer, pictures: string[] = []) => call<Lesson>("tutor_answer", { note, answer, pictures }),
  /** Leaves a lesson part-way: `keep` ends it and saves what was right and
   *  wrong; otherwise it's thrown away (resolves to null). */
  exit: (note: string, keep: boolean) => call<Lesson | null>("tutor_exit", { note, keep }),
  reply: (note: string, text: string) => call<Lesson>("tutor_reply", { note, text }),
  alreadyKnow: (note: string, step: string) => call<Lesson>("tutor_already_know", { note, step }),
  resume: (note: string) => call<Lesson>("tutor_resume", { note }),
  stop: (note: string) => call<Lesson>("tutor_stop", { note }),
  sideQuestion: (note: string, quote: string, question: string) =>
    call<Lesson>("tutor_side_question", { note, quote, question }),
  remove: (note: string) => call<void>("tutor_delete", { note }),
  prompts: () => call<TutorPrompt[]>("tutor_prompts"),
  savePrompt: (name: string, text: string) => call<void>("tutor_save_prompt", { name, text }),
  /** A PDF page the tutor asked to show, rendered by the window. */
  rendered: (request: string, png: string | null, error: string | null = null) =>
    call<void>("tutor_rendered", { request, png, error }),
  demoProblem: (note: string, id: string, problem: string) => call<Lesson>("tutor_demo_problem", { note, id, problem }),
  /** A practice session: problems on `about` (the weakest ideas when empty). */
  practice: (topic: string, about: string, focus: string[] | null = null) => call<Lesson>("tutor_practice", { topic, about, focus }),
  /** What's waiting to be reviewed, by topic, over the whole library. */
  reviewOverview: () => call<TopicReview[]>("review_overview"),
  reviewPlan: (choice: ReviewChoice) => call<ReviewPlan>("review_plan", { choice }),
  /** A review session over these items; no topic files it around what it covers. */
  review: (topic: string, items: string[]) => call<Lesson>("tutor_review", { topic, items }),
  rate: (note: string, problem: string, item: string, rating: Rating) => call<Lesson>("tutor_rate", { note, problem, item, rating }),
  hint: (note: string) => call<Lesson>("tutor_hint", { note }),
  /** Work on the open problem; `drawing` is a base64 PNG. */
  submitWork: (note: string, work: ProblemWork, drawing: string | null = null, pictures: string[] = []) =>
    call<Lesson>("tutor_submit_work", { note, work, drawing, pictures }),
};

/** Keys for web search and dictation, kept in the system's password storage. */
export const serviceKeys = {
  list: () => call<ServiceKey[]>("service_keys"),
  set: (name: string, key: string) => call<"system" | "sessionOnly">("service_key_set", { name, key }),
  remove: (name: string) => call<void>("service_key_delete", { name }),
};

/** Speech to text with Deepgram (the learner's own key). */
export const deepgram = (wav: string, seconds: number) => call<{ text: string }>("dictate_deepgram", { wav, seconds });

export const knowledge = {
  get: (topic: string | null = null) => call<Knowledge>("knowledge_get", { topic }),
  extractTopic: (topic: string) => call<KnowledgeAdded>("knowledge_extract_topic", { topic }),
  remove: (id: string) => call<void>("knowledge_delete", { id }),
  forgetSource: (path: string) => call<number>("knowledge_forget_source", { path }),
};

/** Draws a tikz block with the computer's LaTeX, as SVG. */
export const renderTikz = (code: string) => call<string>("render_tikz", { code });

/** Where a lesson's demo is served from (its own sandboxed origin). */
export async function demoUrl(lessonId: string, demoId: string): Promise<string | null> {
  if (!inTauri) return null;
  const { convertFileSrc } = await import("@tauri-apps/api/core");
  return convertFileSrc(`${lessonId}/${demoId}`, "studyaid-demo");
}

/** Listens for an event from the Rust side (or the browser preview's
 *  stand-in). Returns a function that stops listening. */
export function onEvent<T>(name: string, handler: (payload: T) => void): () => void {
  let stop: (() => void) | null = null;
  let cancelled = false;
  if (inTauri) {
    void import("@tauri-apps/api/event").then(({ listen }) =>
      listen<T>(name, (e) => handler(e.payload)).then((u) => (cancelled ? u() : (stop = u))),
    );
  } else {
    const fn = (e: Event) => handler(structuredClone((e as CustomEvent<T>).detail));
    window.addEventListener(`studyaid:${name}`, fn);
    stop = () => window.removeEventListener(`studyaid:${name}`, fn);
  }
  return () => {
    cancelled = true;
    stop?.();
  };
}

/** Native folder and file pickers (desktop only). */
export const dialogs = {
  async pickFolder(title: string): Promise<string | null> {
    if (!inTauri) return null;
    const { open } = await import("@tauri-apps/plugin-dialog");
    const r = await open({ directory: true, multiple: false, title });
    return typeof r === "string" ? r : null;
  },
  /** Where to save a shared topic. In the browser preview, a made-up path. */
  async savePack(name: string): Promise<string | null> {
    if (!inTauri) return `Downloads/${name}.studypack`;
    const { save } = await import("@tauri-apps/plugin-dialog");
    const r = await save({ title: "Share this topic as a file", defaultPath: `${name}.studypack`, filters: [{ name: "StudyAid shared topic", extensions: ["studypack"] }] });
    if (!r) return null;
    return r.toLowerCase().endsWith(".studypack") ? r : `${r}.studypack`;
  },
  /** Picks a shared-topic file. In the browser preview, the last one made. */
  async pickPack(): Promise<string | null> {
    if (!inTauri) {
      const mock = (globalThis as { __studyaidMock?: (cmd: string, args: unknown) => Promise<unknown> }).__studyaidMock;
      return ((await mock?.("mock_last_pack", {})) as string | null) ?? null;
    }
    const { open } = await import("@tauri-apps/plugin-dialog");
    const r = await open({ multiple: false, title: "Add a shared topic", filters: [{ name: "StudyAid shared topic", extensions: ["studypack"] }] });
    return typeof r === "string" ? r : null;
  },
  /** Where to save a copy of a file the app made, such as a worksheet PDF. Null in the browser preview. */
  async saveAs(title: string, name: string, extension: string, kind: string): Promise<string | null> {
    if (!inTauri) return null;
    const { save } = await import("@tauri-apps/plugin-dialog");
    const r = await save({ title, defaultPath: name, filters: [{ name: kind, extensions: [extension] }] });
    if (!r) return null;
    return r.toLowerCase().endsWith(`.${extension}`) ? r : `${r}.${extension}`;
  },
  /** Picks files to import. With `anyFile`, every kind of file can be picked too. */
  async pickFiles(title: string, extensions: string[], anyFile = false): Promise<string[]> {
    if (!inTauri) return [];
    const { open } = await import("@tauri-apps/plugin-dialog");
    const r = await open({
      multiple: true,
      title,
      filters: anyFile
        ? [{ name: "All files", extensions: ["*"] }, { name: "Study material", extensions }]
        : [{ name: "Study material", extensions }],
    });
    if (!r) return [];
    return Array.isArray(r) ? r : [r];
  },
};
