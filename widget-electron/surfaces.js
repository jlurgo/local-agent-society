'use strict';

/**
 * Surfaces: an agent's own page (communication.html, served by the backend) as
 * a desktop widget — transparent, frameless, any size from an icon to the whole
 * screen, tied to the Space it was opened on (docs/adr/0010).
 *
 * The page lays itself out by its size; this file only owns the window. Whether
 * it is off-Space, and the mosaic it grows into, stays with main.js's tile
 * reconciler, which treats a surface like any other widget.
 */

// The LAS page itself (every agent), open as a widget: not an agent, so a key no agent's name can be.
const HOME = '~las';

const MIN_SIZE = 64;
const DEFAULT_SIZE = { width: 440, height: 680 };
const RETRY_MS = 3000;

// One per layout of the page (cli/page_template.html, data-size).
const SIZES = [
  { id: 'icon', es: 'Ícono', en: 'Icon', width: 72, height: 72 },
  { id: 'title', es: 'Solo el título', en: 'Title only', width: 300, height: 84 },
  { id: 'notice', es: 'Título y novedad', en: 'Title and news', width: 340, height: 190 },
  { id: 'glance', es: 'De un vistazo', en: 'At a glance', width: 360, height: 420 },
  { id: 'page', es: 'Página chica', en: 'Small page', ...DEFAULT_SIZE },
];

// Double-click on the top goes round them, small to large: each one, then the whole screen, then the icon again.
const ROUND = [...SIZES.map((s) => s.id), 'full'];

// The least each side of the panel needs (cli/panel.js): the settings, and the sheet to write on.
const PANELS = { config: { width: 540, height: 760 }, write: { width: 500, height: 620 } };

const OPACITIES = [100, 85, 70, 55, 40];

// How it stays on the desktop.
const STAYS = [
  { id: 'window', es: 'En este escritorio, como cualquier ventana', en: 'On this desktop, like any window' },
  { id: 'top', es: 'En este escritorio, encima de las demás', en: 'On this desktop, above the others' },
  { id: 'follow', es: 'Flotando: me acompaña de escritorio en escritorio', en: 'Floating: it follows me from desktop to desktop' },
];

const nextSize = (id) => ROUND[(ROUND.indexOf(id) + 1) % ROUND.length];

const fills = (b, area) => b.width >= area.width - 4 && b.height >= area.height - 4;

/** `b` slid just enough to hold the cursor, so a hand that keeps double-clicking keeps hitting the window's top. */
function underCursor(b, cursor, area) {
  const slide = (at, size, c) => Math.max(at + Math.min(0, c - 12 - at), c + 12 - size);
  const x = cursor.x >= b.x + 12 && cursor.x <= b.x + b.width - 12 ? b.x : slide(b.x, b.width, cursor.x);
  const y = cursor.y >= b.y + 12 && cursor.y <= b.y + b.height - 12 ? b.y : slide(b.y, b.height, cursor.y);
  return {
    ...b,
    x: Math.round(Math.max(area.x, Math.min(x, area.x + area.width - b.width))),
    y: Math.round(Math.max(area.y, Math.min(y, area.y + area.height - b.height))),
  };
}

