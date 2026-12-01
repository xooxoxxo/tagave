# tagave design system: Porcelain & Dew

A calm, airy catalogue with plenty of whitespace. Surfaces, inputs, badges, chips and buttons stay flat and matte, divided by crisp 1px hairlines, with dew blue reserved for the primary action, links, focus and active selections. PRODUCT.md covers product strategy.

## Sources of truth

- `packages/web/src/styles/tokens.css`: every colour, type, space, radius, motion and layer token, for light and dark.
- `packages/web/src/styles/index.css`: baseline element styles. They are wrapped in `:where()`, so any class overrides them. Every action in the app is a `Button`, `IconButton` or `LinkButton`; a bare `<button>` is only ever structural (a clickable row, a tab, a star, a disclosure). Its baseline is deliberately flat: a `--accent` background colour and no shadow, gradient or filter, so a page class that sets only `background-color` or `background: transparent` replaces it completely. Bare `h1` takes the headline role and bare `h2` the title role, so page titles and section heads are set in the thin display face; `h3` and below stay in the body face. `baselineStyles.test.ts` guards this, and `pageStyles.test.ts` keeps hex colours, raw small pixel radii and heavy display weights out of page CSS while permitting tokenized radii (`--r-tight` through `--r-popover`, `--r-avatar`).
- `packages/web/src/components/ui/`: production primitives.
- `packages/web/src/theme.ts`: the theme preference (system, light or dark).
- **Storybook** (`packages/web/.storybook`, stories next to each component as `*.stories.tsx`, foundations in `packages/web/src/stories`): the reference for what exists. Every primitive with its props, a usage note, and a story per variant, size and state, in both themes, rendered with the app's fonts, tokens and global styles; the Foundations pages read the tokens live from `tokens.css`. `pnpm --filter @tagave/web storybook` runs it on port 6006; `build-storybook` builds it to `packages/web/storybook-static`.

## Principles

1. **Quiet stage, flat matte controls.** Surfaces are flat and hairlines are 1px. Content, badges, chips, fields and buttons carry no decorative gradients, specular sheens or backdrop blurs. Colour is reserved for the primary action, links, focus rings and small status dots.
2. **Thin display, sturdy body.** The display face at weight 200 or 300 carries the elegance. Body text is never lighter than 400. Data is never set in the display face.
3. **One accent, dew blue.** The only other hue is danger. Status colours are desaturated and appear only as small dots or tinted notes, never as heavy fills.
4. **Air.** Sections sit 72 to 96px apart and cards have 20 to 24px of padding. Content is at most 1080px wide on marketing pages and 1280px in the app.
5. **Same accent discipline, both themes.** In dark mode the primary button stays a solid dew fill lit cleanly for dark surfaces, with a dark label (`--dew-ink`). It is never inverted.

## Typography

The faces are Urbanist (display), Figtree (body and controls) and JetBrains Mono (paths, tag keys and diffs). They are Google Fonts, self-hosted through `@fontsource` so an offline homelab still gets them. The app never calls a font CDN. Urbanist is loaded in weights 200, 300 and 400 only. It reaches the page through `--type-display`, `--type-headline` and `--type-title`, which bare `h1` and `h2` use; a page class on an `h1` or `h2` therefore never sets a weight above 400, which would be a synthesised bold. Figtree is loaded from 400 to 700.

| Role | Token | Face and size | Use |
| --- | --- | --- | --- |
| display | `--type-display` | Urbanist 200, clamp(44–88px) / 1.02, -0.025em | Landing hero, empty-state hero |
| headline | `--type-headline` | Urbanist 300, clamp(28–40px) / 1.15 | Page titles (`h1`, PageShell) |
| title | `--type-title` | Urbanist 400, 22px / 1.3 | Card titles, section heads (`h2`) |
| body-lg | `--type-body-lg` | Figtree 400, 18px / 1.6 | Lede paragraphs |
| body | `--type-body` | Figtree 400, 16px / 1.6 (tables 14px) | Everything someone reads |
| ui | `--type-ui` | Figtree 500/600, 15px | Buttons, tabs, navigation |
| label | `--type-label` | Figtree 500, 12px, uppercase, 0.14em | Eyebrows, column heads |
| mono | `--type-mono` | JetBrains Mono 400, 14px (13px in tables) | Paths, tag keys, diffs, commands |

