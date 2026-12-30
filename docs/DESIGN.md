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
  .studyaid/                  app data: trash/, reviews.jsonl and attempts.jsonl (what you answered),
                              order.json (topic order), moves.jsonl (topic moves and renames)
  .obsidian/                  ignored if present
  Biology/                    a subject (top-level folder)
    Biology.md                the subject's overview note ("folder note")
    Cell Biology/             a topic; topics nest without limit
      Cell Biology.md
      Lecture 3.pdf           imported material sits next to the notes
      Cards/                  flashcards, one file per card
        powerhouse-3f2a9c1d.md
      Questions/              practice questions, one file each
    Exams/                    exams you upload (see "Uploaded exams")
      My exams/
        Unit 3 quiz/          the paper, its answer key, a note and Questions/
      Past exams/
```

- **Topics are folders.** Hidden folders (starting with `.`) are skipped. `Cards` and `Questions` are reserved names
  inside a topic. A folder named `Exams` is a topic's exams (not a topic) once it holds `My exams` or `Past exams`.
- **Topic order.** Folders have no order of their own, so the order you set by dragging in the sidebar is kept in
  `.studyaid/order.json` as a list of names per folder. Obsidian ignores it and sorts by name. Topics not in a list
  (new, or made outside the app) come after the listed ones, by name. Dragging onto a topic moves it inside; moves and
  renames are appended to `.studyaid/moves.jsonl`, so history logged under the old path still counts for the topic.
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

**Practice** (offered when a study session ends, and shown in place of Study on a topic when nothing is due) goes through every card in the topic and its subtopics, shuffled, at any
time. It never changes a card's schedule: answers only go into the review log, marked `"practice": true`, so stats can
use them without affecting what's due.

### Question files

```markdown
---
id: 6f0e…
type: question
kind: template          # multiple-choice, true-false, short-answer, fill-blank or template
created: 2026-12-01
decimals: 1             # templates: decimal places the answer is checked to
unit: km/h
---
A car travels {{d}} km in {{t}} hours. What is its average speed?

## Variables
- d: 60 to 300 step 10
- t: 2 to 5
- v = d / t

## Conditions
- v < 120

## Answer
d / t

## Explanation
Speed = distance ÷ time = {{d}} ÷ {{t}} = {{v}} km/h.
```

- **Multiple choice** lists choices as a task list under `## Choices` (`- [x]` marks the right ones; several ticked
  means "select all that apply"). Choices are shuffled each time, except "all of the above" style ones.
- **True/false** and **short answer** put the answer under `## Answer`. **Fill in the blank** writes blanks inline as
  `{{answer|other accepted answer}}`.
- **Templates** (math problems) get fresh numbers each time, generated on the computer: `name: a to b [step s]`,
  `name: one of 2, 3, 5`, or a derived `name = formula`, retried (up to 500 times) until every condition holds.
  Placeholders `{{formula}}` in the prompt and explanation are filled in. The calculator (`expr.rs`) has + − × ÷ ^,
  comparisons, `and`/`or`/`not`, implicit multiplication (`2x`), the usual functions (including degree versions
  `sind`, `cosd`, `tand`), `pi` and `e`. A seed picks the version, so the same seed always grades the same way.
- **Grading** is local for everything except short answers: numbers within half a unit of the last checked decimal
  place (fractions like `3/4` and thousands separators accepted), blanks ignoring case, articles and punctuation.
  Short answers and photos of handwritten working are graded by the stronger AI model, or self-marked without AI.
  A blank or number that doesn't match gets a second look from that model (typos, synonyms, units, rounding); if it
  can't be reached, the local result stands.
- **How strict:** every AI grader and the tutor share one standard (`ai/grading.rs`), picked in Settings > AI:
  "Understanding" (the default: wording and slips don't matter, gaps and vague answers do) or "Exact answers" (no
  second look either). An answer is right from a score of 0.7. Projects are graded by their own rubric.
- Every answer is appended to `.studyaid/attempts.jsonl` with the question, its topic, the score and, in an exam, the
  exam's id. The **weak-areas view** ranks topics and items by accuracy over the last 90 days, with answers halving
  in weight every 30 days, from both this log and the flashcard review log.

### Exams

- **Generated exams** pick questions from the chosen topics (round robin across topics so each is represented, no
  repeats), show them all at once with no timer, and grade at the end. They aren't stored as files: each run is in
  the attempts log under its id, which is how the Exams page lists past runs and offers "Retake these questions".
- **Uploaded exams** each have a folder `Topic/Exams/My exams/<name>/` (or `Past exams/`, kept apart as a folder of
  their own) holding the paper and answer key as uploaded, a note (`type: exam`, `created`, and `paper:`/`key:` lists
  naming which files are which) and a `Questions/` folder in the usual format. Their questions also carry `number`
  (as printed) and `covers` (the topic each tests, so mistakes are filed there). They stay out of the topic's own
  question pool and the sidebar tree. Choices keep the paper's order.
- **Reading an exam** (`ai/tasks.rs::exam_request`): the paper and key are read in the app with PDF.js. Pages with
  text are sent as text; scanned or handwritten pages and photos are sent as pictures (at most 1,600 px, at most 20
  per request) and labeled in the text ("key picture 2") so the model can match them. The stronger model copies each
  question, takes the answer from the key by number (or works it out and says "Not in the answer key"), chooses a
  kind and files it under one of the topic's subtopics. Questions with a single numeric answer become templates with
  no variables, so they're checked automatically. Anything that can't be marked automatically becomes a short answer
  rather than being dropped, and the student checks every question before it's saved. Runs of an uploaded exam use
  the id `<exam folder>#<time>`.
