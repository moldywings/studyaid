# StudyAid

A desktop study app that keeps your notes, PDFs and flashcards organized by subject and topic, and helps you learn
them with spaced repetition. It works offline. AI features are optional extras that use your own AI provider, with
strict spending limits.

Your library is a **vault**: an ordinary folder of plain files. Notes are Obsidian-flavoured Markdown, so you can open
the same folder in Obsidian, and everything stays readable even without the app.

## What works today

- **Library:** subjects, topics and subtopics (folders), each with its own overview note. Create, rename and move to
  trash from the sidebar or its right-click menu. Drag topics to put them in any order, or onto another topic to move
  them inside it.
- **Notes:** Obsidian-style Markdown with `[[wikilinks]]` (aliases, headings), image embeds, `==highlights==`,
  `%%comments%%`, `#nested/tags`, callouts, `$math$` and `$$display math$$` (KaTeX), footnotes, task lists and
  tables. Clicking a link to a note that doesn't exist offers to create it. Notes autosave.
- **PDFs:** import PDFs and images into a topic (button, or drag files onto a topic in the sidebar), read them in the
  built-in reader, select text and turn it into a flashcard that links back to its page. Jump to a page by typing it
  (<kbd>Ctrl</kbd>+<kbd>G</kbd>), with the arrows, or from the PDF's own contents panel; links inside the PDF work
  as they do in other readers. Highlight in four colors
  and add notes; they're saved in the PDF itself, so other PDF apps show them too, and a Highlights panel lists them
  and can copy them all into a note. With AI connected, "Annotate" highlights the key ideas, definitions and examples
  and writes a short summary of each section, all of which you can change.
- **Web pages and videos:** "Add link" saves a web page as a note with its text, tables and pictures, so you can
  read it, search it and make cards from it offline. A YouTube video is saved with its transcript, each paragraph
  starting with a link to that moment; the video plays in the note (that part needs internet), and timestamp links
  in any note or card jump to the moment. If YouTube has no captions for a video, paste its transcript instead.
- **Flashcards:** write cards by hand (Markdown and math on both sides), one readable file per card. Study them with
  spaced repetition (Again / Hard / Good / Easy, keys 1 to 4). Cards you miss come back in the same session.
  When you've studied everything that's due, the same button offers "Practice all", which goes through a topic's cards
  any time without touching their schedule.
- **Questions:** multiple choice, true/false, short answer, fill in the blank, and math problems whose numbers change
  every time (generated on your computer, checked to the decimal places you choose). Quiz a topic one question at a
  time, checked as you go.
- **Fair grading:** your AI and the tutor grade whether you understand it, not whether you used the same words. Typos,
  synonyms and small slips don't make an answer wrong; vague or missing ideas do. Switch to exact grading in Settings >
  AI when wording matters.
- **Exams:** pick topics and a number of questions, answer them all with no timer, and get everything graded at the
  end, with each mistake explained and linked to its topic. Upload your own quizzes and exams with their answer keys
  (PDFs, scans or photos) and take them the same way; past exams are kept in a folder of their own, apart from the
  ones made from your questions. Upload homework or tests your teacher has already marked: they aren't graded again,
  your AI just notes which problems you got right and wrong and why. Pick an exam you uploaded earlier as the answer
  key and the problems are matched to it instead of added twice. With AI, a new exam can include fresh problems written like the
  ones on your past exams, with the numbers and details changed. A weak-areas view shows which topics and questions
  you miss most, grouped by subject and topic, with the reasons you lost marks.
- **Projects:** from a topic's Quiz page or the Exams page, ask your AI for a project, like a course assignment: say what
  you want in your own words and pick the kind (programming, CAD or other), language or program, difficulty and size.
  It comes with requirements, a rubric and, where they help, starter code, test cases, a spec list or a 2D drawing with
  dimensions. Do it in your own tools, hand in your files (source files or a .zip; for CAD your part file plus an
  exported STEP or STL and screenshots), and it's graded against the rubric. The app measures STEP and STL files
  itself (overall size, hole diameters); native Fusion, NX and SolidWorks files are kept but can't be read. Hand in
  again for a better grade; every grade is kept, and rubric lines you lose marks on show up in Weak areas.
