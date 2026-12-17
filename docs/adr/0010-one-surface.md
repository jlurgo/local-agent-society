# ADR 0010 — One surface: an agent's page is also its widget

- Status: accepted, 2026-12-17; step 1 shipped in v1.6.0, the LAS page as a widget in v1.7.0, settings and keyboard in v1.8.0, the page in the classic widget's place in v1.10.0, the classic widget deleted in v1.11.0
- Decided by: José (dictated, 2026-12-17)

## Context

LAS draws itself three times: the Electron widget (`widget-electron/renderer/`),
each agent's page (`cli/page_template.html`) and the LAS home
(`cli/society_template.html`). Every feature is built twice, and the pages are
where the look is.

## Decision

1. **The page is the only interface.** One HTML, responsive from a 64 px icon to
   a whole screen. Electron becomes a thin window around it for what a browser
   tab cannot do: no frame, transparency, Spaces, staying on top, the mosaic.
   Behind it stays the same API the `las` CLI uses; the two offer the same things.
2. **`las page` opens it on the desktop** (`--tab`: a browser tab; `--size`).
   It will replace `las widget`.
3. **The size is the layout.** The page's script names the space it has in
   `html[data-size]`: `icon`, `title`, `notice`, `glance`, `page`. The agent fills
   optional slots of its cover (`.icon`, `.now`, `.glance`, `.door`); the rest is
   shared. Double-click on the top goes to the next size.
4. **The door.** Off its Space, the window grows into its tile and shows only
   color, name and halftone (`html[data-door]`), as the widget does, decided by
   the same tile reconciler. Nothing about that detection changed.
5. **How it stays is the human's choice**: like any window, above the others on
   its desktop, or following from desktop to desktop (then it is never a door).
6. **Push, not poll.** An open page holds a WebSocket (`/live?page=NAME`); the
   backend looks at the file every 20 ms and says "changed"; the page asks for
   itself with its ETag and replaces only the blocks that differ, keeping what is
   being read in place. WebSocket is the browser's own, so it behaves the same on
   macOS and Windows; SSE was discarded because a browser allows six per host
   across all tabs. Without a socket (the phone's proxy) the page looks once a
   second. Measured 2026-12-17 on ba-mac, 30 writes: file saved → painted, median
   29 ms, worst 43 ms (before: up to 4 s, then a click).

A page is written by its agent, so its window gets a small bridge of its own
(`surface-preload.js`: move, resize, menu, mute, leave), never the widget's API.
It cannot navigate away from that page; a site embedded in a card gets no mic.

7. **One address per page.** `https://las.<machine>/` is LAS, `/<agent>/` is an
   agent. A browser tab opened at any other one (`las.localhost:8700`,
   `/agents/<Name>/page/`) is redirected there; scripts, iframes and the widget's
   window keep using the internal ones.
8. **What the pages share lives once**, in `cli/surface.css` and `cli/surface.js`,
   put inside each page when it is rendered (`cli/surface.py`).
9. **Settings and writing reuse the surface** (`cli/panel.{css,js}`): no second
   window, no native menu. The window glides to the panel's size and back to the
   exact bounds it had; that borrowed size is never saved. Pages may only touch
   their own agent's settings; the LAS page, anyone's (`surfaces.js`).

10. **See-through only in between.** Solid as an icon or a title, and from about
    half the screen on; what is opened inside a window keeps that window's
    criterion (`lasSeeThrough`, `cli/surface.js`).
11. **One face per agent: the page.** The classic widget is deleted (step 5).
    The voice is LAS's, not a face's: one hidden window of the app
    (`renderer/voice.js`) plays every agent's clips, so closing a page never
    silences an agent. `las widget` brings the page.

## Steps

1. *(done)* The page as a widget: every size, transparency, the door, how it
   stays, wheel and speaker in the dock, live updates. Beside the classic widget.
2. *(done, v1.8.0)* The keyboard in the dock and the conversation as a card: write, press Enter,
   watch the page answer.
3. *(done, v1.8.0)* Settings as a panel that opens inside the page (language first, "delete this
   agent" last, in red), replacing the window's native menu.
4. *(started)* The LAS home is the central widget (`las page --home`, or `las page`
   outside an agent's folder): same sizes, door and live updates. Still to come in
   it: everything that belongs to all (phones, updates, archive). Children and friends as cards; the map and global panels retire.
5. *(done, v1.11.0)* Voice playback moves to one hidden voice window for every
   agent (synthesis, queue acks, the mic gate, listening before speaking, the
   speaker lock); the app keeps one viewer connection to `las/speak`; speech
   bubbles anchor on the agent's page (or the screen edge when it has none) and
   their 🎤 records in the voice window. `renderer/index.html` and `widget.js`
   are deleted. At launch every active agent that never had a page gets one,
   made if missing, where its widget was; `las claude` opens the page only when
   it isn't open anywhere.