- **Graded work** is an uploaded exam whose note has `graded: true`: the paper is the student's own work, already
  marked by the teacher. Its main purpose is finding weak areas, so it is never graded again: the model reads each
  problem's `myAnswer`, the teacher's `earned`/`possible` marks (a problem with no mark counts as full marks), the
  teacher's comments, and `why` marks were lost. The paper can name an exam uploaded earlier as its answer key
  (`key-exam: "<exam folder>"` in its note, set when uploading or on the exam's page). The key's saved problems are
  then sent as `<key_questions>`, and a paper problem that is one of them comes back with `sameAs` (the key's number)
  and no question text: no copy is made, and the marks are logged against the key's own question. Each mark is
  logged as one run of the paper (`<exam folder>#graded-<time>`, score = earned / possible, right only with full
  marks, plus `why` and `myAnswer` in `attempts.jsonl` for the tutor to read later), and a "My marks" table with a
  "Why I lost marks" column goes into the paper's note.
- **Weak areas** are grouped by subject, then topic (weakest first). Each topic opens to the problems and cards
  missed there, with the reason marks were lost and the graded paper it was missed on, and the graded papers filed
  under that topic (date, score, problems lost).
- **Problems modeled on past exams** (`ai/tasks.rs::modeled_request`): when the topics picked for a new exam (or their
  subtopics) have uploaded, past or graded exams, exam setup offers to have the stronger model write new problems
  like them. It gets the exams' problems as numbered examples (alternating between exams, up to about 40,000
  characters) and writes each new problem from one example, keeping its kind, structure, skill and difficulty but
  changing the specifics, preferring templates for numeric problems so the numbers change on every attempt. The new
  problems are saved in their topics' question pools with `source` linking to the exam they follow, and make up part
  of the exam; the rest come from the pool as usual.

### AI

Bring your own provider: Claude, OpenAI, Gemini, OpenRouter (all with an API key) or Ollama (local, free, no key).
The request shapes, prices, spending record and guard live in `crates/studyaid-core/src/ai/` and have no network
code; `src-tauri/src/ai.rs` sends the requests. Keys go to the OS password storage (`keyring`), never into a file;
if a computer has none, a key is kept in memory for the session only.

Every request takes the same path (`ai.rs::run`):

1. **Size check.** The input is estimated on the high side (2.5 bytes per token). Over 30,000 tokens is refused with
   a message to select less; nothing is silently truncated.
2. **Worst-case cost.** Input estimate times the input price, plus the output limit (`max_tokens`) times the output
   price. Gemini gets double the output allowance because its thinking may not be capped by the output limit.
3. **Guard** (`ai/guard.rs`). Refuses if this month's recorded spending + requests still in flight + the worst case
   would pass the monthly cap (or the daily limit), if 12 requests were already made in the last minute, or if the
   same request repeats 4 times in 2 minutes (which pauses AI until resumed in Settings). Paid models can't be used
   without a cap or without a known price.
4. **Send**, then **record** the provider-reported token usage in `ai-usage.jsonl` (app data folder) *before*
   releasing the reservation, so spending is never uncounted. If the record can't be written, AI pauses.
5. **Check the answer.** Structured answers (cards) use the provider's JSON-schema mode where it has one and are
   validated either way; a malformed answer, a rate limit or a server error gets at most 2 automatic retries, each of
   which goes through the guard again. Cut-off or refused answers are reported, not retried.

Prices: built in for Claude models; read from OpenRouter's model list; entered by the user for OpenAI and Gemini
models (their price lists change too often to hard-code). Ollama is free and doesn't count toward the cap.

All providers get the same model-neutral instructions (`ai/tasks.rs`). The cheaper "fast" model does cards,
questions and explanations; the "smart" model grades written answers and photos of working, and reads uploaded
exams. Pictures go to every provider in its own format; the 30,000-token text limit doesn't count them, but a
request carries at most 20 (and a graded answer at most 4 photos). Generated cards are only saved after the user
picks which to keep, as ordinary card files with a `source` link. Big jobs (worst case over $0.10 or a quarter of
what's left) ask for confirmation, and jobs that could pass the limit aren't sent.

### Assistant

A chat panel (the **✦ Assistant** button at the top right, or <kbd>Ctrl</kbd>+<kbd>J</kbd>) where you ask for things in
your own words: "re-organize these topics", "quiz me on cells", "add a summary to this note". Each message sends the
library's outline (every topic, note and file by path, with each topic's own note), what's open (with a note's
text), and the recent conversation, cut to fit the size limit, to the smart model (`ai/assistant.rs`). The model
answers with a short reply and a list of steps from a fixed set:

- library changes: `create_topic`, `create_note`, `append_note`, `edit_note`, `rename`, `move`, `reorder`, `trash`.
  `edit_note` replaces a passage copied from the note (`text`) with `answer` everywhere it appears, skipping places
  already inside a `[[link]]`; an empty `text` rewrites the whole note. The plan shows how many places change, or
  that the text isn't there, before anything is written, and Undo puts the old text back;
- things to open: `open`, `study`, `quiz`, `exam`, `make_cards`, `make_questions` (the last two open the usual
  card or question writer, so its own confirm and review still apply);
- new study items: `add_card` (front in `text`, back in `answer`) and `add_question` (multiple choice when `names`
  lists choices, true/false for a true or false answer, else short answer), each into the topic in `parent`, so the
  assistant can turn what it has read into cards placed under the right topics. Undo trashes them;
