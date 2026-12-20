# Electron migration verification

Episort 0.4.0 replaces the JavaFX desktop application, the Gradle build and the Go portable launcher with strict TypeScript, React, Vite, Electron and electron-builder. The Java reference used for verification is retained in Git at `f578f31`. The initial local migration builds used version 0.3.0 before reconciliation with the repository's existing release tags.

## Functional verification

The Java reference passed 620 tests before removal. Its filename parser was then run directly against 55 cases from its regression corpus. The captured results cover title, media kind, season, episodes, absolute number, date, year, episode title, recognized pattern and diagnostics. The cases remain executable fixtures in the TypeScript suite.

Eleven TypeScript tests cover local and SFTP inventory, mixed input selections, symbolic-link containment, the two workflow approvals, no-overwrite execution, reversible replacement, legacy rollback loading and source-folder cleanup. A loopback SSH server verifies password and encrypted-key authentication, scan, server-side rename and bounded file samples for restoration. It also checks refusal of a changed host key. A loopback Janus server verifies caller headers, English metadata, append fallback and aired, DVD and absolute order. The bundled caller also passed the real Janus `/authentication` check.

The desktop smoke test uses synthetic media and an isolated profile. It checks Umbra links at startup and while an instance is already open, local and remembered SFTP workspaces, loading and adding files, both approvals, actual file operations, restoration, and persistence of French and the light theme. The Windows portable executable is tested through Chromium's local debugger after the native wrapper extracts it. On Linux the packaged binaries are tested after extracting each package. Each Linux desktop entry declares `x-scheme-handler/episort`. The extracted Debian and RPM application archives have the same SHA-256 digest.

The Windows artifacts are unsigned. The Windows test skips registration in the live user's registry. The Linux smoke tests run under Xvfb in a Debian container and pass `--no-sandbox` to Chromium in that test environment. The packaged application enables the renderer sandbox and isolates the preload. These checks cover Linux package contents, launch and application behavior. They do not measure installation on a Fedora desktop. [Electron security guide](https://www.electronjs.org/docs/latest/tutorial/security/)

## Performance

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
