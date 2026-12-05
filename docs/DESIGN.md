# SONARA design system

> Professional DJ software meets intelligent, autonomous music technology.

This document covers the visual language of the SONARA web app (`web/`): the principles, the tokens, the shared
components, layout, motion and accessibility rules, and who owns which file. Read it before changing any CSS or view code.

## 1. Principles

1. **Music first.** What is playing, what plays next and what the AI is doing must be clear in one glance from across
   the room. Everything else comes second.
2. **One accent.** The UI is near-black and charcoal with a single violet accent. Purple means *active, selected, or
   the main action*. Do not use pink, magenta or fuchsia. Mood colours tint only mood-specific surfaces.
3. **Light, not glass.** Depth comes from small steps in surface tone, a 1px top highlight and soft shadows. No
   `backdrop-filter`, no frosted panels, no random gradients.
4. **Dense but calm.** Small radii, few borders, tight and consistent spacing. Use a line only when it separates
   something; tone and space separate everything else.
5. **Numbers are instruments.** BPM, key, time, dB and percentages use tabular numerals and never jitter.
6. **Motion explains state.** Animate only to show a change (playing, loading, entering). Never loop decoration, and
   never animate layout. `prefers-reduced-motion` removes motion that is not needed.
7. **Never block audio.** UI work stays off the audio path: no heavy main-thread work, transform/opacity animation only,
   rAF loops only while visible and playing, and style writes only when a value changed.
8. **Real or nothing.** No placeholder data and no fake controls. An empty state says what is missing and how to get it.

## 2. Files and load order

All CSS is in `web/styles/`. `web/index.html` links the files in this order. Do not use `@import`, because each import
loads after the one before it.

| # | File | Contents | Owner |
|---|------|----------|-------|
| 1 | `tokens.css` | Custom properties only: palette, semantic colours, type, spacing, radii, elevation, motion, z-index. The **only** file with raw colour values. | Design system (frozen) |
| 2 | `base.css` | Reset, document type, focus ring, scrollbars, selection, `.visually-hidden`, `.skip-link`, `kbd`, shared keyframes, global reduced-motion rule | Design system (frozen) |
| 3 | `components.css` | Shared components (section 5) | Design system (frozen) |
| 4 | `shell.css` | Wordmark, boot screen, top bar, tabs, status, view container, YouTube player dock | Agent A |
| 5 | `start.css` | Moods view: headline, mood grid, controls panel, START | Agent A |
| 6 | `onboarding.css` | First-run welcome guide | Agent A |
| 7 | `live.css` | Live DJ view, record button, visualizer (keep the `/* visualizer */` block last) | Agent B |
| 8 | `settings.css` | YouTube Music capture setup, Sound drawer, Settings dialog, AI setup, phone pairing | Agent C |
| 9 | `remix.css` | Remix Studio | Agent D |

`web/styles.css` was removed; it no longer exists. `test/web-design-system.test.js` checks that every linked file
exists, that every file in `web/styles/` is linked, and the token rules below.

No module injects CSS at runtime: the Save set dialog's styles are in `settings.css`.

## 3. Tokens (`web/styles/tokens.css`)

### Colour

| Group | Tokens | Use |
|---|---|---|
| Surfaces | `--bg-0` page, `--bg-1` panel/card, `--bg-2` control/input/inner well, `--bg-3` hover, `--bg-4` pressed/strong | Each step is one level closer to the user. |
| Fills | `--fill-1` … `--fill-4` (white at 4 / 7 / 10 / 14%) | Hover and pressed tints that must work on any surface. |
| Lines | `--line-1` separator, `--line-2` control outline, `--line-3` hover/emphasis, `--line-focus` | Use as few lines as possible. |
| Text | `--text-1` primary, `--text-2` secondary, `--text-3` labels/meta, `--text-4` disabled/decorative only | 1–3 pass AA (≥ 4.5:1) on bg-0…bg-3 (this is tested). |
| Violet ramp | `--violet-100` … `--violet-950`, plus `--violet-muted` | Raw ramp. Prefer the semantic tokens below. |
| Accent | `--accent` (fills, borders, indicators), `--accent-strong` (solid fill behind white text), `--accent-deep`, `--accent-text` (accent-coloured text), `--accent-fill` (primary button gradient), `--accent-gradient` (brand marks, bars), `--accent-wash` (tinted area), `--accent-edge` (selected outline) | Never put small text on `--accent` itself: white on it is 4.2:1. |
| State | `--live` (on air / playing deck), `--next` (incoming deck / cue, a cool indigo), `--success`, `--warning`, `--error`, `--error-strong` (solid: clip LED, record dot), `--error-text` | Each has an `-rgb` twin for alpha: `rgb(var(--next-rgb) / .16)`. |
| Mood | `--mood`, `--mood-rgb` | Set at runtime by `app.js`, `startView.js` and `liveView.js`. Only for mood-tinted surfaces. |

