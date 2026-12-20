# Repository Guidelines

Episort is a desktop app that sorts TV series episodes and films (`.avi`, `.mp4`, `.mkv`) using TMDB references, including aired, DVD and absolute orders. The user-selected workspace may mix several series and may be local or reached over SFTP.

Stack includes Node 24, strict TypeScript, Electron, React and Vite. Main-process functionality lives in `desktop/main`, `desktop/domain`, `desktop/filesystem`, `desktop/tmdb` and `desktop/persistence`. Renderer and preload code live in their own directories. Shared contracts live in `desktop/shared`, tests in `desktop/test`, and static files in `assets`.

## Commands

```bash
npm ci
npm run dev
npm test
npm run build
npm run smoke
npm run package
npm run profile
```

## Coding & Tests

Use four-space indentation and explicit domain names. Keep TypeScript strict and expose typed commands over preload. Treat all renderer input as untrusted at the main-process boundary.

Use Node's test runner with `*.test.ts` files and Playwright's Electron support for the production smoke test. Filesystem tests must use temporary directories and synthetic media names. Default to TDD. For UI-only changes, document visual verification and add lower-level tests for extracted logic.

`episort://` links (`desktop/shared/launch.ts`) name a volume and folder names below it. Resolve the names under the workspace root and drop a request when any check fails. Register the Windows handler for the current user only. Linux packages declare the scheme in their desktop entry.

## Security

TMDB API keys and read access tokens live exclusively in the Janus vault and must never be committed or distributed. The Janus URL, Episort application ID, and Janus caller key are intentionally embedded in official Episort builds so end users need no credentials; the operator accepts exposure and manages restrictions, monitoring, rotation, and revocation in Janus. Never commit other keys or tokens, real media paths, or private library metadata.

All scans, folder creation, renaming, and moving operations must stay inside the configured working directory. Never touch files outside it.

A workspace may live on a server reached over SFTP (`desktop/filesystem/sftp.ts`, ssh2). Local and remote workspaces share the same scanner and boundary checks. Execute SFTP operations through the SFTP protocol. The user's SSH secret stays in local settings under platform protection on Windows and is kept out of Janus requests and logs. One server is remembered at a time.

## UI / Design System

All UI work follows `docs/design-system.md` — the source of truth for tokens, layout, components, and do/don't rules.

- Reuse existing classes (`.card`, `.widget`, `.button`, `.section-heading`, `SettingsPane`, …); no parallel styles.
- Use the tokens defined in `desktop/renderer/app.css` for component colors.
- New component → edit `app.css` first, then update `docs/design-system.md` (§2 tokens + §4 anatomy/class/rules) in the same change.
- "No fabricated state": every label/value comes from a real view-model signal or shows `—`.

## Media Operations Guardrails

Do not rename, move, or delete media files without explicit user confirmation. Two validation steps are required:

1. Validate the detected pattern (series grouping, season assignment, ordering, ignored/ambiguous files).
2. Validate the exact file operation plan (every source and destination path).

Never assume all files in a working directory belong to the same show — surface the proposed series groups for validation before producing the TMDB-backed rename/move plan. Target layout:

```text
Series Name in English/
  Season XX/
    Series Name in English - SXXEXX - Episode Title in English.original-extension
```

Original file extension is preserved.

## Commits & Git Flow

English Conventional Commits (`feat:`, `fix:`, `docs:`, …). PRs include a summary, test evidence, linked issues, and screenshots for UI changes.

- `main`: production-ready only.
- `develop`: integration branch.
- Features: `feature/<short-description>` from `develop`.
- Releases: `release/<version>`. Hotfixes: `hotfix/<short-description>` from `main`.
- Never commit directly to `main` or `develop` unless the user explicitly asks.