- **Graph and prerequisites:** a graph of your topics like Obsidian's (<kbd>Ctrl</kbd>+<kbd>G</kbd>): dots float and
  settle, and you can drag, pan, zoom and hover to see what's connected. Search it, filter it by folder, and tune its
  look, physics and orientation (free, bottom up from the foundations, or middle out); the layout is saved. Lines show links, prerequisites (arrows) and
  related topics, and dashed lines suggest topics that talk about the same things (worked out on your computer, no
  AI); link them or dismiss them. Color the graph by how well you know each topic, or zoom into one topic to see a
  map of its key ideas (AI). Mark prerequisites (Calculus 1 before Calculus 2); they're saved as a property Obsidian
  shows too, chain together, and loops are refused. See a topic's chain from foundations to advanced, take a "Review
  prerequisites" exam (direct or the whole chain, past exam problems included), and get a hint when a weak topic's
  prerequisites are weak too.
- **Share topics:** save a topic and everything in it (notes, PDFs, flashcards, questions, exams, links) as one
  `.studypack` file to send to a classmate. They double-click it to add it to their library. Your graded work,
  imported chats and review history stay with you.
- **Graphs and charts in notes:** write `y = x^2 - 3` in a `plot` block and get a graph you can drag, zoom and
  trace, with intercepts and intersections marked. Any other letter becomes a slider. A `chart` block draws a bar,
  line or scatter chart from the table above it. Both stay plain text, so they work in cards, questions and
  templated problems too.
- **Backups and version history:** the whole library is backed up every day (or as often as you like) into
  StudyAid's own folder, and any backup can be restored in one click. Every note keeps earlier versions under
  History, where you can compare them with the note now and put one back.
- **Stats and streaks:** time studied, cards reviewed, questions answered and accuracy over time, a calendar of the
  days you studied, and your streak in the sidebar.
- **Welcome tour:** a new library offers a small sample subject and a one-minute tour of where everything is.
- **Chats with other AIs:** studied with ChatGPT? Paste the chat (or its share link) into "Import chat". Your AI
  finds what you struggled with and what you got right, saves the chat as a note, and those points count in your
  weak areas, with cards or practice questions on them a click away.
- **AI (optional, your own provider):** connect Claude, OpenAI, Gemini, OpenRouter or a free local model through
  Ollama. Generate flashcards or practice questions from a note, a PDF page or a selection (you pick which to keep),
  select text to have it explained more simply, with an example, or with an analogy, have written answers and photos
  of handwritten working graded, and have an uploaded exam and its key read into questions for you to check. A required monthly cap (default $5) is checked
  before every request, so it is never overshot; there's an optional daily limit and a spending bar.
- **Tutor (AI):** press **Learn** on a topic and say what you want to be able to do. The tutor reads your notes,
  PDFs and past answers, asks a few questions to find where your understanding is solid and where it runs out, then
  plans the shortest route to your goal and shows it as a map. It teaches from your own material first (you pick
  which notes and PDFs, a whole textbook included), in its terms and order, citing pages, and only goes beyond it
  where it doesn't cover something. Link the pages of a textbook a topic is on ("📖 Link pages" in the reader or on
  the topic page, or write `[[Textbook.pdf#page=40-48]]` in the topic's overview) and the tutor reads those first. It teaches one step at a time: you predict, it
  explains, and a question checks it landed. Answer with how sure you are (a colored slider), think out loud (typed or spoken), or say you don't know;
  steer it at any time, ask a quick side question about a selection, or tell it you already know a step. Its words
  stream in as it writes, it keeps a short learner profile per topic that you can read and edit, and lessons are
  saved as notes in the topic. Long lessons are condensed automatically, the start of each lesson is cached so
  turns stay cheap, and every request goes through the same spending cap. Its instructions can be changed in
  Settings.
  The tutor also shows things: diagrams it draws (and checks by looking at them before you see them), small
  interactive demos that run in a sealed-off frame with no internet, pages of your textbook or your own pictures with
  arrows and boxes on them, plots, and Mermaid diagrams. As it teaches, the ideas it taught are saved as short
  statements with where they came from, matched against ones you already have, and shown as small dots in the graph
  ("Ideas taught in lessons"), with lines along the chains of reasoning. A topic's **💡 Ideas** page lists them,
  takes more from the topic's notes, deletes them one by one or by source, and starts a lesson on the ones you tick;
  you can also pick dots in the graph and start a lesson on those.
- **Review with the tutor:** what the tutor taught you comes back the next day, then after longer and longer gaps while
  you remember it, on the same kind of schedule as your flashcards. **✦ Review** on a topic, or the yellow **⚠** button
  in the sidebar, starts a session: tick the topics to cover, leave out anything you don't want, and pick a length.
  Sessions stay that length when reviews pile up, mixing in more lessons instead, and prerequisites always come first.
  After each problem you see when it comes back and can change that. The yellow buttons (one for flashcards, one for
  the tutor) stay until everything due is reviewed.
