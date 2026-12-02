import { useCallback, useEffect, useRef, useState } from "react";
import { ai, api, dialogs, inTauri } from "../lib/api";
import { baseName, extOf, isInside, movePath, parentOf, stripExt } from "../lib/paths";
import type { AiStatus, Settings, TreeNode, VaultInfo } from "../lib/types";
import { ExplainModal, GenerateCardsModal, GenerateQuestionsModal, type ExplainRequest, type GenerateRequest } from "./Ai";
import { QuestionEditor, QuizView, type QuestionDraft } from "./Questions";
import { ExamView, WeakAreasView } from "./Exam";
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
import { InstallPackModal, sharePack } from "./SharePack";
import GraphView from "./GraphView";
import PrereqView from "./PrereqView";
import { openExternal } from "../lib/external";
import { setSeek, watchUrl } from "../lib/youtube";
import { indexPdfs } from "../lib/searchable";
import { importOffice, OFFICE_TYPES } from "../lib/office";
import CardEditor, { type CardDraft } from "./CardEditor";
import { ContextMenu, type MenuEntry } from "./ContextMenu";
import LessonView, { StartLessonModal } from "./LessonView";
import { StartPracticeModal } from "./Practice";
import { useRenderPages } from "./LessonVisuals";
import IdeasView from "./IdeasView";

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
  | "weak"
  | "stats"
  | "graph"
  | "prereqs"
  | "lesson"
  | "ideas"
  | "settings";

/** Tabs that stay open when you click something else, instead of being replaced. */
const STICKY: TabKind[] = ["study", "practice", "quiz", "exam", "settings", "graph", "prereqs", "lesson", "ideas"];

export interface Tab {
  id: number;
  kind: TabKind;
  path: string;
  /** For PDFs opened from a `#page=N` link. */
  page?: number;
  /** Topics an exam starts with. */
  topics?: string[];
  /** For an exam: review the prerequisites of this topic. */
  review?: string;
  /** An uploaded exam to take. */
  set?: string;
  /** Questions to take again. */
  questions?: string[];
  /** A PDF that was just imported (the reader offers to annotate it). */
  fresh?: boolean;
}

