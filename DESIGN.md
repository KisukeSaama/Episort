# DESIGN.md

Calm, dense, readable. UI recedes, data stands out. When unsure: go plainer.

## Core rules

1. Neutrals everywhere, ONE accent. Accent only on: primary action, active item, key figure.
2. 1px borders or whitespace to separate. No shadows except popovers/modals.
3. Small text, sharp hierarchy: 13px body, 12px muted labels, large bold figures.

## Tokens

No hardcoded color, size, radius or spacing in components.

```css
:root {
    --accent: #ff7e22;
    --accent-hover: #f26c00;
    --accent-soft: #fff2e6; /* pale tint of the accent: active item, focus ring */
    --on-accent: #14161a; /* white on the logo orange is 2.5:1 */

    --canvas: #f7f8fa; /* page bg */
    --surface: #fff; /* cards, sidebar, tables */
    --surface-muted: #f3f4f6; /* table head, row hover */
    --border: #e6e8ec;
    --border-strong: #d3d7de; /* inputs */
    --text: #14161a;
    --text-muted: #5e6470;
    --text-subtle: #6b7280; /* 4.8:1 on surface: it carries help text */

    --success: #17804a;
    --success-soft: #e7f6ee;
    --danger: #c8322b;
    --danger-soft: #fdecea;
    --warning: #a86400;
    --warning-soft: #fdf3e1;

    --radius-sm: 6px; /* badges, tags */
    --radius: 8px; /* buttons, inputs, cards */
    --radius-lg: 12px; /* popovers, modals */
    --shadow-pop: 0 8px 24px rgba(20, 22, 26, 0.1);

    --s1: 4px;
    --s2: 8px;
    --s3: 12px;
    --s4: 16px;
    --s5: 24px;
    --s6: 32px;
    --s7: 48px;
}

[data-theme="dark"] {
    --canvas: #141519;
    --surface: #1b1d22;
    --surface-muted: #23262c;
    --border: #2e3138;
    --border-strong: #3c4049;
    --text: #eceef1;
    --text-muted: #a0a6b1;
    --text-subtle: #8b919c;
    --accent-soft: color-mix(in srgb, var(--accent) 18%, transparent);
    --success-soft: rgba(23, 128, 74, 0.18);
    --danger-soft: rgba(200, 50, 43, 0.18);
    --warning-soft: rgba(168, 100, 0, 0.2);
    --shadow-pop: 0 8px 24px rgba(0, 0, 0, 0.5);
}
```

Accent: one saturated color. Never two. Dark theme: lighten if on-accent contrast < 4.5:1.

## Type

Inter, single family. Numbers: `tabular-nums`.

- Page title: 20/28, 600
- Section/card title: 15/22, 600
- Body, table cells: 13/20, 400
- Label (KPI, field, column head): 12/16, 500, `--text-muted`
- KPI figure: 24/32, 700, `--text` or `--accent`
- Meta, help: 12/16, 400, `--text-subtle`

Max size 20px outside KPI figures. No italics. No uppercase (optional exception: KPI labels, 11px, tracking .04em).

## Layout

- Shell: sidebar 220px + content. Page bg `--canvas`; content in `--surface` cards with `--border`.
- Content: padding 32px, max-width 1280px, 16px between cards, 24px between sections.
- List page order, fixed: title, KPIs (max 4), toolbar (search, filters, primary action), table.
- One primary action per screen, top right or toolbar end.
- Sidebar: `--surface`, right border, logo top, profile + logout bottom. Item: 18px icon + 13px label, 36px high. Active: `--accent-soft` bg, 600 weight, 3px accent bar left.
- More than 8 top-level modules: replace sidebar with top nav (icon above label, accent underline on active).

## Components