Use alpha through the rgb triplets, never through literals: `rgb(var(--accent-rgb) / .2)`, `rgb(var(--white-rgb) / .1)`.

### Type

- Font stack: `--font-sans` (Inter if installed, then the native UI font on each OS) and `--font-mono`.
- Scale: `--fs-2xs` 11, `--fs-xs` 12, `--fs-sm` 13, `--fs-md` 14, `--fs-base` 16, `--fs-lg` 18, `--fs-xl` 22,
  `--fs-2xl` 28, `--fs-3xl` 36 px (at a 16px root), plus fluid `--fs-display` (page headline) and `--fs-hero` (track title).
- Weights: `--fw-regular` 400, `--fw-medium` 500, `--fw-semibold` 600, `--fw-bold` 700, `--fw-heavy` 800 (wordmark and
  hero CTA only).
- Tracking: `--tracking-tight` (headings), `--tracking-display`, `--tracking-caps` (uppercase labels), `--tracking-wordmark`.
- Line height: `--lh-tight`, `--lh-snug`, `--lh-body`.
- Numbers: add `font-variant-numeric: tabular-nums` (or the `.num` class) to every changing number. Readouts (times,
  countdowns, slider values, dB, percentages, track counts) use the **body font** with tabular numerals, in every area
  (Live, Sound, Remix, Settings), so the same kind of value looks the same everywhere and the words around it ("in",
  "Now", "min", "múlva") read as text. `--font-mono` is only for the big deck readouts (`.deck-stat-value`: BPM, key,
  energy), the phone pairing code, and code or log text.
- Root size: `clamp(15px, .5vw + 8.8px, 22px)` gives 16px at 1440px wide and scales up on large screens. Everything is
  sized in rem, so the whole UI scales together. Media queries are in px.

### Spacing

The spacing scale is a 4px grid: `--space-0` 2, `--space-1` 4, `--space-2` 8, `--space-3` 12, `--space-4` 16, `--space-5` 20,
`--space-6` 24, `--space-7` 32, `--space-8` 40, `--space-9` 48, `--space-10` 64 px. Page side padding is `--gutter`, and
`--content-max` is the maximum content width.

### Radii

`--radius-xs` 3px (bars, meters, LEDs), `--radius-sm` 6px (chips, segments, small buttons), `--radius-md` 8px (buttons,
inputs, rows), `--radius-lg` 12px (cards, dialogs), `--radius-pill` (switches, slider tracks and dots only). Use `50%`
for circles. Nothing else is allowed (this is tested).

### Elevation and lighting

- `--highlight` is a 1px inner top light. Add it to raised surfaces.
- `--surface-panel` is the card background (a faint top light on `--bg-1`). `--surface-raised` is for controls, and
  `--surface-accent` is a violet-lit panel for the one most important card on a screen.
- Shadows: `--shadow-1` (controls), `--shadow-2` (popovers, toasts), `--shadow-3` (dialogs, hero art).
- Glows: `--glow-accent` (primary hover, ready states) and `--glow-soft`. Use at most one glowing thing per view.
- `--scrim` is the dialog backdrop.

### Motion

- Durations: `--dur-instant` 80ms (press), `--dur-fast` 140ms (hover, colour), `--dur-base` 200ms (toggles),
  `--dur-slow` 320ms (panels, view enter), `--dur-slower` 480ms (artwork cross-fade).
- Easing: `--ease-out` (default), `--ease-in-out` (loops, symmetric), `--ease-linear` (progress that tracks time).
- Under `prefers-reduced-motion: reduce`, all `--dur-*` tokens become 0ms, and `base.css` also cuts every animation
  and transition.

### Z-index

