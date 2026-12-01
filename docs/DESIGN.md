# StudyAid design notes

The approved feature list lives in the project's planning doc. This file records how the app is built and in what
order the features arrive.

## Stack

- **Rust + [Tauri 2](https://v2.tauri.app)** for the desktop app. Tauri also targets iOS and Android, so the mobile
  version can reuse this code.
- **React + TypeScript + Vite** for the UI, rendered in the system webview.
- **`studyaid-core`**, a plain Rust crate with all the logic (files, formats, scheduling, search). It has no UI or
  Tauri dependency, so it is unit-tested on its own and can be shared with the mobile app.

## The vault

Everything lives in one folder the user picks. It stays readable in any text editor and opens cleanly in Obsidian.

```text
My Vault/
  .studyaid/                  app data: trash/, reviews.jsonl (the review log)
  .obsidian/                  ignored if present
  Biology/                    a subject (top-level folder)
    Biology.md                the subject's overview note ("folder note")
    Cell Biology/             a topic; topics nest without limit
      Cell Biology.md
      Lecture 3.pdf           imported material sits next to the notes
      Cards/                  flashcards, one file per card
        powerhouse-3f2a9c1d.md
      Questions/              (milestone 2) practice questions, one file each
```

- **Topics are folders.** Hidden folders (starting with `.`) are skipped. `Cards` and `Questions` are reserved names
  inside a topic.
- **A topic's overview** is the note named like its folder (`Cell Biology/Cell Biology.md`). Links to a topic open its
  page.
- **Links** follow Obsidian's rules: an exact path first, then the file with that name closest to the linking note,
  then a topic of that name.
- **Writes are atomic** (temp file + rename), and every path from the UI is checked so it can't leave the vault.
- **Deleting** moves things to `.studyaid/trash/<time>/`, keeping their place so they can be restored.
- **Settings that belong to the computer** (theme, last vault) are stored in the OS config folder, not the vault.

### Flashcard files

```markdown
---
id: 3f2a9c1d-6c1e-4d8e-9a57-1f0b8c1c2b4e
type: flashcard
created: 2026-12-01
source: "[[Lecture 3.pdf#page=4]]"
due: 2026-12-04
interval: 3
ease: 2.5
reps: 2
lapses: 0
last_reviewed: 2026-12-01
---
What is the powerhouse of the cell?

---

The **mitochondria**.
```

The front is everything before the first line that is exactly `---`; the back is everything after it. Properties are
flat so Obsidian shows them as ordinary properties. Unknown properties are preserved when the app rewrites the file.
One file per card keeps sync conflicts small (they can be merged per card).

### Scheduling

An SM-2 style scheduler with four buttons (`crates/studyaid-core/src/srs.rs`): new cards go to 1 day (Good) or 4 days
(Easy); learned cards grow by their ease factor; Again resets the card to today and lowers its ease (floor 1.3).
Reviews made late use the real gap. Every answer is appended to `.studyaid/reviews.jsonl`, which will feed study stats
and the weak-areas view. A switch to FSRS can come later without changing the card format beyond adding properties.

**Practice** ("Practice all" on a topic) goes through every card in the topic and its subtopics, shuffled, at any
time. It never changes a card's schedule: answers only go into the review log, marked `"practice": true`, so stats can
use them without affecting what's due.

### Rendering

Notes are rendered with markdown-it plus small plugins for Obsidian syntax and KaTeX for math. **Raw HTML in notes is
not rendered**, so a note pasted from the web can't run scripts inside the app (which has access to your files).
Mermaid and plugin blocks such as Dataview are shown as labelled code for now. Web links open in the system browser.

## Roadmap

Each milestone is a pull request (or a few) that leaves the app usable.

1. **Library, notes, PDFs and flashcards** (this PR): vault, topic tree, notes, PDF reader, cards made by hand and
   from PDF selections, spaced repetition, search, settings.
2. **Bring-your-own AI, with spending safeguards first.** Provider setup (Claude, OpenAI, Gemini, OpenRouter sign-in,
   Ollama), keys in the OS keychain, a required monthly cap with a low default, a worst-case cost check before every
   request so the cap is never overshot, an optional daily limit, request size limits, rate limiting with at most 2
   retries and a loop pause, confirm-and-cancel for big jobs, spending tracked from provider-reported usage, and setup
   guidance for a provider-side limit. Then: AI card generation, "Explain this", topic summaries.
3. **Questions and exams:** question files (multiple choice, true/false, short answer, fill in the blank), templated
   problems with locally generated values, quiz mode, exam mode (pick topics and count, graded at the end), photo
   grading, the weak-areas view.
4. **Import and annotation:** photos to searchable PDFs (local OCR), PowerPoint and Word import, PDF highlights and
   notes, AI annotation, web pages and YouTube transcripts.
5. **Graph and prerequisites:** the Obsidian-style topic graph, suggested links from a local model, prerequisite chains
   and prerequisite review exams.
6. **Tutor, graphing and the rest of the first version:** hints-first tutor that cites your notes, function plots and
   charts, backups, version history, stats, the welcome tour.
7. **Later:** study packs, sync through your own Google Drive / Dropbox / OneDrive, mobile, code-signed installers.
8. **Maybe:** FSRS as an optional scheduler next to SM-2 (a setting, per vault). Each card would gain FSRS
   properties (`stability`, `difficulty`); the review log already holds what's needed to fit FSRS parameters to
   your own history.
