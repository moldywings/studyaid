import { useCallback, useEffect, useRef, useState } from "react";
import ResizeHandle from "./ResizeHandle";
import { ai, api, dialogs, inTauri, onEvent, tutor } from "../lib/api";
import { baseName, extOf, movePath, parentOf, stripExt } from "../lib/paths";
import type { AiStatus, Settings, TopicReview, TreeNode, VaultInfo } from "../lib/types";
import { ExplainModal, GenerateCardsModal, GenerateQuestionsModal, type ExplainRequest, type GenerateRequest } from "./Ai";
import { LeaveQuizDialog, QuestionEditor, QuizView, type QuestionDraft } from "./Questions";
import { ProjectBuilder, ProjectView } from "./Projects";
import { ExamView, LeaveExamDialog, WeakAreasView } from "./Exam";
import StatsView from "./StatsView";
import Tour, { TourOffer, tourSteps } from "./Tour";
import { ExamSetView, ExamsHome, ReadExamModal, UploadExamModal } from "./ExamSets";
import { useDialogs } from "./Dialogs";
import Sidebar from "./Sidebar";
import NoteView from "./NoteView";
import TopicView from "./TopicView";
import PdfView from "./PdfView";
import ImageView from "./ImageView";
import StudyView from "./StudyView";
import SettingsView from "./SettingsView";
import SearchModal from "./SearchModal";
import Assistant from "./Assistant";
import { ScanModal, type ScanRequest } from "./Scan";
import AddLinkModal from "./AddLink";
import ImportChatModal from "./ImportChat";
import SortNotesModal from "./SortNotes";
import { InstallPackModal, sharePack } from "./SharePack";
import GraphView from "./GraphView";
import PrereqView, { type PrereqMode } from "./PrereqView";
import { openExternal } from "../lib/external";
import { setSeek, watchUrl } from "../lib/youtube";
import { indexPdfs } from "../lib/searchable";
import { importOffice, OFFICE_TYPES } from "../lib/office";
import CardEditor, { type CardDraft } from "./CardEditor";
import { ContextMenu, type MenuEntry } from "./ContextMenu";
import LessonView, { StartLessonModal } from "./LessonView";
import { DueReminders, StartReviewModal } from "./Review";
import { useRenderPages } from "./LessonVisuals";
import IdeasView from "./IdeasView";
import { addTab, dropPages, followMoves, goTo, goToVisit, pagesIn, samePage, shows, staysInTab, step, type Page, type Tab } from "../lib/tabs";
import { wantsNewTab, watchNewTabClicks } from "../lib/newTab";
import { forgetClosedSessions, isUnfinished, moveSessionPaths, okToLeave, onLeavingApp, type LeaveAnswer } from "../lib/pageSession";
import { forgetClosedTabs, hasSavedScroll, useTabScroll } from "../lib/tabScroll";

import { tr, plural } from "../i18n";
export type TabKind =
  | "note"
  | "topic"
  | "pdf"
  | "image"
  | "file"
  | "study"
  | "practice"
  | "quiz"
  | "exam"
  | "exams"
  | "examset"
  | "project"
  | "newproject"
  | "weak"
  | "stats"
  | "graph"
  | "prereqs"
  | "lesson"
  | "ideas"
  | "settings";

export interface OpenOptions {
  /** Open it in the background, in a tab of its own. Otherwise it opens in
   *  the tab you're in, or a new one when it's in another main topic. */
  newTab?: boolean;
  prereqMode?: PrereqMode;
  kind?: TabKind;
  page?: number;
  topics?: string[];
  review?: string;
  set?: string;
  questions?: string[];
  fresh?: boolean;
}

/** Things any view can ask the workspace to do. */
export interface WorkspaceActions {
  open(path: string, opts?: OpenOptions): void;
  openLink(target: string, from: string): Promise<void>;
  study(topic: string): void;
  /** Go through every card in a topic, whatever its schedule. */
  practice(topic: string): void;
  editCard(draft: CardDraft): void;
  editQuestion(draft: QuestionDraft): void;
  /** Questions from a topic, one at a time, checked as you go. */
  quiz(topic: string): void;
  /** A new exam from your questions, optionally with these topics ticked. */
  exam(topics?: string[]): void;
  /** The exams page: your uploaded exams and past generated ones. */
  exams(): void;
  /** Take an uploaded exam. */
  takeExam(set: string): void;
  /** Take the same questions as an earlier exam. */
  retakeExam(questions: string[]): void;
  /** Upload an exam; `graded` starts it as your own graded work. */
  uploadExam(topic?: string, graded?: boolean): void;
  /** Have the AI read an uploaded exam's paper and key into questions. */
  readExam(set: string): void;
  weakAreas(): void;
  stats(): void;
  /** Shows the welcome tour, adding the sample subject first when asked. */
  tour(addSample?: boolean): void;
  /** The graph of topics, or only what's connected to one topic. */
  graph(topic?: string): void;
  /** Starts a lesson with the tutor in a topic (asks for the goal). */
  learn(topic: string, opts?: { goal?: string; focus?: string[] }): void;
  /** The ideas taught in a topic, and their chains. */
  ideasView(topic: string): void;
  /** What's due for review, by topic. */
  reviews: TopicReview[];
  /** A review or practice session with the tutor (asks what to cover; ""
   *  offers everything due in the library). */
  practiceWithTutor(topic: string, opts?: { about?: string; focus?: string[] }): void;
  /** A topic's prerequisites laid out from foundations to advanced. */
  /** "inside" maps the topics in it and how they connect. */
  prereqView(topic: string, mode?: PrereqMode): void;
  /** An exam on a topic's prerequisites. */
  reviewPrereqs(topic: string): void;
  generateQuestions(req: GenerateRequest): void;
  /** Call after an AI request so the spending bar updates. */
  aiSpent(): void;
  /** Whether AI features work right now, and why not. */
  /** `secondLook`: a typed answer that just misses an exact match gets a second look. */
  ai: { ready: boolean; problem: string | null; secondLook: boolean };
  generateCards(req: GenerateRequest): void;
  explain(req: ExplainRequest): void;
  importInto(topic: string): Promise<void>;
  newNote(topic: string): Promise<void>;
  newTopic(parent: string): Promise<void>;
  rename(path: string): Promise<void>;
  /** Moves a topic or file into `newParent` ("" = top level), before the
   *  sibling topic named `before` (or last). Resolves to the new path. */
  move(path: string, newParent: string, before: string | null): Promise<string | null>;
  trash(path: string): Promise<void>;
  /** Keeps open tabs pointing at things that were moved or renamed, and
   *  closes tabs for things moved to the trash. */
  pathsChanged(moves: { from: string; to: string }[], trashed: string[]): void;
  /** Leaves `path` in every tab: back to the page before it, or closing the tab. */
  closePath(path: string): void;
  /** Makes a searchable PDF from photos in a topic (all of them, or these). */
  photosToPdf(topic: string, photos?: string[]): void;
  /** Reads the scanned pages of a PDF so their text can be selected and searched. */
  makeSearchable(path: string, onDone?: () => void): void;
  /** Makes a note (and, with LibreOffice, a PDF copy) from a PowerPoint or Word file. */
  convertOffice(path: string): Promise<void>;
  /** Saves a web page, PDF link or YouTube video into a topic. */
  addLink(topic: string): void;
  /** A study chat with another AI, read for weak points (no topic: the AI picks). */
  importChat(topic: string | null): void;
  /** Upload many files and have the AI sort them into topics (within this one, or anywhere). */
  sortUploads(topic: string | null): void;
  /** Saves a topic, with everything in it, as one file to share. */
  sharePack(topic: string): Promise<void>;
  /** Adds a shared topic from a file (asks for one when none is given). */
  addSharedTopic(file?: string | null, parent?: string): Promise<void>;
  /** Opens a video's note at a moment (or YouTube, if it isn't in the library). */
  openVideo(id: string, seconds: number): Promise<void>;
  /** Opens or closes the assistant panel. */
  toggleAssistant(): void;
  refresh(): void;
  /** Bumped whenever files change, so open views can reload. */
  version: number;
}

