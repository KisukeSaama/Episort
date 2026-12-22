<div align="center">

<img src="assets/branding/episort-logo-1024.png" alt="Episort" width="160">

# Episort

**Your episodes and films, sorted. Nothing moves until you say so.**

Episort, from *episode* + *sort*, turns a folder of downloads into a clean, Plex-style library. It reads the
file names, identifies each series and film on TMDB, asks you only about what it cannot decide, shows you the
exact result, and then moves the files. Local folders and SFTP servers, Windows, macOS and Linux, English and French.

[Install](#install) · [How it works](#how-it-works) · [Features](#features) · [FAQ](#faq) · [Docs](#documentation) · [Contributing](#contributing)

![Electron](https://img.shields.io/badge/desktop-Electron%20%C2%B7%20React-blue)
![TypeScript](https://img.shields.io/badge/code-strict%20TypeScript-3178c6)
![TMDB](https://img.shields.io/badge/metadata-TMDB-01b4e4)
![Platforms](https://img.shields.io/badge/platforms-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-success)

</div>

---

## Why Episort?

A downloads folder mixes several shows, release-group names, `1x01` and `S01E01`, absolute anime numbering,
films, samples and duplicates. Sorting it by hand is slow, and scripts that rename everything at once get the
order or the show wrong and leave you guessing what they did.

Episort does the tedious part and keeps every decision visible: it never assumes a folder holds one show, it
asks one clear question at a time when a title is ambiguous, and it shows the folders as they will look before a
single file moves. Every sort can be restored.

| Without Episort | With Episort |
|---|---|
| Rename files one by one, look up episode titles by hand | Titles, seasons and episode names come from TMDB |
| `1x01`, `S01E01`, `- 01 -` and absolute numbers mixed together | One parser understands them, aired, DVD and absolute orders included |
| A script renames everything and you hope it was right | You validate the groups, then the exact plan, then it sorts |
| Duplicates pile up, or the wrong copy gets deleted | Both copies compared side by side; the better one is suggested, never forced |
| A mistake means renaming everything back | One click restores the files where they were |
| A server means copying everything to your PC first | Folders on an SFTP server are sorted in place, on the server |

## How it works

```text
  your folder          Episort                         TMDB
 ┌───────────┐   ┌──────────────────────────┐   ┌───────────────┐
 │ downloads │──▶│ 1. read the file names    │──▶│ titles,       │
 │ (local or │   │ 2. ask what is ambiguous  │◀──│ seasons,      │
 │  SFTP)    │   │ 3. you validate the plan  │   │ episodes      │
 └───────────┘   │ 4. move, journal, restore │   └───────────────┘
                 └──────────────────────────┘
```

1. **Choose a folder.** The analysis starts right away. Every file shows in one table with its new name, filled
   in as TMDB answers; series and films can be sorted together.
2. **Settle what is left.** Edit any cell, or press *Resolve now* for what Episort cannot decide alone: *The
   Office* 2005 or 2001, a title TMDB
   does not know, a duplicate. One at a time, with posters.
3. **Validate the matches, then the plan.** The plan lists every source and destination path, or reads like your
   folders after sorting.
4. **Sort.** Files move into the layout below, the original extension is kept, and the run is journaled so it
   can be resumed or restored.

```text
Series Name (2008)/
  Season 01/
    Series Name (2008) - S01E02 - Episode Title.mkv
    Series Name (2008) - S01E03-E04 - First Episode Title.mkv
  Season 00/
    Series Name (2008) - S00E01 - Special Title.mkv
Movie Name (2020)/
  Movie Name (2020).mp4
```

Names follow the layout Plex and Jellyfin both read: English TMDB titles, the year of the first episode or the
release, `Season 00` for specials, and characters Windows or the servers refuse replaced (`Dune: Part Two`
becomes `Dune - Part Two`). Accents are kept.

<table>
<tr>
<td><img src="docs/images/question.png" alt="One question at a time: which The Office is it?"></td>
<td><img src="docs/images/plan.png" alt="The plan, read as the folders after sorting"></td>
</tr>
<tr>
<td align="center">One question at a time</td>
<td align="center">The plan, read as your folders after sorting</td>
</tr>
</table>

## Features

**Understanding the files**
- `.avi`, `.mp4` and `.mkv`, any mix of shows in one folder, with release tags, years and resolutions ignored
- Aired, DVD and absolute orders, plus the other episode groups TMDB offers; specials go to `Season 00`
- Multi-episode files are kept whole as `S01E02-E03` and never treated as a duplicate of one episode
- A library sorted by an earlier version (no year, `Specials`, films loose in the folder) is recognised, so
  sorting again never files a second copy

**Staying in control**
- Two explicit validations before anything moves: the detected groups, then the exact plan
- Duplicates show quality, size and date for both copies; local copies go to the Recycle Bin
- Every sort is journaled: an interrupted run can be reviewed and resumed, a finished one restored
- Operations never leave the chosen folder

**Where your files live**
- Local folders, and SFTP servers with password or key authentication, host keys pinned on first connection
- `episort://` links open a folder of the library directly
- English and French interface; light and dark themes follow the system

**Small and fast**
- Starts in about **0.2 s**; **12,000 files** analysed in well under a second
- The plan for 12,000 files is ready in about **0.4 s** locally and under a second over SFTP
- File work runs outside the window process, so the interface stays smooth during large sorts

## Install

Download the latest version from [GitHub Releases](https://github.com/KisukeSaama/Episort/releases).

- **Windows x64**: run `Episort-<version>-windows-x64-setup.exe`. It installs for your user only, without
  administrator rights or questions, and starts when done.
- **macOS 12 or later (Apple Silicon and Intel)**: open `Episort-<version>-mac-universal.dmg` and drag Episort
  into **Applications**. The app is not notarised by Apple, so the first launch is refused: open
  **System Settings → Privacy & Security**, scroll to Security and choose **Open Anyway** for Episort, then
  confirm (on macOS 14 and earlier, Control-click the app and choose **Open** also works). This is needed once.
- **Linux AppImage x64**: make it executable and run it.
- **Debian and Ubuntu x64**: `sudo apt install ./Episort-<version>-linux-amd64.deb`
- **Fedora and RPM distributions x64**: `sudo dnf install ./Episort-<version>-linux-x86_64.rpm`

The Windows build, the Mac app and the AppImage update themselves from GitHub Releases: at launch, and with a
restart button when an update arrives while Episort is open. On macOS this needs Episort in **Applications** (or
another folder you can write to); run from the disk image, it offers to download the new version instead. The
`.deb` and `.rpm` packages update through new packages.

No account and no API key are needed: TMDB is reached through the Episort service.

## FAQ

<details><summary><b>Can Episort delete or lose my files?</b></summary>

Nothing moves before you validate the plan, and the plan lists every source and destination. Duplicate copies
you choose to discard go to the Recycle Bin on a local folder, and to the `.episort-backups` folder of the
destination on a network share, which has no Recycle Bin. On an SFTP server they are deleted, and Episort
asks for a separate confirmation first. Every sort can be restored from History.
</details>

<details><summary><b>Can I sort a folder on my NAS through a Windows network share?</b></summary>

Yes. Add it like any folder: pick it in the dialog, drag it from Explorer, through a mapped drive (`Z:\Séries`) or
its network path (`\\nas\media\Séries`). Episort recognises both as the same folder. A network share has no
Recycle Bin, so duplicate copies you choose to discard are set aside in the `.episort-backups` folder of the
destination instead, and History can put them back. If the share stops responding during a sort, Episort stops
and you resume from History once the NAS is back. Moving between two shares, or between a share and a local
disk, is refused rather than copied. Over SSH, use the SFTP connection in Settings instead.
</details>

<details><summary><b>Windows warns that the app is from an unknown publisher.</b></summary>

The installer is not code-signed yet, so SmartScreen may show "Windows protected your PC". Choose
**More info**, then **Run anyway**. Download it only from the project's GitHub Releases page.
</details>

<details><summary><b>macOS says Episort cannot be opened or is from an unidentified developer.</b></summary>

Episort is not signed with an Apple Developer certificate yet. After the first refusal, open **System Settings →
Privacy & Security** and choose **Open Anyway** next to Episort. Updates then install without asking again: each
one is downloaded from the project's GitHub Releases over HTTPS and checked against the SHA-512 published with
the release before it replaces the app. If Episort says to move it to Applications, quit it, drag it from the
disk image into **Applications** and open it from there.
</details>

<details><summary><b>Does it work with anime and absolute numbering?</b></summary>

Yes. Choose the absolute order for the series; Episort maps each absolute number to its season and episode
through TMDB, and names the file with that season, episode and title, so Plex and Jellyfin find it in their
default order.
</details>

<details><summary><b>My files are on a NAS or a seedbox.</b></summary>

Connect to it over SFTP from the folder menu. Files are moved with the server's own rename operation, without
being copied to your computer. Episort remembers one server; your password or key passphrase stays on your
computer, protected by the system on Windows.
</details>

<details><summary><b>I sorted my library with an earlier version. Will it be sorted twice?</b></summary>

No. Episort still recognises the earlier names (no year, `Specials`, films loose in the folder) and asks about
a copy already there instead of filing a second one. Files in the earlier layout that you analyse are moved to
the current layout, after the usual two validations.
</details>

<details><summary><b>What if the app or the computer stops in the middle of a sort?</b></summary>

The journal records each move. On the next launch, History shows the interrupted sort and lets you review and
resume it, or restore what was already moved.
</details>

<details><summary><b>Why are some files left out?</b></summary>

Files Episort cannot identify, questions you skipped and files you left out stay where they are. You can answer
or put them back before sorting.
</details>

<details><summary><b>Where is my library created?</b></summary>

Inside the folder you analyse, or beside it when it is the folder of a single series or film: the emptied
folder is then removed. The plan shows every path first, and you can pick another destination. You can
analyse any folder, on this computer or on your server; the server folder in Settings is only where browsing starts.
</details>

<details><summary><b>Where are my settings?</b></summary>

`%LOCALAPPDATA%\Episort` on Windows, `${XDG_CONFIG_HOME:-~/.config}/episort` on macOS and Linux. The history of every sort
is kept there too, with the folder it happened in, so it can be restored later.
</details>

## Documentation

| Document | Content |
|---|---|
| [DESIGN.md](DESIGN.md) | Design system: tokens, type, layout, components |
| [docs/design-system.md](docs/design-system.md) | Episort components and deliberate deviations |
| [docs/tmdb-api-integration.md](docs/tmdb-api-integration.md) | How TMDB data is fetched and matched |
| [JANUS.md](JANUS.md) | How the app reaches TMDB through the Janus gateway |
| [docs/electron-migration.md](docs/electron-migration.md) | Architecture, performance and verification notes |

## Contributing

Use Node.js 24 and npm. The toolchain is Electron 45, Vite 8 (Rolldown) with electron-vite 6, and TypeScript 7
(the native `tsc`, used for `npm run typecheck`; tests and scripts run through Node's own type stripping).

```sh
npm ci
npm run dev        # run the app with hot reload
npm test           # unit and integration tests
npm run build      # typecheck and production build
npm run smoke      # end-to-end test of the built app (local; EPISORT_SMOKE_REMOTE=1 for SFTP)
npm run profile    # performance profile with 12,000 synthetic files
npm run package    # installers in artifacts/
```

If your npm policy blocks install scripts, run `node node_modules/electron/install.js` after `npm ci`. Linux
packaging needs `rpm` and `fakeroot`; the smoke test needs a display or Xvfb. macOS packaging runs on a Mac
(universal, ad-hoc signed; CI builds it on `macos-latest`).

Read [AGENTS.md](AGENTS.md) before contributing: Conventional Commits, `feature/*` branches from `develop`,
tests with temporary folders and synthetic media names only. A `v*` tag on `main` matching `package.json`
publishes the installers and update metadata to GitHub Releases.

**Found a security issue?** Please report it privately to the maintainer rather than in a public issue.

## License

Episort is released under the [MIT License](LICENSE).
