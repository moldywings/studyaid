import { useEffect, useState } from "react";
import { api, tutor } from "../lib/api";
import { stripExt } from "../lib/paths";
import type { DeckSummary, ExamSet, LessonInfo, TreeNode } from "../lib/types";
import { useDialogs } from "./Dialogs";
import NoteView from "./NoteView";
import CardList from "./CardList";
import { QuestionList } from "./Questions";
import { dueIn } from "./Review";
import type { WorkspaceActions } from "./Workspace";
import { TopicLinksBar } from "./PrereqView";
import { LinkPagesModal } from "./LinkPages";

import { byKind, KIND_ICON, kindLabel, wantsFolders } from "../lib/kinds";
import { tr } from "../i18n";
function hasPdf(nodes: TreeNode[]): boolean {
  return nodes.some((n) => n.kind === "pdf" || hasPdf(n.children));
}

function findNode(nodes: TreeNode[], path: string): TreeNode | null {
  for (const n of nodes) {
    if (n.path === path) return n;
    const hit = findNode(n.children, path);
    if (hit) return hit;
  }
  return null;
}

const FILE_ICONS: Record<string, string> = { note: "📝", pdf: "📕", image: "🖼", other: "📄" };

export default function TopicView({ topic, tree, actions }: { topic: string; tree: TreeNode[]; actions: WorkspaceActions }) {
  const d = useDialogs();
  const [summary, setSummary] = useState<DeckSummary | null>(null);
  const [section, setSection] = useState<"overview" | "cards" | "questions">("overview");
  const [questionCount, setQuestionCount] = useState<number | null>(null);
  const [linking, setLinking] = useState(false);
  const [exams, setExams] = useState<ExamSet[]>([]);
  const [lessons, setLessons] = useState<LessonInfo[]>([]);
  const node = findNode(tree, topic);

  useEffect(() => {
    api.deckSummary(topic).then(setSummary).catch(() => setSummary(null));
    api
      .listQuestions(topic, true)
      .then((qs) => setQuestionCount(qs.length))
      .catch(() => setQuestionCount(null));
    api
      .listExams()
      .then((all) => setExams(all.filter((e) => e.topic === topic)))
      .catch(() => setExams([]));
    tutor
      .list(topic)
      .then(setLessons)
      .catch(() => setLessons([]));
  }, [topic, actions.version]);

  if (!node) {
    return <div className="empty-state muted">{tr("This topic no longer exists.")}</div>;
  }

  const subtopics = node.children.filter((c) => c.kind === "topic");
  const files = node.children.filter((c) => c.kind !== "topic");
  const anyPdf = hasPdf(tree);
  const crumbs = topic.split("/");
  const due = dueIn(actions.reviews, topic);
  const toStudy = summary ? summary.due + Math.min(summary.new, 9999) : 0;

  return (
    <div className="topic-view">
      <header className="topic-header">
        <div className="breadcrumb">
          {crumbs.slice(0, -1).map((p, i) => (
            <span key={i}>
              <button className="link" data-nav onClick={() => actions.open(crumbs.slice(0, i + 1).join("/"), { kind: "topic" })}>
                {p}
              </button>
              <span className="crumb-sep">/</span>
            </span>
          ))}
        </div>
        <h1>{node.name}</h1>
        <TopicLinksBar topic={topic} tree={tree} actions={actions} />
        <div className="topic-action-groups">
          <section className="action-group" aria-label={tr("Add material")}>
            <h3 className="action-group-title">{tr("Add material")}</h3>
            <div className="topic-actions">
              <button onClick={() => actions.newNote(topic)}>{tr("New note")}</button>
              <button onClick={() => actions.newTopic(topic)}>{tr("New subtopic")}</button>
              <button onClick={() => actions.importInto(topic)} title={tr("Import PDFs, photos, slides or Word files into this topic")}>
                {tr("Import")}</button>
              <button onClick={() => actions.sortUploads(topic)} title={tr("Upload many notes at once and have your AI sort them into this topic's subtopics, making new ones where needed")}>
                {tr("✦ Upload and sort")}</button>
              <button onClick={() => actions.addLink(topic)} title={tr("Save a web page, PDF link or YouTube video into this topic")}>
                {tr("Add link")}</button>
              <button onClick={() => actions.importChat(topic)} title={tr("Import a study chat with ChatGPT or another AI, to find your weak points")}>
                {tr("Import chat")}</button>
              <button onClick={() => void actions.sharePack(topic)} title={tr("Save this topic and everything in it as one file you can send to someone. Graded work and imported chats stay with you.")}>
                {tr("Share")}</button>
            </div>
          </section>
          <section className="action-group" aria-label={tr("Tutor")}>
            <h3 className="action-group-title">{tr("Tutor")}</h3>
            <div className="topic-actions">
              <button
                className="learn-button"
                onClick={() => actions.learn(topic)}
                title={tr("Learn with the tutor: it finds out what you know, then teaches the shortest route to your goal")}
              >
                {tr("✦ Learn")}</button>
              <button
                className={due.ideas ? "due-button" : ""}
                onClick={() => actions.practiceWithTutor(topic)}
                title={tr("Go over what the tutor taught you just as you're about to forget it, or practice anything in this topic")}
              >
                {due.ideas ? tr("⚠ Review ({n} due)", { n: due.ideas }) : tr("✦ Review")}
              </button>
              <button data-nav onClick={() => actions.ideasView(topic)} title={tr("The ideas taught in this topic and how they connect")}>
                {tr("💡 Ideas")}</button>
            </div>
          </section>
          <section className="action-group" aria-label={tr("Flashcards")}>
            <h3 className="action-group-title">{tr("Flashcards")}</h3>
            <div className="topic-actions">
              {toStudy > 0 || !summary?.total ? (
                <button className={summary?.due ? "due-button" : "primary"} disabled={!toStudy} data-nav onClick={() => actions.study(topic)} title={tr("Review the flashcards that are due. Once you're done you can practice all of them.")}>
                  {summary?.due ? "⚠ " : ""}{toStudy > 0 ? tr("Study ({due} due, {new} new)", { due: summary!.due, new: summary!.new }) : tr("Study")}
                </button>
              ) : (
                <button className="primary" data-nav onClick={() => actions.practice(topic)} title={tr("Nothing is due, so go through every card in this topic. Your study schedule isn't changed.")}>
                  {tr("Practice all ({total})", { total: summary.total })}
                </button>
              )}
              <button onClick={() => actions.editCard({ topic })}>{tr("Add card")}</button>
            </div>
          </section>
          <section className="action-group" aria-label={tr("Self-test")}>
            <h3 className="action-group-title">{tr("Self-test")}</h3>
            <div className="topic-actions">
              <button
                disabled={!questionCount}
                data-nav onClick={() => actions.quiz(topic)}
                title={questionCount ? tr("Answer this topic's practice questions, checked as you go") : tr("Add some questions first")}
              >
                {tr("Quiz")}</button>
              <button data-nav onClick={() => actions.exam([topic])} title={tr("An exam from this topic's questions and past papers, graded when you finish")}>
                {tr("Exam")}</button>
            </div>
          </section>
        </div>
        <div className="segmented" role="tablist">
          <button role="tab" aria-selected={section === "overview"} className={section === "overview" ? "is-active" : ""} onClick={() => setSection("overview")}>
            {tr("Overview")}</button>
          <button role="tab" aria-selected={section === "cards"} className={section === "cards" ? "is-active" : ""} onClick={() => setSection("cards")}>
            {tr("Flashcards")}{summary ? ` (${summary.total})` : ""}
          </button>
          <button
            role="tab"
            aria-selected={section === "questions"}
            className={section === "questions" ? "is-active" : ""}
            onClick={() => setSection("questions")}
          >
            {tr("Questions")}{questionCount !== null ? ` (${questionCount})` : ""}
          </button>
        </div>
      </header>

      {section === "overview" ? (
        <div className="topic-body">
          {node.note ? (
            <NoteView key={node.note} path={node.note} actions={actions} embedded />
          ) : (
            <button
              className="link"
              onClick={async () => {
                try {
                  const p = await api.createNote(topic, node.name);
                  actions.refresh();
                  actions.open(p, { kind: "note" });
                } catch (e) {
                  d.toast(String(e instanceof Error ? e.message : e), true);
                }
              }}
            >
              {tr("Write an overview note for this topic")}</button>
          )}

          {(subtopics.length > 0 || files.length > 0 || exams.length > 0 || lessons.length > 0) && (
            <div className="topic-contents">
              {subtopics.length > 0 && (
                <section>
                  <h3>{tr("Topics")}</h3>
                  <div className="tile-grid">
                    {subtopics.map((s) => (
                      <button key={s.path} className="tile" data-nav onClick={() => actions.open(s.path, { kind: "topic" })}>
                        <span className="tile-title">{s.name}</span>
                        <span className="muted small">
                          {s.children.filter((c) => c.kind === "topic").length > 0 &&
                            tr("{length} topics · ", { length: s.children.filter((c) => c.kind === "topic").length })}
                          {tr("{length} items", { length: s.children.filter((c) => c.kind !== "topic").length })}{s.cardCount > 0 && tr(" · {cardCount} cards", { cardCount: s.cardCount })}
                        </span>
                      </button>
                    ))}
                  </div>
                </section>
              )}
              {lessons.length > 0 && (
                <section>
                  <div className="section-head">
                    <h3>{tr("Lessons")}</h3>
                    <button className="small" data-nav onClick={() => actions.open(`${topic}/Lessons/Learner profile.md`, { kind: "note" })} title={tr("What the tutor has learned about how you think in this topic")}>
                      {tr("Learner profile")}</button>
                  </div>
                  <div className="tile-grid">
                    {lessons.map((l) => (
                      <div key={l.id} className="tile lesson-tile">
                        <button className="tile-main" data-nav onClick={() => actions.open(l.note, { kind: "lesson" })}>
                          <span className="tile-title">{l.goal}</span>
                          <span className="muted small">
                            {l.phase === "done" ? tr("Finished") : l.phase === "teach" ? tr("Teaching") : tr("Getting started")}
                            {l.steps > 0 ? tr(" · {stepsDone} of {steps} steps", { stepsDone: l.stepsDone, steps: l.steps }) : ""} · {new Date(l.created).toLocaleDateString()}
                          </span>
                        </button>
                        <button
                          className="icon-button tile-delete"
                          aria-label={tr("Delete the lesson {goal}", { goal: l.goal })}
                          title={tr("Delete this lesson")}
                          onClick={async () => {
                            if (!(await d.confirm(tr("Delete this lesson?"), tr("Its note goes to the trash. Your learner profile stays."), { confirm: tr("Delete"), danger: true }))) return;
                            try {
                              await tutor.remove(l.note);
                              setLessons((all) => all.filter((x) => x.id !== l.id));
                            } catch (e) {
                              d.toast(String(e instanceof Error ? e.message : e), true);
                            }
                          }}
                        >
                          ×
                        </button>
                      </div>
                    ))}
                    <button className="tile tile-add" onClick={() => actions.learn(topic)}>
                      <span className="tile-title">{tr("✦ New lesson")}</span>
                    </button>
                  </div>
                </section>
              )}
              {exams.length > 0 && (
                <section>
                  <h3>{tr("Exams")}</h3>
                  <div className="tile-grid">
                    {exams.map((e) => (
                      <button key={e.path} className="tile" data-nav onClick={() => actions.open(e.path, { kind: "examset" })}>
                        <span className="tile-title">📝 {e.name}</span>
                        <span className="muted small">
                          {e.group === "past" ? tr("Past exam") : tr("Your exam")} {" "}{tr("· {questions} questions", { questions: e.questions })}{e.runs[0] ? tr(" · last {v0}%", { v0: Math.round((e.runs[0].score / Math.max(1, e.runs[0].total)) * 100) }) : ""}
                        </span>
                      </button>
                    ))}
                    <button className="tile tile-add" onClick={() => actions.uploadExam(topic)}>
                      <span className="tile-title">{tr("⇪ Upload an exam")}</span>
                    </button>
                  </div>
                </section>
              )}
              {(files.length > 0 || anyPdf) && (
                <section>
                  <div className="section-head">
                    <h3>{tr("Material")}</h3>
                    {files.some((f) => f.kind === "image") && (
                      <button className="small" onClick={() => actions.photosToPdf(topic)}>
                        {tr("Photos to a searchable PDF")}</button>
                    )}
                    {anyPdf && (
                      <button
                        className="small link-pages-button"
                        onClick={() => setLinking(true)}
                        title={tr("Say which pages of a textbook this topic is on. The tutor reads them first.")}
                      >
                        {tr("📖 Link textbook pages")}</button>
                    )}
                  </div>
                  {files.length === 0 && <p className="muted small">{tr("No notes or PDFs in this topic yet.")}</p>}
                  {(() => {
                    const pdfs = files.filter((f) => f.kind === "pdf");
                    const row = (f: TreeNode) => (
                      <li key={f.path}>
                        <button className="file-row" data-nav onClick={() => actions.open(f.path)}>
                          <span>{FILE_ICONS[f.kind]}</span>
                          <span>{f.kind === "note" ? stripExt(f.name) : f.name}</span>
                        </button>
                      </li>
                    );
                    if (!wantsFolders(pdfs)) return <ul className="file-list">{files.map(row)}</ul>;
                    // PDFs in folders by kind: textbooks, slides, worksheets, exams, graded work.
                    return (
                      <>
                        <ul className="file-list">{files.filter((f) => f.kind !== "pdf").map(row)}</ul>
                        {byKind(pdfs, (f) => f.group).map((g) => (
                          <div key={g.kind} className="file-kind-group">
                            <h4 className="muted small">
                              {KIND_ICON[g.kind]} {kindLabel(g.kind)}
                            </h4>
                            <ul className="file-list">{g.items.map(row)}</ul>
                          </div>
                        ))}
                      </>
                    );
                  })()}
                </section>
              )}
            </div>
          )}
        </div>
      ) : section === "cards" ? (
        <CardList topic={topic} actions={actions} />
      ) : (
        <QuestionList topic={topic} actions={actions} />
      )}
      {linking && <LinkPagesModal topic={topic} actions={actions} onClose={() => setLinking(false)} />}
    </div>
  );
}