export interface OpenOptions {
  newTab?: boolean;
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
  openLink(target: string, from: string, newTab?: boolean): Promise<void>;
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
  /** A practice session with the tutor (asks what to practise). */
  practiceWithTutor(topic: string, opts?: { about?: string; focus?: string[] }): void;
  /** A topic's prerequisites laid out from foundations to advanced. */
  prereqView(topic: string): void;
  /** An exam on a topic's prerequisites. */
  reviewPrereqs(topic: string): void;
  generateQuestions(req: GenerateRequest): void;
  /** Call after an AI request so the spending bar updates. */
  aiSpent(): void;
  /** Whether AI features work right now, and why not. */
  ai: { ready: boolean; problem: string | null };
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

function tabTitle(tab: Tab): string {
  switch (tab.kind) {
    case "study":
      return `Study: ${baseName(tab.path) || "All"}`;
    case "practice":
      return `Practice: ${baseName(tab.path) || "All"}`;
    case "quiz":
      return `Quiz: ${baseName(tab.path)}`;
    case "exam":
      return tab.set ? `Exam: ${baseName(tab.set)}` : "Exam";
    case "exams":
      return "Exams";
    case "examset":
      return `📝 ${baseName(tab.path)}`;
    case "weak":
      return "Weak areas";
    case "stats":
      return "Stats";
    case "graph":
      return tab.path ? `Graph: ${baseName(tab.path)}` : "Graph";
    case "prereqs":
      return `Before ${baseName(tab.path)}`;
    case "ideas":
      return `💡 ${baseName(tab.path)}`;
    case "settings":
      return "Settings";
    case "lesson":
      {
        const name = stripExt(baseName(tab.path)).replace(/^\d{4}-\d{2}-\d{2} /, "");
        return name.startsWith("Practice ") ? `🎯 ${name.slice(9)}` : `🎓 ${name}`;
      }
    case "note":
      return stripExt(baseName(tab.path));
    default:
      return baseName(tab.path);
  }
}

const SIDEBAR_WIDTH = 260;
const ASSISTANT_WIDTH = 360;

/** A thin bar on a panel's edge: drag it to resize the panel, double-click for the normal width. */
function ResizeHandle({
  side,
  width,
  min,
  max,
  normal,
  onChange,
  label,
}: {
  side: "left" | "right";
  width: number;
  min: number;
  max: number;
  normal: number;
  onChange: (w: number) => void;
  label: string;
}) {
  const start = useRef<{ x: number; w: number } | null>(null);
  const clampW = (w: number) => Math.round(Math.min(Math.min(max, window.innerWidth * 0.6), Math.max(min, w)));
  return (
    <div
      className={`resize-handle is-${side}`}
      style={side === "left" ? { left: width - 3 } : { right: width - 3 }}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      tabIndex={0}
      title={`${label} (double-click for the normal width)`}
      onPointerDown={(e) => {
        e.preventDefault();
        (e.target as Element).setPointerCapture(e.pointerId);
        start.current = { x: e.clientX, w: width };
        document.body.classList.add("is-resizing");
      }}
      onPointerMove={(e) => {
        if (!start.current) return;
        const dx = e.clientX - start.current.x;
        onChange(clampW(start.current.w + (side === "left" ? dx : -dx)));
      }}
      onPointerUp={() => {
        start.current = null;
        document.body.classList.remove("is-resizing");
      }}
      onDoubleClick={() => onChange(normal)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 40 : 10;
        if (e.key === "ArrowLeft") onChange(clampW(width + (side === "left" ? -step : step)));
        else if (e.key === "ArrowRight") onChange(clampW(width + (side === "left" ? step : -step)));
      }}
    />
  );
}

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
  const [packReq, setPackReq] = useState<{ file: string; parent?: string } | null>(null);
  const nextId = useRef(1);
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
      const practice = ["study", "practice", "quiz", "exam"].includes(tab.kind);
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
    const kind = opts.kind ?? kindForPath(path, treeRef.current);
    const page = opts.page;
    const ts = tabsRef.current;
    // A new exam always gets its own tab, so one in progress isn't lost.
    const existing = kind === "exam" ? undefined : ts.find((t) => t.path === path && t.kind === kind);
    if (existing) {
      if (page && existing.page !== page) setTabs(ts.map((t) => (t.id === existing.id ? { ...t, page } : t)));
      setActive(existing.id);
      return;
    }
    const current = ts.find((t) => t.id === activeRef.current);
    // Like Obsidian, a click replaces the current tab, except a study
    // session or settings, which stay open.
    if (!opts.newTab && current && !STICKY.includes(current.kind)) {
      setTabs(ts.map((t) => (t.id === current.id ? { id: current.id, kind, path, page, topics: opts.topics, review: opts.review, set: opts.set, questions: opts.questions, fresh: opts.fresh } : t)));
      return;
    }
    const id = nextId.current++;
    setTabs([...ts, { id, kind, path, page, topics: opts.topics, review: opts.review, set: opts.set, questions: opts.questions, fresh: opts.fresh }]);
    setActive(id);
  }, []);

  const closeTab = (id: number) => {
    const ts = tabsRef.current;
    const idx = ts.findIndex((t) => t.id === id);
    const rest = ts.filter((t) => t.id !== id);
    setTabs(rest);
    if (activeRef.current === id) setActive(rest[Math.min(idx, rest.length - 1)]?.id ?? null);
  };

  /** Closes several tabs at once; `keep` stays open (and becomes active if
   *  the active tab closes). */
  const closeTabs = (which: (t: Tab, i: number) => boolean, keep?: number) => {
    const ts = tabsRef.current;
    const rest = ts.filter((t, i) => !which(t, i));
    setTabs(rest);
    if (!rest.some((t) => t.id === activeRef.current)) setActive(keep ?? rest[rest.length - 1]?.id ?? null);
  };

  const openTabMenu = (e: { preventDefault(): void; clientX: number; clientY: number }, id: number) => {
    e.preventDefault();
    const ts = tabsRef.current;
    const idx = ts.findIndex((t) => t.id === id);
    const items: MenuEntry[] = [
      { label: "Close", hint: "Ctrl+W", onClick: () => closeTab(id) },
      ...(ts.length > 1 ? [{ label: "Close others", onClick: () => closeTabs((t) => t.id !== id, id) }] : []),
      ...(idx < ts.length - 1 ? [{ label: "Close tabs to the right", onClick: () => closeTabs((_, i) => i > idx, id) }] : []),
      "separator",
      { label: "Close all tabs", hint: "Ctrl+Shift+W", onClick: () => closeTabs(() => true) },
    ];
    setTabMenu({ x: e.clientX, y: e.clientY, items });
  };

  const fail = (e: unknown) => d.toast(e instanceof Error ? e.message : String(e), true);

  const actions: WorkspaceActions = {
    version,
    refresh,
    open,
    async openLink(target, from, newTab) {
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
        const ok = await d.confirm(`Create "${name}"?`, `There's no note called "${name}" yet. Create it in ${folder}?`, {
          confirm: "Create note",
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
      open(topic, { kind: "study", newTab: true });
    },
    practice(topic) {
      open(topic, { kind: "practice", newTab: true });
    },
    editCard: setCardDraft,
    editQuestion: setQuestionDraft,
    quiz(topic) {
      refreshAi();
      open(topic, { kind: "quiz", newTab: true });
    },
    exam(topics) {
      refreshAi();
      open(`exam:${nextId.current}`, { kind: "exam", newTab: true, topics: topics ?? [] });
    },
    exams() {
      refreshAi();
      open("exams", { kind: "exams" });
    },
    takeExam(set) {
      refreshAi();
      open(`exam:${nextId.current}`, { kind: "exam", newTab: true, set });
    },
    retakeExam(questions) {
      refreshAi();
      open(`exam:${nextId.current}`, { kind: "exam", newTab: true, questions });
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
      open("", { kind: "weak", newTab: true });
    },
    tour(addSample) {
      void (async () => {
        let sample: string | null = null;
        if (addSample) {
          try {
            sample = await api.addSampleSubject();
            refresh();
          } catch (e) {
            d.toast(`Couldn't add the sample subject: ${e instanceof Error ? e.message : e}`, true);
          }
        } else {
          sample = treeRef.current.find((n) => n.kind === "topic" && /^Sample Physics( \d+)?$/.test(n.name))?.path ?? null;
        }
        setTourFor({ sample });
      })();
    },
    stats() {
      const existing = tabsRef.current.find((t) => t.kind === "stats");
      if (existing) setActive(existing.id);
      else open("", { kind: "stats", newTab: true });
    },
    graph(topic) {
      refreshAi();
      const existing = tabsRef.current.find((t) => t.kind === "graph");
      if (existing) {
        setTabs(tabsRef.current.map((t) => (t.id === existing.id ? { ...t, path: topic ?? "" } : t)));
        setActive(existing.id);
      } else open(topic ?? "", { kind: "graph", newTab: true });
    },
    prereqView(topic) {
      open(topic, { kind: "prereqs", newTab: true });
    },
    reviewPrereqs(topic) {
      refreshAi();
      open(`exam:${nextId.current}`, { kind: "exam", newTab: true, review: topic });
    },
    generateQuestions(req) {
      refreshAi();
      setQuestionsReq(req);
    },
    aiSpent: refreshAi,
    ai: { ready: !!aiStatus?.ready, problem: aiStatus?.problem ?? null },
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
      open(topic, { kind: "ideas", newTab: true });
    },
    practiceWithTutor(topic, opts) {
      refreshAi();
      setPracticeReq({ topic, ...(opts ?? {}) });
    },
    async importInto(topic) {
      if (!inTauri) {
        d.toast("Importing files needs the desktop app.");
        return;
      }
      const files = await dialogs.pickFiles("Import into this topic", IMPORT_EXTENSIONS);
      if (!files.length) return;
      try {
        const added = await api.importFiles(topic, files);
        refresh();
        d.toast(added.length === 1 ? `Imported ${baseName(added[0])}` : `Imported ${added.length} files`);
        const office = added.filter((p) => OFFICE_TYPES.includes(extOf(p)));
        for (const p of office) await actionsRef.current.convertOffice(p);
        const pdfs = added.filter((p) => extOf(p) === "pdf");
        if (pdfs.length) open(pdfs[0], { newTab: true, fresh: true });
        else if (added.length === 1 && !office.length) open(added[0], { newTab: true });
      } catch (e) {
        fail(e);
      }
    },
    async newNote(topic) {
      const name = await d.prompt("New note", { label: "Note name", confirm: "Create" });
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
      const name = await d.prompt(parent ? "New topic" : "New subject", {
        label: parent ? `Inside ${baseName(parent)}` : "For example Biology or Calculus",
        confirm: "Create",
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
      const name = await d.prompt("Rename", { initial: current, confirm: "Rename" });
      if (!name || name === current) return;
      try {
        const to = await api.rename(path, name);
        setTabs((ts) => ts.map((t) => ({ ...t, path: movePath(t.path, path, to) ?? t.path })));
        refresh();
      } catch (e) {
        fail(e);
      }
    },
    async move(path, newParent, before) {
      try {
        const to = await api.move(path, newParent, before);
        const moved = (p: string) => movePath(p, path, to) ?? p;
        if (to !== path) setTabs((ts) => ts.map((t) => ({ ...t, path: moved(t.path), topics: t.topics?.map(moved) })));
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
        setTabs((ts) => ts.map((t) => ({ ...t, path: follow(t.path), topics: t.topics?.map(follow) })));
      }
      if (trashed.length) {
        const rest = tabsRef.current.filter((t) => t.kind === "settings" || !trashed.some((p) => isInside(t.path, p)));
        setTabs(rest);
        if (!rest.some((t) => t.id === activeRef.current)) setActive(rest[rest.length - 1]?.id ?? null);
      }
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
    async sharePack(topic) {
      try {
        const msg = await sharePack(topic);
        if (msg) d.toast(msg);
      } catch (e) {
        d.toast(`Couldn't share ${baseName(topic)}: ${e instanceof Error ? e.message : e}`, true);
      }
    },
    async addSharedTopic(file, parent) {
      const f = file ?? (await dialogs.pickPack());
      if (f) setPackReq({ file: f, parent });
    },
    async openVideo(id, seconds) {
      const hits = await api.search(`v=${id}`).catch(() => []);
      for (const h of hits.filter((h) => h.kind === "note")) {
        const text = await api.readText(h.path).catch(() => "");
        if (new RegExp(`^video:.*v=${id}`, "m").test(text)) {
          setSeek(id, seconds);
          open(h.path, { newTab: true });
          return;
        }
      }
      void openExternal(watchUrl(id, seconds));
    },
    makeSearchable(path, onDone) {
      setScanReq({ kind: "pdf", path, onDone });
    },
    async convertOffice(path) {
      d.toast(`Reading ${baseName(path)}…`);
      try {
        const r = await importOffice(path);
        refresh();
        const what = extOf(path) === "pptx" ? `${r.pages} slide${r.pages === 1 ? "" : "s"}` : "the document";
        const notes: string[] = [];
        if (r.skipped) notes.push(`${r.skipped} picture${r.skipped === 1 ? " is" : "s are"} in a format notes can't show`);
        if (r.pdfProblem) notes.push(`no PDF copy: ${r.pdfProblem}`);
        else if (!r.pdf) notes.push("install LibreOffice to also get an exact PDF copy");
        d.toast(`Made a note from ${what}${notes.length ? ` (${notes.join("; ")})` : r.pdf ? " and a PDF copy" : ""}.`);
        open(r.pdf ?? r.note, { newTab: true });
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
        `Move "${stripExt(baseName(path))}" to the trash?`,
        "It goes to the trash folder inside your vault (.studyaid/trash), so you can get it back.",
        { confirm: "Move to trash", danger: true },
      );
      if (!ok) return;
      try {
        await api.trash(path);
        const rest = tabsRef.current.filter((t) => !isInside(t.path, path) || t.kind === "settings");
        setTabs(rest);
        if (!rest.some((t) => t.id === activeRef.current)) setActive(rest[rest.length - 1]?.id ?? null);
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

  // Keyboard shortcuts.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const k = e.key.toLowerCase();
      if (k === "k" || (k === "f" && e.shiftKey) || (k === "o" && !e.shiftKey)) {
        e.preventDefault();
        setSearchOpen(true);
      } else if (k === ",") {
        e.preventDefault();
        actionsRef.current.open("", { kind: "settings", newTab: true });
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
                d.toast(`Imported ${added.length} file${added.length === 1 ? "" : "s"} into ${baseName(topic)}`);
                for (const p of added.filter((f) => OFFICE_TYPES.includes(extOf(f)))) await actionsRef.current.convertOffice(p);
                const pdf = added.find((f) => extOf(f) === "pdf");
                if (pdf) open(pdf, { newTab: true, fresh: true });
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
    open("", { kind: "settings", newTab: true });
    requestAnimationFrame(() => document.getElementById("settings-ai")?.scrollIntoView());
  };

  const activeTab = tabs.find((t) => t.id === active) ?? null;
  const activePath = activeTab?.path ?? null;

  const body = activeTab;

  return (
    <div
      className={`workspace${sidebarOpen ? "" : " sidebar-hidden"}${assistantOpen ? " assistant-open" : ""}`}
      style={{ "--sidebar-width": `${sidebarWidth}px`, "--assistant-width": `${assistantWidth}px` } as React.CSSProperties}
    >
      {sidebarOpen && (
        <ResizeHandle side="left" width={sidebarWidth} min={180} max={640} normal={SIDEBAR_WIDTH} onChange={setSidebarWidth} label="Drag to resize the sidebar" />
      )}
      {assistantOpen && (
        <ResizeHandle side="right" width={assistantWidth} min={280} max={960} normal={ASSISTANT_WIDTH} onChange={setAssistantWidth} label="Drag to resize the assistant" />
      )}
      {sidebarOpen && (
        <Sidebar
          vault={vault}
          tree={tree}
          activePath={activePath}
          actions={actions}
          onSearch={() => setSearchOpen(true)}
          onSettings={() => open("", { kind: "settings", newTab: true })}
          onCloseVault={onCloseVault}
          canSwitchVault
          aiStatus={aiStatus}
        />
      )}
      <main className="main">
        <div className="tabbar" role="tablist">
          <button
            className="icon-button sidebar-toggle"
            title="Toggle sidebar (Ctrl+\)"
            onClick={() => setSidebarOpen((v) => !v)}
          >
            ☰
          </button>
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
                aria-label="Close tab"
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
            title="Assistant (Ctrl+J)"
            onClick={() => actions.toggleAssistant()}
          >
            ✦ Assistant
          </button>
        </div>
        <div className="view">
          {!body && <EmptyState onSearch={() => setSearchOpen(true)} onNewSubject={() => actions.newTopic("")} hasContent={tree.length > 0} />}
          {body?.kind === "note" && <NoteView key={`${body.id}:${body.path}`} path={body.path} actions={actions} />}
          {body?.kind === "topic" && <TopicView key={`${body.id}:${body.path}`} topic={body.path} tree={tree} actions={actions} />}
          {body?.kind === "pdf" && <PdfView key={`${body.id}:${body.path}:${body.page ?? ""}`} path={body.path} actions={actions} initialPage={body.page} fresh={body.fresh} />}
          {body?.kind === "image" && <ImageView key={`${body.id}:${body.path}`} path={body.path} />}
          {body?.kind === "file" && <OtherFile path={body.path} actions={actions} />}
          {(body?.kind === "study" || body?.kind === "practice") && (
            <StudyView
              key={`${body.id}:${body.kind}:${body.path}`}
              topic={body.path}
              mode={body.kind}
              newLimit={settings.newCardsPerSession}
              actions={actions}
            />
          )}
          {body?.kind === "quiz" && <QuizView key={`${body.id}:${body.path}`} topic={body.path} actions={actions} />}
          {body?.kind === "exam" && (
            <ExamView
              key={body.id}
              tree={tree}
              initialTopics={body.topics ?? []}
              review={body.review}
              defaultCount={settings.examQuestions ?? 20}
              set={body.set}
              questions={body.questions}
              actions={actions}
            />
          )}
          {body?.kind === "exams" && <ExamsHome key={body.id} tree={tree} actions={actions} />}
          {body?.kind === "examset" && <ExamSetView key={`${body.id}:${body.path}`} path={body.path} tree={tree} actions={actions} />}
          {body?.kind === "weak" && <WeakAreasView key={body.id} actions={actions} />}
          {body?.kind === "stats" && <StatsView key={body.id} actions={actions} />}
          {body?.kind === "graph" && <GraphView key={body.id} focus={body.path} actions={actions} />}
          {body?.kind === "lesson" && (
            <LessonView key={`${body.id}:${body.path}`} note={body.path} actions={actions} status={aiStatus} onSetup={openAiSettings} onSpent={refreshAi} />
          )}
          {body?.kind === "prereqs" && <PrereqView key={`${body.id}:${body.path}`} topic={body.path} tree={tree} actions={actions} />}
          {body?.kind === "ideas" && <IdeasView key={`${body.id}:${body.path}`} topic={body.path} actions={actions} />}
          {body?.kind === "settings" && (
            <SettingsView
              settings={settings}
              onChange={onSettings}
              vault={vault}
              onAiChange={refreshAi}
              onTour={(addSample) => actions.tour(addSample)}
              onRestored={() => {
                // Open notes may show text from before the restore.
                setTabs((all) => all.filter((t) => t.kind === "settings"));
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
            open(note, { kind: "lesson", newTab: true });
          }}
        />
      )}
      {practiceReq && (
        <StartPracticeModal
          topic={practiceReq.topic}
          initialAbout={practiceReq.about}
          focus={practiceReq.focus}
          status={aiStatus}
          onSetup={openAiSettings}
          onClose={() => setPracticeReq(null)}
          onStarted={(note) => {
            setPracticeReq(null);
            refreshAi();
            open(note, { kind: "lesson", newTab: true });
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
          <p>Pick a subject or topic in the sidebar.</p>
          <ul className="shortcut-list">
            <li>
              <button className="link" onClick={onSearch}>Search your library</button> <kbd>Ctrl</kbd>+<kbd>K</kbd>
            </li>
            <li>
              <button className="link" onClick={onNewSubject}>Add a subject</button>
            </li>
          </ul>
        </>
      ) : (
        <>
          <h2>Your library is empty</h2>
          <p className="muted">Start with a subject, such as Biology or Calculus. Topics go inside subjects.</p>
          <button className="primary big" onClick={onNewSubject}>
            Add your first subject
          </button>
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
          StudyAid can turn this into a note with its text, pictures{extOf(path) === "pptx" ? " and speaker notes, slide by slide" : ""}, and,
          if LibreOffice is installed, an exact PDF copy. The original stays here.
        </p>
        <div className="dialog-buttons centered">
          <button className="primary" onClick={() => void actions.convertOffice(path)}>
            Make a note from it
          </button>
          <button onClick={() => api.openInSystem(path).catch((e) => d.toast(String(e.message ?? e), true))}>Open in its usual app</button>
        </div>
      </div>
    );
  }
  return (
    <div className="empty-state">
      <h2>{baseName(path)}</h2>
      <p className="muted">StudyAid can't show this kind of file yet.</p>
      <button
        onClick={() => api.openInSystem(path).catch((e) => d.toast(String(e.message ?? e), true))}
      >
        Open in its usual app
      </button>
    </div>
  );
}