`--z-base`, `--z-sticky` (top bar), `--z-floating` (YouTube dock, tooltips), `--z-drawer`, `--z-boot`, `--z-toast`,
`--z-skip`.

The YouTube dock is the one floating element that must never be covered (YouTube's terms: the players stay visible,
unobscured and at least 200×200 while they play). While it shows, `body.yt-dock-on` reserves `--yt-dock-reserve` at
the bottom of the window: `.app` becomes the scroller above that strip (sticky bars stick to its bottom), and
toasts, drawers and dialogs end above the strip. New fixed bottom UI must do the same (see the dock block in `shell.css`).
On phones and short windows (`(max-width: 600px), (max-height: 600px)`) the dock sits in the page flow instead.

### Legacy aliases (removed)

The old aliases `--accent-a`, `--accent-b`, `--accent-light`, `--text`, `--text-dim`, `--text-faint`, `--mono` and
`--font` had no users left after the redesign and were removed from `tokens.css`. Do not bring them back. A test checks
that they are not defined and that no stylesheet or `web/ui` script uses them.

## 4. Rules for tokens

- No hex, `rgb()`, `rgba()` or `hsl()` literals outside `tokens.css`. The only exception is the stroke colour inside a
  data-URI icon.
- Every `var(--x)` must be defined in `tokens.css`, defined locally in the same file, or be one of the runtime variables
  `--mood`, `--mood-rgb` and `--fill`.
- No `backdrop-filter`.
- Transitions name their properties. Never use `all`, and never transition width, height, top, left, margin or padding.
  Do not transition `box-shadow` or `filter` either (they repaint every frame): switch them instantly, or fade a
  pseudo-element's `opacity` (see `.btn-start::before`). Keyframes animate only `opacity` and `transform`.

## 5. Components (`web/styles/components.css`)

| Component | Classes | Usage rules |
|---|---|---|
| Text roles | `.eyebrow`, `.section-title`, `.hint`, `.label` / `.field > label`, `.value`, `.field` | An eyebrow names a section. It is not a heading substitute when a real heading fits. Use `.hint` for one short line, not paragraphs. |
| Card | `.card`, `.card-head`, `.card-accent` | This is the one raised surface. **Never nest a card in a card**: use `.panel` inside. At most one `.card-accent` per view. |
| Panel | `.panel`, `.panel-accent` | A flat inner well without a border, for groups inside cards, dialogs and drawers. |
| Buttons | `.btn-primary`, `.btn-secondary`, `.btn-ghost`, `.btn-danger` (+ `.small` / `.btn-sm`, `.btn-lg`); `.btn-icon`; `.btn-start` (hero CTA) | Use one primary per area. `.btn-start` is only for START and Create; there is at most one on screen. `.free-ai-btn` and `.onb-next` share the primary look. Icon buttons need an `aria-label`. Destructive actions use `.btn-danger` and are never placed next to the main transport action. |
| Segmented control | `.segmented` > `.seg[aria-checked]` (role=radiogroup/radio), `.segmented-wrap`, `.lang-switch`, `.lang-compact` | Use for one choice out of 2 to 5. The selected segment is violet, never white. If a screen has a primary mode switch and a minor choice, area files may add a larger variant for the mode switch. Wire every radio group with `checkRadios()` + `radioKeys()` from `web/ui/dom.js`: one Tab stop (roving tabindex) and the arrow keys / Home / End pick, the same in every view. |
| Inputs | `.text-input`, `.vibe-input`, `.select-input` | All are full width by default. Inside `.inline-form` they flex. Each needs a visible label or `aria-label`. |
| Slider | `input[type=range].slider`, `.slider.vertical` | The filled track follows `--fill`, which `web/ui/dom.js` keeps in sync (`h()`, `setSlider()`, `syncSliderFill()`). Override `--fill-color` / `--track` locally for a different tone. For bipolar ranges (EQ ±12 dB), area files may centre the fill. |
| Toggle | `.switch-row` > `input[type=checkbox].switch` | Use for on/off settings that apply immediately. |
| Chip | `.chip` (static label), `.chips` > `.chip-btn[aria-pressed]`, `.chip-group` + `.chip-del` | Choice chips are for multi-select or presets. |
| Badge | `.badge` + `.badge-accent` / `-live` / `-next` / `-success` / `-warning` / `-error` | A tiny uppercase status tag (NOW, NEXT, BLEND, READY). Do not use it for sentences. |
| Status dot | `.dot[data-tone=ok\|live\|next\|wait\|paused\|error\|idle]` | `wait` pulses, but not under reduced motion. `idle` means nothing runs. All tones live in `components.css`; area files do not add their own. |
| Progress / meter | `.progress` > `.progress-fill`, `.meter` > `.meter-fill`, `.bar` > `.bar-fill`, `.progress.indeterminate`, `.bar-indeterminate` | Fills move with `transform: scaleX()` only. Use indeterminate only while the length really is unknown. |
| List row | `.list` / `.deck-list` > `.list-row` / `.deck-row` (+ `.deck-dot`, `.deck-name`, `.deck-status`, `.deck-actions`), `.list-row.is-interactive` | For queues, jobs, decks and saved items. Use `data-tone` on the row for state. |
| Artwork | `.art` (+ `.has-image`), `.art-initials`, `.art-sm` | This is the output of `web/ui/artwork.js`. Large sizes live in area files. |
| Icon | `.icon` | An inline SVG with `fill: currentColor`. |
| Layout helpers | `.stack`, `.button-row`, `.inline-form` | |
| Dialog | `dialog.dialog`, `.dialog-head` / `.drawer-head`, `.dialog-section` / `.settings-block` | Use a modal `<dialog>` with a heading and a close `.btn-icon`. `.settings` and `.onboarding` follow the same recipe. |
| Tooltip | `.tip[data-tip="…"]` | Shows on hover after 400ms and on keyboard focus. It is visual only: the accessible name must contain the same text. It does not work on elements that already use `::after`. |
| Toast | `toast()` in `dom.js` → `.toasts` > `.toast(.error)(.has-action)` + `.toast-action` | Use for short confirmations only. Errors use role=alert. |
| Empty state | `.empty-state` > `.empty-state-title`, `.empty-state-text`, optional button | Say what is missing and the one next step. Do not use illustrations. |
| Skeleton | `.skeleton`, `.skeleton-text` | Use only where the shape of the real content is known. Set `aria-hidden="true"` and announce loading elsewhere. |

