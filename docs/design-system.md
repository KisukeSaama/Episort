# Episort design system

Episort is a desktop tool for reviewing file operations. The visual language uses translucent panels over a near-black base, one orange accent, Instrument Sans and a tiling layout. Light mode uses the same component structure with warm surfaces and darker status inks.

## 1. Principles

- Source every displayed fact from the workspace, view model or TMDB. Display `—` for absent values.
- Keep unavailable controls visible and disabled. Put the reason beside the relevant control or in the workflow banner.
- Display the detected groups before the exact operation plan. Each destructive operation has a visible action and concrete affected path.
- Reserve TMDB posters for disambiguating a candidate.
- Use a stroke and surface fill for focus and selection. Keep the accent for controls and actual states.

## 2. Tokens

All component rules read CSS custom properties from `desktop/renderer/app.css`. The root contains the dark tokens. `[data-theme='light']` overrides the same names. The native window overlay uses the corresponding dark and light bar and text colors.

| Tokens | Usage |
| --- | --- |
| `--base-start`, `--base-end`, `--ambient-near`, `--ambient-far` | Shell background and restrained accent washes |
| `--panel`, `--bar`, `--sidebar`, `--input` | Cards, bars, navigation and input surfaces |
| `--dialog`, `--scrim` | Opaque dialog background and page overlay |
| `--border`, `--border-bar`, `--border-input` | Panel, separator and control edges |
| `--accent`, `--accent-hover`, `--accent-ring`, `--accent-ink` | Orange action, hover, keyboard focus and text on orange |
| `--text`, `--secondary`, `--muted`, `--faint` | Heading, body, secondary and caption text |
| `--positive`, `--negative` | Verified and failed states |
| `--motion-control`, `--motion-view`, `--motion-modal`, `--motion-progress`, `--motion-ease-out` | Shared timings and easing for control states, new surfaces and progress updates |

Instrument Sans is bundled at 400, 500, 600 and 700. Use 10 px at 600 for captions, 13 px for body and controls, 17 px for panel headings and 22 px at 700 for titles or metric values. Use `.mono` for tabular numbers and wrapping paths. Paths share the same type family. Use the existing spacing rhythm of 4, 6, 8, 12, 14, 16, 20, 24 and 30 px.

## 3. Layout

`.app-shell` uses a full-width top bar, a left sidebar and a scrolling content area. The top bar is at least 59 px tall and places run controls on a second row at narrower widths. Window controls belong to the native title-bar overlay. Details stack below the table at narrower widths and plan operations stack their source, destination and action.

## 4. Components

| Classes | Anatomy and rules |
| --- | --- |
| `.top-bar`, `.sidebar`, `.nav-item`, `.workspace-chip` | Workspace, primary commands, navigation and real storage usage. Use reserved space for native window controls. |
| `.menu`, `.workspace-explorer` | Exclusive menu popups enter with a short fade and close as soon as another menu opens. The workspace tree expands on demand. Place Load beside the scan controls. |
| `.section-heading`, `.banner`, `.steps` | Section captions, safety or status messages and the current workflow step. |
| `.metrics`, `.card`, `.widget` | Translucent panels. A metric has a caption and a value. A widget groups related controls and information. |
| `.button`, `.button.primary`, `.chip` | Secondary controls, the primary action and pressed filter states. Use visible keyboard focus. |
| `.table-frame`, `.table-header`, `.table-row`, `.column-resizer` | Shared column widths keep the fixed header and virtualized rows aligned. Drag a header edge or use its left and right arrow keys to resize. Double-click the edge or press Home to restore its default. Widths are kept for the current app session. |
| `.horizontal-scan`, `.tmdb-detail-card` | Preserve all scan columns with horizontal scrolling. The detail card shows the real candidate poster and metadata. |
| `.scan-metrics`, `.scan-filters` | Keep scan metrics in a wrapping grid and the filter rows separate. |
| `.execution-result` | Return to the scan table with a visible result and the exact number of completed operations. Keep unfinished rows and link to the corresponding history entry. Use the existing success and error tokens. |
| `.loading-dialog`, `.episort-progress` | Use one progress bar with a moving highlight for indeterminate work and a scaled fill for known progress. The two states crossfade. Counts follow actual work, so the visual interpolation never delays the next step. |
| `.detail-panel`, `.field`, `.settings-section` | Editable properties with labels and inline status. Keep paths wrap-safe. |
| `.dialog`, `.dialog-body`, `.actions` | Native dialog with a heading and explicit actions. Fade the dialog and backdrop on entry and on controlled dismissal. Support Escape and restore focus through the modal lifecycle. |
| `.folder-list`, `.group-row`, `.candidate` | Bounded folder picker, group-level identity review and TMDB search results. Let candidate descriptions wrap. Reserve the width of the actions and move them below the description on small dialogs. |
| `.plan-row` | Independently wrapping source and destination paths. Render conflict resolution controls beside the conflict and allow expanding the exact contents of a planned folder rename. |

Use opacity and small translations for entering views or the selected file pane. Keep the table and virtual rows immediately available when scan results arrive. Keep scan progress updates coalesced and honor `prefers-reduced-motion` with immediate view changes, a static indeterminate indicator and an immediate determinate fill. Check dark and light mode, keyboard focus, a narrow window, a long path and a large inventory when changing the shell.
