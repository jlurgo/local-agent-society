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

/** The window's bounds after dragging it, or its corner, by (dx, dy) since the gesture began. */
function gestureBounds(kind, start, dx, dy) {
  if (kind === 'resize') {
    return { ...start, width: Math.max(MIN_SIZE, Math.round(start.width + dx)), height: Math.max(MIN_SIZE, Math.round(start.height + dy)) };
  }
  return { ...start, x: Math.round(start.x + dx), y: Math.round(start.y + dy) };
}

function createSurfaces({ electron, surfaces, store, spaces, log, preloadPath, registryUrl, getPrefs, setPrefs, muteAll, isGrown, boundsOnScreen, onClosed }) {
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
  function open(name, { restore = false, size = null } = {}) {
    const old = surfaces.get(name);
    if (old && !old.isDestroyed()) old.destroy();
    const saved = all()[name] || {};
    const area = screen.getPrimaryDisplay().workArea;
    const bounds = saved.bounds && boundsOnScreen(saved.bounds) ? saved.bounds : {
      width: Math.min(DEFAULT_SIZE.width, area.width),
      height: Math.min(DEFAULT_SIZE.height, area.height - 80),
      x: area.x + Math.max(0, area.width - DEFAULT_SIZE.width - 48),
      y: area.y + 48,
    };
    const win = new BrowserWindow({
      ...bounds,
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

    if (restore && saved.space != null && !win.follows) {
      win.once('show', () => setTimeout(() => spaces.moveWindowToSpace(win, BigInt(saved.space)), 150));
    }

    const url = origin + pagePath(name);
    const load = () => { if (!win.isDestroyed()) win.loadURL(url).catch(() => {}); };
    win.webContents.on('did-fail-load', (_event, code, why, _url, mainFrame) => {
      if (!mainFrame || code === -3) return;   // -3: replaced by a newer load
      log.warn('surface', `${name}: page not reachable (${why}) — retrying`);
      setTimeout(load, RETRY_MS);
    });
    win.webContents.on('did-navigate', (_event, _url, status) => {
      if (status < 400) return;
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
      if (u.origin === origin && u.pathname === '/') { open(HOME); return; }   // ‹ LAS: every agent, as a widget too
      external(to);
    });
    win.webContents.setWindowOpenHandler(({ url: to }) => { external(to); return { action: 'deny' }; });

    const persist = () => {
      if (win.isDestroyed() || isGrown(win)) return;
      const space = win.follows ? null : spaces.getSpaceForWindow(win);
      save(name, { bounds: win.getBounds(), ...(space != null ? { space: space.toString() } : {}) });
    };
    for (const e of ['move', 'resize', 'focus']) win.on(e, persist);
    win.once('show', () => setTimeout(persist, 1000));
    win.on('close', () => { if (!quitting) save(name, { open: false }); });
    win.on('closed', () => { if (surfaces.get(name) === win) surfaces.delete(name); onClosed(name); });
    load();
    log.info('surface', `${name}: page opened as a widget (${bounds.width}×${bounds.height})`);
    return win;
  }

  function close(name) {
    const win = surfaces.get(name);
    save(name, { open: false });
    if (win && !win.isDestroyed()) win.destroy();
  }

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

  /** At launch: the ones left open, each on its own Space. */
  function restoreAll(agents) {
    for (const [name, s] of Object.entries(all())) {
      if (s.open && (name === HOME || (agents[name] && !agents[name].inactive))) open(name, { restore: true });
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

  ipcMain.handle('surface:state', async (event) => {
    const win = ofSender(event);
    if (!win) return null;
    const { opacity, mute } = getPrefs(win.agentName);
    return { opacity, mute: win.agentName === HOME ? await muteAll.get() : !!mute, door: isGrown(win) };
  });

  ipcMain.on('surface:gesture', (event, phase, kind, dx, dy) => {
    const win = ofSender(event);
    if (!win || isGrown(win)) return;
    if (phase === 'start') { win.gestureStart = win.getBounds(); return; }
    if (phase === 'end') { win.gestureStart = null; return; }
    if (!win.gestureStart || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
    win.setBounds(gestureBounds(kind, win.gestureStart, dx, dy));
  });

  ipcMain.on('surface:next', (event, size) => {
    const win = ofSender(event);
    if (!win || isGrown(win)) return;
    const cursor = screen.getCursorScreenPoint();
    const area = screen.getDisplayMatching(win.getBounds()).workArea;
    const target = boundsFor(nextSize(fills(win.getBounds(), area) ? 'full' : size), win.getBounds(), area);
    if (target) win.setBounds(underCursor(target, cursor, area));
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
        { label: o === 100 ? (es ? 'Sin transparencia' : 'None') : `${100 - o} %`, type: 'radio', checked: o === near, click: () => setPrefs(win.agentName, { opacity: o / 100 }) })) },
      { type: 'separator' },
      ...STAYS.map((s) => ({ label: es ? s.es : s.en, type: 'radio', checked: s.id === stay,
        click: () => { if (win.isDestroyed()) return; save(win.agentName, { stay: s.id }); applyStay(win, s.id); } })),
      { type: 'separator' },
      ...SIZES.map((s) => go(s.id, es ? s.es : s.en)),
      { type: 'separator' },
      go('left', es ? 'Media pantalla, izquierda' : 'Left half of the screen'),
      go('right', es ? 'Media pantalla, derecha' : 'Right half of the screen'),
      go('full', es ? 'Pantalla entera' : 'Whole screen'),
      { type: 'separator' },
      { label: es ? 'Volver al navegador' : 'Back to the browser', click: () => toBrowser(win.agentName) },
      { label: es ? 'Cerrar' : 'Close', click: () => close(win.agentName) },
    ]).popup({ window: win });
  });

  ipcMain.on('surface:to-browser', (event) => { const win = ofSender(event); if (win) toBrowser(win.agentName); });

  /** A surface's page may use the mic; a site embedded in one of its cards may not. */
  const mayUseMic = (webContents, requestingUrl) =>
    ![...surfaces.values()].some((w) => !w.isDestroyed() && w.webContents === webContents) || String(requestingUrl || '').startsWith(origin + '/');

  return { open, close, rename, restoreAll, mayUseMic };
}

module.exports = { createSurfaces, boundsFor, gestureBounds, nextSize, underCursor, SIZES, STAYS, MIN_SIZE, HOME };
