# Electron migration verification

Episort 0.4.0 replaces the JavaFX desktop application, the Gradle build and the Go portable launcher with strict TypeScript, React, Vite, Electron and electron-builder. The Java reference used for verification is retained in Git at `f578f31`. The initial local migration builds used version 0.3.0 before reconciliation with the repository's existing release tags.

## Functional verification

The Java reference passed 620 tests before removal. Its filename parser was then run directly against 55 cases from its regression corpus. The captured results cover title, media kind, season, episodes, absolute number, date, year, episode title, recognized pattern and diagnostics. The cases remain executable fixtures in the TypeScript suite.

Eleven TypeScript tests cover local and SFTP inventory, mixed input selections, symbolic-link containment, the two workflow approvals, no-overwrite execution, reversible replacement, legacy rollback loading and source-folder cleanup. A loopback SSH server verifies password and encrypted-key authentication, scan, server-side rename and bounded file samples for restoration. It also checks refusal of a changed host key. A loopback Janus server verifies caller headers, English metadata, append fallback and aired, DVD and absolute order. The bundled caller also passed the real Janus `/authentication` check.

The desktop smoke test uses synthetic media and an isolated profile. It checks Umbra links at startup and while an instance is already open, local and remembered SFTP workspaces, loading and adding files, both approvals, actual file operations, restoration, and persistence of French and the light theme. The Windows portable executable is tested through Chromium's local debugger after the native wrapper extracts it. On Linux the packaged binaries are tested after extracting each package. Each Linux desktop entry declares `x-scheme-handler/episort`. The extracted Debian and RPM application archives have the same SHA-256 digest.

The Windows artifacts are unsigned. The Windows test skips registration in the live user's registry. The Linux smoke tests run under Xvfb in a Debian container and pass `--no-sandbox` to Chromium in that test environment. The packaged application enables the renderer sandbox and isolates the preload. These checks cover Linux package contents, launch and application behavior. They do not measure installation on a Fedora desktop. [Electron security guide](https://www.electronjs.org/docs/latest/tutorial/security/)

## JavaFX parity verification

The parity pass uses the application at tag `v0.3.1` as its reference. The JavaFX test suite and a separate launch were checked against an isolated profile. The comparison covered the title bar menus, the workspace and input selection, the scan summary and its 15 columns, and the details panel.

The expanded desktop smoke test exercises exclusive menus, the subfolder picker, automatic analysis and TMDB matching, poster rendering, manual TMDB selection, consecutive episode assignment across a checked selection, the scan filters, cancellation, and the history details and restoration workflow. It verifies both approvals before any file is moved. Local and SFTP tests use a temporary media tree, a loopback Janus fixture, and a loopback SSH server. A separate Windows check used the live Janus gateway and TMDB image service against a synthetic file for Breaking Bad S01E01. It resolved the episode title and displayed the poster.

The responsive checks cover the TMDB dialog at 720 px and 500 px with a long overview, an adjustable scan header aligned with the file row, and column widths retained on return from plan review. The French dialog was also checked at both widths with the live TMDB result for *My Love Story with Yamada-kun at Lv999*. The execution tests verify that a success returns to the scan table with an operation count and a link to the corresponding history entry. They also add a destination after plan review and verify that the application reports the failed execution while retaining the source in the table.

Automatic lookup starts with aired order. The scan detail panel can apply any episode order offered for the TMDB series to the whole group or only to checked files. The two-season smoke fixture verifies that applying DVD order to season 2 keeps season 1 in aired order, including in the exact operation plan. It also checks applying DVD order to the whole group.

The motion checks cover exclusive menus, dialog entrance and dismissal, the determinate scan indicator, and the same controls with reduced motion enabled. Three Windows runs per build on the 12,000-file production fixture measured a scan frame p95 of 4.3 ms before and after the animation changes. The median scroll p95 was 12.7 ms before and 12.6 ms after, with 23 mounted rows. The longest observed scan frame increased from 233.4 ms to 300.0 ms across the samples. Median scan time was 3.59 s before and 3.74 s after with loopback TMDB lookups.