- `look` at a note, topic or PDF (`look.rs`): the app fetches it and asks again with what it saw in a
  `<looked_at>` block, up to 3 rounds of at most 8 looks. A note comes with its links and where they go; a topic with
  its own note (the overview page), its prerequisites, related topics, what needs it, what's inside it and its own
  flashcards and practice questions (so it doesn't add duplicates); a PDF with its text (read on the spot if it
  hasn't been yet); or any text file. So the assistant never has to ask you to paste something that's already in your library.

Nothing in the library changes until you approve. The app first tries the steps in order against a model of the
library (`src/lib/assistant.ts`), so a step that can't work (a missing topic, a name that's taken, a topic moved into
itself, a topic's own note moved on its own) is shown struck through with the reason. Unticking a step re-checks
the steps after it. "Make N changes" runs them through the same commands the sidebar uses, stopping at the first
failure, and keeps an undo record: creations go to the trash, renames and moves go back (to the same place among
their siblings), orders and note text are restored, and trashed items come back from `.studyaid/trash`. Open tabs
follow moved items. Steps that only open something run straight away. A chat whose messages could cost more than
$0.10 each asks once.

### Tabs

Each tab keeps a history of pages (`src/lib/tabs.ts`). Opening something follows one rule: from a topic's page, things
in the same main topic (the top-level folder) open in place and anything else opens a new tab, or switches to the tab
already showing it. Library-wide pages (weak areas, stats, the full graph, settings) belong to no main topic, so they
get their own tab from a topic, and what you click in them opens in place. Asking for a new tab (middle-click,
Ctrl+click, the right-click menu) opens it in the background beside the current one; `src/lib/newTab.ts` handles that
once for every element marked `data-nav`, so anything new that opens something only needs that attribute.

Only the active tab's view is mounted, so exams and on-screen quizzes underway live in `src/lib/pageSession.ts` (with
`examSession.ts` and `quizSession.ts`), under their page's visit: switching tabs or going Back and Forward keeps the
answers. When the page is about to go for good (closing the tab, switching library, closing the window, an update's
restart) partway through, the app asks, as for a lesson: **Save and exit** grades and logs only what was answered,
**Scrap it** leaves nothing recorded. Quiz answers are logged as they're checked, with the quiz's id (`quiz`), and
scrapping removes those lines from `attempts.jsonl` (`forget_quiz`); an exam's are only logged once graded. Following a
link never drops an unfinished one from a tab's history; the link opens in a new tab instead.

### Searchable PDFs (OCR)

Photos and scanned pages are read on the computer with Tesseract (tesseract.js, WebAssembly, in the app window). The
engine and the English model ship with the app (copied to `public/tesseract/` by `vite.config.ts`), so it works
offline and costs nothing. `src/lib/searchable.ts`:

- **Photos to a PDF** (topic page, or a topic's or photo's menu in the sidebar): each photo, scaled to at most 2,400
  pixels, is read and becomes a page (pdf-lib): the photo as JPEG, with every word laid over it as invisible text
  sized to its box along the line's baseline. Saved with `add_file` (never overwriting); the photos are kept unless
  you choose to trash them.
- **Scanned PDFs**: the reader counts pages with almost no text and offers "Read the text"; so does a PDF's menu.
  Those pages are rendered, read, and get the same invisible text, placed with PDF.js's page coordinates (so
  rotated and cropped pages line up). The rest of the PDF is untouched. `replace_file` keeps the original in the
  trash; page links and card sources keep working since the file keeps its name.

Text that can't be written in the PDF's built-in font (outside Latin-1) becomes `?` in the hidden layer.

**PDF text in search.** The app reads each PDF's text with PDF.js in the background (after the library loads) and
saves it in `.studyaid/pdf-text/<size>-<modified>.json`. Naming by size and time rather than path means moves and
renames keep it, and a changed PDF is read again; text for PDFs that are gone is cleared out. Search looks through
it and opens a PDF at the page that matched.

### PowerPoint and Word

Importing a `.pptx` or `.docx` (or "Make a note from it" on one already in the library) keeps the original and
makes a note from it, in the window (`src/lib/office.ts`):

- **PowerPoint**: the slides in order (from `ppt/presentation.xml`), each as `## Slide N: title` with its text
  (bullets keep their levels), tables as Markdown tables, pictures, and the speaker notes as a `[!note]` callout.
- **Word**: mammoth turns the document into HTML, and turndown into Markdown (headings, lists, tables, pictures).

Pictures go into the topic's `Attachments` folder (hidden from the sidebar, like `Cards`) and are embedded with
`![[...]]`, so Obsidian shows them too. Old Windows drawing formats (EMF, WMF) are skipped and counted.

When LibreOffice is installed, the desktop shell also makes an exact PDF copy beside it (`src-tauri/src/office.rs`:
`soffice --headless --convert-to pdf`, with a profile of its own so it works while LibreOffice is open, stopped after
3 minutes), and the note links to it. Word files can also be uploaded as exams and answer keys: their text and
pictures are read like a PDF's.

### PDF highlights and notes

Highlights are saved inside the PDF as standard highlight annotations (`src/lib/annotations.ts`, pdf-lib), with
the note as the annotation's contents and an appearance stream, so Preview, Acrobat, Edge and Obsidian show them
too, and highlights made in those apps show (and can be changed) in StudyAid. Before the first change in a reading
session, a copy of the PDF as it was goes to the trash; the saved PDF text (for search) is carried over, since
highlights don't change it.

The reader draws highlights itself as boxes over the page and tells PDF.js to leave highlight annotations off the
canvas (`noView` in the annotation storage), so a new or changed highlight shows at once without re-rendering the
page. A selection becomes one box per line, converted to PDF points through the page's viewport. The words under
an existing highlight are worked out from the page's text positions. The Highlights panel lists them by page, and
"Copy to a note" writes `<PDF name> highlights.md` with each excerpt quoted under a `[[file.pdf#page=N|Page N]]`
heading. Encrypted PDFs can't be changed and say so.

