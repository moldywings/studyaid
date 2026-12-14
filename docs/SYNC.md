# Sync

StudyAid keeps a library the same on several computers through the learner's own Google Drive (Settings → Sync).
There is no StudyAid server: each computer talks to Google Drive directly.

## What syncs

Everything in the library folder: notes, PDFs and other files, flashcards with their schedules, questions, exams,
lessons, the review and attempt logs, study time and StudyAid's per-library settings in `.studyaid/`.

Left out: StudyAid's trash and caches it rebuilds (`.studyaid/trash`, `.studyaid/pdf-text`, `.studyaid/tikz`),
`.git`, Obsidian's window layout (`.obsidian/workspace*.json`) and half-written temporary files.

## How it works

- Each library is a folder in Drive's hidden **app data** space (`drive.appdata` scope), so StudyAid can't see the
  learner's other files, and the files don't clutter their Drive. Each file of the library is one Drive file named by
  its path in the library.
- Each sync compares, per file, the version from the last sync (kept outside the vault in the app's data folder,
  `sync/<library>/state.json`), the local file and the Drive file, using MD5 checksums (Drive reports them).
- A side that didn't change takes the other side's change: an edit, a new file or a deletion. Files deleted because
  another device deleted them go to StudyAid's trash.
- When both sides changed the same file:
  - `.jsonl` logs (reviews, attempts, chats, moves) are combined line by line.
  - `study-time.json` adds up each device's new minutes (the previous version is kept for this three-way merge).
  - A flashcard whose text is the same on both sides keeps the version with the later review.
  - Other `.studyaid/` files: the newer one wins.
  - Anything else: the newer version keeps the name, and the other is saved next to it as
    `Name (conflict 2026-12-14 0930).md`, and Settings lists those copies.
  - An edit beats a deletion, so nothing written is lost.
- A sync that would remove more than half of a library of 20+ files on either side stops without changing anything
  (a missing or emptied folder is far likelier than the learner deleting everything).
- Transfers run four at a time; files over 4 MB use resumable uploads.
- Automatic sync (on by default once linked): shortly after a library opens, then every 10 minutes. The sidebar's
  ⟳ Sync button syncs at once.

The engine is `crates/studyaid-core/src/sync.rs` (tested with an in-memory cloud); Google sign-in and Drive calls are in
`src-tauri/src/sync.rs`.

## Setting up the Google sign-in (once, by the maintainer)

Google only lets registered apps sign in, so the repository needs a Google OAuth client for a desktop app. It's free.

1. Open <https://console.cloud.google.com/>, sign in, and create a project (for example "StudyAid").
2. **APIs & Services → Library**: find **Google Drive API** and click **Enable**.
3. **Google Auth Platform** (or **APIs & Services → OAuth consent screen**) → **Get started**:
   app name "StudyAid", your email as support and contact email, audience **External**. Create.
4. **Data access → Add or remove scopes**: tick `.../auth/drive.appdata` ("See, create, and delete its own
   configuration data in your Google Drive"). Save. It is a non-sensitive scope, so Google doesn't need to review
   the app.
5. **Clients → Create client**: application type **Desktop app**, name "StudyAid desktop". Create, then copy the
   **Client ID** and **Client secret**. (Google expects a desktop app's secret to ship inside the app; it isn't a
   password.)
6. **Audience → Publish app** so it is **In production**. While it says *Testing*, only listed test users can sign
   in, and Google ends every sign-in after 7 days.
7. In GitHub: **Settings → Secrets and variables → Actions → New repository secret**, add
   `STUDYAID_GOOGLE_CLIENT_ID` and `STUDYAID_GOOGLE_CLIENT_SECRET` with the two values.

The installer and release workflows build the client in. For a local build, set the same two environment variables
when building or running (`npm run tauri dev`). Without them, Settings → Sync says sync isn't available in that build.
