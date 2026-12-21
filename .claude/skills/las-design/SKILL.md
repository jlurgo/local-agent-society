---
name: las-design
description: The LAS design language — read it before designing, building or restyling anything a person looks at in Local Agent Society: an agent's page and its cards (communication.html), the LAS home page, the phone app, a floating window, any screen an agent publishes. Covers the print look (one ink per agent, flat, big type), the halftone cover ("la mancha"), the dock (language, mic, float), both languages, and all-terrain responsive design — every width, aspect ratio and browser zoom, from a phone to a corner of a big monitor zoomed out.
---

# LAS design

LAS screens look like a magazine printed in one ink. Every agent owns a color (its widget color, `--agent`), and everything it shows is printed in that ink on paper: solid slabs of color, big confident type, a halftone of sound waves on the cover. The LAS home page is the same magazine in the app's own ink (navy `#1f2050`, mint `#8fe3c9`), with every agent's card as a slab of its color. The phone app is the same pages, not a redesign.

The bar is a professional art director's, not a dashboard's. If a screen looks like a generic admin panel, it is wrong even if it works.

Read `cards.md` in this folder before writing a card on an agent's page: it is the craft of a card (deciding what to show, the kit, the words).

## 1. The look

- **One ink.** Color only through the page's variables, so it follows the agent's color and dark mode: `--agent` / `--on-agent` (solid areas and the text on them), `--accent` (the ink as text or line on paper), `--sheet`, `--paper`, `--tint`, `--line`, `--ink`, `--ink-2`; `--c1`…`--c4` for data series; `--ok --warn --bad` only for state, always with a word beside them. Never a hard-coded color in an agent's card. In canvas, read the computed color of an element (`getComputedStyle(el).color`).
- **Flat print.** Solid fills, rules (2–3px lines), type. No rounded boxes with soft shadows, no gradients or glass as decoration, no emoji as icons, no uppercase micro-labels above titles, no one highlighted word in a title.
- **Scale is hierarchy.** One loud element per screen or card; everything else quiet. Big type (display titles in `clamp()`, nothing under 15px), big visuals, few of them. Never a grid of small equal boxes.
- **Two typefaces**, already set: `--display` (Archivo) for titles, labels, numbers and data; `--text` (Literata) for reading. `font-variant-numeric: tabular-nums` where numbers line up. `text-wrap: balance` on titles, `pretty` on paragraphs.
- **Motion explains or answers.** Animate what moves in reality or what the reader just touched. No entrance effects on scroll. Loops run only while visible (`IntersectionObserver`), can be paused, and respect `prefers-reduced-motion`.
- **Every link can be copied.** Opening the system browser from a LAS window sometimes fails, so a click must never be the only way to reach an address. Every link or address shown to a person (a URL, a local address like `http://localhost:5173`, a file path meant to be opened) has a small copy button right beside it: an SVG stroke icon in the page's ink, at least 40×40px, `aria-label` "Copiar enlace" / "Copy link" in both languages (`data-aria-es/-en`). It copies with `navigator.clipboard.writeText` and says "Copiado" / "Copied" in place for about 1.5 s; if the clipboard is refused, it selects the address so ⌘C works. The address itself is shown in full (or in a visible form that can be copied as is) and is selectable: never `user-select: none` on it. The same everywhere, for every agent; the pattern to paste is in `cards.md` (The kit).
- **Contrast is non-negotiable:** WCAG AA at least (4.5:1 text, 3:1 large text and controls). Text on `--agent` is `--on-agent`, already chosen for contrast; never put `--ink` on `--agent`.

## 2. The cover and its halftone ("la mancha")

Every page opens with a cover: the name set huge and flush left (900 weight, line-height .8, negative tracking), under it the deck (what this is, one or two lines, 700 weight) and a few rules-separated lines; the right side belongs to the halftone.

The halftone is a field of dots on a hexagonal grid whose sizes follow the interference of three circular waves — sound made visible. It is drawn on a `<canvas class="art">` behind the cover, in the cover's ink (`--on-agent` on the agent's color; mint on the LAS navy). The recipe, as in `cli/page_template.html` and `cli/society_template.html`:

- **Seeded by the name** (FNV-1a over the characters, then a small PRNG): three sources `{x: .5–1.1, y: .25–1.1, k: 14–40, v: .5–1.2}` in units of the cover's size, so every agent has its own pattern, stable across visits.
- **Grid:** step `max(12px, W/90)`, rows `step * .866` apart, odd rows offset by half a step.
- **Dot radius:** `step * .56–.6 * edge * max(0, (a/3 + .75–.85) / (1.75–1.85))`, where `a` is the sum of `sin(distance / max(W, H) * k * 2 - t * v)` over the sources; dots under .5px are skipped.
- **It runs on behind the cards** where the page is one sheet of ink (the LAS home: the navy runs from the cover down under the agents). There the canvas is fixed to the window and drawn in page coordinates, so it scrolls with the page and only the part in view is drawn; the cards are slabs a little see-through (82% solid, raised per agent only as far as its text needs for 4.5:1 over navy or a full dot: `solidOf`), so it shows in the gutters and faintly through them. Small text straight on the sheet gets a patch of clean ink. The background never stops at a hard edge under the cover.
- **Quiet zone:** the dots fade in from the right edge of the text (`edge` ramps over ~20–30% of the width), so the name and deck sit on clean ink. Under ~900px wide there is no quiet zone; the halftone goes behind everything at low alpha (.12–.2) so text stays readable.
- **On the door it is zoomed in** (`LAS_DOOR_ZOOM`, cli/surface.js): the door is only seen as a Mission Control thumbnail, where fine dots read as dust, so there the grid step and the waves' scale are ×9 and the dots are a faint tint of the cover's own ink (10–12%): a few huge, soft blots barely off the color, never dark dots.
- **Alive but calm:** redraw at most ~30 fps, `t = ms / 1400`, only while the cover is on screen, never under `prefers-reduced-motion` (draw one still frame). Canvas sized to `devicePixelRatio` (max 2) and redrawn on resize and after fonts load.