**AI annotation** ("✦ Annotate" in the reader, also offered when a PDF is imported): the pages' text goes to the
fast model in parts of about 20,000 characters (`crates/studyaid-core/src/ai/annotate.rs`), which answers with
passages to highlight, quoted word for word with a kind (main idea, definition, example), and a summary per section
with the section's heading. The app finds each quote on its page by comparing the text with spaces, case, curly
quotes and line-end hyphens ignored, and turns the characters it covers into one box per line; quotes it can't
find are left out and counted. Summaries become standard PDF notes (sticky notes) just left of their heading.
Everything is marked "StudyAid AI" as its author until the student changes it, so running it again replaces the
AI's earlier marks, and the Highlights panel can remove them all. The cost is worked out for every part before
anything is sent, like every other AI request. Highlights also turn into practice questions as well as cards.

Text selection in the reader uses PDF.js's end-of-content technique (`src/lib/textSelection.ts`), so in the
desktop app's web view a drag or double-click selects only the words passed over, not the whole page.

### Web pages and videos

"Add link" on a topic (or "Add a web page or video…" in the sidebar menu) saves a link as a note in the topic
(`src/lib/web.ts`). The desktop shell fetches it (`src-tauri/src/web.rs`: http and https only, a browser user
agent, at most 25 MB), so pages that don't allow other sites to read them still work.

- **A web page** goes through Mozilla's Readability (the reader mode in Firefox) to keep the article and drop menus,
  ads and cookie banners, then through the same turndown setup as Word files. The note starts with `source:` and
  `saved:` frontmatter and a "Saved from" line, keeps headings, lists, tables and links to other sites, and its
  pictures are downloaded into `Attachments`, so it reads, searches and makes cards with no internet.
- **A link to a PDF** saves the PDF itself and opens it with the offer to annotate it.
- **A YouTube video** (`src/lib/youtube.ts`) becomes a note with `video:` frontmatter, the video as `![](link)`
  (Obsidian embeds it the same way) and the transcript in paragraphs of about half a minute, each starting with a
  timestamp link such as `[1:15](https://www.youtube.com/watch?v=…&t=75)`. Captions come from YouTube's player
  data (made by people in your language first, then English, then automatic ones), in any of the three formats
  YouTube serves. When a video has none, or YouTube won't share them, the dialog asks for the transcript copied from
  YouTube's "Show transcript" panel instead.

In a note, the video plays in YouTube's privacy-enhanced player (`youtube-nocookie.com`), with "Copy link to
m:ss" for the moment it's at and "Open on YouTube". A timestamp link seeks the player when the video is on the same
note, and anywhere else (a card, another note, a question) opens the video's note at that moment. Offline, the player
is replaced by a notice and the transcript still works.

### Imported chats

"Import a chat" (on a topic, in the sidebar menu, and on the weak-areas page) takes a study chat with another AI,
such as ChatGPT walking the student through homework (`src/lib/chats.ts`). It accepts the copied chat, where lines
like "You said:" and "ChatGPT said:" split it into turns, or a ChatGPT share link: the shell fetches the page and the
chat is found in the data the page is built from (React Router's turbo-stream, older pages' `__NEXT_DATA__`, or the
rendered messages). Share links couldn't be tested against chatgpt.com from the build machine, so pasting stays the
reliable way.