/** Where the window goes for one entry of the size menu: same top-left corner, pushed in only if it would not fit. */
function boundsFor(id, from, area) {
  if (id === 'full') return { ...area };
  const half = Math.round(area.width / 2);
  if (id === 'left') return { ...area, width: half };
  if (id === 'right') return { ...area, x: area.x + half, width: area.width - half };
  const tall = Math.round(area.height / 2);
  const quarter = { tl: [0, 0], tr: [1, 0], bl: [0, 1], br: [1, 1] }[id];
  if (quarter) {
    const [i, j] = quarter;
    return { x: area.x + i * half, y: area.y + j * tall, width: i ? area.width - half : half, height: j ? area.height - tall : tall };
  }
  const size = SIZES.find((s) => s.id === id);
  if (!size) return null;
  const width = Math.min(size.width, area.width);
  const height = Math.min(size.height, area.height);
  return {
    x: Math.max(area.x, Math.min(from.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(from.y, area.y + area.height - height)),
    width,
    height,
  };
}

// Dropped against an edge it takes the shape the desktop's own windows take there: a side → half the screen, a corner
// → a quarter, the top edge → the whole screen (macOS tiling, Windows Snap). `EDGE` px from the edge, `CORNER` of
// the side's length counts as its corner.
const EDGE = 8;
const CORNER = 0.18;

/** The shape a window dropped with the cursor at `c` takes, or null (not at an edge). */
function snapAt(c, area) {
  const left = c.x <= area.x + EDGE, right = c.x >= area.x + area.width - 1 - EDGE;
  const top = c.y <= area.y + EDGE, bottom = c.y >= area.y + area.height - 1 - EDGE;
  const upper = c.y < area.y + area.height * CORNER, lower = c.y > area.y + area.height * (1 - CORNER);
  const nearLeft = c.x < area.x + area.width * CORNER, nearRight = c.x > area.x + area.width * (1 - CORNER);
  if (left || right) {
    const side = left ? 'l' : 'r';
    return upper ? 't' + side : lower ? 'b' + side : left ? 'left' : 'right';
  }
  if (top) return nearLeft ? 'tl' : nearRight ? 'tr' : 'full';
  if (bottom) return nearLeft ? 'bl' : nearRight ? 'br' : null;
  return null;
}

/** The size dial (the top bar's size button, held): one number from 0 (an icon) to 1 (the whole screen), going
 * through every named size at even steps, width and height blended on a log scale in between. */
function dialSize(s, area) {
  const stops = [...SIZES.map((x) => [x.width, x.height]), [area.width, area.height]];
  const t = Math.max(0, Math.min(1, s)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(t)), f = t - i;
  const mix = (a, b) => Math.round(Math.exp(Math.log(a) + (Math.log(b) - Math.log(a)) * f));
  return { width: Math.min(area.width, mix(stops[i][0], stops[i + 1][0])), height: Math.min(area.height, mix(stops[i][1], stops[i + 1][1])) };
}

/** Where a window of `b`'s size sits on the dial (the nearest point, by area). */
function dialOf(b, area) {
  let best = 0, miss = Infinity;
  for (let k = 0; k <= 200; k++) {
    const d = dialSize(k / 200, area), m = Math.abs(Math.log(d.width * d.height) - Math.log(Math.max(1, b.width * b.height)));
    if (m < miss) { miss = m; best = k / 200; }
  }
  return best;
}

/** The dial let go: a window that ended up as wide as half the screen or more settles into the shape it is closest to
 * (the whole screen, or the half under the cursor), so its corners — and the top bar — are where they always are. */
function dialSettle(b, s, cursor, area) {
  if (s >= 0.96) return 'full';
  if (b.width < area.width * 0.5) return null;
  return cursor.x < area.x + area.width / 2 ? 'left' : 'right';
}

/** A first place for a page: `b`, or the nearest spot to its left that no other page covers (`b` when none is free). */
function freeSpot(b, taken, area) {
  const hits = (x) => taken.some((t) => x < t.x + t.width && t.x < x + b.width && b.y < t.y + t.height && t.y < b.y + b.height);
  for (let x = b.x; x >= area.x; x -= 16) if (!hits(x)) return { ...b, x };
  return b;
}

/** Where the window goes to hold a panel: grown from its top-right corner, where the wheel is; never made smaller. */
function panelBounds(kind, from, area) {
  const width = Math.min(area.width, Math.max(from.width, PANELS[kind].width));
  const height = Math.min(area.height, Math.max(from.height, PANELS[kind].height));
  return {
    x: Math.max(area.x, Math.min(from.x + from.width - width, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(from.y, area.y + area.height - height)),
    width,
    height,
  };
}

/** What a page may change of its agent: only these, only when they make sense. */
function cleanPrefs(patch) {
  const p = patch && typeof patch === 'object' ? patch : {};
  const out = {};
  for (const k of ['mute', 'expandWhenHidden', 'speechBubbles']) if (typeof p[k] === 'boolean') out[k] = p[k];
  if (Number.isFinite(p.opacity)) out.opacity = Math.max(0.2, Math.min(1, p.opacity));
  if (Number.isFinite(p.volume)) out.volume = Math.max(0, Math.min(1, p.volume));
  // One opacity per named size (the double-click round); the page interpolates between them for any other size.
  if (p.opacities && typeof p.opacities === 'object') {
    const o = {};
    for (const id of ROUND) if (Number.isFinite(p.opacities[id])) o[id] = Math.max(0.2, Math.min(1, p.opacities[id]));
    if (Object.keys(o).length) out.opacities = o;
  }
  if (/^#[0-9a-f]{6}$/i.test(p.color || '')) out.color = p.color.toLowerCase();
  return out;
}

/** The window's bounds after dragging it, or its corner, by (dx, dy) since the gesture began. */
function gestureBounds(kind, start, dx, dy) {
  if (kind === 'resize') {
    return { ...start, width: Math.max(MIN_SIZE, Math.round(start.width + dx)), height: Math.max(MIN_SIZE, Math.round(start.height + dy)) };
  }
  return { ...start, x: Math.round(start.x + dx), y: Math.round(start.y + dy) };
}

function createSurfaces({ electron, surfaces, store, spaces, log, preloadPath, registryUrl, getPrefs, setPrefs, muteAll, volume, openPhones, openTerminal = async () => ({ ok: false }), removeAgent, isGrown, boundsOnScreen, classicPlace = () => null, onOpened = () => {}, onClosed = () => {} }) {
  const { BrowserWindow, Menu, app, ipcMain, screen, shell } = electron;
  const origin = new URL(registryUrl).origin;
  let quitting = false;
  app.on('before-quit', () => { quitting = true; });

  // One object for all of them: an agent's name may hold a dot, which electron-store reads as a path.
  const all = () => store.get('surfaces') || {};
  const save = (name, patch) => { const next = all(); next[name] = { ...next[name], ...patch }; store.set('surfaces', next); };
  const pagePath = (name) => name === HOME ? '/' : `/agents/${encodeURIComponent(name)}/page/`;
  const ofSender = (event) => [...surfaces.values()].find((w) => !w.isDestroyed() && w.webContents === event.sender);

  const stayOf = (name) => (all()[name] || {}).stay || (getPrefs(name).alwaysOnTop === false ? 'window' : 'top');
  function applyStay(win, stay) {
    win.follows = stay === 'follow';   // read by the tile reconciler: a window that comes along is no desktop's sign
    win.setAlwaysOnTop(stay !== 'window');
    // skipTransformProcessType: without it macOS brings the app's Dock icon back and hides every other window for a moment.
    if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(win.follows, { visibleOnFullScreen: win.follows, skipTransformProcessType: true });
  }

  const external = (url) => { if (/^https?:/.test(url)) shell.openExternal(url); };

  /** Open NAME's page as a widget on the current Space (a fresh window: focusing one never moves it between Spaces). */
  function open(name, { restore = false, size = null, place = null, hash = '' } = {}) {
    const old = surfaces.get(name);
    if (old && !old.isDestroyed()) old.destroy();
    if (place) save(name, { bounds: place.bounds, space: place.space });
    const saved = all()[name] || {};
    const area = screen.getPrimaryDisplay().workArea;
    const bounds = saved.bounds && boundsOnScreen(saved.bounds) ? saved.bounds : {
      width: Math.min(DEFAULT_SIZE.width, area.width),
      height: Math.min(DEFAULT_SIZE.height, area.height - 80),
      x: area.x + Math.max(0, area.width - DEFAULT_SIZE.width - 48),
      y: area.y + 48,
    };
    if (!saved.bounds) Object.assign(bounds, freeSpot(bounds, [...surfaces.values()].filter((w) => !w.isDestroyed()).map((w) => w.getBounds()), area));
    const win = new BrowserWindow({
      ...bounds,
      show: !place,
      minWidth: MIN_SIZE,
      minHeight: MIN_SIZE,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,          // macOS draws a transparent window's shadow from a stale outline of its content
      fullscreenable: false,     // full screen would be a Space of its own; "whole screen" is the work area
      skipTaskbar: process.platform !== 'win32',
      title: name === HOME ? 'LAS' : name,
      webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    win.agentName = name;
    win.isSurface = true;
    surfaces.set(name, win);
    save(name, { open: true, bounds });
    applyStay(win, stayOf(name));
    if (size) resizeTo(win, size);

    if ((restore || place) && saved.space != null && !win.follows) {
      win.once('show', () => setTimeout(() => spaces.moveWindowToSpace(win, BigInt(saved.space)), 150));
    }
    if (place) {   // it lands on another desktop: never seen passing through this one, never taking the keyboard
      win.setOpacity(0);
      win.showInactive();
      setTimeout(() => { if (!win.isDestroyed()) win.setOpacity(1); }, 600);
    }

    // `hash`: the LAS page opened on one agent (#/Name), where an agent's house leads (its container).
    const url = origin + pagePath(name) + (name === HOME && /^#\/[^#]*$/.test(hash || '') ? hash : '');
    const load = () => { if (!win.isDestroyed()) win.loadURL(url).catch(() => {}); };
    win.webContents.on('did-fail-load', (_event, code, why, _url, mainFrame) => {
      if (!mainFrame || code === -3) return;   // -3: replaced by a newer load
      log.warn('surface', `${name}: page not reachable (${why}) — retrying`);
      setTimeout(load, RETRY_MS);
    });
    win.webContents.on('did-navigate', (_event, _url, status) => {
      if (status < 400) return;
      // An agent with no page yet: the backend makes it (`las page`), once, and it loads.
      if (status === 404 && name !== HOME && !win.madePage) {
        win.madePage = true;
        fetch(`${origin}/agents/${encodeURIComponent(name)}/page`, { method: 'POST' })
          .then((r) => { if (r.ok) { log.info('surface', `${name}: page created`); load(); } else close(name); }, () => close(name));
        return;
      }
      log.warn('surface', `${name}: page answered HTTP ${status}`);
      if (status >= 500) setTimeout(load, RETRY_MS);
      else close(name);
    });
    win.webContents.on('did-finish-load', () => { if (!win.isDestroyed() && isGrown(win)) win.webContents.send('window:occlusion-state', true); });
    // This window shows this agent's page and nothing else: any other address is for the browser.
    win.webContents.on('will-navigate', (event, to) => {
      const u = new URL(to);
      if (u.origin === origin && (name === HOME ? u.pathname === '/' : u.pathname.startsWith(pagePath(name)))) return;
      event.preventDefault();
      if (u.origin === origin && u.pathname === '/') { open(HOME, { hash: u.hash }); return; }   // the house: LAS (or a container's zoom), as a widget too
      external(to);
    });
    win.webContents.setWindowOpenHandler(({ url: to }) => { external(to); return { action: 'deny' }; });

    const persist = () => {
      if (win.isDestroyed() || isGrown(win) || win.panelFrom) return;   // a panel's size is borrowed, never remembered
      const space = win.follows ? null : spaces.getSpaceForWindow(win);
      save(name, { bounds: win.getBounds(), ...(space != null ? { space: space.toString() } : {}) });
    };
    win.persist = persist;
    for (const e of ['move', 'resize', 'focus']) win.on(e, persist);
    win.once('show', () => setTimeout(persist, 1000));
    win.on('close', () => { if (!quitting) save(name, { open: false }); });
    win.on('closed', () => { if (surfaces.get(name) === win) surfaces.delete(name); onClosed(name); });
    load();
    if (!restore) onOpened(name);
    log.info('surface', `${name}: page opened as a widget (${bounds.width}×${bounds.height})`);
    return win;
  }

  function close(name) {
    const win = surfaces.get(name);
    save(name, { open: false });
    if (win && !win.isDestroyed()) win.destroy();
  }

  /** `las page --replace`: the page where the agent's classic widget was — same desktop, spot and size. */
  function replace(name) {
    const page = surfaces.get(name);
    if (page && !page.isDestroyed()) return;
    const at = classicPlace(name);
    if (at && at.bounds) open(name, { place: { bounds: at.bounds, space: at.space != null ? String(at.space) : null } });
    else open(name);
  }

  /** Closed for good by its own Close. */
  const quit = (name) => close(name);

  function rename(from, to) {
    const entries = all();
    if (!entries[from]) return;
    entries[to] = entries[from];
    delete entries[from];
    store.set('surfaces', entries);
    const win = surfaces.get(from);
    if (!win || win.isDestroyed()) return;
    win.destroy();
    open(to);
  }

  /**
   * At launch: the pages left open, each on its own Space; and every active agent that never had a page open, where
   * its classic widget was (the update that retired it), or beside the others.
   */
  function restoreAll(agents) {
    const known = all();
    for (const [name, s] of Object.entries(known)) {
      // the LAS page never comes back on its own: it opens when asked (the house, 'Abrir LAS', `las home`)
      if (s.open && name !== HOME && agents[name] && !agents[name].inactive) open(name, { restore: true });
    }
    for (const name of Object.keys(agents).sort()) {
      if (agents[name].inactive || known[name]) continue;
      const at = classicPlace(name);
      if (at && at.bounds) open(name, { restore: true, place: { bounds: at.bounds, space: at.space != null ? String(at.space) : null } });
      else open(name, { restore: true });
    }
  }

  function toBrowser(name) {
    // The one address a human sees (https://las.<machine>/<agent>/), the same `las page --tab` opens.
    fetch(`${origin}/front`).then((r) => r.json()).then((f) => f.url, () => origin)
      .then((base) => external(`${base}/${name === HOME ? '' : encodeURIComponent(name.toLowerCase().replace(/ /g, '-')) + '/'}`));
    close(name);
  }

  function resizeTo(win, id) {
    const target = boundsFor(id, win.getBounds(), screen.getDisplayMatching(win.getBounds()).workArea);
    if (target) win.setBounds(target);
  }

  /** Take the window to `target` in a short glide (the same on macOS and Windows); resolves when it is there. */
  function glide(win, target, animated) {
    const from = win.getBounds();
    const started = Date.now();
    const turn = win.glideTurn = (win.glideTurn || 0) + 1;
    return new Promise((done) => {
      const step = () => {
        if (win.isDestroyed() || win.glideTurn !== turn || isGrown(win)) { done(); return; }
        const k = animated ? Math.min(1, (Date.now() - started) / 190) : 1;
        const e = 1 - (1 - k) ** 3;
        const at = (a, b) => Math.round(a + (b - a) * e);
        win.setBounds(k === 1 ? target : { x: at(from.x, target.x), y: at(from.y, target.y), width: at(from.width, target.width), height: at(from.height, target.height) });
        if (k === 1) done(); else setTimeout(step, 12);
      };
      step();
    });
  }

  ipcMain.handle('surface:panel', async (event, kind, animated, shape) => {
    const win = ofSender(event);
    if (!win || isGrown(win)) return;
    const area = screen.getDisplayMatching(win.getBounds()).workArea;
    if (Object.hasOwn(PANELS, kind || '')) {
      win.panelFrom = win.panelFrom || win.getBounds();
      await glide(win, panelBounds(kind, win.panelFrom, area), animated);
    } else if (win.panelFrom) {
      await glide(win, (shape && boundsFor(shape, win.panelFrom, area)) || win.panelFrom, animated);
      win.panelFrom = null;
      if (win.persist) win.persist();
    }
  });

  /** The agent a page's settings are about: its own, or whichever the LAS page says. */
  const subject = (win, name) => (win.agentName === HOME && typeof name === 'string' && name ? name : win.agentName);

  ipcMain.handle('surface:prefs', (event, name) => {
    const win = ofSender(event);
    if (!win) return null;
    const about = subject(win, name);
    const { color, opacity, opacities, mute, expandWhenHidden, speechBubbles, volume: own } = getPrefs(about);
    return { color, opacity, opacities: opacities || {}, ownVolume: Number.isFinite(own) ? own : 1, mute: !!mute, expandWhenHidden: expandWhenHidden !== false, speechBubbles: speechBubbles !== false,
      stay: stayOf(about), grows: process.platform === 'darwin', volume: volume.get() };
  });

  ipcMain.on('surface:set', (event, name, patch) => {
    const win = ofSender(event);
    if (!win) return;
    const about = subject(win, name);
    const prefs = cleanPrefs(patch);
    if (about === HOME) delete prefs.volume;   // the LAS page's volume is all of LAS's (below)
    if (prefs.opacities) prefs.opacities = { ...(getPrefs(about).opacities || {}), ...prefs.opacities };
    if (Object.keys(prefs).length) setPrefs(about, prefs);
    if (patch && STAYS.some((s) => s.id === patch.stay)) {
      save(about, { stay: patch.stay });
      const target = surfaces.get(about);
      if (target && !target.isDestroyed()) applyStay(target, patch.stay);
    }
    if (win.agentName === HOME && patch && Number.isFinite(patch.volume)) volume.set(patch.volume);
  });

  ipcMain.handle('surface:terminal', (event) => { const win = ofSender(event); return win ? openTerminal(win.agentName) : { ok: false }; });
  ipcMain.on('surface:phones', (event) => { const win = ofSender(event); if (win && win.agentName === HOME) openPhones(); });
  ipcMain.on('surface:close', (event) => { const win = ofSender(event); if (win) quit(win.agentName); });
  ipcMain.handle('surface:remove', async (event, name) => {
    const win = ofSender(event);
    if (!win || typeof name !== 'string' || name === HOME || subject(win, name) !== name) return false;
    return Boolean(await removeAgent(name));
  });

  ipcMain.handle('surface:state', async (event) => {
    const win = ofSender(event);
    if (!win) return null;
    const { opacity, opacities, mute } = getPrefs(win.agentName);
    return { opacity, opacities: opacities || {}, mute: win.agentName === HOME ? await muteAll.get() : !!mute, door: isGrown(win) };
  });

  ipcMain.on('surface:gesture', (event, phase, kind, dx, dy) => {
    const win = ofSender(event);
    if (!win || isGrown(win)) return;
    if (phase === 'start') {
      win.gestureStart = win.getBounds();
      // Snapped to an edge and carried away: back to the size it had, still under the hand.
      if (kind === 'move' && win.unsnapped) {
        const c = screen.getCursorScreenPoint(), b = win.gestureStart, was = win.unsnapped;
        const width = Math.min(was.width, b.width), height = Math.min(was.height, b.height);
        win.gestureStart = { x: Math.round(c.x - (c.x - b.x) * width / b.width), y: b.y, width, height };
        win.unsnapped = null;
      }
      return;
    }
    if (phase === 'end') {
      win.gestureStart = null;
      if (kind !== 'move') { win.unsnapped = null; return; }
      const c = screen.getCursorScreenPoint(), area = screen.getDisplayNearestPoint(c).workArea, shape = snapAt(c, area);
      if (!shape) return;
      const before = win.getBounds();
      win.setBounds(boundsFor(shape, before, area));
      win.unsnapped = { width: before.width, height: before.height };
      return;
    }
    if (!win.gestureStart || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
    win.setBounds(gestureBounds(kind, win.gestureStart, dx, dy));
  });

  // The size dial: the window grows and shrinks live, and the size button it is held by never moves — the page tells
  // where the button sits after each layout (`cx`, `cy`: its centre in the window) and the window is put so that point
  // stays on the screen spot it started at. Only the screen's edges can push it.
  const placeDial = (win, size) => {
    const { area, anchor, at } = win.dial;
    const x = Math.max(area.x, Math.min(anchor.x - (size.width - at.fromRight), area.x + area.width - size.width));
    const y = Math.max(area.y, Math.min(anchor.y - at.fromTop, area.y + area.height - size.height));
    win.setBounds({ x: Math.round(x), y: Math.round(y), ...size });
  };
  ipcMain.handle('surface:dial-start', (event, cx, cy) => {
    const win = ofSender(event);
    if (!win || isGrown(win) || !Number.isFinite(cx) || !Number.isFinite(cy)) return null;
    const b = win.getBounds(), area = screen.getDisplayMatching(b).workArea;
    win.dial = { area, anchor: { x: b.x + cx, y: b.y + cy }, at: { fromRight: b.width - cx, fromTop: cy } };
    win.unsnapped = null;
    return dialOf(b, area);
  });
  ipcMain.on('surface:dial', (event, s) => {
    const win = ofSender(event);
    if (!win || !win.dial || !Number.isFinite(s)) return;
    placeDial(win, dialSize(s, win.dial.area));
  });
  ipcMain.on('surface:dial-at', (event, cx, cy) => {
    const win = ofSender(event);
    if (!win || !win.dial || !Number.isFinite(cx) || !Number.isFinite(cy)) return;
    const b = win.getBounds();
    win.dial.at = { fromRight: b.width - cx, fromTop: cy };
    placeDial(win, { width: b.width, height: b.height });
  });
  ipcMain.on('surface:dial-end', (event, s) => {
    const win = ofSender(event);
    if (!win || !win.dial) return;
    const { area } = win.dial;
    win.dial = null;
    const shape = dialSettle(win.getBounds(), s, screen.getCursorScreenPoint(), area);
    if (shape) glide(win, boundsFor(shape, win.getBounds(), area), true);
  });

  ipcMain.on('surface:next', (event, size, cx, cy) => {
    const win = ofSender(event);
    if (!win || isGrown(win)) return;
    const b = win.getBounds(), cursor = screen.getCursorScreenPoint();
    const area = screen.getDisplayMatching(b).workArea;
    const target = boundsFor(nextSize(fills(b, area) ? 'full' : size), b, area);
    if (!target) return;
    // From the size button (the page says where it is): the window grows down and to the left from its top-right, the
    // button staying where it is; the page reports where it landed after the new layout and the window follows it.
    if (Number.isFinite(cx) && Number.isFinite(cy) && !fills(target, area)) {
      clearTimeout(win.dialTap);
      win.dial = { area, anchor: { x: b.x + cx, y: b.y + cy }, at: { fromRight: b.width - cx, fromTop: cy }, tap: true };
      placeDial(win, { width: target.width, height: target.height });
      win.dialTap = setTimeout(() => { if (win.dial?.tap) win.dial = null; }, 900);
      return;
    }
    win.setBounds(underCursor(target, cursor, area));
  });

  ipcMain.on('surface:mute', (event, on) => { const win = ofSender(event); if (!win) return; if (win.agentName === HOME) muteAll.set(on); else setPrefs(win.agentName, { mute: on }); });

  const setLang = (lang) => fetch(`${origin}/settings/lang`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lang }) })
    .catch((err) => log.warn('surface', `language not changed: ${err && err.message}`));

  ipcMain.on('surface:menu', (event, es) => {
    const win = ofSender(event);
    if (!win) return;
    const go = (id, label) => ({ label, click: () => { if (!win.isDestroyed()) resizeTo(win, id); } });
    const stay = stayOf(win.agentName);
    const solid = Math.round(getPrefs(win.agentName).opacity * 100);
    const near = OPACITIES.reduce((a, b) => (Math.abs(b - solid) < Math.abs(a - solid) ? b : a));
    Menu.buildFromTemplate([
      { label: es ? 'Idioma' : 'Language', submenu: [['es', 'Español'], ['en', 'English']].map(([code, label]) => (
        { label, type: 'radio', checked: (code === 'es') === es, click: () => { if ((code === 'es') !== es) setLang(code); } })) },
      { label: es ? 'Transparencia' : 'Transparency', submenu: OPACITIES.map((o) => (
        { label: o === 100 ? (es ? 'Sin transparencia' : 'None') : `${100 - o} %`, type: 'radio', checked: o === near,
          click: () => setPrefs(win.agentName, { opacity: o / 100, opacities: { ...(getPrefs(win.agentName).opacities || {}), notice: o / 100, glance: o / 100, page: o / 100 } }) })) },
      { type: 'separator' },
      ...STAYS.map((s) => ({ label: es ? s.es : s.en, type: 'radio', checked: s.id === stay,
        click: () => { if (win.isDestroyed()) return; save(win.agentName, { stay: s.id }); applyStay(win, s.id); } })),
      { type: 'separator' },
      ...SIZES.map((s) => go(s.id, es ? s.es : s.en)),
      { type: 'separator' },
      go('left', es ? 'Media pantalla, izquierda' : 'Left half of the screen'),
      go('right', es ? 'Media pantalla, derecha' : 'Right half of the screen'),
      { label: es ? 'Un cuarto de la pantalla' : 'A quarter of the screen', submenu: [['tl', 'Arriba a la izquierda', 'Top left'], ['tr', 'Arriba a la derecha', 'Top right'], ['bl', 'Abajo a la izquierda', 'Bottom left'], ['br', 'Abajo a la derecha', 'Bottom right']]
        .map(([id, a, b]) => go(id, es ? a : b)) },
      go('full', es ? 'Pantalla entera' : 'Whole screen'),
      { type: 'separator' },
      { label: es ? 'Volver al navegador' : 'Back to the browser', click: () => toBrowser(win.agentName) },
      { label: es ? 'Cerrar' : 'Close', click: () => quit(win.agentName) },
    ]).popup({ window: win });
  });

  ipcMain.on('surface:to-browser', (event) => { const win = ofSender(event); if (win) toBrowser(win.agentName); });

  /** A surface's page may use the mic; a site embedded in one of its cards may not. */
  const mayUseMic = (webContents, requestingUrl) =>
    ![...surfaces.values()].some((w) => !w.isDestroyed() && w.webContents === webContents) || String(requestingUrl || '').startsWith(origin + '/');

  return { open, replace, close, rename, restoreAll, mayUseMic };
}

module.exports = { createSurfaces, snapAt, dialSize, dialOf, dialSettle, boundsFor, freeSpot, panelBounds, cleanPrefs, gestureBounds, nextSize, underCursor, SIZES, STAYS, MIN_SIZE, HOME };
