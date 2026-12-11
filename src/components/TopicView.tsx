import { useEffect, useState } from "react";
import { api, tutor } from "../lib/api";
import { stripExt } from "../lib/paths";
import type { DeckSummary, ExamSet, LessonInfo, TreeNode } from "../lib/types";
import { useDialogs } from "./Dialogs";
import NoteView from "./NoteView";
import CardList from "./CardList";
import { QuestionList } from "./Questions";
import type { WorkspaceActions } from "./Workspace";
import { TopicLinksBar } from "./PrereqView";
import { LinkPagesModal } from "./LinkPages";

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
    return <div className="empty-state muted">This topic no longer exists.</div>;
  }

  const subtopics = node.children.filter((c) => c.kind === "topic");
  const files = node.children.filter((c) => c.kind !== "topic");
  const anyPdf = hasPdf(tree);
  const crumbs = topic.split("/");
  const toStudy = summary ? summary.due + Math.min(summary.new, 9999) : 0;

  return (
    <div className="topic-view">
      <header className="topic-header">
        <div className="breadcrumb">
          {crumbs.slice(0, -1).map((p, i) => (
            <span key={i}>
              <button className="link" onClick={() => actions.open(crumbs.slice(0, i + 1).join("/"), { kind: "topic" })}>
                {p}
              </button>
              <span className="crumb-sep">/</span>
            </span>
          ))}
        </div>
        <h1>{node.name}</h1>
        <TopicLinksBar topic={topic} tree={tree} actions={actions} />
        <div className="topic-action-groups">
          <section className="action-group" aria-label="Flashcards">
            <h3 className="action-group-title">Flashcards</h3>
            <div className="topic-actions">
              {toStudy > 0 || !summary?.total ? (
                <button className="primary" disabled={!toStudy} onClick={() => actions.study(topic)} title="Review the flashcards that are due. Once you're done you can practise all of them.">
                  {toStudy > 0 ? `Study (${summary!.due} due, ${summary!.new} new)` : "Study"}
                </button>
              ) : (
                <button className="primary" onClick={() => actions.practice(topic)} title="Nothing is due, so go through every card in this topic. Your study schedule isn't changed.">
                  {`Practice all (${summary.total})`}
                </button>
              )}
              <button onClick={() => actions.editCard({ topic })}>Add card</button>
            </div>
          </section>
          <section className="action-group" aria-label="Questions">
            <h3 className="action-group-title">Questions</h3>
            <div className="topic-actions">
              <button
                disabled={!questionCount}
                onClick={() => actions.quiz(topic)}
                title={questionCount ? "Answer this topic's practice questions, checked as you go" : "Add some questions first"}
              >
                Quiz
              </button>
              <button onClick={() => actions.exam([topic])} title="An exam from this topic's questions and past papers, graded when you finish">
                Exam
              </button>
            </div>
          </section>
          <section className="action-group" aria-label="Tutor">
            <h3 className="action-group-title">Tutor</h3>
            <div className="topic-actions">
              <button
                className="learn-button"
                onClick={() => actions.learn(topic)}
                title="Learn with the tutor: it finds out what you know, then teaches the shortest route to your goal"
              >
                🎓 Learn
              </button>
              <button onClick={() => actions.practiceWithTutor(topic)} title="Practise problems with the tutor, weakest ideas first">
                🎯 Practise
              </button>
              <button onClick={() => actions.ideasView(topic)} title="The ideas taught in this topic and how they connect">
                💡 Ideas
              </button>
            </div>
          </section>
          <section className="action-group" aria-label="Add material">
            <h3 className="action-group-title">Add material</h3>
            <div className="topic-actions">
              <button onClick={() => actions.newNote(topic)}>New note</button>
              <button onClick={() => actions.importInto(topic)} title="Import PDFs, photos, slides or Word files into this topic">
                Import
              </button>
              <button onClick={() => actions.addLink(topic)} title="Save a web page, PDF link or YouTube video into this topic">
                Add link
              </button>
              <button onClick={() => actions.importChat(topic)} title="Import a study chat with ChatGPT or another AI, to find your weak points">
                Import chat
              </button>
            </div>
          </section>
          <section className="action-group" aria-label="Topic">
            <h3 className="action-group-title">Topic</h3>
            <div className="topic-actions">
              <button onClick={() => actions.newTopic(topic)}>New subtopic</button>
              <button onClick={() => void actions.sharePack(topic)} title="Save this topic and everything in it as one file you can send to someone. Graded work and imported chats stay with you.">
                Share
              </button>
            </div>
          </section>
        </div>
        <div className="segmented" role="tablist">
          <button role="tab" aria-selected={section === "overview"} className={section === "overview" ? "is-active" : ""} onClick={() => setSection("overview")}>
            Overview
          </button>
          <button role="tab" aria-selected={section === "cards"} className={section === "cards" ? "is-active" : ""} onClick={() => setSection("cards")}>
            Flashcards{summary ? ` (${summary.total})` : ""}
          </button>
          <button
            role="tab"
            aria-selected={section === "questions"}
            className={section === "questions" ? "is-active" : ""}
            onClick={() => setSection("questions")}
          >
            Questions{questionCount !== null ? ` (${questionCount})` : ""}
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
              Write an overview note for this topic
            </button>
          )}

          {(subtopics.length > 0 || files.length > 0 || exams.length > 0 || lessons.length > 0) && (
            <div className="topic-contents">
              {subtopics.length > 0 && (
                <section>
                  <h3>Topics</h3>
                  <div className="tile-grid">
                    {subtopics.map((s) => (
                      <button key={s.path} className="tile" onClick={() => actions.open(s.path, { kind: "topic" })}>
                        <span className="tile-title">{s.name}</span>
                        <span className="muted small">
                          {s.children.filter((c) => c.kind === "topic").length > 0 &&
                            `${s.children.filter((c) => c.kind === "topic").length} topics · `}
                          {s.children.filter((c) => c.kind !== "topic").length} items
                          {s.cardCount > 0 && ` · ${s.cardCount} cards`}
                        </span>
                      </button>
                    ))}
                  </div>
                </section>
              )}
              {lessons.length > 0 && (
                <section>
                  <div className="section-head">
                    <h3>Lessons</h3>
                    <button className="small" onClick={() => actions.open(`${topic}/Lessons/Learner profile.md`, { kind: "note" })} title="What the tutor has learned about how you think in this topic">
                      Learner profile
                    </button>
                  </div>
                  <div className="tile-grid">
                    {lessons.map((l) => (
                      <div key={l.id} className="tile lesson-tile">
                        <button className="tile-main" onClick={() => actions.open(l.note, { kind: "lesson" })}>
                          <span className="tile-title">🎓 {l.goal}</span>
                          <span className="muted small">
                            {l.phase === "done" ? "Finished" : l.phase === "teach" ? "Teaching" : "Getting started"}
                            {l.steps > 0 ? ` · ${l.stepsDone} of ${l.steps} steps` : ""} · {new Date(l.created).toLocaleDateString()}
                          </span>
                        </button>
                        <button
                          className="icon-button tile-delete"
                          aria-label={`Delete the lesson ${l.goal}`}
                          title="Delete this lesson"
                          onClick={async () => {
                            if (!(await d.confirm("Delete this lesson?", "Its note goes to the trash. Your learner profile stays.", { confirm: "Delete", danger: true }))) return;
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
                      <span className="tile-title">🎓 New lesson</span>
                    </button>
                  </div>
                </section>
              )}
              {exams.length > 0 && (
                <section>
                  <h3>Exams</h3>
                  <div className="tile-grid">
                    {exams.map((e) => (
                      <button key={e.path} className="tile" onClick={() => actions.open(e.path, { kind: "examset" })}>
                        <span className="tile-title">📝 {e.name}</span>
                        <span className="muted small">
                          {e.group === "past" ? "Past exam" : "Your exam"} · {e.questions} questions
                          {e.runs[0] ? ` · last ${Math.round((e.runs[0].score / Math.max(1, e.runs[0].total)) * 100)}%` : ""}
                        </span>
                      </button>
                    ))}
                    <button className="tile tile-add" onClick={() => actions.uploadExam(topic)}>
                      <span className="tile-title">⇪ Upload an exam</span>
                    </button>
                  </div>
                </section>
              )}
              {(files.length > 0 || anyPdf) && (
                <section>
                  <div className="section-head">
                    <h3>Material</h3>
                    {files.some((f) => f.kind === "image") && (
                      <button className="small" onClick={() => actions.photosToPdf(topic)}>
                        Photos to a searchable PDF
                      </button>
                    )}
                    {anyPdf && (
                      <button
                        className="small link-pages-button"
                        onClick={() => setLinking(true)}
                        title="Say which pages of a textbook this topic is on. The tutor reads them first."
                      >
                        📖 Link textbook pages
                      </button>
                    )}
                  </div>
                  {files.length === 0 && <p className="muted small">No notes or PDFs in this topic yet.</p>}
                  <ul className="file-list">
                    {files.map((f) => (
                      <li key={f.path}>
                        <button className="file-row" onClick={(e) => actions.open(f.path, { newTab: e.ctrlKey || e.metaKey })}>
                          <span>{FILE_ICONS[f.kind]}</span>
                          <span>{f.kind === "note" ? stripExt(f.name) : f.name}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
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