Rules:

- Below 28px, never use a weight under 300.
- Below 40px, never use a weight under 200.
- Durations, counts and track numbers use `font-variant-numeric: tabular-nums`.
- At most once per page, one hero word may be set in `--dew`.

## Colour

Components use the palette tokens. Legacy names such as `--bg-primary`, `--text-secondary`, `--accent` and `--surface-success` still exist for older pages. They resolve to the palette, so those pages follow the theme too.

| Role | Token | Light | Dark |
| --- | --- | --- | --- |
| Canvas | `--canvas` | #F6F8FA | #0D1115 |
| Rail (navigation) | `--rail` | #EFF3F6 | #11161C |
| Surface (cards, inputs) | `--surface` | #FFFFFF | #141A20 |
| Recessed / hover | `--mist` | #EBEFF3 | #1B232B |
| Hairline | `--line` | #DCE2E8 | #29333D |
| Control border | `--line-strong` | #C3CCD5 | #3A4651 |
| Text | `--ink` / `--ink-2` / `--ink-3` | #16202A / #46525E / #5E6975 | #E7EDF2 / #A9B5C0 / #8795A2 |
| Accent | `--dew` (with `-hi`, `-lo`, `-tint`) | #276A82 | #5FB0CC |
| Label on accent | `--dew-ink` (legacy `--on-accent`) | #FFFFFF | #04202A |
| Danger | `--danger`, `--danger-ink` | #A83A36 / white | #E0716B / #2A0706 |
| Status dots | `--ok`, `--warn` | #387352, #8A5E0E | #6DBE8F, #D9A94A |
| Focus ring | `--ring` | #276A82 | #8ACBE0 |

`tokenContrast.test.ts` uses the WCAG formula to check every ink-on-fill pair the primitives use, in both themes. Text pairs must reach 4.5:1 and focus rings (including the invalid-field outline and a ring over a selected row) and status dots must reach 3:1. Resting control borders are held above hairlines but below 3:1 on purpose: the field is identified by its fill, label and placeholder, and the focus ring carries the 3:1 guarantee. The same test checks that the two dark blocks (the OS setting and the explicit choice) are identical. Measured values differ slightly from the original specimen: `--ink-3`, `--ok` and `--warn` were darkened in light mode so that they pass on `--mist` and their tints.

**Themes.** Light is the default. The dark palette applies when the OS prefers dark, unless the viewer chose light, or whenever `data-theme="dark"` is set. Your settings › Appearance has a System / Light / Dark switch (`ThemeSwitch`). The choice is stored in `localStorage` under the key `tagave-theme`, with every access guarded. An inline script in `index.html` applies the choice before first paint.

**Adaptive colours.** Your settings › Appearance › Theme › Adaptive (the default). While a cover plays, the accent, the canvas and its wash, and the player bar take the cover's colours: Material Color Utilities picks the source colour (Celebi quantizer, then Score), and its schemes give the roles at fixed tones (`src/adaptive/scheme.ts`). The accent is primary at tone 40 / 80. The canvas and the bar come from the quieter TonalSpot scheme: the bar is one opaque surface (secondaryContainer) a step away from the canvas, with its own inks at 7:1 and 5:1. A cover with no usable colour keeps the dew accent. The cover's values go to the `--ad-*` properties on `<html>`, and `data-adaptive` points the palette at them (`styles/adaptive.css`). They are registered colours, so a new cover cross-fades over 600 ms. Reduced motion and a theme switch swap them at once. `adaptive/scheme.test.ts` checks every pair on 300 random covers, and at every tenth of the fade between covers. The Equalizer glow (off by default) is an aurora along the player bar (on a phone, the mini bar), behind its content. Three curtains of colour in three hues from the cover's scheme (or the theme's accents) blend into each other. They are streaked, fade upward, drift sideways at their own slow paces and fold through one another. The music breathes through it: brighter, higher and drifting faster when loud, easing over seconds, never jumping. Paused, it dims and settles to a low ember. On desktop and Android it follows the music through a Web Audio analyser. On iOS, where routing audio through Web Audio stops background playback, it drifts in CSS instead; reduced motion holds it still. Each hue has a vivid core along the bottom edge, under the text, and a veil at about the bar's own lightness that rises behind the text: colour rises, brightness does not. Over any part of it the bar's text keeps 4.5:1 and its keys and seek fill 3:1 (`adaptive/aurora.ts`, tested on covers, cross-fades, themes and the brand bar).