const IMPORT_EXTENSIONS = ["pdf", "png", "jpg", "jpeg", "gif", "webp", "md", ...OFFICE_TYPES];

/** A lesson's note: in a topic's Lessons folder, but not the learner profile. */
export function isLessonNote(path: string) {
  return baseName(parentOf(path)) === "Lessons" && baseName(path) !== "Learner profile.md";
}

function kindForPath(path: string, tree: TreeNode[]): TabKind {
  const e = extOf(path);
  if (e === "md" && isLessonNote(path)) return "lesson";
  if (e === "md") return "note";
  if (e === "pdf") return "pdf";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"].includes(e)) return "image";
  const isTopic = (nodes: TreeNode[]): boolean =>
    nodes.some((n) => (n.path === path && n.kind === "topic") || isTopic(n.children));
  return isTopic(tree) ? "topic" : "file";
}

function tabTitle(tab: Page): string {
  switch (tab.kind) {
    case "study":
      return tr("Study: {name}", { name: baseName(tab.path) || tr("All") });
    case "practice":
      return tr("Practice: {name}", { name: baseName(tab.path) || tr("All") });
    case "quiz":
      return tr("Quiz: {name}", { name: baseName(tab.path) });
    case "exam":
      return tab.set ? tr("Exam: {name}", { name: baseName(tab.set) }) : tr("Exam");
    case "exams":
      return tr("Exams");
    case "examset":
      return `📝 ${baseName(tab.path)}`;
    case "project":
      return `🛠 ${baseName(tab.path)}`;
    case "newproject":
      return tr("New project");
    case "weak":
      return tr("Weak areas");
    case "stats":
      return tr("Stats");
    case "graph":
      return tab.path ? tr("Graph: {name}", { name: baseName(tab.path) }) : tr("Graph");
    case "prereqs":
      return tab.prereqMode === "inside" ? tr("Inside {name}", { name: baseName(tab.path) }) : tr("Before {name}", { name: baseName(tab.path) });
    case "ideas":
      return `💡 ${baseName(tab.path)}`;
    case "settings":
      return tr("Settings");
    case "lesson":
      {
        const name = stripExt(baseName(tab.path)).replace(/^\d{4}-\d{2}-\d{2} /, "");
        return name.startsWith("Practice ") ? `🎯 ${name.slice(9)}` : name.startsWith("Review ") ? `🔁 ${name.slice(7)}` : `🎓 ${name}`;
      }
    case "note":
      return stripExt(baseName(tab.path));
    default:
      return baseName(tab.path);
  }
}

const IS_MAC = /Mac/.test(navigator.platform);
const SIDEBAR_WIDTH = 260;
const ASSISTANT_WIDTH = 360;