**Adding components.** Agents do not edit `components.css`. A new component goes in your own area file with an
area-prefixed class (`.live-deck`, `.remix-mode-switch`) and is built from tokens. If a second area needs it, ask the
design-system owner to promote it.

## 6. Layout

- The page is the `.views` container: max width `--content-max`, side padding `--gutter`, and a sticky top bar.
- Use CSS grid with `minmax(0, 1fr)` columns and `gap` from the spacing scale. Do not use margins between grid items.
- Breakpoints (px, `max-width` unless noted), as used in the area files: **1320** / **1279** (Moods: in the one-row
  controls the vibe field uses a smaller text up to 1320 and gets a third line up to 1279), **1240** (top bar and Moods tiles tighten), **1180** (Moods controls go to two
  rows; Live tightens), **1100** (two-column layouts tighten: Remix, Settings), **960** (Remix side column joins the page grid), **900**
  (Live keeps "Up next" visible down to here), **880** (Moods grid to three columns), **760**, **600** (forms go to one
  column, phone layouts), **480** (small phones), and **390** as the phone test width (nothing may overflow
  horizontally, and the top bar must fit in EN and HU). Height breakpoints: `max-height: 760px` and `max-height: 820px`
  for laptops; the welcome guide sizes itself only from `min-width: 601px` and `min-height: 640px`.
- Hungarian strings are often 30–40% longer. Design every label to wrap or truncate with an ellipsis, and never to clip
  a button.
- The primary content of a view must be visible without scrolling at 1280×720.

## 7. Motion

- Allowed: view enter (`rise`, `--dur-slow`), hover and press feedback, state changes (selected, playing), progress
  fills, the drawer slide, and toasts.
- Loops are allowed only for real ongoing work: recording, analysing, loading, and the visualizer while it plays. Each
  loop must stop when the work stops, and under reduced motion.
- rAF loops (visualizer, waveform): run only while the tab is visible, the set is playing and the element is on screen.
  Read layout only on resize, draw one path per frame, and never allocate per frame.
- Render loop (4 Hz in `app.js`): write styles and attributes only when the value changed (`setText`, `setFlag`,
  `setSlider` already do this).

## 8. Accessibility

