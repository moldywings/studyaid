// Projects: the AI writes an assignment for a topic ("write a C++ program
// that…", "model this part from the drawing"), you do it in your own tools,
// hand in your files and have them graded against the project's rubric.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ai, api, dialogs, inTauri } from "../lib/api";
import { drawingSvg } from "../lib/drawing";
import { topicPicks } from "../lib/pickers";
import { MEASURABLE, NATIVE_CAD, readProjectWork } from "../lib/projectFiles";
import { baseName, extOf } from "../lib/paths";
import type { Project, ProjectAsk, ProjectBrief, ProjectGrade, ProjectKind, TreeNode } from "../lib/types";
import { money } from "./Ai";
import { useDialogs } from "./Dialogs";
import FolderPicker from "./FolderPicker";
import Markdown from "./Markdown";
import type { WorkspaceActions } from "./Workspace";

import { tr, plural, N_ } from "../i18n";

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

const KIND_NAME: Record<ProjectKind, string> = { programming: N_("Programming"), cad: N_("CAD"), other: N_("Other") };
const DIFFICULTY: Record<string, string> = { beginner: N_("Beginner"), intermediate: N_("Intermediate"), advanced: N_("Advanced") };
const TOOLS: Record<"programming" | "cad" | "other", string[]> = {
  programming: ["C++", "C", "Python", "MATLAB", "Java", "C#", "JavaScript", "Rust", "Arduino"],
  cad: ["SolidWorks", "Fusion", "NX", "Onshape", "Inventor", "CATIA", "FreeCAD"],
  other: ["Simulink", "LabVIEW", "Excel", "LTspice", "Report"],
};
/** Most text from the topic's notes sent along when writing a project. */
const MATERIAL_CHARS = 24_000;

/** The kind and tool, as one short line ("C++ · about 3 hours"). */
function facts(b: ProjectBrief) {
  return [tr(KIND_NAME[b.kind] ?? "Other"), b.tool, tr("about {n} h", { n: b.hours }), DIFFICULTY[b.difficulty] ? tr(DIFFICULTY[b.difficulty]) : b.difficulty].filter(Boolean).join(" · ");
}

function share(score: string | null) {
  const m = /([\d.]+)\s*\/\s*([\d.]+)/.exec(score ?? "");
  return m && Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : null;
}

/** The SVG for a brief's drawing, or "" when it has none. */
export function briefDrawing(b: ProjectBrief) {
  return b.drawing?.views.length ? drawingSvg(b.drawing.views, { title: b.title, units: b.units }) : "";
}

// ---- A topic's projects ------------------------------------------------------------

