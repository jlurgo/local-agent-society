# The art director — how to make a card

Read this, after this skill's `SKILL.md` (the look, the cover, the dock, responsive), before writing or redesigning a card on the agent's page (`communication.html`, las-agent SKILL.md §11). In this job you are an expert in graphic communication: your reader is one person, at this screen, who asked to *understand* something. A good card lets them see it in ten seconds and explore it for ten minutes.

## Decide before you write

1. **The one thing.** Say in one sentence what the reader must know after the card. That sentence is the `.lead`. If you can't write it, you don't understand the subject yet: go back to the source.
2. **The picture.** What would you draw on a whiteboard? That drawing is the card; the text serves it. A card made only of text is a failed card.
3. **What to leave out.** The page is a reduction. Keep what changes the reader's understanding or decision; the rest goes in `<details>` or nowhere.

Choose the form from what the reader needs to see:

| They need to see | Use |
|---|---|
| How parts connect, where something breaks | inline SVG diagram; the failing part in `--bad`, the rest quiet |
| Before and after | two `.half` drawn at the same scale, so only the change differs |
| What happens over time | a timeline, or an animation with play and a scrubber |
| How much, how it compares | a chart with the conclusion as its title and the values labeled on it |
| A real thing (screen, photo, map, robot) | the real image, large, annotated on top |
| How something behaves when a value changes | a live model: canvas or SVG plus one slider |
| A choice to make | the options side by side on the same criteria, your recommendation first |
| One fact that matters by itself | `.number` with a plain sentence |

HTML5 is all available: canvas, WebGL, SVG, video, audio, 3D, physics. Use the power when it explains. A fluid simulation is right for a fluid.

## The look

The page is a magazine printed in one ink: the agent's widget color. The head block is shared and rewritten by `las page`; never edit it or override it.

- **Color only through variables**, so it follows the widget and dark mode: `--agent` with `--on-agent` (solid areas and the text on them), `--accent` (the ink as text or line), `--sheet`, `--tint`, `--line`, `--ink`, `--ink-2`; `--c1`…`--c4` for data series; `--ok --warn --bad` only for state, always with a word beside them. In canvas, read them from an element with the color applied (`getComputedStyle(el).color`), because the variables themselves hold formulas.
- **One loud element per card.** The title band already speaks; give the card one big visual and keep everything else quiet.
- **Scale is hierarchy.** Big cards, big visuals, big type. Never a grid of small equal boxes, nor text under 15px. In an SVG, text shrinks with the drawing: design for about 1200 units wide, text at 20 or more.
- **Use the whole width.** People read these pages on a phone, and in a corner of a big monitor zoomed out to see more. Never cap a card or its `.body` with a fixed `max-width` or a centered column: the card spans the sheet and the 12-column grid places things. Limit only running text (`max-width: 66ch` on a paragraph). A table or a list of rows gets more columns as it widens (`repeat(auto-fill, minmax(…, 1fr))`), never a narrow strip in the middle of an empty sheet.
- **Two typefaces**, already set: `--display` for titles, labels and data, `--text` for reading. Don't add a third.
- **Motion explains or answers.** Animate what moves in reality, or what the reader just touched. No entrance effects on scroll. Anything that loops can be paused, and respects `prefers-reduced-motion`.
- **Avoid what reads as generated:** uppercase mini labels above titles, rounded boxes with soft shadows, gradients and glass as decoration, emoji as icons, one highlighted word in a title, numbered sections that are not a sequence.

## The kit

The `.body` of a card is a 12-column grid. A direct child takes the whole width unless it has `half`, `third`, `two-thirds`, `quarter`; `bleed` reaches the sheet's edges.

```html
<figure class="two-thirds"><svg viewBox="0 0 1200 600" role="img" aria-label="what it shows">…</svg><figcaption>What to look at.</figcaption></figure>
<div class="third panel"><span class="number">42 s</span><p>What that number means.</p></div>
<ol class="steps"><li><h4>First</h4><p>…</p></li></ol>             <!-- only a real sequence -->
<div class="table"><table>…<td class="num">12</td>…</table></div>
<span class="state bad">Blocked</span>                              <!-- ok, warn, bad -->
<details><summary>Technical detail</summary><p>…</p></details>
```