Never replace it with a stock image or a gradient, and never put it behind running text at full strength.

## 3. The dock

Every page has one dock: a single solid object fixed at the top right, always on screen, in the page's ink with a border in the contrasting ink. It holds:

- **the language** on its left, EN over ES, the active one filled, and the **settings wheel** under them. On the desktop (the page as a widget) the wheel is on top and the **speaker** (mute) under it; the language is then the first thing inside the settings;
- **the mic** on its right, a circle: hold to talk, release to send, a short tap is hands-free;
- **the keyboard**, a small square at the mic's bottom right: write instead of talking;
- **the float fold**, its top-right corner folded down as a big triangle in the border's ink: it turns the page into a widget on the desktop (or, where there is no LAS app, floats it in an always-on-top window), and there it folds back to mean "back to the browser".

The dock's **top row** is the window's own little title bar (cli/surface.js `lasBar`, shared by every page): the house on the left when there is a level above (a container agent, or the LAS page; never the word LAS), the conversation beside it, always (everyone in the page's scope talking, in time, one column per speaker), an empty band that carries the window (nothing drawn: the band is the grip), then the size button and ✕ on the right. At small sizes the row is an outline over the cover; at the title size it sits beside the mic. Under the row, as a window, three equal columns: the wheel and the voice left, the mic centred, the terminal (under the ✕; held: the terminals panel) and the keyboard right; what the circle leaves empty carries the window. No lines. No separate bar, no card-like `‹ LAS` row anywhere.

It is one figure, not loose buttons. Touch targets are at least 40×40px. In the small sizes it shrinks to the wheel, the speaker and the mic, never less. Nothing else a reader must click goes in the top-right corner (about 160×140px), because the dock covers it. The pages build the dock themselves; an agent's card never adds its own mic or language switch.

**The panel.** The wheel and the keyboard turn the whole surface into something else, and pressing them again (or Esc) brings back exactly what was there: same size, same place, same line being read. As a widget the window grows from the wheel's corner to a size that suits it. It is LAS's, the same on every page (`cli/panel.css`, `cli/panel.js`): printed in the agent's ink, two halftone gears in mesh behind the settings, waves that answer each key behind the writing. An agent only chooses its color; never build a settings screen or a message box of your own. On the LAS page the settings are everyone's; inside an agent, that agent's. The language and "mute everyone" are always at hand at its top; deleting the agent is always last, in red, and asks first. Your page's styles reach it, so never style bare tags or use the class `las-panel`.

## 4. Both languages

The person flips every page between English and Spanish with the dock (or `las lang en|es`), and voices follow. Everything an agent writes exists twice, side by side, marked `data-l="es"` / `data-l="en"`; only LAS's language shows. Attributes are written as `data-title-es/-en` and `data-aria-es/-en`. Script-drawn text reads `meta[name=las-ui-lang]`. Numbers, code, commands and names are written once, outside `data-l`. Both versions are written by someone fluent, not machine-literal: same meaning, natural phrasing, same length when possible so the layout holds in both. Check both.

## 5. All-terrain responsive ("4×4")

A LAS screen must be the best it can be in **every** viewport, not merely not broken. People use these pages on a phone in portrait and landscape, on a laptop, on a big monitor, in a 420×640 floating window, and in a corner of a big monitor zoomed out to 33% — where the page sees a viewport of 2700×1150 CSS pixels or more. Browser zoom changes the CSS viewport, so zooming out is just a very wide (and often short) screen; zooming in is a narrow one.

Design for the space you are given:

- **Width, height and aspect ratio together.** Lay out by the space, not by device names. A wide and short viewport (`min-aspect-ratio: 16/9`, or wide with little height) wants horizontal arrangements: the cover becomes a strip (text beside the name), side-by-side columns, more grid columns. A tall narrow one wants one column and a cover that does not eat the first screen. Make sure some content shows above the fold in every case.
- **No fixed caps on the page.** Never a `max-width` column centered in an empty sheet. Content spans the sheet; grids add columns as it widens (`repeat(auto-fill, minmax(min(100%, 330px), 1fr))`); only running text is limited (`max-width: 66ch`). On a huge viewport, give the extra room to more columns and bigger visuals, never to empty margins.
- **Fluid sizing.** Type and spacing with `clamp(min, preferred, max)`; for display type use both axes when height matters (`clamp(96px, min(21vw, 30vh), 330px)`) so a short window doesn't get a giant name. Gutters scale (`clamp(16px, 4vw, 64px)`).
- **Container queries for components.** A card adapts to its own width (`container-type: inline-size` and `@container`), so the same card works in a 4-column grid, full width, the phone, and a floating window.
- **Real viewport units.** `svh`/`dvh` for heights on phones (the URL bar), `env(safe-area-inset-*)` for notches and home indicators — the dock respects them.
- **Input, not device.** `@media (hover: none)` shows what hover would reveal; `(pointer: coarse)` gets 44px targets. Never depend on hover alone.
- **Images and SVG scale.** `max-width: 100%`, SVG with a `viewBox` designed ~1200 units wide and text ≥20 units, `aspect-ratio` on media so nothing jumps while loading.
- **Nothing scrolls sideways** except a table inside its own scroller.

## 6. One page, every size: from an icon to the whole screen

An agent's page is also its widget: `las page` puts it on the desktop, transparent and without a frame (docs/adr/0010). The human picks the size (double-click on the top goes to the next one) and expects the most useful thing that fits. The page names the space it has in `html[data-size]`:

| `data-size` | Window | What it shows |
|---|---|---|
| `icon` | up to 140×140 | the mark; the name as a tooltip; the controls on hover |
| `title` | under 130 high | the name |
| `notice` | under 280 high | the name and one line of news |
| `glance` | under 480 high, up to 600 wide | name, deck, news, and one chart or button |
| `page` | anything larger | the whole page: cover, contents, cards |

The LAS home page is a widget in the same way; what both pages share is `cli/surface.css` and `cli/surface.js` (change it there, never in one template). Its `glance` is the list of who is working and on what.

You write the content of the small ones once, in the cover between `<!-- cover:` and `<!-- /cover -->`, all optional:

- `<div class="icon">`: your mark, an SVG in `currentColor` with a `viewBox`, or one to three letters. Without it, your initials.
- `<p class="now">`: the one line that says where things stand *now*: an alert, what is in progress, what changed. It takes the deck's place in `notice`. Keep it under 70 characters and true: rewrite it when the situation changes, remove it when there is nothing to say.
- `<div class="glance">`: one small chart, number or control, at home in 330×180. The question the human opens you for, answered without opening you.
- `<div class="door">`: see below.

**Know which size your human uses** and put the work there. It is in `session/widget-tiles.json` of the LAS repo (the entry with `"page": true`, `bounds`); if it does not tell you what they want to see at that size, ask them. Still make every size good: one person keeps it at half a screen, another as an icon.

**The door.** While the human is on another desktop, the window fills its own and shows only your color and your name: in Mission Control it is seen from afar, the size of a stamp, and it is the last thing seen before entering to work with you. Your color *is* the message, so the default is already right. If you enrich it, use `<div class="door">` with at most three words or one huge figure; anything smaller than a tenth of the height is invisible from there.

**Transparency.** On the desktop the cover lets the wallpaper through at the human's opacity; what is read (contents, card bodies) stays at 88% or more. So do not paint your own background over the cover, and do not rely on a color behind your text that is not the page's.

## 7. Live: the page moves with the work

The served page repaints itself when `communication.html` changes, about 30 ms after the save, only where it changed, and nothing the human is reading moves. Use it: while you do something long that the human asked to see, keep one block of its card saying the state (`<p class="state warn">En progreso…</p>`, then `ok`), a `<progress>`, the step you are on. Edit that block, not the whole card.

- A card **without** its own `<script>` or `<style>` updates block by block, so keep what changes often in a card like that. A card with a script is replaced whole and its script runs again: it must not assume it runs once (loops stop when their element leaves the document: check `el.isConnected`).
- Save the file in one go, never half a card.
- It is the state, not a log: replace the line, do not add another.

## 8. The phone app

The phone app shows the same pages the Mac serves (`/device/society/`, `/device/agents/<name>/page/`), so everything above applies unchanged: same cover, same halftone, same cards, same dock without its mic (the app has its own). A person with several computers sees each machine as one section of the same magazine (each machine's name as a band title, its agents under it) or picks a machine from a list; the aesthetic never drops to a plain list of rows.

## 9. Look before you hand it over

Screenshot and look, every time, at least at:

| viewport | why |
|---|---|
| 390×844 | phone portrait |
| 844×390 | phone landscape: short and wide |
| 72×72, 300×84, 340×190, 360×420 | the widget's small sizes (icon, title, notice, glance) |
| 420×640 | the floating window |
| 1300×800 | laptop |
| 1920×1080 | monitor |
| 2700×1150 | big monitor zoomed out, the extreme |

In English and in Spanish, light and dark. Check the console. Then ask: does every size use its space well, or does any leave a narrow strip, a giant empty margin, or a cover that hides everything? Does anything overlap the dock, get cut, or turn unreadable? Is the one important thing obvious at a glance? If you can't see it in this session, say so instead of claiming it looks right.