The stronger model reads the chat with an outline of the topics (`ai/chat_review.rs`; long chats in parts of about
60,000 characters) and answers with a title, a summary and points: struggles (wrong answers, hints needed, repeated
questions) and strengths, each filed under a topic. The chat is saved as a note in the topic (`chat:`, `source:`,
`imported:` frontmatter, the points, then the chat itself with the other AI's headings demoted), and the points go
to `.studyaid/chats.jsonl` (one line per point, `path` = the note plus `#n`), which the weak-areas view reads like
answers: a struggle is a miss and a strength a right answer. Importing to the same note again replaces its points.
The result offers cards or practice questions made from the struggles.

### Shared topics

A topic can be shared as one `.studypack` file ("Share" on its page, or right-click it in the sidebar;
`pack.rs`). The file is a zip: `pack.json` (name, date, counts, the sidebar order inside) and `files/<Topic>/…`, the
topic's folder. It holds the material only: notes, PDFs and other files, links, flashcards, practice questions,
uploaded exams with their keys, prerequisites and key ideas. Pictures and files a note embeds from outside the topic
are added to its `Attachments`, where links by name still find them. Nothing personal goes in: graded papers
(exam folders with `graded: true`), imported study chats, and each card's review schedule and id are left out, and
answers, scores, weak areas and app data in `.studyaid/` were never in the topic's folder. The tutor's learner data
will stay out the same way.

Adding one (double-click the file, which StudyAid registers, or "Add a shared topic" in the sidebar menus) shows what
it holds and asks where to put it. A topic of the same name there gets a number ("Calculus 2", its own note renamed
with it). Every entry is checked first (no paths outside the topic, no hidden files, at most 4 GB unpacked), cards
and questions get new ids, and a failure removes what was written. A file opened while StudyAid runs is handed to
the running window (single-instance plugin; on macOS through the Opened event).

Files you add to a topic are always copied into the library, so deleting or moving the originals breaks nothing.

### Graph and prerequisites

**Prerequisites** are a `prerequisites` property in the topic's own note (`Topic/Topic.md`), a list of wikilinks,
so Obsidian shows them as an ordinary property and draws them in its graph:

```yaml
prerequisites:
- '[[Calculus 1]]'
```

A link names the topic (its folder note's name), or the note's path with the name shown
(`[[Math/Calculus 2/Series/Series|Series]]`) when two topics share a name. A link to a topic that doesn't exist yet is
kept and shown as missing. Renaming or moving a topic rewrites the links to it (`links.rs`). A topic needs what the
topics around it need (Series inherits Calculus 2's prerequisites), and a topic's chain also includes what its
subtopics need from outside it. Loops are refused when they're added, with the reason: a topic can't need a topic
inside or around it, or one that already needs it, directly or down the chain. Subtopics' needs don't count for loops
(Series in Calculus 2 can need Mechanics, which needs Calculus 1).

The topic page shows "Needs first" (only when there are prerequisites), "Leads to" and related topics, and edits
prerequisites in a small dialog. **View Requisites** maps the topics inside it and how they connect. The
**prerequisite view** lays a topic's chain out top down, foundations first, with only the topics marked as
prerequisites (not their subtopics), how well each is known, and the whole chain or direct prerequisites only.
**Review prerequisites** opens exam setup with the prerequisites ticked (whole chain or direct) and the problems from
their past and uploaded exams included next to their practice questions; modeled problems can be added as for any
exam. **Weak-foundation hints** (topic page, prerequisite view, weak areas) point out prerequisites under 70% right
when the topic itself is under 70% (both with at least 3 answers, subtopics counted).

**The graph** (`graph.rs`, `GraphView.tsx`) is its own tab (sidebar button, <kbd>Ctrl</kbd>+<kbd>G</kbd>, or "View
Graph" on a topic page). Every topic is a dot, colored by subject and sized by how much it holds (notes, files,
cards, questions); notes and PDFs can be shown as dots too. Lines: `[[links]]` in notes, cards and questions,
topics inside topics, related topics (dotted), prerequisites (arrows from the prerequisite to the topic that needs
it) and suggestions (dashed). Physics is d3-force on a canvas: drag dots, pan, scroll to zoom, hover to highlight
what's connected, click for a card (double-click opens). The panel has search (names only, accents ignored, ↑/↓ and
Enter to fly to a result), which lines and dots to show, a folder filter, color by subject or by how well you know it
(weak-areas data), and a local view of what's within 1 to 3 steps of one topic.

The engine (`src/graph/`) is the app's one graph, and the tutor's knowledge layer will be drawn by it too rather than
by a second graph. `renderer.ts` draws on one canvas with one animation loop that only redraws when something moves:
camera glides for zoom and fit, names that fade in by zoom, and soft colored regions behind subject or topic groups.
`layout.ts` builds the d3-force simulation from the settings, including orientation: free, bottom up (foundations at
the bottom, levels worked out from prerequisites, ideas and topics inside topics) or middle out (rings by level).
`settings.ts` holds the settings (display, groups, physics, orientation) with their ranges. The settings and the dot
positions are saved per library in `.studyaid/graph.json`, and positions follow moved topics.

**Suggested links** are worked out on the computer with no AI: each topic's text (notes, cards, questions, saved PDF
text) is turned into TF-IDF word weights (its 200 most telling words), topics are compared by cosine similarity, and
pairs above 0.1 that share at least two words and aren't connected yet are suggested, at most 3 per topic, with the
shared words as the reason. "Link them" writes a `related` property (a list of wikilinks, like prerequisites) in the
first topic's note; "Dismiss" is remembered in `.studyaid/links.json`. A small embedding model could replace the word
weights later without changing the rest.

**Key ideas** ("zoom into a topic"): the fast model reads the topic's material (up to 40,000 characters,
`ai/concepts.rs`) and names 5 to 15 key ideas with a one-line summary and how they connect. They're saved as an
ordinary note, `Topic/Key ideas.md` (a list of `- **Idea**: summary`, then `## How they connect` with
`- **A** → **B**: label`), and editing that note changes the map. In the graph, the ideas show as small dots around
the topic, with labeled arrows between them.

### Graphs and charts

A fenced ` ```plot ` block holds one item per line: functions (`y = …`, `f(x) = …` or a bare expression in x),
sliders (`a = 1 from -3 to 3 step 0.5`), points (`(1, 2) A`), the view (`x: -6 to 6`, `y: …`), `title:` and
`grid: off`. Any letter used other than x that isn't given a value gets a slider. Expressions are parsed by our own
small parser (`src/lib/mathexpr.ts`): implicit multiplication (`2x`, `3sin(x)`, `(x+1)(x-1)`), `|x|`, `n!`,
`sin^2 x`, odd roots of negatives, pi, e and tau. The graph is drawn on a canvas; intercepts and intersections are
found by sign changes and bisection. A ` ```chart ` block (`type: bar|line|scatter`, `title:`, `columns:`) draws the
nearest table above it as SVG. Since both are text, templated questions fill in `{{…}}` inside them like anywhere
else.

### Tutor

A lesson is a conversation with tool calls (`crates/studyaid-core/src/ai/convo.rs`), built natively for each
provider: Claude's Messages API, OpenAI-style chat completions (OpenAI, OpenRouter, Ollama) and Gemini. Requests
stream over server-sent events; the Rust side reads the body chunk by chunk, sends the visible text to the window as
`lesson-delta` events and the whole lesson as `lesson-updated` after every step. Usage is read per provider,
including cache reads and writes, and priced with each provider's cache rates (Claude: reads 0.1x, writes 1.25x;
Gemini: reads 0.25x; others: reads 0.5x). Caching: Claude gets `cache_control` on the system prompt, the last tool and
the last message (an hour with "Long"); OpenAI and OpenRouter get a `prompt_cache_key` per lesson (and 24-hour
retention on OpenAI with "Long"). The system prompt and the tool list never change during a lesson, so the start of
the prompt stays cached: probing and teaching are two parts of one prompt, and `hand_off` switches between them.