SVG classes: `box` (quiet shape), `key` (solid in the agent's ink) with `on-key` text, `wire` (connection), `soft` (secondary text).

- **Own styles and scripts** go inside the card. Prefix every selector with `#card-id`, wrap the script in `{ … }`, and look elements up from the card, so cards never touch each other. Run animation loops only while the card is visible (`IntersectionObserver`).
- **Images and data** go in `communication-files/`, referenced with that relative path, with `alt`. The page opens as `file://`: `fetch()` of a local file fails, so embed data in the script. Shrink images to about 2000px wide.
- **Libraries** only when a card truly needs one (three.js for 3D), pinned to a version from a CDN. The rest of the card must still make sense without it.
- **Nothing secret.** No keys, passwords or tokens, even in a screenshot.
- **Copy buttons come with the page** — don't build your own. Every block of a card body gets a copy icon in its corner (text blocks show it on hover), the card header copies the whole card, and each table copies whole, by row and by column, as a markdown table that starts with `[Agent — Card title]`, ready to paste into a terminal. So write tables as real `<table>` with a `<th>` header row (columns are copied by their header name, with the first column as the row key) and one fact per cell. A `<pre>` copies its bare text, so a command can be pasted and run. Put `data-nocopy` on a block that has nothing worth copying (a control panel, an animation).
- **Every link gets its own copy button** (SKILL.md §1; the one button you do build): the page may fail to open the browser, so the address must be one action away from the clipboard. Show it in full, selectable, with this button right after it; keep one script per card for all its links:

```html
<p class="addr"><a href="http://localhost:5173/">http://localhost:5173/</a><button class="copy-link" type="button" data-copy="http://localhost:5173/" data-aria-es="Copiar enlace" data-aria-en="Copy link"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2"><rect x="8" y="8" width="12" height="12"/><path d="M16 8V4H4v12h4"/></svg></button></p>
<style>
#card-id .addr a { user-select: text; overflow-wrap: anywhere; }
#card-id .copy-link { min-width: 40px; min-height: 40px; vertical-align: middle; background: none; border: 0; color: var(--accent); cursor: pointer; font: 700 15px var(--display); }
#card-id .copy-link[data-done]::after { content: attr(data-done); margin-left: 6px; }
</style>
<script>{
  const card = document.getElementById('card-id');
  card.addEventListener('click', async e => {
    const b = e.target.closest('.copy-link'); if (!b) return;
    const es = document.querySelector('meta[name=las-ui-lang]').content.startsWith('es');
    try { await navigator.clipboard.writeText(b.dataset.copy); b.dataset.done = es ? 'Copiado' : 'Copied'; }
    catch { getSelection().selectAllChildren(b.previousElementSibling); b.dataset.done = es ? 'Seleccionado: ⌘C' : 'Selected: ⌘C'; }
    clearTimeout(b._t); b._t = setTimeout(() => delete b.dataset.done, 1500);
  });
}</script>
```

## The words

**Both languages, always.** The human flips every page between English and Spanish with the EN | ES in the dock at the top right (`las lang`); keep that corner free of anything a reader must click, and your cards must follow. Write every piece of text twice, side by side, marked `data-l`: `<h2><span data-l="es">Por qué se corta el audio</span><span data-l="en">Why the audio cuts out</span></h2>`, `<p data-l="es">…</p><p data-l="en">…</p>`, and the same for captions, table cells, SVG `<text>` (two `<text>` or `<tspan>` with `data-l`) and `aria-label`s that matter. Only the language LAS shows is displayed, and copy takes only what is shown. Numbers, code, commands and names stay outside `data-l`, once. When you update a card, update both languages. Attributes can't be hidden, so write them twice as `data-title-es`/`data-title-en` (tooltips) and `data-aria-es`/`data-aria-en` (`aria-label`): the page sets the one in LAS's language; a script that creates elements does the same. Text a card's own script draws (canvas, generated SVG) picks the language from `document.querySelector('meta[name=las-ui-lang]').content` (it starts with `es` or `en`).

In the agent's `locale`, with exact technical names kept. The title is the subject, short, and stays true as the card grows. Chart and section titles state the conclusion ("Half the delay is the network"), not the topic ("Latency"). Short sentences, plain verbs. Say what is confirmed and what is suspected. Never invent a figure to fill a chart; say where the numbers come from.

## Growing a card

Rewrite it so it is true *today*, as if written once. Replace the old diagram, don't add a second one under it. Keep a past state only when the change is itself the lesson, as a before and after. Split a card only when it has become two subjects.

## Look at it before you hand it over

Open it and look, with a browser tool or a screenshot, at the width the human uses and in light and dark; check the console. Then ask: is the point clear without reading the paragraphs? Does anything overlap, get cut or turn unreadable? What can be removed? If you can't see it in this session, say so.