- Focus: there is one global `:focus-visible` outline (`--focus-color`, 2px, 2px offset). Do not remove it. Do not use
  box-shadow as a focus indicator.
- Contrast: body text uses `--text-1` or `--text-2`. Small labels use at least `--text-3`. Never put readable text in
  `--text-4`. Text on `--accent` must be large (≥ 18.66px bold) or must sit on `--accent-strong`/`--accent-fill` instead.
- Keyboard: every action is reachable by keyboard. Composite widgets (tabs, segmented controls, radio groups) use roving
  focus with the arrow keys. Escape closes drawers and dialogs, and focus returns to the opener.
- Semantics: use real `<button>`, `<dialog>` and `<label>` elements. Tabs need `role=tab` + `role=tabpanel` +
  `aria-controls`. Toggles use `aria-pressed` or `aria-checked`. Drawers use `role=dialog` with `aria-modal` while open,
  and the opener has `aria-expanded`. Progress uses `role=progressbar` with `aria-valuetext`.
- Live regions: use the status line and toasts for announcements. Do not announce every 250ms tick.
- Text: every visible string comes from `web/i18n` (EN + HU parity is tested).
- Disabled controls say why (a hint or a tooltip), especially the Live tab before a set and Create before the engine is ready.

## 9. File ownership for the redesign agents

`tokens.css`, `base.css`, `components.css` and `web/ui/dom.js` are **frozen** after the design-system stage. Agents may
only **add** classes, in their own area file. If you need a token or a shared component changed, report it instead of
editing these files.

| Agent | Area | CSS (owns) | JS (owns) | i18n key prefixes |
|---|---|---|---|---|
| **A** | Shell, navigation, Start (Moods), onboarding | `shell.css`, `start.css`, `onboarding.css` | `web/index.html`, `web/app.js` (shell only: showView, tabs, top bar, status/link, keyboard, boot; keep the `// onboarding hook`, taste and save-set hook markers), `web/ui/startView.js`, `onboarding.js`, `languageSwitch.js` | `app.*`, `boot.*`, `link.*`, `start.*`, `mood.*`, `onb.*`, `lang.*` |
| **B** | Live DJ screen | `live.css` (keep `/* visualizer */` as the last block) | `web/ui/liveView.js` (keep 1 to 3 `// visualizer hook` lines), `visualizer.js`, `journeyCurve.js`, `artwork.js`, `recordButton.js`, `format.js` (do not change existing signatures) | `live.*`, `style.*`, `analysis.*`, `rec.*`, `viz.*` |
| **C** | Settings, Sound drawer, YouTube Music capture setup, dialogs | `settings.css` | `web/ui/settingsPanel.js`, `soundDrawer.js`, `captureSetupPanel.js`, `saveSetDialog.js` (move its injected CSS into `settings.css`). `web/captureSetup.js` and `web/output.js` are read-only. | `settings.*`, `sound.*`, `ai.*`, `capture.*`, `setup.*`, `save.*` |
| **D** | Remix Studio | `remix.css` | `web/ui/remixView.js`, `web/remixStudio.js` | `remix.*` |

Shared rules:

- **i18n** (`web/i18n/en.js`, `web/i18n/hu.js`): these are shared. Add keys only under your own prefix, in **both**
  files, and re-read the file right before every edit, because another agent may have changed it. The parity tests
  must pass.
- **Read-only for all four agents**: `web/controller.js`, `src/`, `server/`, `tokens.css`, `base.css`,
  `components.css`, `web/ui/dom.js`.
- **app.js**: only agent A edits it. Other agents ask A for wiring and keep their hooks inside their own module.
- If a class from another area's file appears in your markup (for example, `.btn-start` in Remix), override it only
  with a more specific selector in your own file. Never edit the other file.
- Tests: keep `npm test` green, and add tests for new behaviour next to the existing `test/web-*.test.js` files.
- Public repository: do not put personal paths, usernames or secrets in code, tests or screenshots.

## 10. Verification

- `npm test` runs `test/web-design-system.test.js`, which checks the load order, colour hygiene, undefined variables,
  legacy aliases, purple-only stylesheets, no glass, the radius set, AA contrast of the text ramp, the focus outline,
  reduced motion, motion properties and `syncSliderFill`.
- Check visually at 1440×900, 1280×720, 1024×768 and 390×844, in EN and HU, with reduced motion on and off.