The engine (`crates/studyaid-core/src/tutor/`) decides what happens: `Lesson::request` builds the next request,
`Lesson::apply` adds the model's answer and runs its tools, and `answer`, `reply` and `already_know` take the
learner's turn. Tools: `look`, `search_library` and `learner_record` (accuracy, most-missed items with why marks
were lost, graded papers, flashcards, earlier lessons and the profile) only read; `update_profile` writes
`Topic/Lessons/Learner profile.md`; `ask_question` (multiple choice, free recall, or choose with Other; the tutor
commits to the answer and a "why" first, which the window never sees until the learner answers); `hand_off`,
`set_plan` (steps with `needs`, loops refused), `mark_step` and `finish_lesson`. When a question is asked, the other
tool results of that turn are held and go back with the answer. Multiple choice is graded on the computer; free
recall is graded by the model against its committed answer. Messages typed while the tutor works are queued and sent
with its next step; side questions go to the cheaper model with no tools, and the tutor hears about them next turn.
A cut-off answer is continued twice at most.

A lesson is two files: `Topic/Lessons/<date> <goal>.md`, a readable record rewritten after every step (frontmatter
`lesson: <id>`), and `.studyaid/lessons/<id>.json`, its state. The `Lessons` folder is hidden from the tree, can't be
used as a topic name and is left out of shared topics. When a request reaches the "condense after" size (60k tokens
by default), the earlier part is summarized by the cheaper model, cutting at one of the tutor's messages so that
about 20k tokens are kept word for word and no tool call is separated from its result; what was taken out is kept in
`<id>.archive.jsonl`. A lesson that was working when the app closed opens as interrupted, with a Continue button.
Every request goes through the spending guard like any other; a lesson waits and retries when requests come too
fast. At most three lessons work at once.

Lessons start from the learner's material. The Learn dialog lists the topic's notes and PDFs (`Vault::material`:
the topic and its subtopics, without cards, questions, exams, lessons or attachments), all ticked; the chosen ones
are named in the lesson's first message with their page counts, and the prompt tells the tutor to find where the
goal is covered there, follow the material's terms and order, cite pages, and say when it goes beyond it. `look`
takes `pages` for PDFs ("40-48", at most 60 pages, up to 30,000 characters for the tutor); a PDF too long to show
whole starts with an outline of each page's first line, so a textbook can be navigated.

Page ranges: a link like `[[Textbook.pdf#page=40-48]]` (or `#page=40-48, 60`) in a topic's own note marks the pages
the topic is on. `Vault::material` reads them (`linked_ranges`), adds a PDF kept elsewhere in the library, and puts
linked PDFs first with their `range`; the Learn dialog fills a Pages box per PDF from it, and sources reach
`create_lesson_from` as `path#page=range`. The first message then says to read those pages first and teach mainly
from them. The same link opens the reader at the range's first page and renders as "Textbook, pages 40–48". The
reader's "Link pages" and the topic page's "Link textbook pages" write such links under "## Textbook pages".
Page numbers are the PDF's own (what the reader's page box shows); a book's printed number is shown beside it.

The PDF reader draws PDF.js link annotations as its own link layer (internal destinations scroll to the page and
position; only http(s) and mailto links open outside) and shows the PDF's outline as a contents panel.

Voice input records a clip (MediaRecorder), turns it into 16 kHz mono WAV in the window, and sends it to the
provider: OpenAI's transcription endpoint (`gpt-4o-mini-transcribe`, priced at most $0.006 a minute for the guard)
or Gemini (audio in an ordinary request, 32 tokens a second). With other providers the web view's own speech
recognition is used where it exists, and otherwise the app points to the system's dictation (Win+H, Fn twice on a
Mac). macOS asks for the microphone with the text in `src-tauri/Info.plist`.

Showing things. `figure` takes an SVG (at most 200 KB, no scripts, no outside references); the engine renders it
with resvg (`tutor/visual.rs`, at most 1000 pixels and 3x) and gives the picture back with the tool result, so the
tutor sees what it drew and can redraw it before moving on. The SVG is saved in `Media/` beside the lesson note, named
by a hash of its contents, and shown in the window as an image, so nothing in it runs. `demo` takes a small HTML page
(at most 120 KB, refused if it reaches for the network). The desktop app serves it from its own `studyaid-demo:`
scheme, with a Content-Security-Policy header that allows inline code and nothing else, in an iframe with
`sandbox="allow-scripts"`; the browser preview uses `srcdoc` with the same policy as a meta tag. A small script in
the page reports errors and its height to the window, and an error goes back to the tutor as a note so it can fix
the demo. `show_image` shows a picture from the library, or a PDF page (or part of one): the engine asks the window
to render the page with PDF.js (`lesson-render-page`, answered by `tutor_rendered`, a minute at most), crops it,
draws the marks (arrows, boxes, circles and labels on a 0 to 1000 grid over the region) on it, saves it to `Media/`
and shows the tutor the marked picture. Tools the engine can't carry out itself are "outside calls": `apply` returns
`Next::Outside`, the shell runs them and `finish_outside` hands the results back.

