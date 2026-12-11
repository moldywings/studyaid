// The welcome tour: a few steps, each pointing at one part of the app with a
// short note beside it. It can open things on the way (the sample topic, the
// stats) so each step has something to show.

import { useEffect, useLayoutEffect, useState } from "react";
import type { WorkspaceActions } from "./Workspace";

import { tr, trc } from "../i18n";
export interface TourStep {
  /** The element to point at. The step is skipped when it isn't on screen. */
  target: string;
  title: string;
  body: string;
  /** Run before the step is shown, such as opening a topic. */
  before?: () => void;
  /** Where the note goes beside the target. */
  side?: "right" | "bottom" | "left" | "top";
}

export function tourSteps(actions: WorkspaceActions, sample: string | null): TourStep[] {
  const motion = sample ? `${sample}/Motion` : null;
  return [
    {
      target: ".sidebar-tree",
      title: tr("Your library"),
      body: tr("Subjects and topics live here, as ordinary folders on your computer. Drag them to reorder or nest them, and right-click for more, like renaming, sharing or moving to the trash."),
      side: "right",
      before: () => sample && actions.open(sample, { kind: "topic" }),
    },
    {
      target: ".topic-action-groups",
      title: tr("A topic page"),
      body: tr("Every topic has its own notes, files, flashcards and practice questions, and its buttons are grouped by what they do. Study reviews the cards that are due (then offers to practise them all), Quiz checks you on the questions, the tutor teaches, and Import brings in PDFs, slides and documents."),
      side: "bottom",
      before: () => motion && actions.open(motion, { kind: "topic" }),
    },
    {
      target: ".plot-block",
      title: tr("Graphs in your notes"),
      body: tr("Write a function in a plot block and it's drawn as a graph you can drag, zoom and trace. Letters other than x become sliders. A chart block draws the table above it. Both stay plain text in the note."),
      side: "top",
    },
    {
      target: ".ai-button",
      title: tr("Let AI write cards and questions"),
      body: tr("Once AI is set up in Settings, these turn a note, a PDF or a selection into flashcards or practice questions, which you check before they're saved. Select text in a note to have it explained."),
      side: "bottom",
    },
    {
      target: ".sidebar-modes",
      title: tr("Exams, weak areas and the graph"),
      body: tr("Make a mixed exam from your questions or upload a real one, see what you miss most, and see how your topics connect. Forces lists Motion as something to learn first."),
      side: "right",
    },
    {
      target: ".assistant-toggle",
      title: tr("The assistant"),
      body: tr("Ask it to tidy your library, add cards, or find something. It shows you its plan before changing anything, and every change can be undone."),
      side: "bottom",
    },
    {
      target: ".sidebar-streak",
      title: tr("Stats and streaks"),
      body: tr("Time studied, cards reviewed and accuracy over time. Study a little each day to build a streak."),
      side: "top",
    },
    {
      target: ".sidebar-footer .link",
      title: tr("Settings and backups"),
      body: tr("Set up AI, change the look, and manage backups: StudyAid backs your whole library up every day, and any backup can be restored in one click. Notes also keep earlier versions under History."),
      side: "top",
    },
  ];
}

type Box = { x: number; y: number; w: number; h: number };