export default function Workspace({
  vault,
  settings,
  onSettings,
  onCloseVault,
}: {
  vault: VaultInfo;
  settings: Settings;
  onSettings: (s: Settings) => void;
  onCloseVault: () => void;
}) {
  const d = useDialogs();
  useRenderPages();
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [tourFor, setTourFor] = useState<{ sample: string | null } | null>(null);
  const [tourOffer, setTourOffer] = useState(false);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [active, setActive] = useState<number | null>(null);
  const [version, setVersion] = useState(0);
  const [reviews, setReviews] = useState<TopicReview[]>([]);
  // What's due changes as things are reviewed, and when a new day starts.
  useEffect(() => {
    let timer = 0;
    let live = true;
    const load = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => tutor.reviewOverview().then((r) => live && setReviews(r), () => {}), 300);
    };
    load();
    const offs = [onEvent("lesson-updated", load), onEvent("knowledge-updated", load)];
    const hourly = window.setInterval(load, 30 * 60_000);
    window.addEventListener("focus", load);
    return () => {
      live = false;
      window.clearTimeout(timer);
      window.clearInterval(hourly);
      window.removeEventListener("focus", load);
      offs.forEach((off) => off());
    };
  }, [version]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; items: MenuEntry[] } | null>(null);
  const [cardDraft, setCardDraft] = useState<CardDraft | null>(null);
  const [questionDraft, setQuestionDraft] = useState<QuestionDraft | null>(null);
  const [questionsReq, setQuestionsReq] = useState<GenerateRequest | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const [generateReq, setGenerateReq] = useState<GenerateRequest | null>(null);
  const [explainReq, setExplainReq] = useState<ExplainRequest | null>(null);
  const [learnTopic, setLearnTopic] = useState<string | null>(null);
  const [learnOpts, setLearnOpts] = useState<{ goal?: string; focus?: string[] }>({});
  const [practiceReq, setPracticeReq] = useState<{ topic: string; about?: string; focus?: string[] } | null>(null);
  const [uploadReq, setUploadReq] = useState<{ topic: string; graded?: boolean } | null>(null);
  const [readReq, setReadReq] = useState<string | null>(null);
  const [assistantOpen, setAssistantOpen] = useState(false);
  // Panel widths: drag their edges to change them. Kept only while the app
  // is open, so each start begins at the normal sizes.
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_WIDTH);
  const [assistantWidth, setAssistantWidth] = useState(ASSISTANT_WIDTH);
  const [scanReq, setScanReq] = useState<ScanRequest | null>(null);
  const [linkTopic, setLinkTopic] = useState<string | null>(null);
  const [chatTopic, setChatTopic] = useState<string | null | undefined>(undefined);
  const [sortTopic, setSortTopic] = useState<string | null | undefined>(undefined);
  const [packReq, setPackReq] = useState<{ file: string; parent?: string } | null>(null);
  const nextId = useRef(1);
  const viewRef = useRef<HTMLDivElement>(null);
  const offerChecked = useRef(false);
  const treeRef = useRef(tree);
  treeRef.current = tree;

  const refresh = useCallback(() => {
    api
      .tree()
      .then((t) => {
        setTree(t);
        // A brand-new, empty library: offer the sample subject and the tour, once.
        if (!offerChecked.current) {
          offerChecked.current = true;
          let offered = false;
          try {
            offered = localStorage.getItem(`studyaid.tourOffered:${vault.path}`) === "1";
          } catch {
            /* storage may be unavailable */
          }
          if (!t.length && !offered) setTourOffer(true);
        }
        // Keep search's copy of PDF text up to date, in the background.
        void indexPdfs();
      })
      .catch((e) => d.toast(String(e.message ?? e), true));
    setVersion((v) => v + 1);
  }, [d, vault.path]);

  useEffect(refresh, [refresh]);

  const refreshAi = useCallback(() => {
    ai.status()
      .then(setAiStatus)
      .catch(() => {});
  }, []);
  useEffect(refreshAi, [refreshAi]);

  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeRef = useRef(active);
  activeRef.current = active;
  // Several changes can come before the next render, so keep the refs current too.
  const showTabs = useCallback((next: Tab[], show: number | null = activeRef.current) => {
    tabsRef.current = next;
    activeRef.current = show;
    setTabs(next);
    setActive(show);
  }, []);
  /** Takes pages out of every tab, closing the ones left with nothing. */
  const removePages = (gone: (p: Page, t: Tab) => boolean) => {
    const rest = tabsRef.current.flatMap((t) => dropPages(t, (p) => gone(p, t)) ?? []);
    showTabs(rest, rest.some((t) => t.id === activeRef.current) ? activeRef.current : (rest[rest.length - 1]?.id ?? null));
  };
  /** Keeps tabs, and exams and quizzes underway, pointing at things that moved. */
  const moveTabs = (moved: (path: string) => string) => {
    showTabs(tabsRef.current.map((t) => followMoves(t, moved)));
    moveSessionPaths(moved);
  };
  const go = useCallback((dir: "back" | "forward") => {
    showTabs(tabsRef.current.map((t) => (t.id === activeRef.current ? step(t, dir) : t)));
  }, [showTabs]);

  // Time studied: each minute the window is in front and you've done
  // something in the last two, a minute goes to notes or practice.
  useEffect(() => {
    let lastActive = Date.now();
    const mark = () => {
      lastActive = Date.now();
    };
    const events = ["keydown", "pointerdown", "pointermove", "wheel"] as const;
    events.forEach((e) => window.addEventListener(e, mark, { passive: true }));
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible" || !document.hasFocus() || Date.now() - lastActive > 120_000) return;
      const tab = tabsRef.current.find((t) => t.id === activeRef.current);
      if (!tab || tab.kind === "settings" || tab.kind === "stats") return;
      const practice = ["study", "practice", "quiz", "exam", "project"].includes(tab.kind);
      void api.addStudyMinutes(practice ? "practice" : "notes", 1).catch(() => {});
    }, 60_000);
    return () => {
      window.clearInterval(timer);
      events.forEach((e) => window.removeEventListener(e, mark));
    };
  }, []);

  const open = useCallback((target: string, opts: OpenOptions = {}) => {
    let path = target;
    // A topic's own note (Topic/Topic.md) opens as the topic page.
    if (!opts.kind && extOf(path) === "md" && stripExt(baseName(path)) === baseName(parentOf(path))) {
      path = parentOf(path);
    }
    // A project's note opens as the project.
    const projectNote = !opts.kind && /(^|\/)Exams\/Projects\/([^/]+)\/\2\.md$/.test(path);
    if (projectNote) path = parentOf(path);
    const kind = opts.kind ?? (projectNote ? "project" : kindForPath(path, treeRef.current));
    const page: Page = {
      visit: nextId.current++,
      kind,
      path,
      page: opts.page,
      topics: opts.topics,
      review: opts.review,
      set: opts.set,
      questions: opts.questions,
      prereqMode: opts.prereqMode,
      fresh: opts.fresh,
    };
    const ts = tabsRef.current;
    const here = ts.find((t) => t.id === activeRef.current);
    const existing = ts.find((t) => samePage(t, page));
    // A lesson is only ever in one tab.
    if (existing && kind === "lesson") return showTabs(ts, existing.id);
    const newTab = opts.newTab || wantsNewTab();
    if (here && !newTab) {
      if (samePage(here, page)) return;
      if (staysInTab(here, page)) {
        const next = goTo(here, page);
        // Moving on drops the pages ahead (and very old ones). Never an exam or
        // quiz you're partway through: then it opens in a tab of its own instead.
        const kept = new Set(pagesIn(next).map((p) => p.visit));
        if (!pagesIn(here).some((p) => !kept.has(p.visit) && isUnfinished(p.visit))) return showTabs(ts.map((t) => (t === here ? next : t)));
      }
      if (existing) return showTabs(ts, existing.id);
    }
    const tab: Tab = { id: nextId.current++, back: [], forward: [], ...page };
    showTabs(addTab(ts, tab, here?.id ?? null), here && newTab ? here.id : tab.id);
  }, [showTabs]);

  // Closing an unfinished lesson asks first: save it, scrap it, or keep going.
  // The lesson's own view shows the question, so its tab comes to the front.
  const [exitAsk, setExitAsk] = useState<{ id: number; visit?: number; n: number } | null>(null);
  const unfinishedLessons = async (ts: Tab[]): Promise<Tab[]> => {
    const lessons = ts.filter((t) => t.kind === "lesson");
    const done = await Promise.all(lessons.map((t) => tutor.get(t.path).then((l) => l.status.kind === "done", () => true)));
    return lessons.filter((_, i) => !done[i]);
  };
  const askToExit = (id: number) => {
    setActive(id);
    setExitAsk((x) => ({ id, visit: tabsRef.current.find((t) => t.id === id)?.visit, n: (x?.n ?? 0) + 1 }));
  };

  // Closing an exam or quiz partway asks the same. Its answers are kept while its page
  // is anywhere in a tab, so this is only for when that page would go.
  const [leaving, setLeaving] = useState<{ page: Page; done: (how: LeaveAnswer) => void } | null>(null);
  const asking = useRef(false);
  /** Asks about each unfinished exam or quiz in these tabs. False means one stays, so
   *  whatever would have closed them shouldn't. */
  const settle = async (ts: Tab[]): Promise<boolean> => {
    if (asking.current) return false;
    asking.current = true;
    const scrapped: number[] = [];
    let ok = true;
    try {
      for (const t of ts) {
        for (const page of pagesIn(t).filter((p) => isUnfinished(p.visit))) {
          const { visit } = page;
          // Show the one it's about, wherever it is in the tab's history.
          showTabs(tabsRef.current.map((x) => (x.id === t.id ? goToVisit(x, visit) : x)), t.id);
          const how = await new Promise<LeaveAnswer>((done) => setLeaving({ page, done }));
          setLeaving(null);
          if (how === "scrapped") scrapped.push(visit);
          if (how === "stay" || how === "marking") {
            ok = false;
            break;
          }
        }
        if (!ok) break;
      }
    } finally {
      asking.current = false;
      if (scrapped.length) removePages((p) => scrapped.includes(p.visit));
    }
    return ok;
  };
  const settleRef = useRef(settle);
  settleRef.current = settle;
  useEffect(() => onLeavingApp(() => settleRef.current(tabsRef.current)), []);
  // Closing the window asks too.
  useEffect(() => {
    if (!inTauri) return;
    let stop: (() => void) | undefined;
    let gone = false;
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
      getCurrentWindow()
        .onCloseRequested(async (e) => {
          if (!(await okToLeave())) e.preventDefault();
        })
        .then((un) => (gone ? un() : (stop = un))),
    );
    return () => {
      gone = true;
      stop?.();
    };
  }, []);

  const closeTab = async (id: number) => {
    const before = tabsRef.current;
    const was = activeRef.current;
    const tab = before.find((t) => t.id === id);
    if (!tab || !(await settle([tab]))) return;
    if ((await unfinishedLessons([tab])).length) return askToExit(id);
    const others = before.filter((t) => t.id !== id);
    const next = was === id ? (others[Math.min(before.indexOf(tab), others.length - 1)]?.id ?? null) : was;
    showTabs(tabsRef.current.filter((t) => t.id !== id), next);
  };

  /** Closes several tabs at once; `keep` stays open (and becomes active if
   *  the active tab closes). */
  const closeTabs = async (which: (t: Tab, i: number) => boolean, keep?: number) => {
    const was = activeRef.current;
    const closing = tabsRef.current.filter(which);
    if (!(await settle(closing))) return;
    const open = new Set((await unfinishedLessons(closing)).map((t) => t.id));
    const ids = new Set(closing.filter((t) => !open.has(t.id)).map((t) => t.id));
    const rest = tabsRef.current.filter((t) => !ids.has(t.id));
    showTabs(rest, rest.some((t) => t.id === was) ? was : (keep ?? rest[rest.length - 1]?.id ?? null));
    if (open.size) askToExit([...open][0]);
  };

  const openTabMenu = (e: { preventDefault(): void; clientX: number; clientY: number }, id: number) => {
    e.preventDefault();
    const ts = tabsRef.current;
    const idx = ts.findIndex((t) => t.id === id);
    const items: MenuEntry[] = [
      { label: tr("Close"), hint: tr("Ctrl+W"), onClick: () => closeTab(id) },
      ...(ts.length > 1 ? [{ label: tr("Close others"), onClick: () => closeTabs((t) => t.id !== id, id) }] : []),
      ...(idx < ts.length - 1 ? [{ label: tr("Close tabs to the right"), onClick: () => closeTabs((_, i) => i > idx, id) }] : []),
      "separator",
      { label: tr("Close all tabs"), hint: tr("Ctrl+Shift+W"), onClick: () => closeTabs(() => true) },
    ];
    setTabMenu({ x: e.clientX, y: e.clientY, items });
  };

  const fail = (e: unknown) => d.toast(e instanceof Error ? e.message : String(e), true);

  const actions: WorkspaceActions = {
    version,
    reviews,
    refresh,
    open,
    async openLink(target, from) {
      const newTab = wantsNewTab();
      try {
        const path = await api.resolveLink(target, from);
        if (path) {
          const page = /#page=(\d+)/.exec(target)?.[1];
          open(path, { newTab, page: page ? Number(page) : undefined });
          return;
        }
        const name = target.split("|")[0].split("#")[0].trim();
        const folder = parentOf(from);
        if (!name || !folder) return;
        const ok = await d.confirm(tr("Create \"{name}\"?", { name }), tr("There's no note called \"{name}\" yet. Create it in {folder}?", { name, folder }), {
          confirm: tr("Create note"),
        });
        if (!ok) return;
        const created = await api.createNote(folder, name);
        refresh();
        open(created, { newTab, kind: "note" });
      } catch (e) {
        fail(e);
      }
    },
    study(topic) {
      open(topic, { kind: "study" });
    },
    practice(topic) {
      open(topic, { kind: "practice" });
    },
    editCard: setCardDraft,
    editQuestion: setQuestionDraft,
    quiz(topic) {
      refreshAi();
      open(topic, { kind: "quiz" });
    },
    exam(topics) {
      refreshAi();
      open(`exam:${nextId.current++}`, { kind: "exam", topics: topics ?? [] });
    },
    exams() {
      refreshAi();
      open("exams", { kind: "exams" });
    },
    takeExam(set) {
      refreshAi();
      open(`exam:${nextId.current++}`, { kind: "exam", set });
    },
    retakeExam(questions) {
      refreshAi();
      open(`exam:${nextId.current++}`, { kind: "exam", questions });
    },
    uploadExam(topic, graded) {
      refreshAi();
      setUploadReq({ topic: topic ?? "", graded });
    },
    readExam(set) {
      refreshAi();
      setReadReq(set);
    },
    weakAreas() {
      open("", { kind: "weak" });
    },
    tour(addSample) {
      void (async () => {
        let sample: string | null = null;
        if (addSample) {
          try {
            sample = await api.addSampleSubject();
            refresh();
          } catch (e) {
            d.toast(tr("Couldn't add the sample subject: {v0}", { v0: e instanceof Error ? e.message : e }), true);
          }
        } else {
          sample = treeRef.current.find((n) => n.kind === "topic" && /^Sample Physics( \d+)?$/.test(n.name))?.path ?? null;
        }
        setTourFor({ sample });
      })();
    },
    stats() {
      open("", { kind: "stats" });
    },
    graph(topic) {
      refreshAi();
      open(topic ?? "", { kind: "graph" });
    },
    prereqView(topic, mode) {
      open(topic, { kind: "prereqs", prereqMode: mode ?? "whole" });
    },
    reviewPrereqs(topic) {
      refreshAi();
      open(`exam:${nextId.current++}`, { kind: "exam", review: topic });
    },
    generateQuestions(req) {
      refreshAi();
      setQuestionsReq(req);
    },
    aiSpent: refreshAi,
    ai: { ready: !!aiStatus?.ready, problem: aiStatus?.problem ?? null, secondLook: !!aiStatus?.ready && aiStatus.settings.grading !== "exact" },
    generateCards(req) {
      refreshAi();
      setGenerateReq(req);
    },
    explain(req) {
      refreshAi();
      setExplainReq(req);
    },
    learn(topic, opts) {
      refreshAi();
      setLearnOpts(opts ?? {});
      setLearnTopic(topic);
    },
    ideasView(topic) {
      open(topic, { kind: "ideas" });
    },
    practiceWithTutor(topic, opts) {
      refreshAi();
      setPracticeReq({ topic, ...(opts ?? {}) });
    },
    async importInto(topic) {
      if (!inTauri) {
        d.toast(tr("Importing files needs the desktop app."));
        return;
      }
      const files = await dialogs.pickFiles(tr("Import into this topic"), IMPORT_EXTENSIONS);
      if (!files.length) return;
      try {
        const added = await api.importFiles(topic, files);
        refresh();
        d.toast(added.length === 1 ? tr("Imported {v0}", { v0: baseName(added[0]) }) : tr("Imported {length} files", { length: added.length }));
        const office = added.filter((p) => OFFICE_TYPES.includes(extOf(p)));
        for (const p of office) await actionsRef.current.convertOffice(p);
        const pdfs = added.filter((p) => extOf(p) === "pdf");
        if (pdfs.length) open(pdfs[0], { fresh: true });
        else if (added.length === 1 && !office.length) open(added[0]);
      } catch (e) {
        fail(e);
      }
    },
    async newNote(topic) {
      const name = await d.prompt(tr("New note"), { label: tr("Note name"), confirm: tr("Create") });
      if (!name) return;
      try {
        const path = await api.createNote(topic, name);
        refresh();
        open(path, { kind: "note" });
      } catch (e) {
        fail(e);
      }
    },
    async newTopic(parent) {
      const name = await d.prompt(parent ? tr("New topic") : tr("New subject"), {
        label: parent ? tr("Inside {v0}", { v0: baseName(parent) }) : tr("For example Biology or Calculus"),
        confirm: tr("Create"),
      });
      if (!name) return;
      try {
        const path = await api.createTopic(parent, name);
        refresh();
        open(path, { kind: "topic" });
      } catch (e) {
        fail(e);
      }
    },
    async rename(path) {
      const current = stripExt(baseName(path));
      const name = await d.prompt(tr("Rename"), { initial: current, confirm: tr("Rename") });
      if (!name || name === current) return;
      try {
        const to = await api.rename(path, name);
        moveTabs((p) => movePath(p, path, to) ?? p);
        refresh();
      } catch (e) {
        fail(e);
      }
    },
    async move(path, newParent, before) {
      try {
        const to = await api.move(path, newParent, before);
        if (to !== path) moveTabs((p) => movePath(p, path, to) ?? p);
        refresh();
        return to;
      } catch (e) {
        fail(e);
        return null;
      }
    },
    pathsChanged(moves, trashed) {
      if (moves.length) {
        const follow = (p: string) => moves.reduce((acc, m) => movePath(acc, m.from, m.to) ?? acc, p);
        moveTabs(follow);
      }
      if (trashed.length) removePages((p) => shows(p, trashed));
    },
    closePath(path) {
      // Closing the lesson's tab asked about it, so the whole tab goes.
      const closing = tabsRef.current.find((t) => t.id === exitAsk?.id && t.path === path);
      removePages((p, t) => p.path === path || t === closing);
    },
    photosToPdf(topic, photos) {
      setScanReq({ kind: "photos", topic, photos });
    },
    addLink(topic) {
      setLinkTopic(topic);
    },
    importChat(topic) {
      setChatTopic(topic);
    },
    sortUploads(topic) {
      refreshAi();
      setSortTopic(topic);
    },
    async sharePack(topic) {
      try {
        const msg = await sharePack(topic);
        if (msg) d.toast(msg);
      } catch (e) {
        d.toast(tr("Couldn't share {v0}: {v1}", { v0: baseName(topic), v1: e instanceof Error ? e.message : e }), true);
      }
    },
    async addSharedTopic(file, parent) {
      const f = file ?? (await dialogs.pickPack());
      if (f) setPackReq({ file: f, parent });
    },
    async openVideo(id, seconds) {
      const newTab = wantsNewTab();
      const hits = await api.search(`v=${id}`).catch(() => []);
      for (const h of hits.filter((h) => h.kind === "note")) {
        const text = await api.readText(h.path).catch(() => "");
        if (new RegExp(`^video:.*v=${id}`, "m").test(text)) {
          setSeek(id, seconds);
          open(h.path, { newTab });
          return;
        }
      }
      void openExternal(watchUrl(id, seconds));
    },
    makeSearchable(path, onDone) {
      setScanReq({ kind: "pdf", path, onDone });
    },
    async convertOffice(path) {
      d.toast(tr("Reading {v0}…", { v0: baseName(path) }));
      try {
        const r = await importOffice(path);
        refresh();
        const what = extOf(path) === "pptx" ? plural(r.pages, "{n} slide", "{n} slides") : tr("the document");
        const notes: string[] = [];
        if (r.skipped) notes.push(r.skipped === 1 ? tr("1 picture is in a format notes can't show") : tr("{n} pictures are in a format notes can't show", { n: r.skipped }));
        if (r.pdfProblem) notes.push(tr("no PDF copy: {problem}", { problem: r.pdfProblem }));
        else if (!r.pdf) notes.push(tr("install LibreOffice to also get an exact PDF copy"));
        d.toast(tr("Made a note from {what}{v1}.", { what, v1: notes.length ? ` (${notes.join("; ")})` : r.pdf ? tr(" and a PDF copy") : "" }));
        open(r.pdf ?? r.note);
      } catch (e) {
        fail(e);
      }
    },
    toggleAssistant() {
      refreshAi();
      setAssistantOpen((v) => !v);
    },
    async trash(path) {
      const ok = await d.confirm(
        tr("Move \"{v0}\" to the trash?", { v0: stripExt(baseName(path)) }),
        tr("It goes to the trash folder inside your vault (.studyaid/trash), so you can get it back."),
        { confirm: tr("Move to trash"), danger: true },
      );
      if (!ok) return;
      try {
        await api.trash(path);
        removePages((p) => shows(p, [path]));
        refresh();
      } catch (e) {
        fail(e);
      }
    },
  };
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  // A shared topic double-clicked in the file manager, before or while the app runs.
  useEffect(() => {
    let stop: (() => void) | undefined;
    let gone = false;
    void api
      .pendingPack()
      .then((f) => f && setPackReq({ file: f }))
      .catch(() => {});
    if (inTauri)
      void import("@tauri-apps/api/event").then(({ listen }) =>
        listen<string>("pack-opened", () => {
          void api.pendingPack().then((f) => f && setPackReq({ file: f }));
        }).then((un) => (gone ? un() : (stop = un))),
      );
    return () => {
      gone = true;
      stop?.();
    };
  }, []);

  // Middle-click, Ctrl+click and right-click open things in a new tab. (Before
  // the listener below, which stops every right-click nothing else took.)
  useEffect(
    () =>
      watchNewTabClicks((at, openIt) =>
        setTabMenu({
          ...at,
          items: [
            { label: tr("Open"), onClick: () => openIt(false) },
            { label: tr("Open in new tab"), hint: tr("Middle-click"), onClick: () => openIt(true) },
          ],
        }),
      ),
    [],
  );

  // The web view's own right-click menu (Back, Refresh, Print...) would
  // reload or leave the app, so it only shows where it helps: on text
  // fields and selected text (for cut, copy and paste). Menus of our own
  // (tabs, sidebar) have already handled the click.
  useEffect(() => {
    const onMenu = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest("input, textarea, [contenteditable=''], [contenteditable='true'], .cm-editor")) return;
      if (window.getSelection()?.toString().trim()) return;
      e.preventDefault();
    };
    window.addEventListener("contextmenu", onMenu);
    return () => window.removeEventListener("contextmenu", onMenu);
  }, []);

  // Back and forward in the tab: the side buttons of a mouse.
  useEffect(() => {
    const onSide = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return;
      e.preventDefault();
      if (e.type === "mouseup") go(e.button === 3 ? "back" : "forward");
    };
    window.addEventListener("mousedown", onSide);
    window.addEventListener("mouseup", onSide);
    return () => {
      window.removeEventListener("mousedown", onSide);
      window.removeEventListener("mouseup", onSide);
    };
  }, [go]);

  // Keyboard shortcuts.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      // Alt+arrows, or Cmd+[ and Cmd+] on a Mac (where Option+arrows move by word).
      const dir = IS_MAC ? (e.metaKey ? { "[": "back", "]": "forward" }[e.key] : undefined) : e.altKey && !mod ? { ArrowLeft: "back", ArrowRight: "forward" }[e.key] : undefined;
      if (dir) {
        e.preventDefault();
        go(dir as "back" | "forward");
        return;
      }
      if (!mod) return;
      const k = e.key.toLowerCase();
      if (k === "k" || (k === "f" && e.shiftKey) || (k === "o" && !e.shiftKey)) {
        e.preventDefault();
        setSearchOpen(true);
      } else if (k === ",") {
        e.preventDefault();
        actionsRef.current.open("", { kind: "settings" });
      } else if (k === "w" && e.shiftKey) {
        e.preventDefault();
        closeTabs(() => true);
      } else if (k === "w" && active !== null) {
        e.preventDefault();
        closeTab(active);
      } else if (k === "\\") {
        e.preventDefault();
        setSidebarOpen((v) => !v);
      } else if (k === "j") {
        e.preventDefault();
        actionsRef.current.toggleAssistant();
      } else if (k === "g" && !e.shiftKey) {
        e.preventDefault();
        actionsRef.current.graph();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);

  // Drag files from the computer onto a topic in the sidebar to import them.
  useEffect(() => {
    if (!inTauri) return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    import("@tauri-apps/api/webview").then(({ getCurrentWebview }) =>
      getCurrentWebview()
        .onDragDropEvent((event) => {
          document.querySelectorAll(".drop-target").forEach((el) => el.classList.remove("drop-target"));
          const p = event.payload;
          if (p.type === "leave") return;
          const ratio = window.devicePixelRatio || 1;
          const el = document.elementFromPoint(p.position.x / ratio, p.position.y / ratio);
          const topicEl = el?.closest<HTMLElement>("[data-drop-topic]");
          const topic = topicEl?.dataset.dropTopic;
          if (p.type === "over" && topicEl) topicEl.classList.add("drop-target");
          if (p.type === "drop" && topic && p.paths.length) {
            api
              .importFiles(topic, p.paths)
              .then(async (added) => {
                refresh();
                d.toast(tr("Imported {length} file{v1} into {v2}", { length: added.length, v1: added.length === 1 ? "" : "s", v2: baseName(topic) }));
                for (const p of added.filter((f) => OFFICE_TYPES.includes(extOf(f)))) await actionsRef.current.convertOffice(p);
                const pdf = added.find((f) => extOf(f) === "pdf");
                if (pdf) open(pdf, { fresh: true });
              })
              .catch(fail);
          }
        })
        .then((u) => (cancelled ? u() : (unlisten = u))),
    );
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [refresh]); // eslint-disable-line react-hooks/exhaustive-deps

  const openAiSettings = () => {
    setGenerateReq(null);
    setQuestionsReq(null);
    setExplainReq(null);
    setLearnTopic(null);
    setReadReq(null);
    open("", { kind: "settings" });
    requestAnimationFrame(() => document.getElementById("settings-ai")?.scrollIntoView());
  };

  const activeTab = tabs.find((t) => t.id === active) ?? null;
  const activePath = activeTab?.path ?? null;

  const body = activeTab;
  // Each tab comes back scrolled where you left it.
  const scrollKey = body ? `${body.id}:${body.visit}` : "";
  useTabScroll(viewRef, scrollKey);
  // Leaving a lesson drops the question about closing it.
  useEffect(() => {
    setExitAsk((x) => (x && scrollKey !== `${x.id}:${x.visit}` ? null : x));
  }, [scrollKey]);
  useEffect(() => {
    forgetClosedTabs(tabs.map((t) => t.id));
    forgetClosedSessions(new Set(tabs.flatMap(pagesIn).map((p) => p.visit)));
  }, [tabs]);
  // Another library starts with none of these open.
  useEffect(() => () => forgetClosedSessions(new Set()), []);

  return (
    <div
      className={`workspace${sidebarOpen ? "" : " sidebar-hidden"}${assistantOpen ? " assistant-open" : ""}`}
      style={{ "--sidebar-width": `${sidebarWidth}px`, "--assistant-width": `${assistantWidth}px` } as React.CSSProperties}
    >
      {sidebarOpen && (
        <ResizeHandle side="left" width={sidebarWidth} min={180} max={640} normal={SIDEBAR_WIDTH} onChange={setSidebarWidth} label={tr("Drag to resize the sidebar")} />
      )}
      {assistantOpen && (
        <ResizeHandle side="right" width={assistantWidth} min={280} max={960} normal={ASSISTANT_WIDTH} onChange={setAssistantWidth} label={tr("Drag to resize the assistant")} />
      )}
      {sidebarOpen && (
        <Sidebar
          vault={vault}
          tree={tree}
          activePath={activePath}
          actions={actions}
          onSearch={() => setSearchOpen(true)}
          onSettings={() => open("", { kind: "settings" })}
          onCloseVault={() => void okToLeave().then((ok) => ok && onCloseVault())}
          canSwitchVault
          aiStatus={aiStatus}
        />
      )}
      <main className="main">
        <div className="tabbar" role="tablist">
          <button
            className="icon-button sidebar-toggle"
            title={tr("Toggle sidebar (Ctrl+\\)")}
            onClick={() => setSidebarOpen((v) => !v)}
          >
            ☰
          </button>
          {!sidebarOpen && <DueReminders actions={actions} compact />}
          <div className="tab-history">
            <button className="icon-button" disabled={!body?.back.length} title={IS_MAC ? tr("Back (Cmd+[)") : tr("Back (Alt+Left)")} onClick={() => go("back")}>
              ←
            </button>
            <button className="icon-button" disabled={!body?.forward.length} title={IS_MAC ? tr("Forward (Cmd+])") : tr("Forward (Alt+Right)")} onClick={() => go("forward")}>
              →
            </button>
          </div>
          {tabs.map((t) => (
            <div
              key={t.id}
              role="tab"
              aria-selected={t.id === active}
              className={`tab${t.id === active ? " is-active" : ""}`}
              onClick={() => setActive(t.id)}
              onAuxClick={(e) => e.button === 1 && closeTab(t.id)}
              onContextMenu={(e) => openTabMenu(e, t.id)}
              title={t.path}
            >
              <span className="tab-title">{tabTitle(t)}</span>
              <button
                className="tab-close"
                aria-label={tr("Close tab")}
                onClick={(e) => {
                  e.stopPropagation();
                  closeTab(t.id);
                }}
              >
                ×
              </button>
            </div>
          ))}
          <span className="tabbar-spacer" />
          {tabMenu && <ContextMenu {...tabMenu} onClose={() => setTabMenu(null)} />}
          <button
            className={`assistant-toggle${assistantOpen ? " is-active" : ""}`}
            title={tr("Assistant (Ctrl+J)")}
            onClick={() => actions.toggleAssistant()}
          >
            {tr("✦ Assistant")}</button>
        </div>
        <div className="view" ref={viewRef}>
          {!body && <EmptyState onSearch={() => setSearchOpen(true)} onNewSubject={() => actions.newTopic("")} hasContent={tree.length > 0} />}
          {body?.kind === "note" && <NoteView key={`${scrollKey}:${body.path}`} path={body.path} actions={actions} />}
          {body?.kind === "topic" && <TopicView key={`${scrollKey}:${body.path}`} topic={body.path} tree={tree} actions={actions} />}
          {body?.kind === "pdf" && (
            <PdfView
              key={`${scrollKey}:${body.path}`}
              path={body.path}
              actions={actions}
              // Coming back to the tab goes to where you were, not the linked page.
              initialPage={hasSavedScroll(scrollKey) ? undefined : body.page}
              fresh={body.fresh}
              tabKey={scrollKey}
            />
          )}
          {body?.kind === "image" && <ImageView key={`${scrollKey}:${body.path}`} path={body.path} />}
          {body?.kind === "file" && <OtherFile path={body.path} actions={actions} />}
          {(body?.kind === "study" || body?.kind === "practice") && (
            <StudyView
              key={`${scrollKey}:${body.path}`}
              topic={body.path}
              mode={body.kind}
              // The whole library's session is only for what's due.
              newLimit={body.path ? settings.newCardsPerSession : 0}
              actions={actions}
            />
          )}
          {body?.kind === "quiz" && <QuizView key={`${scrollKey}:${body.path}`} visit={body.visit} topic={body.path} actions={actions} />}
          {body?.kind === "exam" && (
            <ExamView
              key={scrollKey}
              visit={body.visit}
              tree={tree}
              initialTopics={body.topics ?? []}
              review={body.review}
              defaultCount={settings.examQuestions ?? 20}
              set={body.set}
              questions={body.questions}
              actions={actions}
            />
          )}
          {body?.kind === "exams" && <ExamsHome key={scrollKey} tree={tree} actions={actions} />}
          {body?.kind === "examset" && <ExamSetView key={`${scrollKey}:${body.path}`} path={body.path} tree={tree} actions={actions} />}
          {body?.kind === "project" && <ProjectView key={`${scrollKey}:${body.path}`} path={body.path} actions={actions} />}
          {body?.kind === "newproject" && <ProjectBuilder key={`${scrollKey}:${body.path}`} topic={body.path} actions={actions} />}
          {body?.kind === "weak" && <WeakAreasView key={scrollKey} actions={actions} />}
          {body?.kind === "stats" && <StatsView key={scrollKey} actions={actions} />}
          {body?.kind === "graph" && <GraphView key={scrollKey} focus={body.path} actions={actions} />}
          {body?.kind === "lesson" && (
            <LessonView
              key={`${scrollKey}:${body.path}`}
              note={body.path}
              actions={actions}
              status={aiStatus}
              onSetup={openAiSettings}
              onSpent={refreshAi}
              exitAsk={exitAsk?.id === body.id ? exitAsk.n : 0}
            />
          )}
          {body?.kind === "prereqs" && <PrereqView key={`${scrollKey}:${body.path}`} topic={body.path} tree={tree} actions={actions} mode={body.prereqMode} />}
          {body?.kind === "ideas" && <IdeasView key={`${scrollKey}:${body.path}`} topic={body.path} actions={actions} />}
          {body?.kind === "settings" && (
            <SettingsView
              settings={settings}
              onChange={onSettings}
              vault={vault}
              onAiChange={refreshAi}
              onTour={(addSample) => actions.tour(addSample)}
              onRestored={() => {
                // Open notes may show text from before the restore.
                removePages((p) => p.kind !== "settings" && !isUnfinished(p.visit));
                refresh();
              }}
            />
          )}
        </div>
      </main>
      <Assistant
        visible={assistantOpen}
        tree={tree}
        openKind={activeTab?.kind ?? null}
        openPath={activeTab?.path ?? null}
        status={aiStatus}
        actions={actions}
        onClose={() => setAssistantOpen(false)}
        onSetup={openAiSettings}
      />
      {leaving?.page.kind === "exam" && <LeaveExamDialog key={leaving.page.visit} visit={leaving.page.visit} actions={actions} onDone={leaving.done} />}
      {leaving?.page.kind === "quiz" && <LeaveQuizDialog key={leaving.page.visit} visit={leaving.page.visit} actions={actions} onDone={leaving.done} />}
      {scanReq && <ScanModal req={scanReq} tree={tree} actions={actions} onClose={() => setScanReq(null)} />}
      {linkTopic !== null && <AddLinkModal topic={linkTopic} actions={actions} onClose={() => setLinkTopic(null)} />}
      {tourOffer && (
        <TourOffer
          onAnswer={(yes) => {
            setTourOffer(false);
            try {
              localStorage.setItem(`studyaid.tourOffered:${vault.path}`, "1");
            } catch {
              /* storage may be unavailable */
            }
            if (yes) actions.tour(true);
          }}
        />
      )}
      {tourFor && <Tour steps={tourSteps(actions, tourFor.sample)} onDone={() => setTourFor(null)} />}
      {packReq && <InstallPackModal file={packReq.file} initialParent={packReq.parent} tree={tree} actions={actions} onClose={() => setPackReq(null)} />}
      {chatTopic !== undefined && <ImportChatModal topic={chatTopic} tree={tree} actions={actions} onClose={() => setChatTopic(undefined)} />}
      {sortTopic !== undefined && <SortNotesModal topic={sortTopic} tree={tree} actions={actions} onClose={() => setSortTopic(undefined)} />}
      {searchOpen && <SearchModal onClose={() => setSearchOpen(false)} actions={actions} />}
      {generateReq && (
        <GenerateCardsModal
          req={generateReq}
          status={aiStatus}
          actions={actions}
          onClose={() => setGenerateReq(null)}
          onSetup={openAiSettings}
          onSpent={refreshAi}
        />
      )}
      {questionsReq && (
        <GenerateQuestionsModal
          req={questionsReq}
          status={aiStatus}
          actions={actions}
          onClose={() => setQuestionsReq(null)}
          onSetup={openAiSettings}
          onSpent={refreshAi}
        />
      )}
      {learnTopic !== null && (
        <StartLessonModal
          topic={learnTopic}
          initialGoal={learnOpts.goal}
          focus={learnOpts.focus}
          status={aiStatus}
          onSetup={openAiSettings}
          onClose={() => setLearnTopic(null)}
          onStarted={(note) => {
            setLearnTopic(null);
            refreshAi();
            open(note, { kind: "lesson" });
          }}
        />
      )}
      {practiceReq && (
        <StartReviewModal
          actions={actions}
          topic={practiceReq.topic}
          initialAbout={practiceReq.about}
          focus={practiceReq.focus}
          status={aiStatus}
          onSetup={openAiSettings}
          onClose={() => setPracticeReq(null)}
          onStarted={(note) => {
            setPracticeReq(null);
            refreshAi();
            open(note, { kind: "lesson" });
          }}
        />
      )}
      {explainReq && (
        <ExplainModal
          req={explainReq}
          status={aiStatus}
          actions={actions}
          onClose={() => setExplainReq(null)}
          onSetup={openAiSettings}
          onSpent={refreshAi}
        />
      )}
      {uploadReq && <UploadExamModal tree={tree} initialTopic={uploadReq.topic} initialGraded={uploadReq.graded} actions={actions} onClose={() => setUploadReq(null)} />}
      {readReq && (
        <ReadExamModal
          path={readReq}
          tree={tree}
          status={aiStatus}
          actions={actions}
          onClose={() => setReadReq(null)}
          onSetup={openAiSettings}
          onSpent={refreshAi}
        />
      )}
      {questionDraft && <QuestionEditor draft={questionDraft} onClose={() => setQuestionDraft(null)} onSaved={() => refresh()} />}
      {cardDraft && (
        <CardEditor
          draft={cardDraft}
          onClose={() => setCardDraft(null)}
          onSaved={() => {
            refresh();
          }}
        />
      )}
    </div>
  );
}