Ideas taught. After about 16,000 characters of new teaching (what the tutor said, the "why" of answered questions and
figure captions), and when a lesson ends, the cheaper model reads the new part and returns short statements
("propositions") and chains of them (steps written as new statements or ids of existing ones), with a quote each.
It is shown the topic's existing statements and says which new ones are the same as an old one (`same_as`); on top
of that a statement is merged when its words are the same, or overlap by 85% or more (four words or longer). They are
kept in `.studyaid/knowledge.json` with their sources (lesson, note or PDF, and the quote), follow a topic when it's
moved or renamed, and can be deleted one at a time or by source. "Take ideas from this topic's notes" runs the same
extraction over the topic's notes and linked PDF pages. `known_ideas` lets the tutor read what's already there while
it probes.

In the graph they are nodes of kind `prop` (`prop:<id>`) in their topic, joined to it by a parent line and to each
other by `chain` lines, drawn as small ringed dots whose names show on hover. "Ideas taught in lessons" in the Show
section turns the layer off. Picked dots, or ideas ticked on the Ideas page, start a lesson whose first message names
them (`tutor_start` with `focus`).

Rich blocks. `mermaid`, `smiles` (smiles-drawer), `abc` (abcjs, with playback) and `tikz` fences are drawn in notes
and lessons (`src/lib/richBlocks.ts`), each library loaded the first time it's needed; the fence's text stays in the
note, so it still reads in Obsidian. TikZ runs the user's own `latex` (shell escape off) and `dvisvgm` and caches the
SVG in `.studyaid/tikz/`. The tutor is told about these only when they're on in its settings.

Practice sessions. A practice session is a lesson with `practice` set (`Vault::create_practice`, note
`Lessons/<date> Practice <what>.md`), phase `practice`, its own instructions (the "practice" prompt) and its own
tools: the reading tools, `known_ideas`, `update_profile`, `ask_question`, `figure`, `demo`, `show_image`, plus
`problem`, `conclude` and `finish_practice`. `problem` takes a mode (recall, discrimination, composition), a template
(plain, reverse, discriminate, probe_premises), the ideas it practices, the prompt, the answer kind (text, drawing or
code), a drawing's background (the id of a figure or image shown earlier) or code (starter and tests: an expression
and the expected value, compared as JSON with a small tolerance for numbers), and the solution, which is required
and kept from the window until the problem is concluded. Only one problem is open at a time. Its tool result is
held, as a question's is, and goes back filled in with whatever the learner does first: a hint request, a message,
or work. `Lesson::submit_work` takes the text, code and test results, and a drawing as a PNG, which is saved to
`Media/` and sent as a picture. `conclude` records a verdict (solved, partly, missed, gave_up) and feedback, and
reveals the solution; `finish_practice` is refused while a problem is open. Next problem and End practice are
messages from the learner. Starting points: the topic page, a weak area (its most-missed items, with why marks were
lost), an exam's misses (their prompts), ideas ticked on the Ideas page, and dots picked in the graph; each opens a
dialog where the learner can say what to practice (the dialog's "Practice anything" side).

Review sessions (`review.rs`). Each recorded idea has a schedule with the same rules as flashcards (`srs.rs`). It
isn't stored: every review is a line in `.studyaid/idea-reviews.jsonl` (idea, date, rating, lesson, problem) and the
schedule is worked out from them, so taking a review back is removing its line. An idea a lesson taught is first due
the day after; one read out of notes counts as new until it's picked. A right answer before something is due changes
nothing; a miss always does. `Vault::review_plan` picks a session of a fixed size (5, 10 or 20) from the ticked
topics, less what was left out: what's due, taking turns between the lessons and notes it came from, each lesson's
longest overdue first, so a backlog makes sessions more varied and not longer. New ideas fill what room is left. Items
are then sorted by prerequisite level, and each names the ones it has to wait for (`after`). A review session is a
practice session with `review` set (note `Lessons/<date> Review <topics>.md`); it can go over due flashcards too,
which keep their schedule in their own files. `problem` takes `reviews` (ids), and is refused while a prerequisite in
the session hasn't been tried. `conclude` turns the verdict into a rating (solved: good; solved with a hint or on a
later try, or partly: hard; else again, for the ids in `missed` when given), records it and tells the tutor what's
left. The learner can change the rating under the problem (`tutor_rate`), and scrapping the session takes its reviews
back. Practice sessions schedule the ideas they test in the same way. `prompts::REVIEW_GUIDE` is added to every
practice prompt, a library's own included.

Reminders. While anything is due, yellow ⚠ buttons sit under the sidebar's modes (or, with the sidebar hidden, in the
tab bar): one for flashcards, which studies everything due in the library, and one for the tutor's review. They can't
be dismissed. New flashcards and new ideas don't count.

Code runs in `src/lib/runner.html`, served by the desktop app from `studyaid-demo://localhost/runner` (and loaded as
`srcdoc` in the browser preview) in an iframe with `sandbox="allow-scripts"`. Its policy allows inline and evaluated
script, workers from `blob:` and nothing else, so code can't reach the network. The code runs in a worker that is
stopped after 3 seconds; results and anything printed go back to the window by `postMessage`.

The drawing pad is a 720 by 440 canvas, with a light grid or the figure being drawn over, three pens, undo and clear.

Cue cards: the Ideas page sends the ticked ideas (or all, at most 40) through the usual card generation dialog, with
an instruction to write two or three cards per idea that cue it from different directions.