- KPI card: muted label, bold figure below, 16px padding. Optional delta badge right of figure. No icon, no colored bg.
- Table: head 12px/500 muted, 36px high. Rows 48px (40px compact), horizontal `--border` separators only, no zebra. Hover `--surface-muted`, whole row clickable. Text left, numbers right, empty value = muted dash. Status = badge, never raw colored text. Card header: title + count badge left, search right.
- Button: 36px high, `--radius`, 13px/500, optional 16px icon left. Primary: accent bg. Secondary: surface bg + `--border-strong`. Ghost: no bg/border, muted bg on hover. Destructive: danger text; solid danger only in confirm modal.
- Input: 36px high, `--border-strong`, `--radius`, 12px label above. Focus: accent border + `0 0 0 3px var(--accent-soft)`. Search: leading icon, specific placeholder.
- Filters: row of quiet selects (label + chevron) under search. Periods: segmented control. Active filter: removable tag.
- Badge: 20px high, `--radius-sm`, 11px/500, soft bg + same-hue text. Neutral: `--surface-muted` + `--text-muted`.
- Popover/menu: surface, `--radius-lg`, `--shadow-pop`, border. Menu item: icon in muted square, 13px/500 title, 12px muted description.
- Charts: accent + two grays (#4B4F58, #B4B8C0). No rainbow, faint or no grid, direct value labels, square-dot legend on top.
- Icons: Lucide only, 1.5px stroke, 16 or 18px, `--text-muted`.

## States

Every screen handles all four:

- Loading: content-shaped skeletons, no full-page spinner.
- Empty: one sentence on what to do + primary action.
- Error: plain language, no technical code, retry button.
- Success: toast bottom right, 4s.

Transitions: 120-150ms ease-out, color and opacity only.

## Content

- Short domain labels. Button = verb. Page title = noun of what is shown.
- Format numbers, currency and dates in the UI locale.
- Realistic demo data, never lorem ipsum.

## Never

- Gradients, glassmorphism, glow, card shadows.
- Second accent, or accent as decoration.
- Cards inside cards.
- Radius > 12px; mixing pill and square buttons.
- Centered text in tables or forms.
- Colored icons, illustrations, emoji.
- Hero sections, oversized titles, marketing subtitles.
- Any value outside tokens.

## Pre-ship check

- One primary action per screen.
- Accent only where allowed.
- All spacing multiples of 4px.
- Numeric columns right-aligned, `tabular-nums`.
- Four states implemented.
- Text contrast >= 4.5:1, visible keyboard focus.
- Readable at 1280px; table scrolls horizontally below.

## Console map

Two nouns: **Service** (what calls) and **API** (what is called). Everything else is said in their
terms and done on the page of one of them.

| To do this | Go here |
|---|---|
| See what needs somebody | Overview: the "To do" list, each row a verb that leads to the exact place |
| Connect a service to an API from nothing | Connect a service (`/setup`): API, service, then the key and a test call |
| Add, replace or date a **secret**; sign in at an API; test or edit its destination | The API's page |
| Rotate or approve a **key**; pause, rename or delete a service; set its origins | The service's page |
| Let a service call an API, limit, pause or remove that **access** | The service's page ("APIs it can call") or the API's page ("Services allowed"): the same panel |
| Read calls, search them, export them; read who changed what | Activity: Calls, Journal |
| Accounts, assistants (MCP), key rotation age, cached answers | Settings: Accounts, Assistants, Deployment |
| What a caller sends; wiring a repository or an assistant | Documentation, AI coding |

Navigation: Overview, Services, APIs, Activity, Settings, Documentation. The notifications bell sits
in every page header. Sign-in, an assistant's consent, a secret an assistant asked for and a key a
service asked for are standalone pages outside the shell.

- One primary action per screen: Overview "Connect a service", lists "New service" / "Add an API",
  a service "Add an API", an API "Allow a service" (or "Add secret" while it has none).
- A cell that names a service or an API links to it. A state that asks for something carries the
  verb that does it.
- A secret lives on its API and is never shown again. A key lives on its service, is shown once, and
  a pending key is approved with the code the service printed: the console never displays a code.
- Words shown to the reader: API, Service, Access, Secret, Key. Never activation, connection, grant,
  credential, provider, registry, in any language (a test enforces it).