- **Practice with the tutor:** press **✦ Review** on a topic and choose **Practice anything** (or start from a weak area, after an exam for what you missed,
  on ideas ticked on a topic's Ideas page, or on dots picked in the graph). The tutor sets problems one at a time,
  weakest ideas first: recalling an idea from a new cue, telling it apart from a look-alike, then putting several
  together, with problems worked backwards and claims whose premises you check. It commits to the solution before you
  start and shows it when it concludes; ask for a hint at any point. Answer in words, on a **drawing pad** (sketches,
  graphs, labeling a figure it showed), or in **JavaScript** that runs against its tests in a sealed-off box with no
  internet and a 3-second limit. **Next problem** keeps it going. On the Ideas page, **🃏 Cue cards** makes flashcards
  that cue each idea several ways.
- **Dictation:** 🎙 or <kbd>Ctrl</kbd>+<kbd>D</kbd> in any lesson box. It uses your AI provider (OpenAI, Gemini), the
  system's speech recognition, or Deepgram with your own key. Offline dictation isn't built in.
- **Web research for the tutor** (off by default): with a Tavily, Brave Search or Exa key, the tutor can search the web
  and read pages when your library doesn't cover something, and says when it does.
- **Molecules, music and TikZ:** code blocks marked `smiles` draw a molecule, `abc` draws sheet music with a Play
  button, `mermaid` draws a diagram, and `tikz` draws a LaTeX picture using LaTeX on your computer (desktop app,
  if LaTeX and dvisvgm are installed). The tutor uses them when they're turned on in its settings.
- **Tabs:** they work like a web browser's. Clicking around a main topic stays in the tab you're in, with Back and
  Forward (the arrows, <kbd>Alt</kbd>+<kbd>←</kbd>/<kbd>→</kbd>, or a mouse's side buttons), and something in another
  main topic gets a tab of its own. Middle-click, <kbd>Ctrl</kbd>+click, or right-click and "Open in new tab" opens
  almost anything in the background. Right-click a tab to close it, the others, those to the right, or all of them
  (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>W</kbd>).
- **Assistant:** a chat panel (<kbd>Ctrl</kbd>+<kbd>J</kbd>) that takes requests in your own words, such as
  "re-organize these topics" or "quiz me on cells". It shows its plan first, changes nothing until you approve, and
  every change can be undone.
- **PowerPoint and Word:** import slides and documents as notes with their text, pictures, tables and speaker
  notes, plus an exact PDF copy when LibreOffice is installed. Word files can be uploaded as exams too.
- **Scans and photos:** turn photos of pages into a searchable PDF, or add the text to a scanned PDF, read on your
  computer (no AI, no cost). The text can be selected, copied and searched.
- **Search:** offline search across notes, cards, file names and the text inside PDFs (<kbd>Ctrl</kbd>+<kbd>K</kbd>).
- **Look and feel:** a quiet Obsidian-like layout with tabs, dark and light themes, accent color, text size and line
  spacing.

See [docs/DESIGN.md](docs/DESIGN.md) for the file formats, the architecture and the plan for the next milestones.

## Installing

Download the installer for your computer from the [latest release](https://github.com/moldywings/studyaid/releases/latest).
StudyAid checks for new versions when it starts and offers to update itself. The installers aren't code-signed yet:
on Windows choose "More info" then "Run anyway", and on a Mac right-click the app and choose Open the first time.

## Running from source

You need [Rust](https://rustup.rs), Node.js 22+ and the
[Tauri system dependencies](https://v2.tauri.app/start/prerequisites/) for your platform.

```sh
npm install
npm run tauri dev      # run the desktop app with live reload
npm run tauri build    # build an installer for this computer
```

To click through the screens without the desktop app, run `npm run dev` and open http://localhost:1420. The browser
preview uses a built-in sample vault held in memory, so nothing is saved.

## Tests

```sh
cargo test -p studyaid-core   # vault, notes, cards, scheduling and search
npm run typecheck
```

## Project layout

```text
crates/studyaid-core/   the vault, file formats, spaced repetition and search (plain Rust, no UI)
src-tauri/              the desktop shell: exposes the core to the UI as commands
src/                    the React UI
docs/DESIGN.md          design notes and roadmap
docs/RELEASING.md       how to publish a version (and how auto-update works)
```