Dictation: Ctrl+D toggles the dictation button beside the focused box (else one that's recording, else the newest).
With Deepgram chosen in Settings → Tutor, the recorded WAV goes to Deepgram's `listen` endpoint (`nova-3`) with the
learner's key; it's billed by Deepgram and not counted toward the AI cap. Local Whisper was planned but isn't built:
it would mean shipping a model of several hundred megabytes and a native inference library.

Web research: `web_search` and `fetch_page` are offered only when "Web research" is on and the chosen search service
(Tavily, Brave Search or Exa) has a key. Both are outside calls run by `src-tauri/src/research.rs`: a search returns
six results with snippets; a page is read as text (the `<article>` or `<main>` part when there is one, without
scripts, styles, menus and footers, up to 30,000 characters). PDFs are refused with a pointer to saving them into the
library. Keys for these services and Deepgram are kept in the system's password storage like provider keys.

The tutor's instructions (tutor, practice, side questions, condensing) are StudyAid's own words. Each can be replaced per
library in Settings, which saves `.studyaid/tutor/prompts/<name>.md`; Reset deletes it.

### Version history

Before a note is overwritten, its old text is copied to `.studyaid/history/<note path>/<time>.md`, at most once
every ten minutes, so the history holds the note as it was before each stretch of editing (the editor saves as you
type). 100 versions are kept per note. Flashcards and questions keep none. History follows a note or topic when it's
renamed or moved. Restoring a version first saves the current text as a version, so it can be undone.

### Backups

A backup is a zip of every file in the vault except StudyAid's trash and a `.git` folder, plus `backup.json`. They
are kept outside the vault, in the app's data folder (`backups/<vault name> <path hash>/`), so a deleted or damaged
vault folder doesn't take its backups with it. While a vault is open the app checks every ten minutes and backs up
when the last backup is older than the setting (daily by default) and something changed; the newest 14 automatic
backups are kept. Restoring backs the library up as it is first, unpacks the backup into `.studyaid/restoring`,
moves the current files aside, moves the backup's files in, and only then deletes what was set aside.

### Stats

Answers come from the review and attempt logs. Time studied comes from `.studyaid/study-time.json`: each minute the
window is in front and you've typed, clicked or scrolled in the last two, a minute is added to notes or to practice
(flashcards, quizzes and exams). A day counts toward the streak with any answer or 5 minutes of study, and today
doesn't break a streak until it's over.

### Rendering

Notes are rendered with markdown-it plus small plugins for Obsidian syntax and KaTeX for math. **Raw HTML in notes is
not rendered**, so a note pasted from the web can't run scripts inside the app (which has access to your files).
Mermaid and plugin blocks such as Dataview are shown as labeled code for now. Web links open in the system browser; YouTube links written as `![](…)` become a player.

## Roadmap

Each milestone is a pull request (or a few) that leaves the app usable.

1. **Library, notes, PDFs and flashcards** (done): vault, topic tree, notes, PDF reader, cards made by hand and
   from PDF selections, spaced repetition, search, settings.
2. **Bring-your-own AI, with spending safeguards first** (done): provider setup (Claude, OpenAI, Gemini,
   OpenRouter, Ollama), keys in the OS keychain, a required monthly cap with a low default, a worst-case cost check
   before every request so the cap is never overshot, an optional daily limit, request size limits, rate limiting
   with at most 2 retries and a loop pause, confirm for big jobs, spending tracked from provider-reported usage,
   setup guidance for a provider-side limit, AI card generation and "Explain this". Still to come in this area:
   "Sign in with OpenRouter" (no key to copy), topic summaries, a model check that verifies a new model, and stopping multi-request jobs part way.
3. **Questions and exams** (done): question files (multiple choice, true/false, short answer, fill in the blank),
   templated problems with locally generated values, AI-written questions, quiz mode, exam mode (pick topics and
   count, graded at the end), AI grading of written answers and photos, uploaded exams with answer keys (yours and
   past exams, kept apart from generated ones), the weak-areas view, and dragging topics to reorder or move them.
4. **Assistant, import and annotation** (done): the assistant chat panel (done), photos to searchable PDFs (local OCR, done), PowerPoint and Word import (done), PDF highlights and
   notes (done), AI annotation (done), web pages and YouTube transcripts (done). Added along the way: importing
   chats with other AIs and graded work for weak areas, exams with problems modeled on past exams, and a tab menu.
5. **Graph and prerequisites** (done): the Obsidian-style topic graph with suggested links worked out on the
   computer, prerequisite chains (with loops refused), the prerequisite view (major topics only), "Review
   prerequisites" exams (direct or whole chain, with past exam problems), weak-foundation hints, the graph colored by
   how well you know each topic, and maps of a topic's key ideas.
6. **Graphing and the rest of the first version** (done): function plots with sliders, tracing, intercepts and
   intersections, charts from note tables, automatic backups with one-click restore, version history for notes,
   study stats and streaks, the welcome tour with a sample subject, and shared topics (`.studypack` files).
7. **Tutor**, in three phases. Phase 1 (done): tool calling, streaming and caching for every provider, probing,
   the learner profile, the plan map, predict, teach and check, side questions, steering, condensing long lessons,
   and editable instructions. Phase 2 (done): diagrams, demos, marked-up textbook pages and pictures in lessons,
   molecules, music and TikZ, and the ideas taught kept in the graph with their chains and sources. Phase 3 (done):
   practice sessions (three modes, hints, solutions committed first, drawing and code answers), cue cards, dictation
   with Ctrl+D and Deepgram, and web research. Not built: offline (Whisper) dictation, Python code questions.
   Phase 3: practice from lessons and the rest.
8. **Later:** sync through your own Google Drive / Dropbox / OneDrive, mobile, code-signed installers.
9. **Maybe:** FSRS as an optional scheduler next to SM-2 (a setting, per vault). Each card would gain FSRS
   properties (`stability`, `difficulty`); the review log already holds what's needed to fit FSRS parameters to
   your own history.
