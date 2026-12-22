# Repository Guidelines

Episort is a desktop app that sorts TV series episodes and films (`.avi`, `.mp4`, `.mkv`) using TMDB references, including aired, DVD and absolute orders. The folder the user chooses to analyse may mix several series and may be local or reached over SFTP.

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

`episort://` links (`desktop/shared/launch.ts`) name a volume and folder names below it. Resolve the names under the remembered starting folder (the last local folder, or the server's starting folder) and drop a request when any check fails. Register the Windows handler for the current user only. Linux packages declare the scheme in their desktop entry.

## Security

TMDB API keys and read access tokens live exclusively in the Janus vault and must never be committed or distributed. The Janus URL, Episort application ID, and Janus caller key are intentionally embedded in official Episort builds so end users need no credentials; the operator accepts exposure and manages restrictions, monitoring, rotation, and revocation in Janus. See @JANUS.md for how to call the gateway. Never commit other keys or tokens, real media paths, or private library metadata.

There is no imposed root. Locally the user freely picks what to analyse: any mix of folders and files, added by dialog or drag and drop; on a server, the remembered folder is only where browsing starts, and the user may go anywhere the account can reach (one connection per analysis, no local/remote mix). An analysis handles series and films together: nothing is set aside for its kind. The user decides what to leave out, and one line recalls that Plex and Jellyfin expect separate libraries when both kinds are present. Sorting happens in place: the analysis destination (by default the deepest folder containing every selected item, or the folder above it when that folder belongs to the selected series or film, so the library never nests inside a release folder; the user may change it) receives the layout below directly. The boundary of an analysis is its selected items plus its destination folder: every scan, folder creation, rename, move, trash and deletion touches only those, and only after the plan is validated. Never touch files outside them. Each run journals its absolute destination folder and source locations so History can resume or restore it later.

The analysed folder may live on a server reached over SFTP (`desktop/filesystem/sftp.ts`, ssh2). Local and remote folders share the same scanner and boundary checks. Execute SFTP operations through the SFTP protocol. The user's SSH secret stays in local settings under platform protection on Windows and is kept out of Janus requests and logs. One server is remembered at a time.

## UI / Design System

All UI work follows `DESIGN.md` (repository root): the source of truth for tokens, type, layout, components, states and do/don't rules. Its "Console map" section belongs to another product and does not apply to Episort. `docs/design-system.md` documents the Episort-specific components built on it.

- Reuse existing components; no parallel styles. No hardcoded color, size, radius or spacing: use the tokens.
- New component: add it with tokens only, then describe it in `docs/design-system.md` in the same change.
- Light and dark themes follow the operating system; there is no in-app theme choice.
- "No fabricated state": every label/value comes from a real view-model signal or shows a muted `-`.

## Media Operations Guardrails

Do not rename, move, or delete media files without explicit user confirmation. Two validation steps are required:

1. Validate the detected pattern (series grouping, season assignment, ordering, ignored/ambiguous files).
2. Validate the exact file operation plan (every source and destination path).

Never assume all files in an analysed folder belong to the same show — surface the proposed series groups for validation before producing the TMDB-backed rename/move plan. Target layout, guaranteed compatible with Plex and Jellyfin (one scheme, no custom formats):

```text
Series, in the destination:
  Series Name in English (Year)/
    Season 01/
      Series Name in English (Year) - S01E01 - Episode Title in English.original-extension
      Series Name in English (Year) - S01E02-E03 - First Episode Title.original-extension
    Season 00/
      Series Name in English (Year) - S00E01 - Special Title.original-extension
Films, in the destination:
  Movie Title (Year)/
    Movie Title (Year).original-extension
```

Season numbers are zero-padded, specials go to `Season 00`, multi-episode files use `SxxEyy-Ezz`. Characters reserved on Windows or by the media servers (`< > : " / \ | ? *`) are replaced (`:` becomes ` - `), decorative symbols (`♡`, `★`, `♪`, emoji) are removed, accents and other Unicode letters are kept. No provider IDs in names.

When a path exceeds what the system accepts, the episode title loses its last words, then goes entirely; `SxxEyy` and folder names are never shortened. If that is not enough, the plan asks the user.

Original file extension is preserved.

## Commits & Git Flow

English Conventional Commits (`feat:`, `fix:`, `docs:`, …). PRs include a summary, test evidence, linked issues, and screenshots for UI changes.

- `main`: production-ready only.
- `develop`: integration branch.
- Features: `feature/<short-description>` from `develop`.
- Releases: `release/<version>`. Hotfixes: `hotfix/<short-description>` from `main`.
- Never commit directly to `main` or `develop` unless the user explicitly asks.
