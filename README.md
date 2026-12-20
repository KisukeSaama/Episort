# Episort

Episort organizes series and films for a Plex-style library on Windows and Linux. It scans a local folder or SFTP workspace, extracts patterns from file names, and uses TMDB metadata through Janus. The interface is available in English and French.

## Workflow

1. Select the workspace, then load or add specific folders and files. Episort inventories `.avi`, `.mp4`, and `.mkv` files.
2. Review and validate the detected groups, season and episode assignments, and ignored files. Correct any row before validating the pattern.
3. Match groups to TMDB, choose the episode order, and correct individual matches where needed. Aired, DVD, absolute and other groups advertised by TMDB are supported.
4. Review the exact plan. It lists every source and destination, planned folder cleanup, conflicts and exclusions. Skipping and replacing a conflict revise the plan. Local duplicates can go to the trash. SFTP deletions are permanent and have an additional confirmation.
5. Validate and execute. The execution journal records each operation. History can show an interrupted run, review remaining moves, and review the exact reverse plan for reversible runs.

The destination uses English TMDB titles and preserves the extension's original case.

```text
Series Name/
  Season 01/
    Series Name - S01E02 - Episode Title.mkv
Series Name/
  Specials/
    Series Name - S00E01 - Special Title.mkv
Movie Name (2020).mp4
```

## Development

Use Node.js 24 and npm. The application uses strict TypeScript, Electron, React and Vite. Privileged filesystem, settings and network code runs in Electron's main process. The renderer uses the isolated preload bridge.

```sh
npm ci
npm run dev
npm test
npm run build
npm run smoke
npm run profile
npm run package
```

PowerShell installations that block `npm.ps1` can use `npm.cmd`. If local npm policy disables Electron's binary download, run `node node_modules/electron/install.js` after installing dependencies. For Linux packaging install `rpm`, `fakeroot` and the Electron desktop dependencies. The smoke test needs a display or Xvfb.

## Distribution

- **Windows x64** launches from `Episort-0.4.0-windows-x64.exe`. The portable executable includes Electron and registers `episort://` for the current user.
- **Debian and Ubuntu x64** install with `sudo apt install ./Episort-0.4.0-linux-amd64.deb`.
- **Fedora and compatible RPM distributions x64** install with `sudo dnf install ./Episort-0.4.0-linux-x86_64.rpm`.

The Linux packages include a desktop entry for Episort and advertise the `episort://` handler. Launch from the desktop menu or with `episort`. Build artifacts go to `artifacts/` by default. CI builds each target on its native platform and uploads artifacts to the workflow run.

## Workspaces and settings

Choose a local folder or an SFTP server in Settings. SFTP supports passwords and private keys with optional passphrases. The application remembers one server and pins its SSH host key on first connection. Browse the server after connecting to set the workspace root. File moves use the server's own SFTP rename operation. A replacement first moves the existing copy to `.episort-backups/` within the workspace so it can be restored.

When a server offers several host keys, Episort prefers the formats already recorded for that address and port in its `known_hosts` file. The exact public key must match a saved entry before authentication. If the warning persists, compare the saved fingerprint with the one from the server console or its administrator.

The new settings and journal live beside the previous settings in `%LOCALAPPDATA%\Episort` on Windows or `${XDG_CONFIG_HOME:-~/.config}/episort` on Linux. On first open, Episort reads the original workspace, credentials, window placement, language and theme. Existing run events and eligible rollback plans are readable in History. Windows secrets use DPAPI through Electron. Linux uses the desktop secret service when available and a private settings file otherwise.

An Umbra link refers to a folder and optional files inside the configured workspace. Connect the workspace before opening a link to a remote folder. The volume is an informational label.

```text
episort://open?volume=Media&path=Series%2FSome+Show&file=ep1.mkv&file=ep2.mkv
```

## Janus and TMDB

Official packages include the Janus caller configuration in `assets/janus-client.properties`. Upstream TMDB credentials stay in the Janus vault. For development, process variables override a repository-local `.env`, which takes priority over the bundled configuration.

- [Janus contract](JANUS.md)
- [TMDB integration](docs/tmdb-api-integration.md)
- [Design system](docs/design-system.md)
- [Migration verification](docs/electron-migration.md)