function EmptyState({ onSearch, onNewSubject, hasContent }: { onSearch: () => void; onNewSubject: () => void; hasContent: boolean }) {
  return (
    <div className="empty-state">
      {hasContent ? (
        <>
          <p>{tr("Pick a subject or topic in the sidebar.")}</p>
          <ul className="shortcut-list">
            <li>
              <button className="link" onClick={onSearch}>{tr("Search your library")}</button> <kbd>{tr("Ctrl")}</kbd>+<kbd>{tr("K")}</kbd>
            </li>
            <li>
              <button className="link" onClick={onNewSubject}>{tr("Add a subject")}</button>
            </li>
          </ul>
        </>
      ) : (
        <>
          <h2>{tr("Your library is empty")}</h2>
          <p className="muted">{tr("Start with a subject, such as Biology or Calculus. Topics go inside subjects.")}</p>
          <button className="primary big" onClick={onNewSubject}>
            {tr("Add your first subject")}</button>
        </>
      )}
    </div>
  );
}

function OtherFile({ path, actions }: { path: string; actions: WorkspaceActions }) {
  const d = useDialogs();
  if (OFFICE_TYPES.includes(extOf(path))) {
    return (
      <div className="empty-state">
        <h2>{baseName(path)}</h2>
        <p className="muted">
          {tr("StudyAid can turn this into a note with its text, pictures")}{extOf(path) === "pptx" ? tr(" and speaker notes, slide by slide") : ""}{tr(", and, if LibreOffice is installed, an exact PDF copy. The original stays here.")}</p>
        <div className="dialog-buttons centered">
          <button className="primary" onClick={() => void actions.convertOffice(path)}>
            {tr("Make a note from it")}</button>
          <button onClick={() => api.openInSystem(path).catch((e) => d.toast(String(e.message ?? e), true))}>{tr("Open in its usual app")}</button>
        </div>
      </div>
    );
  }
  return (
    <div className="empty-state">
      <h2>{baseName(path)}</h2>
      <p className="muted">{tr("StudyAid can't show this kind of file yet.")}</p>
      <button
        onClick={() => api.openInSystem(path).catch((e) => d.toast(String(e.message ?? e), true))}
      >
        {tr("Open in its usual app")}</button>
    </div>
  );
}