export function ProjectList({ topic, actions, title }: { topic: string; actions: WorkspaceActions; title?: string }) {
  const [projects, setProjects] = useState<Project[]>([]);
  useEffect(() => {
    api.listProjects(topic).then(setProjects, () => setProjects([]));
  }, [topic, actions.version]);
  if (!projects.length) return null;
  return (
    <section className="worksheet-list project-list">
      <h2>{title ?? tr("Your projects")}</h2>
      <ul>
        {projects.map((p) => {
          const s = share(p.score);
          return (
            <li key={p.path} className="worksheet-row">
              <div className="worksheet-row-main">
                <strong>{p.name}</strong>
                <span className="muted small">{[p.created, facts(p.brief), topic ? null : baseName(p.topic)].filter(Boolean).join(" · ")}</span>
              </div>
              {p.graded ? (
                <span className={`pill ${s !== null && s >= 0.7 ? "is-graded" : ""}`} title={tr("Graded {date}", { date: p.graded })}>
                  {p.grades.length > 1 ? tr("{score} (best {best})", { score: p.score ?? "", best: p.best ?? "" }) : tr("Graded: {score}", { score: p.score ?? "" })}
                </span>
              ) : (
                <span className="pill">{p.submitted.length ? tr("Work uploaded") : tr("Not handed in yet")}</span>
              )}
              <div className="worksheet-row-buttons">
                <button className="small primary" onClick={() => actions.open(p.path, { kind: "project", newTab: true })}>
                  {tr("Open")}</button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// ---- Asking for a project ------------------------------------------------------------

function findTopic(nodes: TreeNode[], path: string): TreeNode | null {
  for (const n of nodes) {
    if (n.path === path) return n;
    const inner = findTopic(n.children, path);
    if (inner) return inner;
  }
  return null;
}

/** The topic's notes, so the project fits what's being learned. */
async function topicMaterial(tree: TreeNode[], topic: string) {
  const node = findTopic(tree, topic);
  const notes = [node?.note, ...(node?.children ?? []).filter((n) => n.kind === "note").map((n) => n.path)].filter((p): p is string => !!p);
  let out = "";
  for (const n of [...new Set(notes)]) {
    if (out.length >= MATERIAL_CHARS) break;
    const text = await api.readText(n).catch(() => "");
    if (text.trim()) out += `\n--- ${baseName(n)} ---\n${text.replace(/^---\n[\s\S]*?\n---\n/, "").trim()}\n`;
  }
  return out.slice(0, MATERIAL_CHARS);
}

/** A guess at the kind of project from the topic's name. */
function guessKind(topic: string): "auto" | ProjectKind {
  const t = topic.toLowerCase();
  if (/\b(cad|solidworks|fusion|nx|onshape|inventor|catia|drafting|machine design|modeling)\b/.test(t)) return "cad";
  if (/(c\+\+|\bc#|\bpython\b|\bmatlab\b|\bjava\b|programming|coding|\brust\b|software|algorithms?)/.test(t)) return "programming";
  return "auto";
}

function guessTool(topic: string, kind: string) {
  const name = baseName(topic).toLowerCase();
  const all = kind === "auto" ? [...TOOLS.programming, ...TOOLS.cad, ...TOOLS.other] : TOOLS[kind as ProjectKind] ?? [];
  return all.find((t) => name.includes(t.toLowerCase())) ?? "";
}

export function ProjectBuilder({ topic: initialTopic, actions, onBack }: { topic: string; actions: WorkspaceActions; onBack?: () => void }) {
  const d = useDialogs();
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [topic, setTopic] = useState(initialTopic);
  const [request, setRequest] = useState("");
  const [kind, setKind] = useState<"auto" | ProjectKind>(() => guessKind(initialTopic));
  const [tool, setTool] = useState(() => guessTool(initialTopic, guessKind(initialTopic)));
  const [difficulty, setDifficulty] = useState("intermediate");
  const [size, setSize] = useState<ProjectAsk["size"]>("medium");
  const [aiDecides, setAiDecides] = useState(true);
  const [extras, setExtras] = useState<string[]>(["starter", "tests", "drawing", "specs"]);
  const [units, setUnits] = useState<"mm" | "in">("mm");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<ProjectBrief | null>(null);

  useEffect(() => {
    api.tree().then(setTree, () => setTree([]));
  }, [actions.version]);

  const pickTopic = (t: string) => {
    setTopic(t);
    const k = guessKind(t);
    if (k !== "auto") setKind(k);
    const g = guessTool(t, k);
    if (g) setTool(g);
  };

  const toolChoices = kind === "auto" ? [...TOOLS.programming, ...TOOLS.cad, ...TOOLS.other] : TOOLS[kind];
  const extraChoices: [string, string][] =
    kind === "programming"
      ? [["starter", tr("Starter code")], ["tests", tr("Test cases")]]
      : kind === "cad"
        ? [["drawing", tr("2D drawing with dimensions")], ["specs", tr("Spec list")]]
        : [["starter", tr("Starter files")], ["tests", tr("Test cases")], ["drawing", tr("2D drawing with dimensions")], ["specs", tr("Spec list")]];
  const showUnits = kind === "cad" || kind === "auto";

  const write = async () => {
    if (!topic) return;
    setError(null);
    setBusy("write");
    try {
      const earlier = await api.listProjects(topic).catch(() => [] as Project[]);
      const ask: ProjectAsk = {
        topic: topic.split("/").join(" › "),
        request: request.trim(),
        kind,
        tool: tool.trim(),
        difficulty,
        size,
        // The extras shown for this kind; others are left out.
        extras: aiDecides ? [] : ["chosen", ...extras.filter((e) => extraChoices.some(([k]) => k === e))],
        units,
        material: await topicMaterial(tree, topic),
        earlier: earlier.map((p) => p.brief.title || p.name),
      };
      const est = await ai.estimateProject(ask);
      if (est.remainingUsd !== null && est.maxCostUsd > est.remainingUsd)
        throw new Error(tr("Writing the project could take you past your spending limit ({v0} left), so it wasn't sent.", { v0: money(Math.max(0, est.remainingUsd)) }));
      try {
        const r = await ai.writeProject(ask);
        setDraft(r.brief);
        setName("");
      } finally {
        actions.aiSpent();
      }
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  };

  const keep = async () => {
    if (!draft) return;
    setBusy("keep");
    try {
      const clean = (s: string) => s.replace(/[\\/:*?"<>|#^[\]]/g, "-").replace(/\s+/g, " ").trim();
      let base = clean(name) || clean(draft.title) || tr("Project");
      const taken = new Set((await api.listProjects(topic).catch(() => [] as Project[])).filter((p) => p.topic === topic).map((p) => p.name.toLowerCase()));
      let n = 2;
      const first = base;
      while (taken.has(base.toLowerCase())) base = `${first} ${n++}`;
      const p = await api.createProject(topic, base, draft);
      const svg = briefDrawing(p.brief);
      if (svg) await api.addFile(p.path, `${p.name} drawing.svg`, new TextEncoder().encode(svg));
      actions.refresh();
      actions.open(p.path, { kind: "project", newTab: true });
      setDraft(null);
      onBack?.();
    } catch (e) {
      d.toast(message(e), true);
    } finally {
      setBusy(null);
    }
  };

  if (draft)
    return (
      <div className="project-view">
        <BriefView brief={draft} sourcePath={topic} actions={actions} />
        <div className="project-keep">
          <label className="field inline grow">
            <span>{tr("Name")}</span>
            <input value={name} placeholder={draft.title} onChange={(e) => setName(e.target.value)} />
          </label>
          <div className="dialog-buttons">
            <button disabled={!!busy} onClick={() => setDraft(null)}>
              {tr("Change the request")}</button>
            <button disabled={!!busy} onClick={write}>
              {busy === "write" ? tr("Writing…") : tr("✦ Write a different one")}</button>
            <button className="primary" disabled={!!busy} onClick={keep}>
              {busy === "keep" ? tr("Saving…") : tr("Start this project")}</button>
          </div>
          {error && <p className="ai-error">{error}</p>}
        </div>
      </div>
    );

  return (
    <div className="quiz-start project-builder">
      <h1>{topic ? tr("New project in {topic}", { topic: baseName(topic) }) : tr("New project")}</h1>
      <p className="muted">
        {tr("Your AI writes an assignment like a course project: what to build, the requirements, and how it's graded. Do it in your own tools, then hand in your files to have it graded.")}</p>

      {!initialTopic && (
        <label className="field">
          <span>{tr("Topic")}</span>
          <FolderPicker options={topicPicks(tree)} value={topic} onChange={pickTopic} placeholder={tr("Pick a topic…")} ariaLabel={tr("Topic")} />
        </label>
      )}

      <label className="field">
        <span>{tr("What kind of project do you want?")}</span>
        <textarea
          rows={4}
          value={request}
          placeholder={
            kind === "cad"
              ? tr("e.g. A mounting bracket with holes and fillets, to practice sketches and patterns")
              : kind === "programming"
                ? tr("e.g. A program that uses classes and file I/O to manage an inventory")
                : tr("e.g. Something that uses what I've learned about classes and file I/O, about 2 hours")
          }
          onChange={(e) => setRequest(e.target.value)}
        />
        <span className="muted small">{tr("Optional. Leave it empty and your AI picks something that fits the topic's notes.")}</span>
      </label>

      <div className="project-presets">
        <div className="field">
          <span>{tr("Kind")}</span>
          <div className="graph-seg">
            {(["auto", "programming", "cad", "other"] as const).map((k) => (
              <button key={k} className={kind === k ? "is-active" : ""} aria-pressed={kind === k} onClick={() => setKind(k)}>
                {k === "auto" ? tr("Let the AI pick") : tr(KIND_NAME[k])}
              </button>
            ))}
          </div>
        </div>
        <label className="field">
          <span>{kind === "cad" ? tr("Program") : kind === "programming" ? tr("Language") : tr("Language or program")}</span>
          <input list="project-tools" value={tool} placeholder={tr("Any")} onChange={(e) => setTool(e.target.value)} />
          <datalist id="project-tools">
            {toolChoices.map((t) => (
              <option key={t} value={t} />
            ))}
          </datalist>
        </label>
        <div className="field">
          <span>{tr("Difficulty")}</span>
          <div className="graph-seg">
            {(["beginner", "intermediate", "advanced"] as const).map((x) => (
              <button key={x} className={difficulty === x ? "is-active" : ""} aria-pressed={difficulty === x} onClick={() => setDifficulty(x)}>
                {tr(DIFFICULTY[x])}
              </button>
            ))}
          </div>
        </div>
        <div className="field">
          <span>{tr("Size")}</span>
          <div className="graph-seg">
            {(
              [
                ["small", tr("Small (1–2 h)")],
                ["medium", tr("Medium (3–5 h)")],
                ["large", tr("Large (8+ h)")],
              ] as const
            ).map(([k, label]) => (
              <button key={k} className={size === k ? "is-active" : ""} aria-pressed={size === k} onClick={() => setSize(k)}>
                {label}
              </button>
            ))}
          </div>
        </div>
        {showUnits && (
          <div className="field">
            <span>{tr("Units for parts")}</span>
            <div className="graph-seg">
              <button className={units === "mm" ? "is-active" : ""} aria-pressed={units === "mm"} onClick={() => setUnits("mm")}>
                {tr("Millimeters")}</button>
              <button className={units === "in" ? "is-active" : ""} aria-pressed={units === "in"} onClick={() => setUnits("in")}>
                {tr("Inches")}</button>
            </div>
          </div>
        )}
        <div className="field">
          <span>{tr("Comes with")}</span>
          <div className="project-extras">
            <label className="checkbox">
              <input type="checkbox" checked={aiDecides} onChange={(e) => setAiDecides(e.target.checked)} />
              {tr("Whatever suits the project")}
            </label>
            {extraChoices.map(([k, label]) => (
              <label key={k} className={`checkbox${aiDecides ? " is-off" : ""}`}>
                <input
                  type="checkbox"
                  disabled={aiDecides}
                  checked={aiDecides || extras.includes(k)}
                  onChange={(e) => setExtras((xs) => (e.target.checked ? [...xs, k] : xs.filter((x) => x !== k)))}
                />
                {label}
              </label>
            ))}
          </div>
        </div>
      </div>

      {error && <p className="ai-error">{error}</p>}
      {!actions.ai.ready && <p className="muted">{tr("Set up AI in Settings to have projects written and graded.")}</p>}
      <div className="dialog-buttons">
        {onBack && <button onClick={onBack}>{tr("Back")}</button>}
        <button className="primary" disabled={!topic || !!busy || !actions.ai.ready} onClick={write}>
          {busy === "write" ? tr("Writing the project…") : tr("✦ Write the project")}</button>
      </div>
    </div>
  );
}

// ---- Reading a brief ------------------------------------------------------------------

/** A brief that isn't saved yet, shown for a yes or no. */
function BriefView({ brief, sourcePath, actions }: { brief: ProjectBrief; sourcePath: string; actions: WorkspaceActions }) {
  const svg = useMemo(() => briefDrawing(brief), [brief]);
  const md = useMemo(() => {
    const parts: string[] = [];
    if (brief.summary) parts.push(brief.summary);
    const list = (title: string, xs: string[]) => xs.length && parts.push(`## ${title}\n\n${xs.map((x) => `- ${x}`).join("\n")}`);
    list(tr("Requirements"), brief.requirements);
    if (brief.specs.length)
      parts.push(
        `## ${tr("Specifications")}\n\n| ${tr("Feature")} | ${tr("Value")} | ${tr("Tolerance")} |\n|---|---|---|\n${brief.specs.map((s) => `| ${s.feature.replace(/\|/g, "\\|")} | ${s.value.replace(/\|/g, "\\|")} | ${s.tolerance.replace(/\|/g, "\\|")} |`).join("\n")}`,
      );
    list(tr("Deliverables"), brief.deliverables);
    if (brief.tests.length)
      parts.push(`## ${tr("Test cases")}\n\n${brief.tests.map((t, i) => `**${i + 1}. ${t.name}**${t.input ? `\n\n${tr("Input")}:\n\n\`\`\`\n${t.input}\n\`\`\`` : ""}\n\n${tr("Expected output")}:\n\n\`\`\`\n${t.expected}\n\`\`\``).join("\n\n")}`);
    if (brief.starterFiles.length) parts.push(`## ${tr("Starter files")}\n\n${brief.starterFiles.map((f) => `- \`${f.name}\``).join("\n")}`);
    parts.push(
      `## ${tr("Rubric")}\n\n| ${tr("Criterion")} | ${tr("Points")} | ${tr("What earns them")} |\n|---|---|---|\n${brief.rubric.map((r) => `| ${r.criterion} | ${r.points} | ${r.description.replace(/\|/g, "\\|")} |`).join("\n")}`,
    );
    return parts.join("\n\n");
  }, [brief]);
  return (
    <>
      <header className="project-head">
        <h1>{brief.title}</h1>
        <p className="muted">{facts(brief)}</p>
      </header>
      {svg && <div className="project-drawing" dangerouslySetInnerHTML={{ __html: svg }} />}
      <Markdown text={md} sourcePath={sourcePath} actions={actions} className="project-brief" />
    </>
  );
}

// ---- One project: read it, hand it in, see the grade ------------------------------------

/** The note's text without its properties, its title and the app's grades. */
function noteBrief(text: string) {
  return text
    .replace(/^---\n[\s\S]*?\n---\n/, "")
    .replace(/^\s*# .*\n/, "")
    // The facts callout: the header shows them.
    .replace(/^\s*> \[!info\][^\n]*\n(?:>[^\n]*\n)*/, "")
    .split(/\n## Grades\n/)[0];
}

function gradeSection(text: string) {
  const at = text.indexOf("\n## Grades\n");
  return at < 0 ? "" : text.slice(at + 1);
}

export function ProjectView({ path, actions }: { path: string; actions: WorkspaceActions }) {
  const d = useDialogs();
  const input = useRef<HTMLInputElement>(null);
  const handIn = useRef<HTMLElement>(null);
  const [project, setProject] = useState<Project | null>(null);
  const [note, setNote] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [phase, setPhase] = useState<"brief" | "grading">("brief");
  const [progress, setProgress] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ProjectGrade | null>(null);

  const load = useCallback(async () => {
    const p = await api.readProject(path);
    setProject(p);
    setNote(await api.readText(p.note).catch(() => ""));
    setPicked((old) => [...new Set([...old.filter((f) => p.submitted.includes(f)), ...p.submitted.filter((f) => !old.includes(f))])]);
    return p;
  }, [path]);
  useEffect(() => {
    load().catch((e) => setError(message(e)));
  }, [load, actions.version]);

  const submissionDir = `${path}/Submission`;

  const add = async (files: { path?: string; file?: File }[]) => {
    if (!project) return;
    try {
      // A file with the same name as one handed in before replaces it (the old one goes to the trash).
      const same = (n: string) => project.submitted.find((f) => baseName(f).toLowerCase() === n.toLowerCase() && f.startsWith(`${submissionDir}/`) && !f.slice(submissionDir.length + 1).includes("/"));
      for (const f of files) {
        const n = f.path ? f.path.split(/[\\/]/).pop()! : f.file!.name;
        const old = same(n);
        if (old) await api.trash(old);
      }
      const paths = files.filter((f) => f.path).map((f) => f.path!);
      const added = paths.length ? await api.importFiles(submissionDir, paths) : [];
      for (const f of files.filter((x) => x.file)) {
        // Browser preview only: put the bytes into the sample vault.
        const bytes = new Uint8Array(await f.file!.arrayBuffer());
        let bin = "";
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        const mock = (globalThis as { __studyaidMock?: (cmd: string, args: unknown) => Promise<unknown> }).__studyaidMock;
        if (!mock) throw new Error(tr("Uploading needs the desktop app."));
        const to = `${submissionDir}/${f.file!.name}`;
        await mock("mock_put_file", { path: to, base64: btoa(bin) });
        added.push(to);
      }
      setPicked((p) => [...new Set([...p, ...added])]);
      await load();
      actions.refresh();
    } catch (e) {
      d.toast(message(e), true);
    }
  };

  const choose = async () => {
    if (inTauri) {
      const kinds = ["pdf", "png", "jpg", "jpeg", "webp", "zip", "txt", "md", ...MEASURABLE, ...NATIVE_CAD, "cpp", "h", "hpp", "c", "py", "m", "java", "cs", "js", "ts", "rs", "ino", "slx"];
      const paths = await dialogs.pickFiles(tr("Your project files"), kinds, true);
      if (paths.length) await add(paths.map((p) => ({ path: p })));
    } else input.current?.click();
  };

  const grade = async () => {
    if (!project || !picked.length) return;
    setError(null);
    setResult(null);
    setPhase("grading");
    try {
      setProgress(tr("Reading your files…"));
      const files = project.submitted.filter((f) => picked.includes(f));
      const read = await readProjectWork(project, files);
      if (!read.work.text.trim() && !read.work.images.length && !read.measured.length && !read.measuredText)
        throw new Error(
          project.brief.kind === "cad"
            ? tr("These files can't be opened outside the program that made them. Add an exported STEP or STL, and screenshots of the part.")
            : tr("None of these files could be read."),
        );
      const est = await ai.estimateProjectGrade(project.brief, read.work, read.measured, read.measuredText, read.unread);
      if (est.remainingUsd !== null && est.maxCostUsd > est.remainingUsd)
        throw new Error(tr("Grading could take you past your spending limit ({v0} left), so it wasn't sent.", { v0: money(Math.max(0, est.remainingUsd)) }));
      setProgress(tr("Your AI is grading your project against the rubric…"));
      let g: ProjectGrade;
      try {
        g = (await ai.gradeProject(project.brief, read.work, read.measured, read.measuredText, read.unread)).grade;
      } finally {
        actions.aiSpent();
      }
      g = { ...g, files };
      await api.saveProjectGrade(project.path, g);
      setResult(g);
      await load();
      actions.refresh();
    } catch (e) {
      setError(message(e));
    } finally {
      setPhase("brief");
    }
  };

  if (!project) return <div className="empty-state">{error ? <p className="ai-error">{error}</p> : <p className="muted">{tr("Loading…")}</p>}</div>;
  if (phase === "grading")
    return (
      <div className="empty-state">
        <h2>{tr("Grading {name}", { name: project.name })}</h2>
        <p className="muted">{progress}</p>
      </div>
    );

  const b = project.brief;
  const cad = b.kind === "cad";
  const hasNativeOnly =
    cad && project.submitted.length > 0 && project.submitted.every((f) => NATIVE_CAD.includes(extOf(f)));
  const history = gradeSection(note);
  const latestShare = share(project.score);

  return (
    <div className="project-view">
      <header className="project-head">
        <div>
          <h1>{project.name}</h1>
          <p className="muted">
            {facts(b)} · <button className="link" onClick={() => actions.open(project.topic, { kind: "topic" })}>{baseName(project.topic)}</button>
          </p>
        </div>
        <div className="project-head-side">
          {project.graded && (
            <span className={`pill ${latestShare !== null && latestShare >= 0.7 ? "is-graded" : ""}`}>
              {project.grades.length > 1 ? tr("{score} (best {best})", { score: project.score ?? "", best: project.best ?? "" }) : tr("Graded: {score}", { score: project.score ?? "" })}
            </span>
          )}
          <div className="worksheet-row-buttons">
            <button className="small" onClick={() => actions.open(project.note, { kind: "note", newTab: true })}>
              {tr("Open as a note")}</button>
            {inTauri && (
              <button className="small" title={tr("Open the project's folder, to copy starter files or drop your work into Submission")} onClick={() => api.openInSystem(project.path).catch((e) => d.toast(message(e), true))}>
                {tr("Show folder")}</button>
            )}
            <button className="small primary" onClick={() => handIn.current?.scrollIntoView({ behavior: "smooth" })}>
              {project.graded ? tr("Hand in again") : tr("Hand in")}</button>
          </div>
        </div>
      </header>

      {result && <GradeResult grade={result} project={project} actions={actions} onAgain={() => handIn.current?.scrollIntoView({ behavior: "smooth" })} />}

      <Markdown text={noteBrief(note)} sourcePath={project.note} actions={actions} className="project-brief" />

      {project.starter.length > 0 && (
        <div className="project-starter">
          <strong>{tr("Starter files")}</strong>
          {project.starter.map((f) => (
            <button key={f} className="small" onClick={() => actions.open(f, { newTab: true })}>
              {f.slice(`${project.path}/Starter/`.length)}</button>
          ))}
        </div>
      )}

      <section className="project-handin" ref={handIn}>
        <h2>{tr("Hand in your work")}</h2>
        <p className="muted small">
          {cad
            ? tr("Add your part file (Fusion, NX or SolidWorks) and, so it can be checked, an exported STEP or STL and a few screenshots or a drawing. The app measures the STEP or STL itself; the native files can only be opened by their own programs, so they're kept but not read.")
            : tr("Add your source files (any text file: .cpp, .py, .m, a Notepad++ file…), or a .zip of them. Screenshots of it running and PDFs are read too.")}
        </p>
        <div className="field upload-files">
          <div className="upload-file-list">
            {project.submitted.map((f) => (
              <label key={f} className={`file-chip${picked.includes(f) ? "" : " is-off"}`}>
                <input type="checkbox" checked={picked.includes(f)} onChange={(e) => setPicked((p) => (e.target.checked ? [...p, f] : p.filter((x) => x !== f)))} />
                {f.slice(submissionDir.length + 1)}
                {NATIVE_CAD.includes(extOf(f)) && <span className="muted small"> {tr("(kept, not read)")}</span>}
                {MEASURABLE.includes(extOf(f)) && <span className="muted small"> {tr("(measured)")}</span>}
              </label>
            ))}
            <button className="small" onClick={choose}>
              {project.submitted.length ? tr("Add more…") : tr("Choose files…")}</button>
            <input
              ref={input}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                const list = [...(e.target.files ?? [])];
                e.target.value = "";
                void add(list.map((file) => ({ file })));
              }}
            />
          </div>
          <span className="muted small">
            {tr("Files are kept in the project's Submission folder. A file with the same name replaces the old one. Ticked files are graded.")}</span>
        </div>
        {hasNativeOnly && <p className="project-warning">{tr("Only native CAD files are here, so your AI can't see the part. Export a STEP or STL and add screenshots too.")}</p>}
        {error && <p className="ai-error">{error}</p>}
        {!actions.ai.ready && <p className="muted">{tr("Set up AI in Settings to have projects graded.")}</p>}
        <div className="dialog-buttons">
          <button className="primary" disabled={!picked.length || !actions.ai.ready} onClick={grade}>
            {project.graded ? tr("Grade it again") : tr("Grade my project")}</button>
        </div>
      </section>

      {history && !result && (
        <section className="project-history">
          <Markdown text={history} sourcePath={project.note} actions={actions} />
        </section>
      )}
    </div>
  );
}

function GradeResult({ grade, project, actions, onAgain }: { grade: ProjectGrade; project: Project; actions: WorkspaceActions; onAgain: () => void }) {
  const earned = grade.criteria.reduce((s, c) => s + c.earned, 0);
  const possible = grade.criteria.reduce((s, c) => s + c.possible, 0);
  const pct = possible ? Math.round((earned / possible) * 100) : 0;
  const weak = grade.criteria.filter((c) => c.possible > 0 && c.earned / c.possible < 0.7);
  return (
    <section className="project-result">
      <header className="exam-summary">
        <h1>
          {Math.round(earned * 10) / 10} / {Math.round(possible * 10) / 10}
          <span className="muted"> ({pct}%)</span>
        </h1>
        {grade.summary && <p>{grade.summary}</p>}
        {project.grades.length > 1 && <p className="muted small">{plural(project.grades.length, "Graded {n} time", "Graded {n} times")} · {tr("best {best}", { best: project.best ?? "" })}</p>}
      </header>
      <ul className="rubric-scores">
        {grade.criteria.map((c) => {
          const s = c.possible ? c.earned / c.possible : 0;
          return (
            <li key={c.criterion} className={s >= 0.7 ? "is-right" : "is-wrong"}>
              <div className="rubric-line">
                <strong>{c.criterion}</strong>
                <span>
                  {Math.round(c.earned * 10) / 10} / {Math.round(c.possible * 10) / 10}
                </span>
              </div>
              <div className="rubric-bar">
                <span style={{ width: `${Math.round(s * 100)}%` }} />
              </div>
              {c.feedback && <p className="small">{c.feedback}</p>}
            </li>
          );
        })}
      </ul>
      {grade.specChecks.length > 0 && (
        <table className="spec-checks">
          <thead>
            <tr>
              <th />
              <th>{tr("Feature")}</th>
              <th>{tr("Expected")}</th>
              <th>{tr("Found")}</th>
              <th>{tr("How")}</th>
            </tr>
          </thead>
          <tbody>
            {grade.specChecks.map((s, i) => (
              <tr key={i} className={s.ok ? "is-right" : "is-wrong"}>
                <td>{s.ok ? "✓" : "✗"}</td>
                <td>{s.feature}</td>
                <td>{s.expected}</td>
                <td>{s.found}</td>
                <td className="muted small">{[s.source, s.note].filter(Boolean).join(": ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="project-notes">
        {grade.strengths.length > 0 && (
          <div>
            <h3>{tr("What went well")}</h3>
            <ul>{grade.strengths.map((s, i) => <li key={i}>{s}</li>)}</ul>
          </div>
        )}
        {grade.improvements.length > 0 && (
          <div>
            <h3>{tr("To improve")}</h3>
            <ul>{grade.improvements.map((s, i) => <li key={i}>{s}</li>)}</ul>
          </div>
        )}
      </div>
      <div className="dialog-buttons">
        {weak.length > 0 && (
          <button
            onClick={() =>
              actions.practiceWithTutor(project.topic, {
                about: `What I lost marks for on my project "${project.name}"`,
                focus: weak.map((c) => `${c.criterion}: ${c.feedback}`.slice(0, 300)),
              })
            }
          >
            {tr("✦ Practice what I missed")}</button>
        )}
        <button onClick={() => actions.open(project.note, { kind: "note", newTab: true })}>{tr("Open the results note")}</button>
        <button className="primary" onClick={onAgain}>
          {tr("Improve and hand in again")}</button>
      </div>
    </section>
  );
}