**Colour themes.** Your settings › Appearance › Theme: Adaptive, Classic, Moody, Mono and Custom, each card a live mini preview. Adaptive and Classic keep the brand tokens (Classic is today's dew teal). The others are a seed colour, optionally a second accent for the player's seek fill and glow, run through the same Material schemes (`src/themes/engine.ts`): every colour token is generated, each text colour found by tone search against its surfaces, and `engine.test.ts` checks every pair on 400 random seeds in both modes. The tokens go inline on `<html>` with `data-themed`; the player bar's go to `--th-bar*`, handed to the bar by `styles/themes.css`, and the logo keeps the brand teal (`--logo-*`). The choice is the person's, on the server (`/api/v1/me/prefs`), so it follows them between devices; Light / Dark / System stays per device. The browser caches both modes' tokens and an inline script in `index.html` applies them before first paint.

## Scale

- Space: `--space` is 4px, with steps of 4, 8, 12, 16, 20, 24, 32, 40, 48, 72 and 96px (`--space-xs` to `--space-4xl`).
- Radius: `--r-tight` 6px (compact badges, Care filters, thumbnails), `--r-control` 8px (inputs, selects, buttons, chips), `--r-item` 10px (nav items, rail links, active rows), `--r-panel` 12px (flat bordered panes, callouts), `--r-popover` 16px (popovers, modals, command search), `--r-cover` 14px (album sleeves), `--r-card` 12px, `--r-inner` 8px, `--r-kbd` 8px, `--r-avatar` 50% (circular user monogram), and `--r-pill` 999px (icon buttons, status dots, count pills, segmented tracks). Radii in page CSS always come from tokens, never raw `1px–12px` literals.
- Controls: `--h-control` 48px (40px on phones), `--h-control-sm` 36px, `--h-setting` 32px (40px on coarse pointers and phones), `--h-chip` 30px. Standard field widths: `--field-sm` 112px, `--field-md` 240px, `--field-lg` 320px. On coarse pointers a small button or dense field grows to 44px.
- Motion: `--dur-fast` 80ms (press), `--dur` 180ms, `--dur-slow` 280ms, `--ease-out`, `--ease-spring`, and `--dur-indicator` 300ms for sliding indicators.

## Buttons

`Button` takes `variant` (`primary | secondary | quiet | quiet-danger | danger`, where the older `ghost` is the same as `quiet`), `size` (`md | sm`), `icon`, and `loading`. The label is always rendered inside a child `<span>` with Figtree 600, so a `<button>`, a `LinkButton` and a button with a page class all render the same. `IconButton` is a circular (`--r-pill`) button that needs a `label` for its accessible name. `LinkButton` takes the same props for navigation. Never put a link inside a button.

Buttons are flat matte controls (`--r-control`, 8px) with no gradients, no specular sheen and no `backdrop-filter`:

- **Primary:** clean solid `--dew` fill with `--dew-ink` label, shifting to `--accent-hover` on hover and `--dew-press` on press. Use at most one per view.
- **Secondary:** completely flat `--surface` fill with a 1px `--line-strong` border and `--ink` label, shifting to `--mist` / `--mist-2` on hover and press.
- **Quiet:** text in `--dew` with a faint dew wash on hover.
- **Quiet danger:** text in `--danger` with a faint danger wash on hover. This is how a destructive trigger rests on a page (Delete, Stop, Discard); a two-press confirmation only changes its label.
- **Danger:** solid `--danger` fill with `--danger-ink` label. It appears only as the final button of a confirm dialog (`tone: 'danger'`), never at rest on a page, so nothing red competes with the primary action.
- **Revert is not delete.** Undoing applied changes is a secondary button with the undo icon (`UndoIcon`), not a danger button.

States:

- The button never moves: no translate, no scale, no shadow growth on hover or press.
- Press sinks the label 1px inside the button (`--dur-fast`) and returns cleanly over 140ms (`--ease-out`). Reduced motion keeps colour changes and drops label movement.
- Focus shows a 2px `--ring` outline with a 3px offset.
- Disabled renders as a calm flat muted state (`--mist` fill, `--line` border, `--ink-3` label; transparent fill for quiet variants) without grayscale filters.
- Loading keeps the width and variant colour, swaps the label for a spinner (the label stays in the accessibility tree), sets `aria-busy` and blocks repeat presses.

`Button` defaults to `type="button"`. A form's submit button must set `type="submit"`. Labels are verbs in sentence case, one to three words.

Accessibility and fallbacks: reduced motion turns every transform off. Forced-colours mode switches to system `ButtonFace` / `ButtonText` with a 2px border.

## Other primitives

- **Input, Select, Textarea, TextField:** flat matte fields (`--r-control`, 8px), 48px tall (36px with `dense`, 44px on coarse pointers), with a flat `--surface` fill and 1px `--control-border` (`--line-strong`) border, zero vertical gradients and zero inset trough shadows. Focus turns the border `--dew` with a subtle 3px dew halo, and `:focus-visible` adds a solid 2px `--ring` outline (`--danger` when invalid). The outline is the indicator that must reach 3:1; the halo is decoration. `TextField` owns the label, ID, required marker, hint, error and `aria-describedby`. Its `previousValue` shows a pending change struck through, with a dew dot, for bulk tag editing. Leave `previousValue` undefined when there is no pending change. `null` (an absent tag), `''` and whitespace-only values read "(empty)", never nothing. Checkboxes and radios stay native, with `accent-color`.
- **SearchField:** a flat search field (`--r-control`) with a leading icon and a trailing `/` hint. It needs a `label` for its accessible name. Pressing `/` anywhere outside a text field focuses it.
- **Chip:** a 30px flat matte control (`--r-control`, 8px) with a 1px `--line` border and `--surface` fill in Figtree 500 13px. With `onClick` it becomes a toggle button with `aria-pressed`. An `active` chip uses a flat `--dew-tint` fill with `--chip-on-ink` label. `dot` adds a 6px status dot. No gradients or bevel shadows.
- **Badge:** a quiet flat tonal status label (`--r-tight`, 6px) with a 6px status dot, or a borderless dot-status (`variant="dot"` / `dot`) rendering a 6px dot beside plain tabular text for operational rows. No gradients or inset bevels. `statusTone()` maps plan and job states to a tone.
- **Banner:** a flat tinted note (`--r-inner`) with a status dot. It explains an outcome or a condition the viewer can act on.
- **CoverArt, CoverChip:** every album cover (album grid and list, artist discography, Home, the album page) is a `CoverArt`: an intact square with `--r-cover` (14px) corners. Without art it draws a dew-tinted field, a thin groove mark and the title's initials in the display face; no emoji and no track count. State badges are `CoverChip`s: small frosted chips floating in a corner of the cover, with the state in words and a status dot. There is no strip across the bottom of the cover. `dimmed="missing"` fades and desaturates the art and adds a dashed rim; the chip stays at full strength.
- **Card, StatCard, Surface:** cards are opaque `--surface` with a 1px `--line` border, `--r-card` (12px) and an ultra-subtle hairline elevation (`--shadow-card`). They get no gloss and never nest for decoration. StatCard values are body-face, tabular data. `Surface variant="glass"` is only for layers that float over content: popovers, the sticky plan bar, toasts. Never put glass on glass or behind large scrolling areas.
- **Tabs:** a flat hairline track (`--mist`) with an elevated `--surface` sliding thumb (`SlidingPill`). There is one tab stop, and Left/Right (wrapping), Home and End move between tabs. Pass the real `panelId`. Tabs switch a local section; use navigation links to move between pages. On a narrow screen the track scrolls sideways: `useScrollFade` brings the current tab into view and fades whichever edge hides more tabs (`data-scroll-fade` in `index.css`), and the strip snaps to whole tabs, so a cut label reads as "more this way". Any other sideways strip (the album sections, the Settings sections on a phone) uses the same hook.
- **ConfirmDialog:** every confirmation goes through `confirmDialog({ title, message, confirmLabel, tone })`, which resolves true or false; `ConfirmHost` is mounted once at the root. It is a modal `<dialog>` labelled by its title and described by its message: the page behind is inert, Tab stays inside, Esc or a click on the backdrop cancels, and focus returns to the control that opened it. Focus starts on the confirm button, or on Cancel when `tone: 'danger'`. The title is a question, the confirm label is the verb ("Delete", "Apply changes"). Never call `window.confirm()` or `alert()`; a test guards this. An action asks first (danger tone) when it loses something one click cannot get back or stops work in progress, such as Forget on a key, Revoke on a link or Cancel on a run; one that is undone by one click (removing a price) does not ask (`askFirst` holds the settings pages' confirms).
- **SegmentedControl / ThemeSwitch:** native radio buttons in a flat `--mist` track with a 1px `--line` hairline and a crisp `--surface` sliding thumb (`SlidingPill`). `size="sm"` is compact (`32px` total height, `min-width: 44px` per option; `40px` on coarse pointers) for operational rows and toolbars.
- **Tooltip:** a small glass label that opens on hover and focus. It closes on Escape, blur or pointer leave, can itself be hovered, and adds `aria-describedby` to its trigger. `side` (top, bottom) and `align` (center, start, end) keep it inside the panel when its trigger sits near an edge. Use it only for supplementary text.
- **Table:** 44px rows with hairline dividers, no zebra stripes and `--mist` on hover. Column heads use the label style. Numbers are tabular. The table scrolls inside its own container on narrow screens.
- **Menu:** the "⋯" menu and account popover. A trigger opens a crisp `--surface` list of actions (`--r-popover`, 1px `--line` border, `role="menu"`); arrow keys, Home and End move, Escape or a click outside closes and focus returns to the trigger. It renders into `<body>` so no stacking context covers it, flips above the trigger when there is no room below (or anchors to the right of the sidebar, bottom-aligned above the player bar via `placement="right-end"`), and on a phone (640px and below) becomes a sheet on the bottom edge over a soft scrim.
- **Collapse:** the accordion motion. A one-row grid whose track animates from `0fr` to `1fr` (240–260ms, ease-out) while the content fades in and settles 4px, so the content below is pushed smoothly and never jumps. Closed content is `inert`; children mount on first open; reduced motion switches instantly.
- **EmptyState:** a headline in the display face plus one sentence about the next useful step. Keep "nothing here" separate from "failed to load".

## Settings

Every page in Your settings, Settings and Library care's settings tabs is built from three primitives in `components/ui`.

- **SettingsGroup:** a head in the label style (title, an optional `?`, a save status, a meta value on the right), then its rows on one surface, divided by hairlines. `id` gives a link an anchor (`/settings/modules#integrations`).
- **SettingsRow:** the label on the left, one compact control or a value on the right.
- **HelpToggle:** help sits behind a `?`, never inline. A row or group holds labels and values only.

A section is one `h2`, its nav label, rendered by the frame (`SettingsPage`, `YouPage`; a module page uses the module's name), then groups. Pages render no heading of their own and their CSS styles none; a test checks that and that no settings class is dead.

The save model (`SaveStatus`, `SettingsSave`, `useSaveFlash`, `useSettingsDraft`):

- A single choice (Off/On, a segmented control, a select, one checkbox of a list) saves when changed and shows `✓ Saved` in its group's head, except a device pref (Appearance), which applies at once on this device and shows only `Not saved` when the server save after it fails, as the theme does.
- Typed fields save with one Save per group, disabled until the draft differs from what is saved, its status beside it. A choice inside a connection not saved yet joins that Save.
- A failure says `Not saved` or the server's sentence, as an alert, and keeps the draft.
- Secrets keep their own Set, Replace and Forget, never part of a group's Save. Actions (Add folder, Scan, Back up now) are buttons, not settings.

An empty value is a word (`Unknown`, `Not set`, `None`), never a dash or a blank.

## Brand mark

The mark is an agave rosette resting in a dew-glass orb: a tall centre leaf, two rising leaves and two low ones on a small base. Its colours are the dew tokens, so it follows the theme like the primary button: a deep drop with a white plant in light mode and a lit drop with a dark plant in dark mode. It reads at 16px.

- App: `components/BrandMark.tsx`, inline SVG next to the live wordmark, hidden from assistive technology.
- Favicon: `public/tagave-mark.svg` switches palettes with `prefers-color-scheme`; `favicon-48.png` and a 180px `apple-touch-icon.png` (the light mark on the canvas colour) back it up.
- Landing page: one `<symbol>` in `site/index.html`, plus `site/img/mark.svg`, `favicon-48.png`, `apple-touch-icon.png` and `og.png`.

## Layout and motion

- Page gutters use `--page-pad`, which drops to 16px on phones. Every page must be free of horizontal scroll at 400px wide.
- The app shell has two responsive tiers: desktop (`≥901px`) and tablet/phone (`≤900px`). On desktop, there is no horizontal top bar: a pure collapsible left sidebar (`236px` expanded ↔ `60px` slim icon rail, toggled via the header icon button or `⌘\` / `Ctrl+\` at any desktop width) sits on `--rail` with a `1px solid var(--line)` right border. Its top row holds the `28px` circular `BrandMark`, lowercase `tagave` wordmark (Home) and collapse toggle; the scrollable middle holds Browse and (with `library.edit`) Care (`Library care` with its tabular open-task count pill or `6px` accent dot in rail mode, and `Tag changes`) with crisp `17px` `1.6px`-stroke monochrome icons and flat `--dew-tint` active rows; the bottom docks a single compact `AccountFooter` row (`30px` circular monogram with the owner's `6px` accent update dot, name, role subtitle and chevron) whose `232px` popover opens to the right of the sidebar, bottom-aligned above the player bar (`Your settings`, `Settings` when a server section exists, divider, quiet-danger `Sign out`). Global search floats unobtrusively top-center in the main stage (`FloatingSearchTrigger`, whisper-faint at rest with subtle `--dew` hover glow, morphing into `SearchModal`, hidden on Settings/Your settings and toggleable `Off | On` in Appearance while `⌘K` / `Ctrl+K` always works). On `≤900px`, a single `56px` top bar (`[☰]` with update dot or `[←]` back on detail/subpages + page title + Search icon) opens a slide-over drawer (`300px` on tablet, full-width on `≤640px`) containing Browse, Care, Playlists and the inline account footer actions with zero nested sheets. The Discogs notice sits at the foot of the page content and scrolls with it; it never holds a strip of the screen.
- With a player installed, the player bar is always on a desktop or tablet, as in Spotify, Qobuz or Tidal: its own full-width opaque `--surface` (or `--ad-bar` in Adaptive/themed modes) row under the page and the sidebar, separated cleanly by a crisp `1px solid var(--line)` top border. Before anything is queued its keys, seek bar (`-:--`) and queue key are disabled and the track slot is empty; once something was played it keeps the last track, paused. It has no close key; Now Playing clears the queue. A phone shows the mini bar only while a queue exists.
- Detail pages (an album, an artist, a plan) trade the mark for a back button: on a phone it takes the mark's place in the bar, on wider screens it sits in a slim bar over the page. Back returns to where the viewer came from in the app, or to the parent list when the page was opened cold. The page's title fades into the bar once its own heading scrolls under it.
- Tables with more than three columns turn into stacked rows on a phone rather than squeezing the main column. The album track list is not a table: it is a player's list (number, title with the artist under it only when it differs, length), 56px rows on a phone. The Reviews tab's Critic scores and From the web keep the same rhythm as a ledger (`ReviewsLedger`): one row per source with its name (what it is under it), the score flush right in tabular figures and the link out in a fixed 44px column, so an arrow never wraps alone. Critic scores group by provenance, the source's aggregate first and the outlets it relayed under it; a written review is a row whose excerpt opens in place. An item in a list with its own remove button (a listen, a clipping) keeps the ✕ in a column of its own.

## Maintenance

Maintenance is an app-wide mode (the wrench toggle in the bar, the Library care header, or Shift+M; remembered per browser in `localStorage` under `tagave-maintenance`). Off is the default: pages show the music, and an album speaks up only when a real discrepancy needs a decision (needs review, a likely split album, an owner request that failed, a task that got resolved). On, the curation layer appears: the album's state chip and provider links, every library issue in the attention strip, the Manage menu, per-track marks and missing tracks in the list, quality badges on album covers, and provider links, refresh and skipped releases on artist pages. `utils/albumAttention.ts` holds the rules and is tested.

## Library care

Library care (`/work`, `/plans`, `/plans/:id`) is a dedicated drilldown workspace (`CareWorkspace`, `CareRail`, `CareSplitPane`) sharing the same flat matte grammar as Settings:

- **Dedicated `236px` Care rail:** Entering `/work` or `/plans` replaces the main sidebar on desktop (`≥901px`) while keeping the docked bottom `AccountFooter` and full-width `PlayerBar` intact (zero double-sidebar). The rail leads with `← Back to tagave` and `Library care` (`Urbanist 300 22px`), followed by grouped navigation (`Triage`: `Review matches`, `Resolve gaps`, `Identify`, `Tasks`; `Automation`: `Autotagger`, `Genre mapping`; `Files & jobs`: `Inbox`, `Organize`, `Moved`, `Deleting`, `Getting`, `Tag changes`, `Activity`). Active items carry a `--dew-tint` fill, a `2px` leading `--dew` accent bar, and right-aligned tabular counts. All `?tab=<slug>` URLs are preserved.
- **Flush header:** No bordered header card — `Urbanist 300 28px` active view title + muted tabular item count on the left, optional whisper-faint top-center `FloatingSearchTrigger`, and a compact `30px` `--r-tight` (`6px`) `Maintenance: Off | On` switch (`⇧M`) on the right.
- **2-pane Master-Detail studio workbench (`CareSplitPane`):** Triage views (`Resolve gaps`, `Tasks`, `Identify`, `Inbox`, `Organize`, `Review matches`) split into a `~40–42%` scrollable left queue (`1px` right hairline, pinned flat `6px`-radius category filter chips, buttonless 2-line hairline rows at `min-height: 58px`) and a `~58–60%` generously padded right detail studio pane (`64px` `--r-tight` cover, metadata, flush-right `Open album ↗`, contextual body, and unclipped flat bottom action bar). `J` / `↓` and `K` / `↑` step through queue rows when focus is outside form fields; `Enter` focuses the primary action.
- **Specialized Care views:** `Identify` opens with one compact 1-row flat KPI strip and slim inline provenance bar above the unmatched split pane. `Autotagger` uses a slim `40px` flat 4-step hairline horizontal stepper, cardless 2-column hairline `SettingsGroup` setup on Step 1, and a 2-pane split on Step 3 (tracklist comparison + `C`/`W`/`U` footer + plain tabular probability left; `Gates` bars + collapsed `Agreement ▸` right). `Tag changes` (`/plans/:id`) places a `260px` plan summary/options/Apply right rail beside a full-height flat hairline expandable file diff table, with `PreviewOutcomeNotice` formatted as a crisp checklist. `Background activity` shows a compact 1-line status strip and flat hairline job tables with dot-only status labels. `AlbumAttention` matches `MaintenanceInspector`'s flat `8px` hairline grammar with zero drop shadow.
- **Mobile & tablet (`≤900px`):** The Care rail collapses into a top view-switcher button (`Resolve gaps (12) ▾`) opening a grouped bottom `Sheet`, and `CareSplitPane` collapses into a List → Detail stack with a `56px` `← Back` bar.
- Button groups wrap with 14px gaps.
- Popovers fade in and rise 4px (180ms, ease-out). Sticky bars and toasts slide up (280ms). Nothing loops, pulses or shimmers at rest.
- Layers stack in this order: sticky, backdrop, dropdown, modal, toast, tooltip (`--z-*`). Never add a local z-index for a shared overlay.

## Do and don't

**Do**

- Keep 90% of every screen flat, quiet and divided by hairlines.
- Use Urbanist 200/300 at large sizes and Figtree for anything someone has to read.
- Reserve the dew accent for the primary button, links, focus and active chips.
- Check both themes and a 400px width on every UI change.
- Measure contrast for any new ink-on-fill pair and add it to the contrast test.

**Don't**

- Don't put gloss, gradients, rims, sheen or backdrop-filter on cards, badges, chips, inputs, secondary buttons, tables or navigation.
- Don't use purple gradients, cream with terracotta, neon on black, or a second accent hue.
- Don't use raw literal `1px–12px` radii in page CSS — always use the radius tokens (`--r-tight`, `--r-control`, `--r-item`, `--r-panel`, `--r-popover`).
- Don't set body text, table data or labels in the display face.
- Don't invert the primary button between themes.
- Don't hard-code colours in page CSS. Use the tokens so both themes work.

## Adoption

Every page uses this system: navigation, Home, the album grid and album page, artists, search, Library care, tag changes and the plan wizard, background activity, every settings section (on `SettingsGroup` and `SettingsRow`), setup, onboarding and sign-in. Some page CSS still uses the legacy token names; they resolve to the palette, so rename them when you touch a rule. When you add or change a page:

1. Use the primitives for every action: one solid primary button per view, flat secondary buttons for the rest, quiet text buttons for dismiss and cancel. Destructive triggers are quiet danger text; the solid red button lives only in the confirm dialog.
2. Filters and suggestions are flat matte chips (`--r-control`, active one dew-tinted). In the album filter rail every row is checkbox, left-aligned label, then the count flush right in tabular figures, and a row shows a tooltip only when its label is cut off; fields take the global flat control baseline (`--r-control`), so a page class only sizes them.
3. Floating layers (search, the review decision bar, toasts, the wizard footer) are glass; cards and tables stay opaque and flat.
4. Use tokens for every colour and radius. No hex, `white`, `rgba(0,0,0,…)` or raw small pixel radii in page CSS.

Extract a new pattern into `components/ui` only after it has at least three comparable uses, and add each new variant to the catalogue.

## Validation

Run web type checking, the Vite build and Vitest for `@tagave/web`. The contrast and primitive-contract tests live in `components/ui`. In the catalogue, at desktop width and at 400px, in both themes, check:

- the button states: hover, press, focus, disabled, loading
- field validation
- tab arrow keys
- tooltips with the keyboard

## Component library and story tests

Storybook documents the primitives; this file holds the rules. A new primitive in `components/ui` gets a `*.stories.tsx` beside it: a Playground story bound to its props, one story per variant, size and state (hover and focus-visible through the pseudo-states toolbar, disabled, loading, error, long text, right to left where text direction matters), and a `docs.description.component` that says when to use it and when to use something else.

`pnpm --filter @tagave/web test-storybook` runs the story tests (Playwright, `packages/web/storybook-tests`) against the built Storybook:

- every story in both themes: an axe scan for WCAG 2.1 A and AA, and no console errors (a failing play function only logs);
- `geometry.pw.ts`: the sliding pill of SegmentedControl and Tabs at DPR 1 and 2, in both themes. The pill must sit on its item to 0.02px with equal gaps in the track, the label's capitals must be centred in the painted pill within 0.5px, and the drop must not tint the gap below the pill much more than the gap above. Also after switching, after a resize, while a sheet scales in, and before and after the web fonts load;
- every story in both themes at DPR 2: a screenshot against `storybook-tests/__screenshots__`. The baselines are rendered on the CI runner inside the official Playwright image, where the comparison runs: run the CI workflow by hand with *update storybook baselines* and commit the `storybook-baselines` artifact to that folder after an intended visual change. `pnpm --filter @tagave/web test-storybook:docker` runs the same image locally (`PLATFORM=linux/arm64` on Apple silicon, whose anti-aliasing can differ from the amd64 runners by a few pixels). Until baselines are committed, and on macOS unless `STORYBOOK_VISUAL=1`, the comparison is skipped and axe and geometry still gate. Stories tagged `no-shot` are not screenshotted, `shot-viewport` takes the whole viewport (dialogs, menus, toasts), `shot-padded` leaves room for a tooltip, and `shot-full` makes a phone story's screenshot the whole page (a whole tab, as in *Pages/Album › Info tabs*).
