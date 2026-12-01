# Releasing StudyAid

Installed copies of StudyAid check GitHub Releases when they start (this can be turned off in Settings). When a newer
version is published they offer to download it, install it and restart. Updates are signed: the app only installs an
update signed with StudyAid's private key, whose public half is in `src-tauri/tauri.conf.json`.

## One-time setup

Add the private signing key as repository secrets (Settings → Secrets and variables → Actions → New repository
secret):

- `TAURI_SIGNING_PRIVATE_KEY`: the whole contents of the private key file.
- `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: leave this out if the key has no password.

Keep a backup of the private key somewhere safe, such as a password manager. **If it's lost, installed copies can no
longer be updated automatically**, and everyone would have to download a new version by hand once a new key is made.
Never commit it to the repository.

## Publishing a version

1. On `main`, change `"version"` in `package.json` (for example `0.1.0` → `0.2.0`). The app reads its version from
   there.
2. Go to the Actions tab, pick **Release**, and press **Run workflow** on `main`.
3. About 15 minutes later there's a release called `StudyAid v0.2.0` with installers for Windows, macOS (Apple
   Silicon and Intel) and Linux, plus `latest.json`. Installed copies pick it up on their next start.

## Builds for testing

Every pull request and every push to `main` also runs **Build installers**, which attaches unsigned test installers
to the run (under Artifacts). Those don't take part in auto-update.

## Platform notes

- **Windows:** the `.exe` (NSIS) installer updates in place.
- **macOS:** updates replace the `.app`. Without an Apple Developer ID, macOS asks for confirmation the first time.
- **Linux:** auto-update works for the AppImage. The `.deb` package is updated through a new download.