/** Shows the steps one at a time over the app. */
export default function Tour({ steps, onDone }: { steps: TourStep[]; onDone: () => void }) {
  const [i, setI] = useState(0);
  const [box, setBox] = useState<Box | null>(null);
  const step = steps[i];

  // Run the step's setup, then wait for its target to appear.
  useEffect(() => {
    if (!step) return;
    step.before?.();
    setBox(null);
    let tries = 0;
    const timer = window.setInterval(() => {
      const el = document.querySelector<HTMLElement>(step.target);
      tries++;
      if (el && el.getBoundingClientRect().width > 0) {
        el.scrollIntoView({ block: "nearest", inline: "nearest" });
        const r = el.getBoundingClientRect();
        setBox({ x: r.left, y: r.top, w: r.width, h: r.height });
        window.clearInterval(timer);
      } else if (tries > 30) {
        // Not on screen: go on without it.
        window.clearInterval(timer);
        setI((n) => (n === i ? n + 1 : n));
      }
    }, 60);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [i]);

  // Follow the target when the window changes size.
  useLayoutEffect(() => {
    if (!step) return;
    const onResize = () => {
      const el = document.querySelector<HTMLElement>(step.target);
      if (!el) return;
      const r = el.getBoundingClientRect();
      setBox({ x: r.left, y: r.top, w: r.width, h: r.height });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [step]);

  useEffect(() => {
    if (i >= steps.length) onDone();
  }, [i, steps.length, onDone]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onDone();
      else if (e.key === "ArrowRight" || e.key === "Enter") setI((n) => n + 1);
      else if (e.key === "ArrowLeft") setI((n) => Math.max(0, n - 1));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onDone]);

  if (!step || !box) return <div className="tour-shield" />;

  const pad = 6;
  const hole = { x: box.x - pad, y: box.y - pad, w: box.w + pad * 2, h: Math.min(box.h + pad * 2, window.innerHeight * 0.7) };
  const W = 320;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let side = step.side ?? "bottom";
  // Flip when there's no room on the asked-for side.
  if (side === "right" && hole.x + hole.w + W + 16 > vw) side = "bottom";
  if (side === "bottom" && hole.y + hole.h + 200 > vh) side = "top";
  if (side === "top" && hole.y < 200) side = "bottom";
  const pos: React.CSSProperties =
    side === "right"
      ? { left: hole.x + hole.w + 12, top: Math.max(12, Math.min(hole.y, vh - 240)) }
      : side === "left"
        ? { left: Math.max(12, hole.x - W - 12), top: Math.max(12, hole.y) }
        : side === "top"
          ? { left: Math.max(12, Math.min(hole.x, vw - W - 12)), top: hole.y - 12, transform: "translateY(-100%)" }
          : { left: Math.max(12, Math.min(hole.x, vw - W - 12)), top: hole.y + hole.h + 12 };

  return (
    <div className="tour" role="dialog" aria-label={tr("Welcome tour")}>
      <div className="tour-shield" onClick={(e) => e.stopPropagation()} />
      <div className="tour-hole" style={{ left: hole.x, top: hole.y, width: hole.w, height: hole.h }} />
      <div className="tour-note" style={{ ...pos, width: W }}>
        <div className="tour-count muted small">
          {tr("{v0} of {length}", { v0: i + 1, length: steps.length })}
        </div>
        <h3>{step.title}</h3>
        <p>{step.body}</p>
        <div className="tour-buttons">
          <button className="link" onClick={onDone}>
            {tr("Skip the tour")}</button>
          {i > 0 && <button onClick={() => setI(i - 1)}>{trc("go back", "Back")}</button>}
          <button className="primary" onClick={() => setI(i + 1)} autoFocus>
            {i === steps.length - 1 ? tr("Done") : tr("Next")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Asked once when a new, empty library opens. */
export function TourOffer({ onAnswer }: { onAnswer: (yes: boolean) => void }) {
  return (
    <div className="modal-backdrop">
      <div className="modal tour-offer" role="dialog" aria-label={tr("Welcome to StudyAid")}>
        <h2>{tr("Welcome to StudyAid")}</h2>
        <p>
          {tr("Want a quick look around? StudyAid can add a small sample subject, with notes, a graph, flashcards and practice questions, and point out where everything is. It takes about a minute, and you can delete the sample whenever you like.")}</p>
        <div className="dialog-buttons">
          <button onClick={() => onAnswer(false)}>{tr("Start with an empty library")}</button>
          <button className="primary" onClick={() => onAnswer(true)} autoFocus>
            {tr("Show me around")}</button>
        </div>
      </div>
    </div>
  );
}