The Janus quota tests verify that HTTP 429 pauses concurrent metadata requests, honors `Retry-After` and retries eligible requests. The scan shows the pause and resumes automatically after a short cooldown. If the cooldown exceeds the automatic wait budget or retries are exhausted, Episort keeps the inventory and the completed matches and reports unfinished lookups. The Electron smoke test exercises a 429 followed by successful matching.

The production Windows build was measured three times on 12,000 synthetic files in 60 groups. Median startup was 491 ms. Selecting the input and completing analysis and the loopback TMDB lookups took 3.76 s. Median working set was 239 MiB at idle and 510 MiB after scanning and scrolling. The scan frame interval at the 95th percentile was 4.3 ms, with a longest frame of 283 ms. The median scroll p95 was 16.8 ms, with 23 table rows mounted. The CPU profile sampled DOM updates during scrolling and the initial inventory render. Automatic matching shares lookups and loaded episode lists across files and respects the Janus request scheduler. The loopback server returns empty search results, so these measurements omit real network latency and do not capture episode details loading for a large library.

## Performance

The measurements below describe the initial migration and its delivery candidate. The JavaFX parity pass restores automatic TMDB resolution, so its scan includes the additional lookup stage.

The Windows profile uses three launches per build, a fresh application profile each time, 12,000 synthetic files in 60 directories, the production Vite output and a full sweep through the virtual table. Launch time covers Playwright starting Electron through the scan button becoming available. Scan time runs from the scan click until a populated inventory can be validated. Frame intervals come from `requestAnimationFrame` during the scan and while scrolling. Memory is the sum of the Electron process working sets and can count shared pages more than once.

| Metric | Initial Electron port | Optimized build | Delivery candidate |
| --- | ---: | ---: | ---: |
| Startup median | 397 ms | 386 ms | 531 ms |
| Scan median | 1,393 ms | 484 ms | 694 ms |
| Median idle working set | 240 MiB | 236 MiB | 238 MiB |
| Median working set after scan and scrolling | 457 MiB | 454 MiB | 458 MiB |
| Median sampled working-set peak during scan | 384 MiB | 390 MiB | 385 MiB |
| Median per-run scan frame p95 | 4.3 ms | 12.5 ms | 12.5 ms |
| Worst measured scan frame interval | 441.6 ms | 245.9 ms | 308.3 ms |
| Median per-run scroll frame p95 | 4.3 ms | 4.3 ms | 4.3 ms |
| Initial renderer JavaScript | 768.0 kB | 312.1 kB | 318.7 kB |

The profiles include renderer CPU traces. The port limits disk-stat concurrency, computes folder context once per directory, transfers a serialized inventory across the preload bridge, retrieves release tags on demand and keeps around two dozen rows mounted. The production renderer uses minification and loads Settings separately. The delivery candidate scanned this corpus about twice as fast as the initial port and reduced the largest observed frame interval during scan. Startup and scan p95 regressed in this sample. The sustained working set was effectively flat.

Additional runs measured the final packages themselves. The unpacked Windows payload measured 534 ms to start and 766 ms to scan, with 239 MiB idle and 463 MiB after the scan and scroll. Its scroll frame p95 was 4.3 ms. Under Debian and Xvfb, the extracted package measured 362 ms to start and 872 ms to scan, with 509 MiB idle, 605 MiB after scan and scroll, and a 16.7 ms scroll frame p95. The platforms use different process-memory accounting, displays and host environments.

The Windows portable wrapper now extracts a ZIP into a per-launch temporary directory, so opening another link while Episort runs cannot overwrite the first instance's runtime. In one local-workspace smoke run per format, the time through workspace availability fell from 11.3 seconds with 7z to 7.5 seconds with ZIP. The executable grew from 112 MB to 161 MB. Both the local and the remembered SFTP Windows smoke tests passed with the ZIP wrapper.

Run `npm run build` and `npm run profile` to reproduce the measurement. Set `EPISORT_PROFILE_FILES` or `EPISORT_PROFILE_RUNS` to vary the load. Set `EPISORT_EXECUTABLE` to point the harness at an unpacked production executable. The harness writes JSON and a CPU profile into `artifacts/profile` by default.
