'use strict';

/**
 * Electron replacement for widget/tray.swift (native macOS widget).
 *
 * Scope for this pass (see report / task description for the full list):
 *   - one Electron process, one window per agent name
 *   - single-instance lock + a `localagentsociety://<name>?action=reopen`
 *     protocol that DESTROYS and RECREATES the window (not just focuses it),
 *     matching the Swift "reopen moves the widget to the current Space"
 *     behavior documented in CLAUDE.md
 *   - a system tray icon with a menu of known agents
 *   - vortexia (MQTT) integration for inter-agent messages + speak requests,
 *     replacing the old AppleScript/tty-injection pipeline
 *   - minimal settings (color, opacity, always-on-top, mute) via electron-store
 *
 * Explicitly NOT ported: marquee text, drag-to-link-tty, and the command
 * palette from tray.swift (its trimmed-down port was later removed in favor
 * of the two-action "Open" button — see the agent:open section below). (Mosaic/tiling layout for multiple occlusion-expanded
 * widgets sharing a display WAS ported — see mosaicTiles + the tile reconciler
 * below.)
 * (The mic records and sends AUDIO MESSAGES — LAS never transcribes; see the
 * "audio messages" section below.)
 *
 * IMPORTANT re: AppleScript/Apple Events — a past incident in this project
 * revoked Apple Events TCC permissions on every rebuild of the retired Swift
 * tray binary, because it made IN-PROCESS NSAppleEventDescriptor calls tied
 * to that binary's own code-signing identity, which changed on every
 * recompile. That does NOT apply to spawning the `osascript` CLI as a child
 * process — macOS attributes that automation permission to the stable
 * `osascript` binary itself, not to this app, so it survives rebuilds fine
 * (the backend, backend/main.py, has done this safely all along for focus/
 * terminal). Window focus/raise in THIS file still uses only
 * BrowserWindow#show()/#focus() and app.focus({ steal: true }) — no
 * AppleScript needed there. The one legitimate spawned-osascript use in this
 * app is openTerminalAtPath()'s macOS branch (a NEW Ghostty/iTerm2 window at
 * the agent's folder, for the "Open" button) — see its own comment, and
 * test/test_widget_electron.js's tests enforcing osascript stays confined
 * to that one function and no in-process Apple Events appear anywhere.
 */

const { app, BrowserWindow, ipcMain, screen, session, powerMonitor, shell, clipboard } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const Store = require('electron-store');
const { createTray, fetchMuteAll, setMuteAll } = require('./tray');
const { createBubbles } = require('./bubbles');
const { createSurfaces, HOME } = require('./surfaces');
const spaces = require('./lib/spaces');

// Real protocol scheme, claimed by this Electron app as of the full cutover
// (see CLAUDE.md task history). The Swift app (widget/tray.swift) previously
// owned `localagentsociety://`; install.sh no longer registers that scheme
// for the Swift .app bundle (its CFBundleURLTypes claim was removed), so
// LaunchServices resolves it exclusively to this Electron app. widget/
// sources are left untouched — only their Info.plist registration changed.
const PROTOCOL_SCHEME = 'localagentsociety';
const REGISTRY_URL = process.env.LAS_REGISTRY_URL || 'http://localhost:8700';
// Update notice (backend/updates.py): how often every widget asks, and what the panel offers to copy.
const UPDATE_POLL_MS = 60 * 1000;
const UPDATE_CHECK_TIMEOUT_MS = 90 * 1000;
const UPDATE_COMMAND = 'las update';

// ── persistent logging (session/widget.log) ─────────────────────────────────
// Launched via `open` (see start.sh), so this process's stdout/stderr goes
// nowhere any tool can read — console.log/warn here were silent in practice.
// The log lives in the checkout's `session/` dir — the same file
// restart-widget.sh tails for its mic guard and `/log-debug ui` reads. The
// checkout is found by walking up from __dirname looking for the repo's own
// markers (start.sh + backend/main.py): unpacked (`npm start`) __dirname is
// widget-electron/, packaged it is inside widget-electron/dist/.../app.asar,
// and both sit under the checkout, wherever that checkout is and whoever's
// machine this is. (It used to fall back to one developer's hardcoded path,
// so on any other machine the packaged app silently logged nothing.) When
// no checkout is found at all, log under the OS's per-app logs dir rather
// than nowhere. Format matches the project-wide convention documented in
// the log-debug skill:
//   [ISO8601_TIMESTAMP] LEVEL [component] message
function findCheckoutRoot(from = __dirname) {
  let dir = from;
  for (let i = 0; i < 10; i++) {
    if (fs.existsSync(path.join(dir, 'start.sh')) && fs.existsSync(path.join(dir, 'backend', 'main.py'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}
function resolveSessionLogPath() {
  const root = findCheckoutRoot();
  const dir = root ? path.join(root, 'session') : app.getPath('logs');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // best-effort — writeLog below is already best-effort
  }
  return path.join(dir, 'widget.log');
}
const SESSION_LOG_PATH = resolveSessionLogPath();

// The face (the renderer dir) and preload.js are loaded from the CHECKOUT's
// widget-electron/ when there is one, not from the copy frozen inside
// app.asar at build time — so a CSS/HTML/renderer/preload change is live on
// the next reload (`las widgets --reload`, the tray's "Reload widgets", or
// `localagentsociety://?action=reload`) with no rebuild and no restart.
// Right after a build the two copies are identical, so nothing changes for
// a user who never edits the checkout. main.js itself still needs
// `npm run build` + restart-widget.sh: it IS the running process.
function resolveWidgetSources() {
  const root = findCheckoutRoot();
  const live = root ? path.join(root, 'widget-electron') : null;
  // Each file from the checkout when it has it, else the packaged copy —
  // so a checkout older than the build (a file this build added) still runs.
  const pick = (...rel) => {
    const candidate = live ? path.join(live, ...rel) : null;
    return candidate && fs.existsSync(candidate) ? candidate : path.join(__dirname, ...rel);
  };
  const preloadPath = pick('preload.js');
  return {
    rendererDir: path.dirname(pick('renderer', 'voice.html')),
    preloadPath,
    bubbleDir: path.dirname(pick('renderer', 'bubble.html')),
    bubblePreloadPath: pick('bubble-preload.js'),
    surfacePreloadPath: pick('surface-preload.js'),
    voicePreloadPath: pick('voice-preload.js'),
    live: Boolean(live) && preloadPath !== path.join(__dirname, 'preload.js'),
  };
}
const WIDGET_SOURCES = resolveWidgetSources();

function writeLog(level, component, message) {
  try {
    const line = `[${new Date().toISOString()}] ${level.padEnd(5)} [${component}] ${message}\n`;
    fs.appendFileSync(SESSION_LOG_PATH, line);
  } catch {
    // best-effort — never let logging itself break the app
  }
}
const log = {
  debug: (component, message) => writeLog('DEBUG', component, message),
  info: (component, message) => writeLog('INFO', component, message),
  warn: (component, message) => writeLog('WARN', component, message),
  error: (component, message) => writeLog('ERROR', component, message),
};

/**
 * Which agent this launch is for. Mirrors how the Swift tray discovers it:
 * this app reads the same registry as `cli/commands/agents.py` /
 * `backend/main.py`'s `/agents` endpoint, and can also be told explicitly
 * via `--agent=<name>` (used by `las widget <name>`-equivalent launches) or
 * by pointing it at a working directory containing `.las-agent.json`.
 *
 * Resolved BEFORE app.whenReady()/requestSingleInstanceLock() because the
 * single-instance lock is scoped by userData path (see below): without a
 * per-agent userData dir, `requestSingleInstanceLock()` is global to the
 * whole widget-electron app, so agent B's launch would be silently blocked
 * by agent A's already-running instance instead of opening its own window.
 */
function resolveInitialAgentNames(argv) {
  const flag = argv.find((a) => a.startsWith('--agent='));
  if (flag) return [flag.slice('--agent='.length)];

  const cwdFlag = argv.find((a) => a.startsWith('--cwd='));
  const dir = cwdFlag ? cwdFlag.slice('--cwd='.length) : process.cwd();
  for (const filename of ['.las-agent.json']) {
    try {
      const raw = fs.readFileSync(path.join(dir, filename), 'utf8');
      const json = JSON.parse(raw);
      if (json && json.name) return [json.name];
    } catch {
      // try next filename
    }
  }
  return null; // signal "open everything known to the registry"
}

// ONE app per machine, whatever it is launched for: one voice window, one prefs store, one set of pages. The
// per-agent userData (and so per-agent single-instance lock) dates from the classic widget, one process per agent;
// left in place it let a launch from an agent's folder (Windows: `las` runs the app with that cwd) start a second
// app with its own voice window — every clip synthesized and played twice or three times, and a color changed in
// one app never reaching the other's pages (joel-win, 2026-12-18). A launch for an agent now goes to the one app.

const store = new Store({ name: 'widget-electron-prefs' });

/** @type {Map<string, BrowserWindow>} */
/** @type {Map<string, import('vortexia/src/client.js').VortexiaClient>} */
// LAS's voice (renderer/voice.js): one hidden window, one listener of las/speak, for every agent.
let voiceWin = null;
let voiceClient = null;

// ── single instance lock ────────────────────────────────────────────────────
// Per-agent (see userData scoping above): two different agents' widgets can
// run simultaneously; two launches for the SAME agent still dedupe to one.

const gotLock = app.requestSingleInstanceLock();
// The crash marker (backend/widget_watchdog.py): our pid while we run, gone on
// a clean quit — one left behind with a dead pid means we crashed, and the
// backend reopens the app. Only the packaged app: a dev `npm start` is not
// something to bring back.
const CRASH_MARKER = path.join(path.dirname(SESSION_LOG_PATH), 'widget.running');
if (!gotLock) {
  app.quit();
} else {
  if (app.isPackaged) {
    try { fs.writeFileSync(CRASH_MARKER, String(process.pid)); } catch { /* best-effort */ }
    app.on('will-quit', () => { try { fs.unlinkSync(CRASH_MARKER); } catch { /* already gone */ } });
  }
  app.on('second-instance', (_event, argv) => {
    const url = argv.find((a) => a.startsWith(`${PROTOCOL_SCHEME}://`));
    const named = argv.find((a) => a.startsWith('--agent='));
    if (url) {
      handleProtocolUrl(url);
    } else if (named) {
      openAgent(named.slice('--agent='.length));
    } else {
      // No URL passed (e.g. someone just re-ran `npm start`): bring the
      // most recently used window forward instead of doing nothing.
      const first = surfaces.values().next().value;
      if (first && !first.isDestroyed()) {
        first.show();
        first.focus();
      }
    }
  });
}

// ── protocol registration ───────────────────────────────────────────────────

if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(PROTOCOL_SCHEME, process.execPath, [path.resolve(process.argv[1])]);
  }
} else {
  app.setAsDefaultProtocolClient(PROTOCOL_SCHEME);
}

// macOS delivers the URL via 'open-url', often immediately on cold launch —
// before 'ready' fires. handleProtocolUrl -> openAgent -> surfaces.open
// calls screen.getPrimaryDisplay(), and Electron's screen module throws if
// used before 'ready', so defer until the app is actually ready.
app.on('open-url', (event, url) => {
  event.preventDefault();
  if (app.isReady()) {
    handleProtocolUrl(url);
  } else {
    app.whenReady().then(() => handleProtocolUrl(url));
  }
});

/**
 * Parse `localagentsociety://<name>?action=reopen` and route it.
 * @param {string} rawUrl
 */
function handleProtocolUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return;
  }
  if (parsed.protocol !== `${PROTOCOL_SCHEME}:`) return;
  // macOS percent-encodes disallowed characters (e.g. a literal space in an
  // agent name like "Minis App Acces") before delivering the URL via
  // 'open-url' — parsed.hostname/pathname come back still encoded ("Minis%20
  // App%20Acces"), which must be decoded back before use. Using it raw would
  // key this widget's window/prefs/vortexia connection under a name that
  // never matches the agent's real (decoded) name used everywhere else,
  // producing a second, duplicate widget for the same agent.
  let name = parsed.hostname || parsed.pathname.replace(/^\/+/, '');
  try {
    name = decodeURIComponent(name);
  } catch {
    // malformed percent-encoding — fall back to the raw string
  }
  const action = parsed.searchParams.get('action');
  if (action === 'reload') {
    reloadPages(name || null);
    return;
  }
  // `las map global` — every agent of the Mac; no agent behind it.
  if (action === 'global') {
    openGlobalMapWindow();
    return;
  }
  // `las page --home`: the LAS page, every agent, as a widget.
  if (action === 'page-home') {
    surfaceWindows.open(HOME, { size: parsed.searchParams.get('size') });
    return;
  }
  if (!name) return;

  if (action === 'map') {
    openMapWindow(name);
  } else if (action === 'page') {
    surfaceWindows.open(name, { size: parsed.searchParams.get('size') });
  } else if (action === 'page-replace') {
    surfaceWindows.replace(name);
  } else if (action === 'page-close') {
    surfaceWindows.close(name);
  } else if (action === 'ensure') {
    // `las claude` / `las agent new`: the agent's page shows somewhere — opened here only when it isn't open at all.
    const page = surfaces.get(name);
    if (!page || page.isDestroyed()) openAgent(name);
  } else if (action === 'close') {
    surfaceWindows.close(name);
  } else if (action === 'rename') {
    const to = parsed.searchParams.get('to');
    if (to) surfaceWindows.rename(name, to);
  } else {
    openAgent(name);   // `las widget`, reopen: the agent's page, on the desktop being looked at
  }
}

// ── an agent's face: its page (surfaces.js, docs/adr/0010) ─────────────────
// The classic widget is gone: on the desktop an agent IS its page, any size
// from an icon to the whole screen. Its voice is LAS's voice window below.

// Any deliberate open (`las widget NAME`, the tray, a bubble, ↩ from the
// archive) clears the agent's inactive flag. Fire-and-forget.
function clearInactiveRemote(name) {
  fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/inactive`, { method: 'DELETE' }).catch(() => {});
}

/** The agent's page, opened afresh on the desktop being looked at (a focus never moves a window between Spaces). */
function openAgent(name) {
  clearInactiveRemote(name);
  // A color the first time an agent ever shows; never overwritten after.
  if (!(store.get(`agents.${name}`) || {}).color) setPrefs(name, { color: randomWidgetColor() });
  return surfaceWindows.open(name);
}

// Distinct-enough hues, fixed saturation/lightness so every one stays
// readable under the widget's dark (#141414) text — see widget.css .name/.log.
function randomWidgetColor() {
  const hue = Math.floor(Math.random() * 360);
  return hslToHex(hue, 55, 65);
}

function hslToHex(h, s, l) {
  s /= 100;
  l /= 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const toHex = (n) => Math.round(255 * f(n)).toString(16).padStart(2, '0');
  return `#${toHex(0)}${toHex(8)}${toHex(4)}`;
}

// ── where the classic widget was (read once, to put an agent's page there) ──
// The classic widget saved its bounds and Space under `bounds.<name>` and
// `space.<name>`. An agent with no page yet opens its page right there, on
// the machines that update from a widget straight to the page.
function getSavedBounds(name) {
  return store.get(`bounds.${name}`) || null;
}

// Guards against a saved spot that's no longer reachable (e.g. an external
// display that hosted it got unplugged) — screen.getDisplayMatching falls
// back to the nearest display when a rect doesn't overlap the point/rect on
// any display, which is a lot more forgiving than an exact bounds check.
function boundsOnScreen(bounds) {
  const display = screen.getDisplayMatching(bounds);
  const { x, y, width, height } = display.workArea;
  return (
    bounds.x + bounds.width > x &&
    bounds.x < x + width &&
    bounds.y + bounds.height > y &&
    bounds.y < y + height
  );
}

// ── prefs (electron-store) ──────────────────────────────────────────────────

const DEFAULT_PREFS = {
  color: '#90c060',
  opacity: 0.72,
  alwaysOnTop: true,
  mute: false,
  // On by default per explicit request — most agents on this machine want
  // the ambient "still here" banner while off-Space/occluded.
  expandWhenHidden: true,
  // What this agent says out loud also pops up as a speech bubble at the
  // screen edge when its widget is on another Space (see bubbles.js).
  speechBubbles: true,
  // The language the human speaks into the mic — independent of the agent's
  // TTS voice locale. Only a hint in the audio message's data (`lang`), so
  // the agent decoding it saves a guess; 'auto' sends no hint.
  micLanguage: 'es',
  // "Open" button actions, in menu order — the FIRST one is what a plain
  // click runs; press-and-hold shows the menu that reorders them.
  openOrder: ['terminal', 'folder', 'claude-voice', 'codex-voice'],
  // Where a mic dictation goes is NOT a window pref: it is the agent's own
  // `sessions.target` in its .las-agent.json (children button), read and
  // written through the backend — see agent:config-sessions below.
};

function getPrefs(name) {
  return { ...DEFAULT_PREFS, ...(store.get(`agents.${name}`) || {}) };
}

const colorMirrors = new Map();
function setPrefs(name, patch) {
  const next = { ...getPrefs(name), ...patch };
  store.set(`agents.${name}`, next);
  // Dragging the color picker sends a color per frame: the file (and every page that reads it) gets the last one.
  if (typeof patch.color === 'string') {
    clearTimeout(colorMirrors.get(name));
    colorMirrors.set(name, setTimeout(() => { colorMirrors.delete(name); mirrorColorToConfig(name, patch.color); }, 250));
  }
  // Muted from anywhere (its page, a map tile, the global panel): the clip it is saying right now stops too.
  if (patch.mute === true) toVoice('voice:stop', name);
  // Its page shows it at once, whoever changed it (its own wheel, the LAS page, a map): a color, an opacity.
  const page = surfaces.get(name);
  if (page && !page.isDestroyed()) page.webContents.send('prefs:changed', next);
  return next;
}

function mirrorAllColors() {
  for (const [name, p] of Object.entries(store.get('agents') || {})) {
    if (p && p.color) mirrorColorToConfig(name, p.color);
  }
}

// The widget color is this Mac's pref, but other Macs only ever see the
// agent's .las-agent.json (vortex-relay's roster reads it): keep a copy of
// the color there, `color`, so a friend on another machine paints this agent
// in its real tone. Best-effort — a missing backend just retries next change.
async function mirrorColorToConfig(name, color) {
  if (!/^#[0-9a-fA-F]{6}$/.test(color || '')) return;
  try {
    const url = `${REGISTRY_URL}/agents/${encodeURIComponent(name)}/config`;
    const cur = await fetch(url);
    if (!cur.ok) return;
    const view = await cur.json();
    if (!view.file || (view.config && view.config.color === color)) return;
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ color }),
    });
    if (!res.ok) log.warn('color', `${name}: could not write color to .las-agent.json (HTTP ${res.status})`);
  } catch {
    // backend down: the next color change or widget open writes it
  }
}

ipcMain.handle('prefs:get', (_event, name) => getPrefs(name));
ipcMain.handle('prefs:set', (_event, name, patch) => {
  return setPrefs(name, patch);   // its page is told there
});

// A society tile's ⚙: that agent's page, where its settings are (the wheel).
ipcMain.handle('agent:show-settings', (_event, name) => {
  if (!name || typeof name !== 'string') return { ok: false, error: 'no agent name' };
  openAgent(name);
  return { ok: true };
});

// ── reload the pages without restarting the app ────────────────────────────
// `las widgets --reload`: every page (or NAME's) loads again, picking up a
// new look; LAS's voice window too, unless it is recording an answer.
function reloadPages(name = null) {
  const targets = name ? [surfaces.get(name)].filter(Boolean) : [...surfaces.values()];
  for (const win of targets) if (!win.isDestroyed()) win.webContents.reload();
  if (!name && voiceWin && !voiceWin.isDestroyed() && !recordingWindows.size) voiceWin.webContents.reload();
  log.info('reload', `${targets.length} page${targets.length === 1 ? '' : 's'} reloaded${name ? ` (${name})` : ''}`);
}

// "Expand when hidden" — restores the retired Swift widget's "Expand on
// space change" feature (Prefs.expandOnSpaceChange / activeSpaceChanged in
// the retired tray.swift, see swift-widget-final tag): when the widget
// isn't visible to the user (covered by another window, or you switched to
// a different macOS Space), it balloons to fill the screen as a big
// attention-grabbing name banner, then shrinks back once visible again.
//
// Trigger: the renderer's `document.visibilitychange` (Page Visibility API)
// — on macOS, Chromium's compositor ties this to real window occlusion
// (covered by another window OR moved off the active Space), which is the
// same underlying signal the Swift version read via NSWindowOcclusionState/
// activeSpaceDidChangeNotification. There's no direct "is this window on
// the active Space" API in Electron, so this is the closest equivalent
// without a native module.
//
// Why this can't block your work (the concern that shaped this design): the
// expanded window is made fully click-through via setIgnoreMouseEvents, so
// even though it visually covers the screen, every mouse/keyboard event
// passes straight through to whatever is actually behind it — it can never
// intercept a click or a keystroke meant for your terminal. It's a pure
// visual banner, matching how the Swift version also hid all its buttons
// (non-interactive) while expanded.
//
// Off by default per agent (matches Prefs.expandOnSpaceChange's default),
// toggled from the settings panel.
//
// Mosaic tiling: when several widgets are occlusion-expanded on the SAME
// display at once (their Spaces share a screen), filling each one's bounds
// with the full workArea makes them stack exactly on top of each other.
// The retired Swift widget avoided this via AppDelegate.mosaicTiles/
// applyMosaicLayout (swift-widget-final tag, tray.swift); the tile shapes
// below are ported from it, the decision of WHEN to grow is the tile
// reconciler further down.
/** @type {Set<BrowserWindow>} */
const occlusionExpandedWindows = new Set();
/** @type {WeakMap<BrowserWindow, {x:number,y:number,width:number,height:number}>} its bounds before it grew */
const collapsedBounds = new WeakMap();

// An agent's own page as a widget (surfaces.js, docs/adr/0010): same reconciler,
// same prefs, a window of its own beside the classic widget until it replaces it.
/** @type {Map<string, BrowserWindow>} */
const surfaces = new Map();
const surfaceWindows = createSurfaces({
  electron: require('electron'),
  surfaces,
  store,
  spaces,
  log,
  preloadPath: WIDGET_SOURCES.surfacePreloadPath,
  registryUrl: REGISTRY_URL,
  getPrefs,
  setPrefs: (name, patch) => {
    const next = setPrefs(name, patch);
    const w = surfaces.get(name);
    if (w && !w.isDestroyed()) w.webContents.send('prefs:changed', next);
  },
  muteAll: { get: () => fetchMuteAll(REGISTRY_URL), set: (on) => setMuteAll(REGISTRY_URL, on) },
  volume: { get: () => getAppVolume(), set: (v) => setAppVolume(v) },
  openPhones: () => openPairingWindow(),
  // the dock's terminal button: a new terminal in the agent's folder (LAS: the home folder)
  openTerminal: async (name) => {
    const dir = name === HOME ? os.homedir() : await resolveAgentPath(name);
    if (!dir) return { ok: false, error: `no registered path for agent ${name}` };
    const app = openTerminalAtPath(dir, name === HOME ? '#1f2050' : getPrefs(name)?.color);
    log.info('open', `terminal (${app}) at ${dir} for ${name}`);
    return { ok: true, app };
  },
  removeAgent: (name) => deleteAgent(name),
  isGrown: (win) => occlusionExpandedWindows.has(win),
  boundsOnScreen,
  // Where its classic widget was, for an agent that never had a page open (store keys of the retired widget).
  classicPlace: (name) => {
    const bounds = getSavedBounds(name);
    return bounds ? { bounds, space: store.get(`space.${name}`) || null } : null;
  },
  onOpened: (name) => {
    // Opened on purpose: not put away any more.
    if (name !== HOME) {
      fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/archived`, { method: 'DELETE' }).catch(() => {});
      clearInactiveRemote(name);
    }
  },
});

// Deterministic: the same group always gets the same layout. The Swift
// original picked a random layout for 2 and 3 windows on every run, so a
// re-layout of an unchanged group could reshuffle tiles — fine when it ran
// once per Space switch, wrong for a reconciler that re-checks every tick.
// `seed` (a hash of the group key) still varies the layout between Spaces.
// Edges are rounded so every tile is whole pixels and they meet exactly.
function mosaicTiles(count, workArea, seed = 0) {
  const { x: x0, y: y0, width: W, height: H } = workArea;
  if (count <= 0) return [];
  const xs = (n) => Array.from({ length: n + 1 }, (_, i) => x0 + Math.round((W * i) / n));
  const ys = (n) => Array.from({ length: n + 1 }, (_, i) => y0 + Math.round((H * i) / n));
  const cell = (X, Y, c0, c1, r0, r1) => ({ x: X[c0], y: Y[r0], width: X[c1] - X[c0], height: Y[r1] - Y[r0] });
  if (count === 1) return [{ x: x0, y: y0, width: W, height: H }];
  const X2 = xs(2);
  const Y2 = ys(2);
  if (count === 2) {
    return seed % 2 === 0
      ? [cell(X2, ys(1), 0, 1, 0, 1), cell(X2, ys(1), 1, 2, 0, 1)]
      : [cell(xs(1), Y2, 0, 1, 0, 1), cell(xs(1), Y2, 0, 1, 1, 2)];
  }
  if (count === 3) {
    const X1 = xs(1);
    const Y1 = ys(1);
    const X3 = xs(3);
    const layouts = [
      [cell(X1, Y2, 0, 1, 0, 1), cell(X2, Y2, 0, 1, 1, 2), cell(X2, Y2, 1, 2, 1, 2)], // top full, bottom 2
      [cell(X2, Y2, 0, 1, 0, 1), cell(X2, Y2, 1, 2, 0, 1), cell(X1, Y2, 0, 1, 1, 2)], // top 2, bottom full
      [cell(X2, Y1, 0, 1, 0, 1), cell(X2, Y2, 1, 2, 0, 1), cell(X2, Y2, 1, 2, 1, 2)], // left full, right 2
      [cell(X2, Y1, 1, 2, 0, 1), cell(X2, Y2, 0, 1, 0, 1), cell(X2, Y2, 0, 1, 1, 2)], // right full, left 2
      [cell(X3, Y1, 0, 1, 0, 1), cell(X3, Y1, 1, 2, 0, 1), cell(X3, Y1, 2, 3, 0, 1)], // 3 columns
    ];
    return layouts[seed % layouts.length];
  }
  // 4+: 2 columns, as many rows as needed.
  const rows = Math.ceil(count / 2);
  const Y = ys(rows);
  const tiles = [];
  for (let i = 0; i < count; i++) {
    const col = i % 2;
    const row = Math.floor(i / 2);
    tiles.push(cell(X2, Y, col, col + 1, row, row + 1));
  }
  return tiles;
}

function seedFor(key) {
  let h = 0;
  for (const ch of String(key)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}

// ── tile reconciler: grow a widget to its mosaic tile when it is OFF-Space ──
//
// Why a widget grows at all: so Mission Control's thumbnail of each Space
// shows that Space's agents big and legible — that is the only reason.
//
// What decides it: whether the widget sits on a Space that is NOT the one its
// display is showing right now (lib/spaces.js, CGS). The old trigger was the
// renderer's document.visibilitychange — Chromium's occlusion, which is the
// same signal for "on another Space" and "covered by another app's window".
// That caused two long-standing bugs:
//   - a foreign window (Google Meet's floating one) covering a widget made it
//     grow, growing changed what covered what, it shrank, got covered again —
//     an endless grow/shrink fight (the newer window always "won");
//   - each widget reported on its own lazy schedule and the mosaic batched
//     whoever had reported in a 350ms window, so stragglers (or a widget whose
//     report never came) were left out of the grid and stayed small.
// Now main decides for every widget, on a heartbeat, from one snapshot:
//   - covered on the CURRENT Space → stays compact, nothing to fight over;
//   - the whole Space's group is tiled together, every tick, so a late widget
//     joins its grid and a group that changes is re-laid out;
//   - every tile is verified on the next tick (getBounds == target) and
//     re-applied if macOS didn't take it.
// When CGS can't say (non-macOS, private API gone), the renderer's visibility
// report is the fallback signal — with a flap guard so an occlusion fight
// latches compact instead of looping.
//
// Calm by design (no hurry: the grown face is only seen in Mission Control):
// a change of mind must hold TILE_EXPAND_SETTLE_MS / the shrink delay before
// acting, so a Space swipe back and forth or a Mission Control glance never
// makes a widget pump. The grow side is what guards against pumping (a quick
// glance away never grows), so the shrink side can be quick: the user is
// looking at the banner while it waits. Audit: every transition and every
// miss goes to session/widget.log ([tiles]), and the full current picture to
// session/widget-tiles.json.
//
// The heartbeat and the shrink delay are user settings ("All widgets" rows
// of the settings panel): stored once per app instance (electron-store key
// `tiles`), applied live to every window of that instance (restart of the
// heartbeat timer + an immediate reconcile), clamped to TILE_SETTINGS_LIMITS.
// The constants are the defaults; the test suite runs the reconciler with
// them.

const TILE_TICK_MS = 500;               // heartbeat default (one CGS read per window per tick — cheap)
const TILE_EXPAND_SETTLE_MS = 2500;     // off-Space this long before growing (unseen, so no rush)
const TILE_COLLAPSE_SETTLE_MS = 300;    // shrink delay default: back on screen this long before shrinking
const TILE_SETTINGS_LIMITS = { tickMs: [100, 10000], collapseSettleMs: [0, 30000] };
const tileSettings = { tickMs: TILE_TICK_MS, collapseSettleMs: TILE_COLLAPSE_SETTLE_MS };

/** Apply a (possibly partial, possibly garbage) settings patch: unknown keys
 * ignored, non-numbers ignored, numbers clamped and rounded. Returns a copy
 * of the resulting settings. */
function applyTileSettings(patch) {
  for (const key of Object.keys(TILE_SETTINGS_LIMITS)) {
    if (!patch || typeof patch !== 'object' || !(key in patch)) continue;
    const n = Number(patch[key]);
    if (!Number.isFinite(n)) continue;
    const [lo, hi] = TILE_SETTINGS_LIMITS[key];
    tileSettings[key] = Math.round(Math.min(hi, Math.max(lo, n)));
  }
  return { ...tileSettings };
}
const TILE_FLAP_WINDOW_MS = 60 * 1000;  // more than TILE_FLAP_MAX grows in this window...
const TILE_FLAP_MAX = 4;
const TILE_FLAP_LATCH_MS = 2 * 60 * 1000; // ...latches the widget compact this long
const TILE_TOLERANCE_PX = 2;
const TILE_MAX_RETRIES = 3;
const TILES_STATUS_PATH = path.join(path.dirname(SESSION_LOG_PATH), 'widget-tiles.json');

/** @type {WeakMap<BrowserWindow, object>} */
const tileStates = new WeakMap();

function tileStateOf(win) {
  let st = tileStates.get(win);
  if (!st) {
    st = { want: false, since: 0, flips: [], latchedUntil: 0, retries: 0, reportedHidden: false, allowed: true, why: '', space: null, target: null };
    tileStates.set(win, st);
  }
  return st;
}

// Group by (physical display, macOS Space) — NOT display alone: grouping by
// display lumped every expanded widget on the machine into one giant grid
// (seen live: 13 agents in a 2x7 grid) though each Space's thumbnail only
// shows its own. Unknown Space falls back to a shared 'u' bucket per display.
function mosaicKeyFor(win, spaceId = spaces.getSpaceForWindow(win)) {
  const displayId = screen.getDisplayMatching(collapsedBounds.get(win) || win.getBounds()).id;
  return `${displayId}:${spaceId != null ? spaceId.toString() : 'u'}`;
}

/** Should this widget be grown right now, and why (for the audit). */
function desiredTileState(win, st) {
  if (win.follows) return { want: false, why: 'follows the user from Space to Space', space: null, mode: 'follow' };
  if (!st.allowed || getPrefs(win.agentName).expandWhenHidden === false) return { want: false, why: 'expandWhenHidden off', space: null, mode: 'pref' };
  // Growing exists only for Mission Control's Space thumbnails — macOS only.
  // Elsewhere (Windows, Linux) the visibility fallback grew a widget that was
  // merely covered and Windows' occlusion never reported it visible again, so
  // it stayed a full-screen banner instead of coming back to its place
  // (seen on ba-win). Never grow there; a grown one shrinks back.
  if (process.platform !== 'darwin') return { want: false, why: `no Spaces on ${process.platform} — never grows`, space: null, mode: 'platform' };
  const space = spaces.getSpaceForWindow(win);
  const current = space != null ? spaces.getCurrentSpaceForWindow(win) : null;
  if (space != null && current != null) {
    const off = space !== current;
    return { want: off, why: off ? `off-Space (on ${space}, showing ${current})` : 'on the current Space', space, mode: 'space' };
  }
  return { want: st.reportedHidden, why: st.reportedHidden ? 'hidden (no Space info)' : 'visible (no Space info)', space, mode: 'visibility' };
}

function expandToTile(win, st) {
  collapsedBounds.set(win, win.getBounds());
  occlusionExpandedWindows.add(win);
  // Click-through: the grown face must never block typing into whatever is
  // actually on screen.
  win.setIgnoreMouseEvents(true, { forward: true });
  // Let the banner paint while off-Space (throttling would freeze it compact).
  win.webContents.setBackgroundThrottling(false);
  win.webContents.send('window:occlusion-state', true);
  st.retries = 0;
  log.info('tiles', `${win.agentName}: grow — ${st.why}`);
}

function collapseFromTile(win, st) {
  occlusionExpandedWindows.delete(win);
  win.setIgnoreMouseEvents(false);
  win.webContents.setBackgroundThrottling(true);
  const prev = collapsedBounds.get(win);
  if (prev) win.setBounds(prev);
  win.webContents.send('window:occlusion-state', false);
  st.target = null;
  st.retries = 0;
  log.info('tiles', `${win.agentName}: shrink — ${st.why}`);
}

function offTarget(bounds, target) {
  return ['x', 'y', 'width', 'height'].some((k) => Math.abs(bounds[k] - target[k]) > TILE_TOLERANCE_PX);
}

/** Tile every grown widget, group by group, and verify the last tick's tiles landed. */
function layoutGrownWidgets() {
  const groups = new Map();
  for (const win of occlusionExpandedWindows) {
    if (win.isDestroyed()) continue;
    const key = mosaicKeyFor(win, tileStateOf(win).space);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(win);
  }
  for (const [key, group] of groups) {
    group.sort((a, b) => (a.agentName || '').localeCompare(b.agentName || ''));
    const display = screen.getDisplayMatching(collapsedBounds.get(group[0]) || group[0].getBounds());
    const tiles = mosaicTiles(group.length, display.workArea, seedFor(key));
    group.forEach((win, i) => {
      const st = tileStateOf(win);
      const target = tiles[i];
      const bounds = win.getBounds();
      if (!offTarget(bounds, target)) {
        if (st.retries > 0) log.info('tiles', `${win.agentName}: on its tile after ${st.retries} retr${st.retries === 1 ? 'y' : 'ies'}`);
        st.retries = 0;
        st.target = target;
        return;
      }
      const sameTarget = st.target && !offTarget(st.target, target);
      if (sameTarget) {
        // Set last tick and still not there: macOS didn't take it. Retry, loudly.
        st.retries += 1;
        if (st.retries <= TILE_MAX_RETRIES) {
          log.warn('tiles', `${win.agentName}: not on its tile (${JSON.stringify(bounds)} ≠ ${JSON.stringify(target)}) — retry ${st.retries}/${TILE_MAX_RETRIES}`);
        } else if (st.retries === TILE_MAX_RETRIES + 1) {
          log.error('tiles', `${win.agentName}: still off its tile after ${TILE_MAX_RETRIES} retries — will keep re-applying quietly`);
        }
      } else {
        log.info('tiles', `${win.agentName}: tile ${i + 1}/${group.length} on ${key} → ${JSON.stringify(target)}`);
      }
      st.target = target;
      win.setBounds(target);
    });
  }
}

let lastTilesStatus = '';
let lastTilesStatusAt = 0;

function writeTilesStatus(now) {
  const widgets = [];
  for (const [name, win] of surfaces) {
    if (win.isDestroyed()) continue;
    const st = tileStateOf(win);
    const grown = occlusionExpandedWindows.has(win);
    const bounds = win.getBounds();
    widgets.push({
      name,
      page: true,
      space: st.space != null ? st.space.toString() : null,
      grown,
      want: st.want,
      why: st.why,
      onTile: grown ? Boolean(st.target) && !offTarget(bounds, st.target) : null,
      retries: st.retries,
      latched: st.latchedUntil > now,
      bounds,
      tile: grown ? st.target : null,
    });
  }
  const body = JSON.stringify({ widgets }, null, 2);
  if (body === lastTilesStatus && now - lastTilesStatusAt < 60 * 1000) return;
  lastTilesStatus = body;
  lastTilesStatusAt = now;
  try {
    fs.writeFileSync(TILES_STATUS_PATH, JSON.stringify({ updatedAt: new Date(now).toISOString(), widgets }, null, 2));
  } catch {
    // audit is best-effort
  }
}

function reconcileTiles(now = Date.now()) {
  let pending = false;
  for (const win of surfaces.values()) {
    if (win.isDestroyed() || !win.isVisible()) continue;
    const st = tileStateOf(win);
    const d = desiredTileState(win, st);
    st.why = d.why;
    st.space = d.space;
    if (d.want !== st.want) {
      st.want = d.want;
      st.since = now;
    }
    const grown = occlusionExpandedWindows.has(win);
    if (st.want === grown) continue;
    if (now - st.since < (st.want ? TILE_EXPAND_SETTLE_MS : tileSettings.collapseSettleMs)) {
      pending = true;
      continue;
    }
    if (st.want) {
      if (now < st.latchedUntil) continue;
      st.flips = st.flips.filter((t) => now - t < TILE_FLAP_WINDOW_MS);
      if (st.flips.length >= TILE_FLAP_MAX) {
        st.latchedUntil = now + TILE_FLAP_LATCH_MS;
        log.warn('tiles', `${win.agentName}: grew ${st.flips.length}x in ${TILE_FLAP_WINDOW_MS / 1000}s (${d.mode}: ${d.why}) — staying compact for ${TILE_FLAP_LATCH_MS / 1000}s`);
        continue;
      }
      st.flips.push(now);
      expandToTile(win, st);
    } else {
      collapseFromTile(win, st);
    }
  }
  layoutGrownWidgets();
  writeTilesStatus(now);
  if (pending) kickTiles(Math.min(400, tileSettings.tickMs));
}

let tilesKick = null;
/** Run the reconciler soon (a renderer reported a visibility change, a Space likely switched). */
function kickTiles(delay = 250) {
  if (tilesKick) return;
  tilesKick = setTimeout(() => {
    tilesKick = null;
    reconcileTiles();
  }, delay);
}

// ── face buttons: "Open" — a terminal, or the folder, at the agent's path ──
//
// Replaces the retired command palette (a per-agent list of saved
// openTerminal/sendMessage commands, dropped as unused). The button has
// exactly two actions, both anchored on the agent's registered directory
// (the `path` the backend registry holds for it — never a user-typed cwd):
//   terminal — a NEW WINDOW of the default terminal, shell started in the
//              agent's folder
//   folder   — the agent's folder revealed in the file manager (Finder)
// Which one a plain click runs is the first entry of the agent's
// `openOrder` pref (DEFAULT_PREFS); the renderer's press-and-hold menu lets
// the user reorder them. Neither action touches an existing terminal.
//
// Why AppleScript for the terminal action on macOS: `open -a Ghostty <dir>`
// works but Ghostty (its `macos-dock-drop-behavior` default is `new-tab`)
// adds a TAB to the frontmost window — right where the user is typing —
// instead of opening a window of its own, which is what the button is for.
// Ghostty 1.2+ ships a scripting dictionary whose `new window` takes an
// `initial working directory`, so that's what's used; iTerm2 gets its own
// classic `create window` script. This is the SPAWNED `osascript` CLI, not
// in-process Apple Events — see the header comment on why that's safe, and
// test/test_widget_electron.js keeps it confined to openTerminalAtPath.
// The new window lands on the current Space by itself (whoever presses the
// button is on the widget's desktop), so no positioning is attempted —
// Ghostty's dictionary exposes none anyway.

const OPEN_ACTIONS = ['terminal', 'folder', 'claude-voice', 'codex-voice'];
// claude-voice / codex-voice: a voice session at the agent's folder — Claude or
// Codex with no terminal at all, one conversation, answers spoken (docs/adr/0008).
const OPEN_VOICE_RUNTIMES = { 'claude-voice': 'claude', 'codex-voice': 'codex' };

// macOS has no LaunchServices "default terminal" role, so "default" is
// resolved here: the first INSTALLED app in this list wins. Ghostty is the
// terminal the user treats as this machine's default; iTerm2 is what the
// backend still drives for focus/tty-write; Terminal.app always exists.
// LAS_TERMINAL_APP in the environment overrides the whole list.
const TERMINAL_APP_CANDIDATES = ['Ghostty', 'iTerm', 'Terminal'];

function resolveTerminalApp() {
  if (process.env.LAS_TERMINAL_APP) return process.env.LAS_TERMINAL_APP;
  if (process.platform !== 'darwin') return null;
  const roots = ['/Applications', path.join(os.homedir(), 'Applications'), '/System/Applications/Utilities'];
  for (const name of TERMINAL_APP_CANDIDATES) {
    for (const root of roots) {
      if (fs.existsSync(path.join(root, `${name}.app`))) return name;
    }
  }
  return 'Terminal';
}

// Both scripts take the directory as argv[1] — never interpolated into the
// script text, so a path with quotes can't break out of it.
const GHOSTTY_NEW_WINDOW_SCRIPT =
  'on run argv\n' +
  '  set dir to item 1 of argv\n' +
  '  tell application "Ghostty"\n' +
  '    new window with configuration {initial working directory:dir}\n' +
  '    activate\n' +
  '  end tell\n' +
  'end run\n';

const ITERM_NEW_WINDOW_SCRIPT =
  'on run argv\n' +
  '  set dir to item 1 of argv\n' +
  '  tell application "iTerm2"\n' +
  '    create window with default profile\n' +
  '    tell current session of current window to write text "cd " & quoted form of dir\n' +
  '    activate\n' +
  '  end tell\n' +
  'end run\n';

/** Run an AppleScript whose `on run argv` gets `args` — never interpolated
 * into the script text, so a path or title with quotes can't break out of
 * it. The one place the app spawns `osascript`. Resolves to its trimmed
 * stdout, or null when it failed. */
function runOsascript(script, args = []) {
  const lines = script.trim().split('\n').flatMap((line) => ['-e', line]);
  return new Promise((resolve) => {
    execFile('osascript', [...lines, ...args], { timeout: 5000 }, (err, stdout) => resolve(err ? null : String(stdout).trim()));
  });
}

// The 16 console colors (Windows' defaults) — the nearest one to an agent's color paints its PowerShell.
const CONSOLE_COLORS = [['Black', 0x0c0c0c], ['DarkBlue', 0x0037da], ['DarkGreen', 0x13a10e], ['DarkCyan', 0x3a96dd], ['DarkRed', 0xc50f1f],
  ['DarkMagenta', 0x881798], ['DarkYellow', 0xc19c00], ['Gray', 0xcccccc], ['DarkGray', 0x767676], ['Blue', 0x3b78ff], ['Green', 0x16c60c],
  ['Cyan', 0x61d6d6], ['Red', 0xe74856], ['Magenta', 0xb4009e], ['Yellow', 0xf9f1a5], ['White', 0xf2f2f2]];
function consoleColorOf(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  const v = parseInt(m[1], 16), rgb = (n) => [(n >> 16) & 255, (n >> 8) & 255, n & 255], [r, g, b] = rgb(v);
  let best = null, dist = Infinity;
  for (const [name, c] of CONSOLE_COLORS) { const [R, G, B] = rgb(c), d = (r - R) ** 2 + (g - G) ** 2 + (b - B) ** 2; if (d < dist) { dist = d; best = name; } }
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b > 150;
  return { bg: best, fg: light ? 'Black' : 'White' };
}

/** Open a NEW terminal window whose shell starts in `cwd` (on Windows painted in `color`). Returns the name
 * of the terminal app it used. */
function openTerminalAtPath(cwd, color) {
  const dir = cwd || os.homedir();
  if (process.platform === 'darwin') {
    const appName = resolveTerminalApp();
    const script = appName === 'Ghostty' ? GHOSTTY_NEW_WINDOW_SCRIPT : appName === 'iTerm' ? ITERM_NEW_WINDOW_SCRIPT : null;
    if (script) {
      runOsascript(script, [dir]);
    } else {
      // Terminal.app (and any other app named via LAS_TERMINAL_APP) opens a
      // new window at a directory handed to it this way.
      spawn('open', ['-a', appName, dir], { detached: true, stdio: 'ignore' }).unref();
    }
    return appName;
  }
  if (process.platform === 'win32') {
    // PowerShell in its own console window, in the folder, painted in the agent's color as near as a console's 16
    // colors get (a console can't take any RGB background). The folder is a literal, its quotes doubled.
    const ink = consoleColorOf(color);
    const paint = ink ? `$h=$Host.UI.RawUI; $h.BackgroundColor='${ink.bg}'; $h.ForegroundColor='${ink.fg}'; Clear-Host; ` : '';
    spawn('powershell.exe', ['-NoExit', '-NoLogo', '-Command', `${paint}Set-Location -LiteralPath '${dir.replace(/'/g, "''")}'`],
      { detached: true, stdio: 'ignore', windowsHide: false }).unref();
    return 'powershell';
  }
  // Linux best-effort fallback; varies a lot by distro/DE, no single
  // reliable command. x-terminal-emulator is a common Debian/Ubuntu alias.
  spawn('x-terminal-emulator', ['--working-directory', dir], { detached: true, stdio: 'ignore' }).unref();
  return 'x-terminal-emulator';
}

async function resolveAgentPath(name) {
  const agents = await fetchAgents();
  const entry = agents && agents[name];
  return entry && entry.path ? entry.path : null;
}

ipcMain.handle('agent:open', async (_event, name, action) => {
  if (!OPEN_ACTIONS.includes(action)) return { ok: false, error: `unknown open action: ${action}` };
  if (OPEN_VOICE_RUNTIMES[action]) {
    // The backend runs `las <runtime> --headless` in the agent's registered folder.
    const json = await postBackend(`/agents/${encodeURIComponent(name)}/sessions/voice`, `voice session for ${name}`, { runtime: OPEN_VOICE_RUNTIMES[action] });
    if (json) log.info('open', `${action} for ${name}`);
    return json ? { ok: true, action } : { ok: false, error: 'the backend could not open the voice session' };
  }
  const dir = await resolveAgentPath(name);
  if (!dir) return { ok: false, error: `no registered path for agent ${name}` };
  try {
    if (action === 'folder') {
      const failure = await shell.openPath(dir); // '' on success, else an error string
      if (failure) return { ok: false, error: failure };
      log.info('open', `folder ${dir} for ${name}`);
      return { ok: true, action, path: dir };
    }
    const terminalApp = openTerminalAtPath(dir);
    log.info('open', `terminal (${terminalApp}) at ${dir} for ${name}`);
    return { ok: true, action, path: dir, app: terminalApp };
  } catch (err) {
    log.error('open', `${action} failed for ${name}: ${err && err.stack ? err.stack : err}`);
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle('terminal:default-app', () => resolveTerminalApp());

const SEND_TIMEOUT_MS = 8000;

// ── dictation audio kept on disk (cli/audio_store.py) ─────────────────────
// The renderer streams each recording here, raw; it becomes a 24-bit WAV at
// the mic's own rate under ~/.las/audio/<agent>/<date>/ — the audio message
// itself, never transcribed (see "audio messages" below). The policy
// (keep the newest N untouched, compress older ones, warn past a budget) runs
// in the backend after each save: POST /audio/maintain.
const AUDIO_DIR = process.env.LAS_AUDIO_DIR || path.join(os.homedir(), '.las', 'audio');
const audioTakes = new Map();   // id -> { fd, tmp, final, rate, channels, frames, agent }

function wavHeader(rate, channels, dataBytes) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + dataBytes, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * channels * 3, 28); h.writeUInt16LE(channels * 3, 32); h.writeUInt16LE(24, 34);
  h.write('data', 36); h.writeUInt32LE(dataBytes, 40);
  return h;
}

function floatTo24(buffer) {
  const f = new Float32Array(buffer);
  const out = Buffer.alloc(f.length * 3);
  for (let i = 0; i < f.length; i++) {
    const s = Math.max(-1, Math.min(1, f[i]));
    out.writeIntLE(Math.round(s < 0 ? s * 0x800000 : s * 0x7fffff), i * 3, 3);
  }
  return out;
}

ipcMain.handle('audio:begin', (_event, agent, rate, channels) => {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const id = crypto.randomBytes(4).toString('hex');
  const safe = String(agent || 'agent').replace(/[^A-Za-z0-9._ -]+/g, '_').replace(/^[ .]+|[ .]+$/g, '') || 'agent';
  const dir = path.join(AUDIO_DIR, safe, day);
  fs.mkdirSync(dir, { recursive: true });
  const final = path.join(dir, `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${id}.wav`);
  const tmp = `${final}.partial`;
  const fd = fs.openSync(tmp, 'w');
  fs.writeSync(fd, wavHeader(rate, channels, 0));
  audioTakes.set(id, { fd, tmp, final, rate, channels, frames: 0, agent });
  return id;
});

ipcMain.on('audio:chunk', (_event, id, buffer) => {
  const take = audioTakes.get(id);
  if (!take) return;
  try {
    const pcm = floatTo24(buffer);
    fs.writeSync(take.fd, pcm);
    take.frames += pcm.length / 3 / take.channels;
  } catch (err) {
    log.warn('mic', `raw recording write failed: ${err && err.message ? err.message : err}`);
  }
});

ipcMain.handle('audio:end', async (_event, id, keep, lang) => {
  const take = audioTakes.get(id);
  if (!take) return null;
  audioTakes.delete(id);
  const bytes = take.frames * take.channels * 3;
  try {
    if (!keep || !take.frames) {
      fs.closeSync(take.fd);
      fs.unlinkSync(take.tmp);
      return null;
    }
    fs.writeSync(take.fd, wavHeader(take.rate, take.channels, bytes), 0, 44, 0);
    fs.closeSync(take.fd);
    fs.renameSync(take.tmp, take.final);
  } catch (err) {
    log.warn('mic', `raw recording not kept: ${err && err.message ? err.message : err}`);
    return null;
  }
  fetch(`${REGISTRY_URL}/audio/maintain`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agent: take.agent }), signal: AbortSignal.timeout(5000) }).catch(() => {});
  return { path: take.final, duration_ms: Math.round((take.frames / take.rate) * 1000), rate: take.rate, channels: take.channels, format: 'wav-pcm24', ...(lang ? { lang } : {}) };
});

/** A human's words for `toName`, on behalf of `fromName`'s widget — a mic
 * dictation, or a typed reply from a speech bubble. Same path either way:
 * the backend picks the session (`sessions.target`), the agent's own inbox
 * is the fallback when the backend is unreachable. */
async function sendHumanMessage(fromName, toName, text, opts) {
  // First choice: the backend's /agents/send — the one place that knows the
  // recipient's connected sessions and its own `sessions.target` choice
  // (.las-agent.json, docs/adr/0005): last-used session, all of them, or
  // one, plus the for-the-record cc. The same routing `las agent send`
  // gets; this window never decides where a dictation lands.
  // The direct publish below is ONLY for a backend that could not be
  // reached at all. Any HTTP answer — even a 500 — means the backend ran
  // and may already have published; publishing again would deliver the
  // dictation twice. A hung backend is bounded by the timeout and reported
  // as an error, for the same reason.
  let reachedBackend = false;
  try {
    const body = { message: text, to: toName, source: 'human', from_agent: fromName };
    // One session of the recipient (a tile/row of the society drawer), instead of its own `sessions.target`.
    if (opts && typeof opts.session === 'string' && opts.session) body.session = opts.session;
    // The dictation's own recording (cli/audio_store.py), so the agent can go back to the sound.
    if (opts && opts.audio && typeof opts.audio.path === 'string') body.audio = opts.audio;
    const res = await fetch(`${REGISTRY_URL}/agents/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
    reachedBackend = true;
    const json = await res.json().catch(() => ({}));
    if (res.ok && json.injected) {
      log.info('mic', `vortexia:send ok from=${fromName} to=${toName} mode=${json.mode} targets=${(json.targets || []).join(',') || '-'}${json.fallback_from ? ` fallback_from=${json.fallback_from}` : ''}${json.cc ? ' cc' : ''} chars=${text.length}`);
      return { ok: true, mode: json.mode, targets: json.targets || [], fallback_from: json.fallback_from || null, cc: Boolean(json.cc) };
    }
    log.error('mic', `vortexia:send failed: backend answered HTTP ${res.status} ${json.detail || ''}`);
    return { ok: false, error: json.detail || `HTTP ${res.status}` };
  } catch (err) {
    if (reachedBackend || (err && err.name === 'TimeoutError')) {
      log.error('mic', `vortexia:send failed after reaching the backend (${err && err.message ? err.message : err}) — not republishing, it may already be delivered`);
      return { ok: false, error: String(err) };
    }
    log.warn('mic', `vortexia:send via backend unreachable (${err && err.message ? err.message : err}) — publishing to the agent inbox directly`);
  }
  // Backend unreachable: the agent-level inbox is still a mailbox the
  // broker queues for whoever holds it (the default session's bridge), so
  // a dictation is never lost — only the session choice is skipped.
  const client = voiceClient;
  if (!client) {
    log.error('mic', `vortexia:send failed: no vortexia client connected for ${fromName}`);
    return { ok: false, error: 'vortexia client not connected' };
  }
  try {
    // sendConfirmed(), not send(): send() is fire-and-forget, and mqtt.js
    // QUEUES a QoS-1 publish instead of erroring when the socket died
    // without a clean FIN (exactly what happens after a vortexia
    // restart/keepalive-timeout — the client object survives in
    // vortexiaClients with a doomed connection). That silently ate mic
    // dictations and self-test pings while this handler kept logging "ok".
    // sendConfirmed() rejects if the broker never PUBACKs, so a dead
    // connection now surfaces as a real error instead of a lost message.
    await client.sendConfirmed(toName, text, { from: fromName, source: 'human' });
    log.info('mic', `vortexia:send ok (direct) from=${fromName} to=${toName} chars=${text.length}`);
    return { ok: true, mode: 'direct', targets: [], fallback_from: null, cc: false };
  } catch (err) {
    log.error('mic', `vortexia:send failed from=${fromName} to=${toName}: ${err && err.stack ? err.stack : err}`);
    // The connection is confirmed dead — drop it and reconnect immediately
    // rather than waiting on 'close' (which may never fire for a socket
    // that died without a clean FIN) so the next send has a fresh client.
    if (voiceClient === client) {
      voiceClient = null;
      connectVoice();
    }
    return { ok: false, error: String(err) };
  }
}

// ── speech bubbles (bubbles.js) ────────────────────────────────────────────
// What an agent says out loud (a `kind: "speak"` envelope — the short
// spoken summary of its results) also pops up at the screen edge, on the
// side its Space lies, when its widget is NOT on the Space being looked at.
// On the current Space the face itself shows the text, so no bubble. The
// bubble's buttons come back here as actions: go there, answer by voice
// (go there and start a dictation), answer by text (same delivery as a
// dictation).
//
// WHEN: together with the voice, not with the envelope. Synthesis happens
// after the envelope arrives (and on a loaded machine can take a minute or
// more), and the backend's speaker lock serializes agents — so an envelope
// is only REMEMBERED here, and the bubble is shown by the widget's own
// speak ack (queue:ack below): at 'playing' (the clip is starting right
// now), or at 'skipped (muted)' (a muted agent still "says" it, silently).
// Any other end of the turn drops it. An envelope without an id (a
// pre-handshake publisher) can't be acked, so it bubbles at once.
let bubbles = null;
const seenSpeakIds = new Set();
/** @type {Map<string, {name: string, text: string, at: number}>} */
const pendingBubbles = new Map();
const PENDING_BUBBLE_MAX_AGE_MS = 15 * 60 * 1000;

function maybeBubble(name, envelope) {
  if (!bubbles || !envelope || envelope.kind !== 'speak') return;
  const text = typeof envelope.text === 'string' ? envelope.text.trim() : '';
  if (!text) return;
  if (text.toLowerCase() === 'ok') return;           // the mic self-test's audible "OK"
  const prefs = getPrefs(name);
  if (prefs.speechBubbles === false) return;
  const id = envelope.id || `${envelope.ts}:${text}`;
  if (seenSpeakIds.has(id)) return;                   // a reconnect can redeliver
  seenSpeakIds.add(id);
  if (seenSpeakIds.size > 500) seenSpeakIds.delete(seenSpeakIds.values().next().value);
  if (!envelope.id) {
    showBubble(name, text);
    return;
  }
  const now = Date.now();
  for (const [k, p] of pendingBubbles) if (now - p.at > PENDING_BUBBLE_MAX_AGE_MS) pendingBubbles.delete(k);
  pendingBubbles.set(envelope.id, { name, text, at: now });
}

/** The widget acked its speak turn (queue:ack): show, or forget, its bubble. */
function bubbleOnSpeakAck(id, phase, reason, refused) {
  const p = pendingBubbles.get(id);
  if (!p) return;
  const show = !refused && (phase === 'playing' || (phase === 'skipped' && reason === 'muted'));
  if (show || refused || phase === 'done' || phase === 'skipped') pendingBubbles.delete(id);
  if (show) showBubble(p.name, p.text);
}

function showBubble(name, text) {
  const spec = bubbleSpec(name, text);
  if (spec) bubbles.show(spec);
}

/** Where an agent's bubble goes (side of the screen, display) — null when it can't show. */
function bubbleSpec(name, text) {
  if (!bubbles) return null;
  const prefs = getPrefs(name);
  const win = surfaces.get(name);
  // No page open: the bubble is all there is of the agent — right edge of the main screen.
  if (!win || win.isDestroyed()) return { agentName: name, text, color: prefs.color, opacity: prefs.opacity, side: 'right', display: screen.getPrimaryDisplay(), offSpace: true };
  const bounds = collapsedBounds.get(win) || win.getBounds();
  const display = screen.getDisplayMatching(bounds);
  // On the widget's own Space too (José + Javier, 2026-11-27: the face alone
  // was easy to miss, and the bubble is where a reply is muted): the bubble
  // goes on the side of the screen the widget is on. Off-Space it points
  // toward the widget's Space, left or right.
  const nearSide = () => (bounds.x + bounds.width / 2 < display.workArea.x + display.workArea.width / 2 ? 'left' : 'right');
  let side;
  let offSpace;
  const order = spaces.getSpaceOrderForWindow(win);
  if (order) {
    offSpace = order.index !== order.currentIndex;
    side = !offSpace ? nearSide() : order.index < order.currentIndex ? 'left' : 'right';
  } else {
    // No order (API gone, non-macOS): same Space if known, else the right edge.
    const space = spaces.getSpaceForWindow(win);
    const current = space != null ? spaces.getCurrentSpaceForWindow(win) : null;
    const known = space != null && current != null;
    offSpace = known ? space !== current : !win.isVisible() || win.isMinimized();
    side = known && !offSpace ? nearSide() : 'right';
  }
  return { agentName: name, text, color: prefs.color, opacity: prefs.opacity, side, display, offSpace };
}

/** Bring an agent's page to the user: macOS switches to its Space when its
 * window is focused — on purpose, on a click. No page open: it opens here. */
function focusAgent(name) {
  const win = surfaces.get(name);
  if (!win || win.isDestroyed()) {
    openAgent(name);
    return;
  }
  win.show();
  app.focus({ steal: true });
  win.focus();
  log.info('bubble', `${name}: focused (Space switch)`);
}

/** LAS's voice window, told something. */
function toVoice(channel, ...args) {
  if (voiceWin && !voiceWin.isDestroyed()) voiceWin.webContents.send(channel, ...args);
}

function onBubbleAction(kind, name, payload) {
  payload = payload || {};
  if (kind === 'open') {
    focusAgent(name);
  } else if (kind === 'hush') {
    // 🔇 on a speech bubble: this clip stops (the agent is not muted, the next one plays).
    toVoice('voice:stop', name);
  } else if (kind === 'voice' || kind === 'mic-stop' || kind === 'mic-cancel') {
    // The voice window records the answer unseen; the bubble shows the phases (mic:status below).
    toVoice('voice:mic', kind === 'voice' ? 'start' : kind === 'mic-stop' ? 'stop' : 'cancel', name, null);
  } else if (kind === 'reply') {
    const text = typeof payload.text === 'string' ? payload.text.trim() : '';
    if (!text) return;
    sendHumanMessage(name, name, text).then((r) => {
      if (!r || !r.ok) log.error('bubble', `${name}: reply not delivered: ${r && r.error}`);
    });
  }
}

ipcMain.on('bubble:action', (event, kind, payload) => {
  if (bubbles) bubbles.handle(event, kind, payload);
});

// A widget's dictation phases (renderer reportMic) → the bubble that asked.
// A dictation must never run unseen: a widget recording on another Space
// (started by a stray click, say) held every voice for 38 min on uy-mac,
// 2026-12-03, transcribing whatever was said. So when one starts off-Space a
// dictation bubble comes to the Space being looked at — elapsed time, live
// text, stop-and-send, cancel — unless a bubble already shows it.
ipcMain.on('mic:status', (_event, name, state, detail) => {
  if (!bubbles) return;
  if (state === 'listening' && !bubbles.hasDictation(name)) {
    const spec = bubbleSpec(name, `🎤 ${name} is recording a dictation`);
    if (spec && spec.offSpace) {
      log.info('bubble', `${name}: recording off-Space — dictation bubble shown`);
      bubbles.showDictation(spec);
      return;
    }
  }
  bubbles.micStatus(name, state, detail);
});

// ── face buttons: this agent's voice + locale (for mic STT + TTS pickVoice) ─
//
// Both come from the agent's own .las-agent.json (via the backend's config
// view): `locale` is its language, `tts_voice` its Kokoro voice. A file still
// carrying only the old macOS `voice` name (not yet `las agent normalize`d)
// gets its language from LEGACY_VOICE_LOCALES, as cli/voice_catalog.py does.

// Connected sessions of an agent — its children (a Claude, a Codex, a
// shell; docs/adr/0004 phase 2, docs/adr/0005): what the children button
// lists, with the agent's own `target`/`cc_default` choice. The backend
// prunes dead ones.
ipcMain.handle('agent:sessions', async (_event, name) => {
  // On any failure the policy is UNKNOWN (target: null), never a made-up
  // default — the renderer keeps showing the agent's last known choice.
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/sessions`);
    if (!res.ok) return { agent: name, default: null, target: null, cc_default: null, sessions: [] };
    return await res.json();
  } catch {
    return { agent: name, default: null, target: null, cc_default: null, sessions: [] };
  }
});

// The agent's own file, .las-agent.json, through the backend (it knows the
// path; this app never looks for the file itself). The children button
// writes `sessions.target` / `sessions.cc_default` here — the same file
// `las agent target` writes, so CLI and widget can never disagree.
ipcMain.handle('agent:config', async (_event, name) => {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/config`);
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
});

ipcMain.handle('agent:config-sessions', async (_event, name, patch) => {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/config`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: patch || {} }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      log.error('children', `config patch failed for ${name}: HTTP ${res.status} ${json.detail || ''}`);
      return null;
    }
    log.info('children', `${name}: sessions config -> ${JSON.stringify(json.sessions && { target: json.sessions.target, cc_default: json.sessions.cc_default })}`);
    return json;
  } catch (err) {
    log.error('children', `config patch failed for ${name}: ${err && err.message ? err.message : err}`);
    return null;
  }
});

// security_mode (docs/adr/0007 §4): dangerous (default) never asks, safe asks
// in a popup before anything destructive. Same file, same key as `las agent security`.
ipcMain.handle('agent:reply-output', async (_event, name) => {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/reply-output`);
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
});

ipcMain.handle('agent:set-reply-output', async (_event, name, mode) => {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/config`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reply_output: String(mode || 'auto') }),
    });
    if (!res.ok) {
      log.error('reply-output', `${name}: set ${mode} failed: HTTP ${res.status}`);
      return null;
    }
    log.info('reply-output', `${name}: reply_output -> ${mode}`);
    const view = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/reply-output`);
    return view.ok ? await view.json() : null;
  } catch (err) {
    log.error('reply-output', `${name}: ${err && err.message ? err.message : err}`);
    return null;
  }
});

ipcMain.handle('agent:set-main-screen', async (_event, name, shown) => {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/config`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ main_screen: !!shown }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      log.error('main-screen', `${name}: set ${!!shown} failed: HTTP ${res.status} ${json.detail || ''}`);
      return null;
    }
    log.info('main-screen', `${name}: main_screen -> ${!!shown}`);
    return json;
  } catch (err) {
    log.error('main-screen', `${name}: ${err && err.message ? err.message : err}`);
    return null;
  }
});

ipcMain.handle('agent:set-security', async (_event, name, mode) => {
  if (mode !== 'dangerous' && mode !== 'safe') return null;
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/config`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ security_mode: mode }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      log.error('security', `${name}: set ${mode} failed: HTTP ${res.status} ${json.detail || ''}`);
      return null;
    }
    log.info('security', `${name}: security_mode -> ${mode}`);
    return json;
  } catch (err) {
    log.error('security', `${name}: set ${mode} failed: ${err && err.message ? err.message : err}`);
    return null;
  }
});

/** POST (`body` as JSON, if any) to the backend; the parsed JSON, or null (logged under `what`). */
async function postBackend(urlPath, what, body) {
  try {
    const init = body === undefined ? { method: 'POST' } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
    const res = await fetch(`${REGISTRY_URL}${urlPath}`, init);
    const json = await res.json().catch(() => ({}));
    if (res.ok) return json;
    log.error('children', `${what} failed: HTTP ${res.status} ${json.detail || ''}`);
  } catch (err) {
    log.error('children', `${what} failed: ${err && err.message ? err.message : err}`);
  }
  return null;
}

const sessionPath = (name, sid) => `/agents/${encodeURIComponent(name)}/sessions/${encodeURIComponent(sid)}`;

// The children menu's refresh button: ask every intelligent session of the
// agent to title itself (backend request_session_titles). Answers arrive
// later, as `las agent title` calls; the renderer re-reads the list.
// ── las-friends: the agents this one is linked to (`friends` in .las-agent.json) ──
// Read and written through the backend, like `sessions` above — the same
// endpoints `las agent friends` uses.
ipcMain.handle('agent:friends', async (_event, name) => {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/friends`);
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
});

ipcMain.handle('agent:friend-link', async (_event, name, friend, linked) => {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/friends/${encodeURIComponent(friend)}`, { method: linked ? 'PUT' : 'DELETE' });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      log.error('friends', `${linked ? 'link' : 'unlink'} ${friend} for ${name} failed: HTTP ${res.status} ${json.detail || ''}`);
      return null;
    }
    log.info('friends', `${name}: ${linked ? 'linked' : 'unlinked'} ${friend}`);
    return json;
  } catch (err) {
    log.error('friends', `${linked ? 'link' : 'unlink'} ${friend} for ${name} failed: ${err && err.message ? err.message : err}`);
    return null;
  }
});

// ── the map window (docs/adr/0007): an agent's sessions, friends and added elements ──
// The society panel's 2D board in a widget of its own — same glass, same mini widgets — read-only. Opened by `las map` (?action=map); like
// `las widget`, a second open closes and recreates it so it lands on the
// current Space instead of staying wherever it was.
const mapWindows = new Map();

function openMapWindow(name) {
  const existing = mapWindows.get(name);
  if (existing && !existing.isDestroyed()) existing.destroy();
  const prefs = getPrefs(name);
  const win = new BrowserWindow({
    width: 560,
    height: 420,
    minWidth: 260,
    minHeight: 200,
    title: `Map — ${name}`,
    // A widget face, not a document window: the agent's color glass, no chrome.
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: true,
    webPreferences: { preload: WIDGET_SOURCES.preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  win.isMap = true;
  win.agentName = name;
  mapWindows.set(name, win);
  win.loadFile(path.join(WIDGET_SOURCES.rendererDir, 'map.html'), { query: { agent: name, color: prefs.color || '', opacity: String(prefs.opacity) } });
  win.webContents.on('console-message', (_event, _level, message) => console.log(`[map:${name}]`, message));
  win.on('closed', () => { if (mapWindows.get(name) === win) mapWindows.delete(name); });
  log.info('map', `${name}: open`);
}

ipcMain.handle('map:open', (_event, name) => openMapWindow(name));

// ── the global panel (`las map global`): every agent of the Mac, the society's
// archive and the settings shared by every widget — one window, no agent behind it.
// The volume of all of LAS (0..1) — every agent's voice and the mic pings —
// apart from the system volume: press-and-hold 🔊 on a widget or a bubble
// (renderer/volume-slider.js). Kept here, pushed to every widget and bubble.
function getAppVolume() {
  const v = Number(store.get('appVolume'));
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1;
}
ipcMain.handle('app-volume:get', () => getAppVolume());
ipcMain.handle('app-volume:set', (_event, v) => setAppVolume(v));
function setAppVolume(v) {
  const clean = Math.max(0, Math.min(1, Number(v)));
  if (!Number.isFinite(clean)) return getAppVolume();
  store.set('appVolume', clean);
  log.info('volume', `LAS volume → ${Math.round(clean * 100)}%`);
  toVoice('voice:volume', clean);
  if (bubbles) bubbles.broadcast('app-volume', clean);
  return clean;
}

// The speech queue's backlog digest (backend/speech_digest.py), set from the global ⚙.
ipcMain.handle('speech-settings:get', async () => {
  try {
    const res = await fetch(`${REGISTRY_URL}/queue/settings`);
    return res.ok ? res.json() : null;
  } catch {
    return null;
  }
});
ipcMain.handle('speech-settings:set', async (_event, patch) => {
  try {
    const res = await fetch(`${REGISTRY_URL}/queue/settings`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch || {}),
    });
    return res.ok ? res.json() : null;
  } catch {
    return null;
  }
});
ipcMain.handle('mute-all:get', () => fetchMuteAll(REGISTRY_URL));
ipcMain.handle('mute-all:set', async (_event, on) => {
  await setMuteAll(REGISTRY_URL, Boolean(on));
  return fetchMuteAll(REGISTRY_URL);
});

let globalMapWindow = null;

function openGlobalMapWindow() {
  if (globalMapWindow && !globalMapWindow.isDestroyed()) globalMapWindow.destroy();
  const win = new BrowserWindow({
    width: 640,
    height: 480,
    minWidth: 300,
    minHeight: 220,
    title: 'All agents',
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: true,
    webPreferences: { preload: WIDGET_SOURCES.preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  win.isMap = true;
  win.isGlobalMap = true;
  globalMapWindow = win;
  win.loadFile(path.join(WIDGET_SOURCES.rendererDir, 'global.html'));
  win.webContents.on('console-message', (_event, _level, message) => console.log('[global-map]', message));
  win.on('closed', () => { if (globalMapWindow === win) globalMapWindow = null; });
  log.info('map', 'global: open');
}

ipcMain.handle('map:open-global', () => openGlobalMapWindow());

/** The whole society as one tree (GET /society/tree): {env, agents: [nested nodes], archived: [...]}, or null. */
ipcMain.handle('society:tree', async () => {
  try {
    const res = await fetch(`${REGISTRY_URL}/society/tree`);
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
});

/** ✕ → Delete: close the agent's widget and unregister it. Its folder and files are not touched. */
ipcMain.handle('agent:delete', (_event, name) => deleteAgent(name));
/** A deleted agent leaves no trace here: its prefs and its page's place go (`las agent delete` only tells the backend,
 * so this runs at launch too, against the registry). Its color already lives in its own .las-agent.json. */
function forgetAgent(name) {
  const prefs = store.get('agents') || {};
  if (name in prefs) { delete prefs[name]; store.set('agents', prefs); }
  const places = store.get('surfaces') || {};
  if (name in places) { delete places[name]; store.set('surfaces', places); }
}

function forgetDeleted(agents) {
  const names = Object.keys(agents || {});
  if (!names.length) return;   // no registry answer is not "every agent was deleted"
  const keep = new Set([...names, HOME]);
  for (const name of new Set([...Object.keys(store.get('agents') || {}), ...Object.keys(store.get('surfaces') || {})])) {
    if (!keep.has(name) && !name.includes('@')) { forgetAgent(name); log.info('agents', `${name}: deleted from the registry — its prefs and place forgotten`); }
  }
}

async function deleteAgent(name) {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}`, { method: 'DELETE' });
    if (!res.ok && res.status !== 404) {
      log.error('agents', `delete ${name} failed: HTTP ${res.status}`);
      return null;
    }
    surfaceWindows.close(name);
    forgetAgent(name);
    log.info('agents', `${name}: unregistered (its folder stays)`);
    return { ok: true };
  } catch (err) {
    log.error('agents', `delete ${name} failed: ${err && err.message ? err.message : err}`);
    return null;
  }
}

ipcMain.handle('agent:map', async (_event, name) => {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/map`);
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
});

// The archive (backend /agents/{name}/archive): put away, restore, forget.
async function archiveCall(name, method, suffix, body) {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/archive${suffix}`, {
      method,
      ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      log.error('archive', `${method} ${name}/archive${suffix} failed: HTTP ${res.status} ${json.detail || ''}`);
      return null;
    }
    return json;
  } catch (err) {
    log.error('archive', `${name}: ${err && err.message ? err.message : err}`);
    return null;
  }
}
ipcMain.handle('agent:archive', (_event, name) => archiveCall(name, 'GET', ''));
ipcMain.handle('agent:archive-put', (_event, name, id) => { log.info('archive', `${name}: archived ${id}`); return archiveCall(name, 'POST', '', { id }); });
ipcMain.handle('agent:archive-restore', (_event, name, id) => { log.info('archive', `${name}: restored ${id}`); return archiveCall(name, 'POST', '/restore', { id }); });
ipcMain.handle('agent:archive-forget', (_event, name, id) => { log.info('archive', `${name}: forgot ${id}`); return archiveCall(name, 'DELETE', `?id=${encodeURIComponent(id)}`); });

ipcMain.handle('agent:map-remove', async (_event, name, id) => {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/map?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      log.error('map', `remove ${id} from ${name} failed: HTTP ${res.status} ${json.detail || ''}`);
      return null;
    }
    log.info('map', `${name}: removed ${id}`);
    return json;
  } catch (err) {
    log.error('map', `remove ${id} from ${name} failed: ${err && err.message ? err.message : err}`);
    return null;
  }
});

// A map tile's 🎤: LAS's voice window records the answer for that item (a
// friend, or one session); ⌨: the agent's page, where its sheet to write is.
ipcMain.handle('map:item-action', (_event, name, item, action) => {
  if (action === 'keyboard') { openAgent(name); return true; }
  if (action !== 'mic' || !item) return false;
  const destination = item.kind === 'session' ? { to: name, session: item.sid } : item.name ? { to: item.name } : null;
  toVoice('voice:mic', 'start', name, destination);
  return true;
});

ipcMain.handle('map:open-url', async (_event, url) => {
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) return false;
  await shell.openExternal(url);
  return true;
});

/** Names of every registered agent (the "link a friend" picker). */
ipcMain.handle('agent:names', async () => Object.keys(await fetchAgents()).sort((a, b) => a.localeCompare(b)));

/** Close `name`'s widget the way its own door button does — from another widget (a friend's tile). */
ipcMain.handle('agent:close-widget', async (_event, name) => deactivateAgent(name));

ipcMain.handle('agent:request-session-titles', async (_event, name) => {
  const json = await postBackend(`/agents/${encodeURIComponent(name)}/sessions/titles/request`, `title request for ${name}`);
  if (json) log.info('children', `${name}: asked ${json.asked.length} session(s) for a title, skipped ${json.skipped.length}`);
  return json;
});

// The children menu's 🎙 buttons: a voice session — Claude or Codex with no
// terminal, one conversation, answers spoken (docs/adr/0008). The backend runs
// `las <runtime> --headless` in the agent's folder.
ipcMain.handle('agent:session-voice', async (_event, name, runtime) => {
  const json = await postBackend(`/agents/${encodeURIComponent(name)}/sessions/voice`, `voice session for ${name}`, { runtime });
  if (json) log.info('children', `${name}: ${runtime} voice session opened`);
  return json;
});

// The children menu's find button: the backend gives the session's terminal
// a unique title and rings its bell (session_beacon); Ghostty, which exposes
// its terminals' titles, is then asked to focus the one carrying it — that
// brings its window forward, switching Space if needed. Any other terminal
// keeps the beacon title and the bell as the cue. Ghostty applies a new
// title asynchronously, hence the short retry.
const GHOSTTY_FOCUS_TITLE_SCRIPT = `
on run argv
  set beacon to item 1 of argv
  tell application "Ghostty"
    repeat with t in terminals
      if name of t contains beacon then
        focus t
        activate
        return "focused"
      end if
    end repeat
  end tell
  return "not found"
end run`;

ipcMain.handle('agent:session-find', async (_event, name, sid) => {
  const json = await postBackend(`${sessionPath(name, sid)}/beacon`, `find ${name}/${sid}`);
  if (!json) return { ok: false, focused: false };
  let focused = false;
  if (process.platform === 'darwin' && resolveTerminalApp() === 'Ghostty') {
    for (let attempt = 0; attempt < 4 && !focused; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      focused = (await runOsascript(GHOSTTY_FOCUS_TITLE_SCRIPT, [json.beacon])) === 'focused';
    }
  }
  log.info('children', `${name}/${sid}: beacon on ${json.tty}, focused=${focused}`);
  return { ok: true, focused };
});

// The children menu's close button: the backend hangs up the session's tty
// (the terminal closes as if its window had been closed) and drops it.
ipcMain.handle('agent:session-close', async (_event, name, sid) => {
  const json = await postBackend(`${sessionPath(name, sid)}/close`, `close ${name}/${sid}`);
  if (json) log.info('children', `${name}/${sid}: closed ${json.detached ? 'detached process' : json.tty}`);
  return json;
});

// A detached session's 📄: its log lives under ~/.las/logs/sessions (ADR 0006);
// only a file there is opened, so the renderer cannot open arbitrary paths.
const SESSION_LOG_DIR = path.join(os.homedir(), '.las', 'logs', 'sessions');
ipcMain.handle('agent:session-log', async (_event, logPath) => {
  const resolved = path.resolve(String(logPath || ''));
  if (path.dirname(resolved) !== SESSION_LOG_DIR) return { ok: false, error: 'not a session log' };
  const failure = await shell.openPath(resolved);
  return failure ? { ok: false, error: failure } : { ok: true };
});

// -- mic gate: nothing speaks while any widget records ----------------------
//
// A voice over the user's dictation contaminates the audio and the agent
// mishears it — and a long dictation may be impossible to repeat. While ANY
// window records: every window is told (`mic:held`) and pauses the clip it
// is playing, holding the next until release; and the backend's speech
// queue is held (POST /queue/hold, renewed every MIC_HOLD_RENEW_MS — the
// backend lets an unrenewed hold lapse, so a crash here can't silence the
// society). Nothing is dropped: everything waits for the mic to stop.

const MIC_HOLD_RENEW_MS = 10000;
const recordingWindows = new Set();
let micHoldRenewTimer = null;
let remoteMicHeld = false; // a neighbor machine records (speak-hold from the backend)

function micGateHeld() {
  return recordingWindows.size > 0 || remoteMicHeld;
}

function setMicRecording(name, recording) {
  const wasHeld = recordingWindows.size > 0;
  if (recording) recordingWindows.add(name);
  else recordingWindows.delete(name);
  const held = recordingWindows.size > 0;
  if (held === wasHeld) return;
  log.info('mic', `${held ? 'held' : 'released'} — LAS voices ${held ? 'wait' : 'resume'} (${name})`);
  toVoice('voice:held', micGateHeld());
  clearInterval(micHoldRenewTimer);
  micHoldRenewTimer = held ? setInterval(() => postBackend('/queue/hold', 'mic hold renewal', { holding: true }), MIC_HOLD_RENEW_MS) : null;
  postBackend('/queue/hold', `mic ${held ? 'hold' : 'release'}`, { holding: held });
}

// A gate belongs to the page that took it. When that page goes away — the
// window closed, reloaded, reopened by `las widget`, or its renderer crashed —
// its gates go with it: the page's own "release" will never come, and a gate
// left behind renews the backend hold forever (uy-mac, 2026-12-03: the queue
// sat held 37 min with 31 clips waiting).
const micGateOwners = new Map(); // gate → webContents id
const watchedGateOwners = new Set();

function releaseGatesOf(wcId, why) {
  for (const [gate, owner] of [...micGateOwners]) {
    if (owner !== wcId) continue;
    micGateOwners.delete(gate);
    if (recordingWindows.has(gate)) {
      log.warn('mic', `${gate}: its page ${why} while holding the mic — released`);
      setMicRecording(gate, false);
    }
  }
}

function watchGateOwner(wc) {
  if (watchedGateOwners.has(wc.id)) return;
  watchedGateOwners.add(wc.id);
  const id = wc.id;
  wc.on('did-start-navigation', (details, _url, isInPlace, isMainFrame) => {
    const main = details && details.isMainFrame !== undefined ? details.isMainFrame : isMainFrame;
    const inPlace = details && details.isSameDocument !== undefined ? details.isSameDocument : isInPlace;
    if (main && !inPlace) releaseGatesOf(id, 'reloaded');
  });
  wc.on('render-process-gone', () => releaseGatesOf(id, 'crashed'));
  wc.once('destroyed', () => { watchedGateOwners.delete(id); releaseGatesOf(id, 'closed'); });
}

ipcMain.handle('mic:recording', (event, name, recording) => {
  if (recording && event && event.sender) {
    micGateOwners.set(name, event.sender.id);
    watchGateOwner(event.sender);
  } else {
    micGateOwners.delete(name);
  }
  setMicRecording(name, !!recording);
  return recordingWindows.size > 0;
});

const LEGACY_VOICE_LOCALES = Object.freeze({
  Samantha: 'en-US', Daniel: 'en-GB', Moira: 'en-IE', Karen: 'en-AU', Tessa: 'en-ZA', Rishi: 'en-IN',
  Paulina: 'es-MX', 'Mónica': 'es-ES', Jorge: 'es-ES', 'Flo (English (US))': 'en-US',
  'Sandy (English (US))': 'en-US', 'Shelley (English (US))': 'en-US', 'Reed (English (US))': 'en-US',
  'Eddy (English (US))': 'en-US',
});

// The agent's voice settings from its .las-agent.json, read through the
// backend's config view (the one process that knows every agent's path):
// `locale` (else what a legacy `voice` name implied, else en-US) and the
// pinned Kokoro `tts_voice` (lib/kokoroVoices.js) — the renderer's speak()
// uses it instead of hashing the agent name into the locale's pool.
// `tts_speed`: the agent's speaking rate (Kokoro's `speed`, 1 = normal,
// lower is slower). Kokoro accepts 0.5–2; anything else reads as 1.
function ttsSpeedOf(config) {
  const s = Number(config && config.tts_speed);
  return Number.isFinite(s) && s >= 0.5 && s <= 2 ? s : 1;
}

async function fetchVoiceConfig(name) {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/config`);
    if (!res.ok) return { locale: 'en-US', ttsVoice: null, ttsSpeed: 1 };
    const view = await res.json();
    const config = (view && view.config) || {};
    const pinned = typeof config.tts_voice === 'string' && config.tts_voice.trim() ? config.tts_voice.trim() : null;
    const locale = (typeof config.locale === 'string' && config.locale) || LEGACY_VOICE_LOCALES[config.voice] || 'en-US';
    return { locale, ttsVoice: pinned, ttsSpeed: ttsSpeedOf(config) };
  } catch {
    return { locale: 'en-US', ttsVoice: null, ttsSpeed: 1 };
  }
}

ipcMain.handle('agent:info', async (_event, name) => fetchVoiceConfig(name));

// `las agent deactivate` / a map's door: the agent is put away, its page closes.
ipcMain.handle('agent:deactivate', async (_event, name) => deactivateAgent(name));

// ⤓ on a map or the global panel: the whole agent goes to the archive (backend
// tree.archived — also inactive, so the launch skips it) and its page closes.
// Nothing of the agent is touched; ↩ brings it back with its page.
ipcMain.handle('agent:archive-agent', async (_event, name) => {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/archived`, { method: 'POST' });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      log.error('archive', `archive agent ${name} failed: HTTP ${res.status} ${json.detail || ''}`);
      return null;
    }
    log.info('archive', `${name}: archived the whole agent`);
    surfaceWindows.close(name);
    return json;
  } catch (err) {
    log.error('archive', `archive agent ${name} failed: ${err && err.message ? err.message : err}`);
    return null;
  }
});

/** Every archived agent: [{name, archivedAt}]. */
ipcMain.handle('agent:archived-agents', async () => {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/archived`);
    return res.ok ? ((await res.json()).archived || []) : [];
  } catch {
    return [];
  }
});

/** ↩ on an archived agent: off the archive, and its widget opens again. */
ipcMain.handle('agent:unarchive-agent', async (_event, name) => {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/archived`, { method: 'DELETE' });
    if (!res.ok && res.status !== 404) return null;
    log.info('archive', `${name}: back from the archive`);
    openAgent(name);
    return { ok: true };
  } catch (err) {
    log.error('archive', `unarchive ${name} failed: ${err && err.message ? err.message : err}`);
    return null;
  }
});

/** Mark `name` inactive on the backend and close its page. */
async function deactivateAgent(name) {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/inactive`, { method: 'POST' });
    const json = await res.json();
    surfaceWindows.close(name);
    return json;
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

// "Wake up via vortexia" settings checkbox — backed by the same
// inactive/wake-enabled flags `las agent focus` reads, not electron-store,
// so the CLI-driven wake fallback sees the same state the widget shows.
ipcMain.handle('agent:set-wake-enabled', async (_event, name, enabled) => {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/wake-enabled`, {
      method: enabled ? 'POST' : 'DELETE',
    });
    return await res.json();
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle('agent:get-wake-enabled', async (_event, name) => {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/wake-enabled`);
    return await res.json();
  } catch (err) {
    return { wake_enabled: false, error: String(err) };
  }
});

// ── audio messages: LAS passes the sound through, never transcribes it ──────
//
// A mic recording is kept as the human made it (the "dictation audio kept on
// disk" section above) and delivered as an AUDIO MESSAGE: the backend's
// POST /agents/{to}/audio writes its sidecar JSON and sends the agent a
// message pointing at both — no transcript. The agent (Claude, Codex…)
// decodes the sound itself (docs/adr/0009). This app used to run a local
// Whisper (@xenova/transformers) here; it is gone, and so is its model cache.

// Lets the sandboxed renderer (no fs access) write into session/widget.log
// through the same logger the main process uses — the mic's click handling
// and recording run in the renderer, upstream of anything main.js sees.
ipcMain.on('log:write', (_event, level, component, message) => {
  writeLog(String(level || 'INFO'), String(component || 'widget'), String(message || ''));
});

/** Deliver a kept recording to `toName` as an audio message (backend routes it like a dictation). */
async function sendAudioMessage(fromName, toName, audio, opts = {}) {
  const body = { ...audio, origin: opts.origin || 'widget', recorded_by: fromName };
  delete body.meta;
  if (opts.session) body.session = opts.session;
  if (opts.via) body.via = opts.via;
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(toName)}/audio`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
    const json = await res.json().catch(() => ({}));
    if (res.ok && json.injected) {
      log.info('mic', `audio message ${fromName} → ${toName}${opts.session ? `/${opts.session}` : ''}: ${audio.path} targets=${(json.targets || []).join(',') || '-'}`);
      return { ok: true, mode: json.mode, targets: json.targets || [], fallback_from: json.fallback_from || null };
    }
    log.error('mic', `audio message to ${toName} failed: HTTP ${res.status} ${json.detail || ''} — the recording stays at ${audio.path}`);
    return { ok: false, error: json.detail || `HTTP ${res.status}` };
  } catch (err) {
    log.error('mic', `audio message to ${toName} failed: ${err && err.message ? err.message : err} — the recording stays at ${audio.path}`);
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

// A voice answer the voice window recorded (a bubble's or a map tile's 🎤), on behalf of `from`.
ipcMain.handle('voice:send-audio', async (_event, from, toName, audio, session) => {
  if (typeof from !== 'string' || !from || !audio || typeof audio.path !== 'string') return { ok: false, error: 'no recording to send' };
  return sendAudioMessage(from, toName || from, audio, { session: typeof session === 'string' ? session : null });
});

/** The old local-Whisper model cache (~140 MB) has no use any more: removed once, quietly. */
function removeWhisperCache() {
  const dir = path.join(app.getPath('appData'), 'widget-electron-whisper-cache');
  fs.rm(dir, { recursive: true, force: true }, (err) => {
    if (err) log.warn('mic', `could not remove the old Whisper cache ${dir}: ${err.message}`);
  });
}

// ── local text-to-speech (Kokoro-82M, via the backend's /tts/synthesize) ────
//
// The widget's speak() used to call the renderer's window.speechSynthesis —
// Chromium's built-in TTS, which on macOS exposes only a thin compact voice,
// noticeably worse than both `say`'s default voices and the enhanced voices
// available in System Settings (confirmed by the user). Kokoro-82M (Apache
// 2.0) sounds clearly better and is free.
//
// Inference does NOT run in this process. It was first tried in-process
// (kokoro-js, Node's onnxruntime-node) but that breaks once packaged:
// electron-builder's own native-module rebuild step re-flattens
// node_modules, collapsing the onnxruntime-common version Kokoro needs back
// down to the older one Whisper (@xenova/transformers) pins — crashing
// Kokoro's tokenizer at runtime with a version this exact repo could
// reproduce, but never fix by pinning versions alone. The backend (a single
// Python/uvicorn process, its own onnxruntime, no packaging step at all) now
// owns synthesis via kokoro-onnx and exposes it over HTTP; this process just
// fetches the WAV and forwards it to the renderer. Bonus: kokoro-onnx's
// espeak-ng phonemizer is a real native binary (espeakng-loader), not the
// WASM build kokoro-js used — which is what made Spanish voices crash there
// but work fine here (see lib/kokoroVoices.js for the full voice pool).
async function synthesizeSpeech(text, voiceId, lang, speed = 1) {
  const res = await fetch(`${REGISTRY_URL}/tts/synthesize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, voice: voiceId, lang, speed }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`backend /tts/synthesize returned ${res.status}: ${detail}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

// ── Speech for a paired phone (backend/speech_store.py) ──────────────────
// Every speak this widget synthesizes also goes to the backend as AAC m4a
// (afconvert, macOS: ~10x smaller than the WAV), so the phone app can play
// the agent's own Kokoro voice. Fire-and-forget: never delays playback here.
function wavDurationMs(wav) {
  try {
    const rate = wav.readUInt32LE(24);
    const channels = wav.readUInt16LE(22);
    const bits = wav.readUInt16LE(34);
    const bytes = wav.length - 44;
    return rate && channels && bits ? Math.round((bytes / (rate * channels * (bits / 8))) * 1000) : null;
  } catch {
    return null;
  }
}

async function shareSpeechWithDevices(wav, text, speech) {
  if (process.platform !== 'darwin' || !speech || !speech.id || !speech.agent) return;
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'las-speech-'));
  try {
    const src = path.join(dir, 'in.wav');
    const dst = path.join(dir, 'out.m4a');
    await fs.promises.writeFile(src, wav);
    await new Promise((resolve, reject) => execFile('/usr/bin/afconvert', ['-f', 'm4af', '-d', 'aac', '-b', '48000', src, dst], { timeout: 20000 }, (err) => (err ? reject(err) : resolve())));
    const body = await fs.promises.readFile(dst);
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(speech.agent)}/speech/${encodeURIComponent(speech.id)}`, {
      method: 'PUT',
      headers: {
        'content-type': 'audio/mp4',
        'x-speech-ts': String(Number(speech.ts) || Date.now()),
        'x-speech-text': encodeURIComponent(String(text).slice(0, 2000)),
        'x-speech-route': String(speech.route || 'mac'),
        ...(wavDurationMs(wav) ? { 'x-speech-duration-ms': String(wavDurationMs(wav)) } : {}),
      },
      body,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) log.warn('tts', `speech for devices: backend answered ${res.status}`);
  } catch (err) {
    log.warn('tts', `speech for devices failed: ${err && err.message ? err.message : err}`);
  } finally {
    fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

ipcMain.handle('tts:synthesize', async (event, text, voiceId, lang, speech, speed) => {
  try {
    const startedAt = Date.now();
    const wav = await synthesizeSpeech(String(text || ''), String(voiceId || 'af_heart'), String(lang || 'en-us'), ttsSpeedOf({ tts_speed: speed }));
    log.info('tts', `synthesized ${text.length} chars (voice=${voiceId}) in ${Date.now() - startedAt}ms`);
    shareSpeechWithDevices(wav, String(text || ''), speech);
    return { ok: true, wav: wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength) };
  } catch (err) {
    log.error('tts', `tts:synthesize IPC failed: ${err && err.stack ? err.stack : err}`);
    return { ok: false, error: String(err) };
  }
});

// ── speak-queue handshake (backend/main.py's _drain_one) ───────────────────
//
// The backend's TTS drainer publishes one speak envelope at a time and then
// BLOCKS until the widget that plays it reports it over: that is what keeps
// two agents from talking at once, since playback happens in each agent's
// own widget process where nobody else can hear a clip end. The renderer
// reports 'started' on receipt, then 'done' after playback (or 'skipped'
// with a reason when it never played: muted, no voice, synthesis/playback
// failure). Plain HTTP like every other backend call here. An unreachable
// backend is not fatal — the drainer's own timeouts then pace the queue.
ipcMain.handle('queue:ack', async (_event, id, phase, reason, durationMs) => {
  const tag = `speak ${String(id).slice(0, 8)}`;
  try {
    const res = await fetch(`${REGISTRY_URL}/queue/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, phase, reason: reason || null, duration_ms: Number.isFinite(durationMs) ? durationMs : null }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      log.warn('tts', `${tag} ack ${phase} failed: HTTP ${res.status}`);
    } else if (json.known === false && phase === 'playing') {
      log.warn('tts', `${tag} refused: its turn already ended — dropped instead of overlapping the current voice`);
    } else if (json.known === false) {
      log.warn('tts', `${tag} ack ${phase}: backend no longer tracks it (drainer timed out first?)`);
    } else {
      log.info('tts', `${tag} ${phase}${reason ? ` (${reason})` : ''}`);
    }
    bubbleOnSpeakAck(id, phase, reason, res.ok && json.known === false && phase === 'playing');
    return { ok: res.ok, ...json };
  } catch (err) {
    log.warn('tts', `${tag} ack ${phase} failed: ${err && err.message ? err.message : err}`);
    bubbleOnSpeakAck(id, phase, reason, false); // the widget plays anyway when the lock is unreachable
    return { ok: false, error: String(err) };
  }
});

// ── vortexia (MQTT) integration ─────────────────────────────────────────────
//
// Done in the MAIN process (Node context), not the renderer: main.js is a
// plain Node/CommonJS process so it can `import()` vortexia's ESM client
// directly (via the `file:../vortexia` dependency) and reuse its exact
// broker-discovery logic (vortexia.port.json -> :8700/ports registry ->
// 1883 fallback) instead of reimplementing it for a browser/WS transport.
// Renderer stays sandboxed/contextIsolated with no direct network access;
// main forwards messages over IPC.
//
// Speak-request convention (documented here since PROTOCOL.md does not yet
// define one): a normal vortexia envelope on `las/agent/<name>/inbox` with
// an added `"kind": "speak"` field:
//   { "kind": "speak", "from": "...", "to": "<name>", "source": "system",
//     "text": "...", "voice": "<optional voice name>", "ts": 172... }
// Anything without kind === "speak" is treated as a plain chat/log message.

let voiceConnecting = false;
async function connectVoice() {
  // Called from startup, a failed send, resume and a timer: two calls racing past the import would each make a
  // client, and every clip would reach the voice window twice.
  if (voiceClient || voiceConnecting) return;
  voiceConnecting = true;
  let VortexiaClient;
  try {
    ({ VortexiaClient } = await import('vortexia/src/client.js'));
  } catch (err) {
    log.error('voice', `vortexia client unavailable: ${err}`);
    voiceConnecting = false;
    return;
  }
  const client = new VortexiaClient();
  voiceClient = client;
  voiceConnecting = false;
  client.on('message', (envelope, topic) => {
    if (!envelope || topic !== 'las/speak') return;
    // `las mute` / mute all: the clip playing stops now.
    if (envelope.kind === 'speak-stop') { toVoice('voice:stop', null); return; }
    // A neighbor machine's mic, or another app on this one, opened/closed (backend/neighbors.py): pause or go on.
    if (envelope.kind === 'speak-hold') {
      remoteMicHeld = Boolean(envelope.held);
      toVoice('voice:held', micGateHeld());
      return;
    }
    if (envelope.kind !== 'speak') return;
    toVoice('voice:speak', envelope);
    maybeBubble(envelope.to, envelope);
  });
  // The MQTT client never retries on its own: on 'close' (vortexia restarted,
  // maybe on another port) connect again, re-resolving the port.
  const retry = () => setTimeout(connectVoice, 3000);
  client.on('close', () => {
    if (voiceClient !== client) return;
    voiceClient = null;
    retry();
  });
  try {
    // A viewer of las/speak (clean session, no presence): it never consumes anyone's mailbox.
    await client.register('las-voice', { presence: false });
    log.info('voice', 'listening to las/speak');
  } catch (err) {
    if (voiceClient === client) voiceClient = null;
    retry();
  }
}

/** LAS's voice window: hidden, never shown, one for every agent of this machine. */
function createVoiceWindow() {
  if (voiceWin && !voiceWin.isDestroyed()) return voiceWin;
  const win = new BrowserWindow({
    show: false,
    width: 200,
    height: 120,
    skipTaskbar: true,
    webPreferences: {
      preload: WIDGET_SOURCES.voicePreloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,               // voice-preload requires ./lib (pure JS, no Node in the page)
      backgroundThrottling: false,  // never shown: without this its timers and audio would be slowed down
    },
  });
  voiceWin = win;
  win.loadFile(path.join(WIDGET_SOURCES.rendererDir, 'voice.html'));
  win.webContents.on('console-message', (_event, _level, message) => console.log('[voice]', message));
  // A crash must not leave every agent silent (nor the mic held): back in a moment.
  win.webContents.on('render-process-gone', (_e, d) => {
    // `las stop` / an update end the app by killing its processes, renderers first: that is not a crash.
    if (appQuitting) return;
    (d && d.reason === 'killed' ? log.warn : log.error)('voice', `voice window gone (${d && d.reason}) — reopening`);
    setTimeout(() => { if (voiceWin === win) { voiceWin = null; createVoiceWindow(); } }, 1000);
  });
  win.on('closed', () => { if (voiceWin === win) voiceWin = null; });
  return win;
}

async function fetchAgents() {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents`);
    if (!res.ok) return {};
    return await res.json();
  } catch {
    return {};
  }
}

// Same as fetchAgents, but null when the registry can't be reached at all —
// callers that must not mistake "backend not up yet" for "no agents".
async function fetchAgentsOrNull() {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents`);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// At login, macOS relaunches this app (Reopen Windows / login item) in the
// same second launchd starts the backend, so the registry is usually still
// booting when the bulk "open everything" path runs. A single fetch then
// returned {} and the app sat in the tray with no windows for the rest of
// the day — `las start` saw the process and reported "already running"
// (2026-09-23, after a reboot). Poll until the registry answers instead.
async function fetchAgentsWhenRegistryUp({ delayMs = 3000 } = {}) {
  for (let attempt = 1; ; attempt++) {
    const agents = await fetchAgentsOrNull();
    if (agents) {
      if (attempt > 1) log.info('startup', `registry ${REGISTRY_URL} reachable after ${attempt} attempts`);
      return agents;
    }
    if (attempt === 1 || attempt % 10 === 0) {
      log.warn('startup', `registry ${REGISTRY_URL} unreachable (attempt ${attempt}) — retrying every ${delayMs / 1000}s, no widgets until it answers`);
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

// ── initial agent(s) to open ─────────────────────────────────────────────────
// (resolveInitialAgentNames is defined above the single-instance-lock block,
// since userData scoping needs the agent name before that lock is requested.)

// ── device audio: dictations recorded on a paired phone ─────────────────────
//
// vortexia's gateway decrypts each clip into its device inbox and notifies
// the SYSTEM mailbox `las-device-audio` (vortexia docs/adr/0001): a mailbox
// nobody but this process holds — not an agent, no LLM reads it — so the
// broker queues clips even while this app is down. Each clip is kept in
// ~/.las/audio as it came and delivered to its target {agent, session?} as
// an audio message — never transcribed here (docs/adr/0009). The inbox file
// is the source of truth (lib/deviceAudio.js): it is deleted only after
// delivery, and the inbox is scanned at startup.

const deviceAudio = require('./lib/deviceAudio');

// Where clips may live: the broker announces its own at startup (retained
// `vortexia/paths` → deviceInboxDir; VORTEXIA_DATA_DIR moves it), so that is
// read, never assumed. The default only covers a broker too old to say.
const VORTEXIA_PATHS_TOPIC = 'vortexia/paths';
const DEVICE_INBOX_ROOTS = (process.env.VORTEXIA_DEVICE_INBOX || path.join(os.homedir(), 'Development', 'vortexia', 'data', 'device-inbox'))
  .split(path.delimiter).filter(Boolean);

// The notice is only a hint — the file is the source of truth — so the inbox
// is also WATCHED (FSEvents on macOS, no polling): the gateway's write of the
// sidecar (a rename) triggers the scan the instant it lands. A notice that
// never arrives — the gateway's MQTT client dropped by a keep-alive timeout,
// queueing its publishes in memory, found live 2026-11-15 — no longer
// strands the clip. Dedup by sha256 makes notice + watch harmless.
const deviceInboxSkipped = new Set();   // sidecars already warned about
const deviceInboxWatchers = new Map();  // root → fs.FSWatcher

function watchDeviceInbox(root) {
  if (deviceInboxWatchers.has(root)) return;
  let timer = null;
  const rescan = () => {
    clearTimeout(timer);
    timer = setTimeout(() => scanDeviceInbox(root, { quiet: true }), 250);
  };
  try {
    const watcher = fs.watch(root, { recursive: true, persistent: false }, (_type, file) => {
      if (!file || String(file).endsWith('.json')) rescan();
    });
    watcher.on('error', (err) => {
      log.warn('device-audio', `watch ${root} failed (${err.message}) — re-watching`);
      deviceInboxWatchers.delete(root);
      watcher.close();
      setTimeout(() => { watchDeviceInbox(root); scanDeviceInbox(root, { quiet: true }); }, 5000);
    });
    deviceInboxWatchers.set(root, watcher);
  } catch (err) {
    // The broker has not created it yet: try again later (rare, cheap).
    setTimeout(() => watchDeviceInbox(root), 30000).unref?.();
    if (err.code !== 'ENOENT') log.warn('device-audio', `cannot watch ${root}: ${err.message}`);
  }
}

function scanDeviceInbox(root, { quiet = false } = {}) {
  const left = deviceAudio.scanInbox(root, (file, why) => {
    if (deviceInboxSkipped.has(file)) return;
    deviceInboxSkipped.add(file);
    log.warn('device-audio', `skipping ${file}: ${why}`);
  });
  const fresh = left.filter((clip) => deviceAudioQueue.enqueue(clip, { quiet: true }));
  if (fresh.length) log.info('device-audio', `${fresh.length} clip(s) found in ${root}${quiet ? ' with no notice' : ''} — processing`);
}
let deviceAudioClient = null;
let deviceAudioQueue = null;

const LOCAL_PAGE_ENV = 'local-page';   // cli/audio_store.py PAGE_ENV

/** A phone's clips are the human's recordings too: copy them into ~/.las/audio
 * (as they came, no re-encoding) before the inbox deletes them. */
function keepDeviceClips(agent, clips) {
  try {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const safe = String(agent || 'agent').replace(/[^A-Za-z0-9._ -]+/g, '_').replace(/^[ .]+|[ .]+$/g, '') || 'agent';
    const dir = path.join(AUDIO_DIR, safe, `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`);
    fs.mkdirSync(dir, { recursive: true });
    const base = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${clips[0].sha256.slice(0, 8)}`;
    const kept = clips.map((c, i) => {
      const dst = path.join(dir, `${base}${clips.length > 1 ? `-${i + 1}` : ''}${path.extname(c.path) || '.m4a'}`);
      fs.copyFileSync(c.path, dst);
      return dst;
    });
    const ms = clips.reduce((s, c) => s + (c.durationMs || 0), 0);
    return { path: kept[0], ...(kept.length > 1 ? { parts: kept } : {}), format: path.extname(kept[0]).slice(1), ...(ms ? { duration_ms: ms } : {}) };
  } catch (err) {
    log.warn('device-audio', `phone recording not kept: ${err && err.message ? err.message : err}`);
    return null;
  }
}

const keptDeviceTakes = new Map();   // sha256s of a take → its copy in ~/.las/audio

function deviceAudioDeps() {
  return {
    roots: () => DEVICE_INBOX_ROOTS,
    agentExists: async (name) => {
      const res = await fetch(`${REGISTRY_URL}/agents`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`backend answered HTTP ${res.status}`);   // unknown ≠ absent: retry later
      return Object.prototype.hasOwnProperty.call(await res.json(), name);
    },
    // An audio message of the target agent, like its widget's mic sends one:
    // the clips kept in ~/.las/audio (as they came, no re-encoding), the
    // backend writes the sidecar and picks the session unless the phone named one.
    deliver: async (clip, clips = [clip]) => {
      const local = clip.from === LOCAL_PAGE_ENV;   // a page on this Mac (older queued clips): not a phone
      // Kept once per take: a retry after a failed delivery reuses the copy.
      const key = clips.map((c) => c.sha256).join(',');
      const audio = clip.kept || keptDeviceTakes.get(key) || keepDeviceClips(clip.target.agent, clips);
      if (audio && !clip.kept) keptDeviceTakes.set(key, audio);
      if (!audio) return { ok: false, error: 'could not keep the recording' };
      const opts = { origin: local ? 'page' : 'phone', session: clip.target.session || null,
        // via: the agent's spoken answer goes back to this phone, not the Mac.
        ...(local ? {} : { via: `device:${clip.from}` }) };
      return sendAudioMessage(clip.target.agent, clip.target.agent, audio, opts);
    },
    reply: async (to, payload) => {
      if (!deviceAudioClient || to === LOCAL_PAGE_ENV) return;   // a local page reads its answer from the agent, not a reply
      try {
        await deviceAudioClient.sendConfirmed(to, JSON.stringify(payload), { from: deviceAudio.SYSTEM_MAILBOX, source: 'system' });
      } catch (err) {
        log.warn('device-audio', `reply to ${to} failed: ${err && err.message ? err.message : err}`);
      }
    },
    log: (level, message) => (log[level] || log.info)('device-audio', message),
  };
}

// ── Pairing a phone (vortexia docs/adr/0001 §10) ─────────────────────────
// Rides on the device-audio client's connection (one more MQTT client would
// only be one more thing to reconnect). The window (renderer/pairing.html)
// shows the paired friends with a revoke, a "Pair a phone" QR, and the
// "Accept <label>?" prompt; a new pending request opens it on its own.
const pairing = require('./lib/pairing');
let pairingWindow = null;
let pairingSession = null;   // {sessionId, uri, expiresAt} while a QR is up

const pairingControl = new pairing.PairingControl({
  publish: (topic, payload) => {
    if (!deviceAudioClient) throw new Error('vortexia is not connected');
    deviceAudioClient.mqttClient.publish(topic, payload, { qos: 1 });
  },
  onChange: (state) => sendToPairingWindow('pairing:state', state),
  onEvent: (event) => {
    log.info('pairing', `${event.type} ${event.sessionId || ''} ${event.envName || ''}`.trim());
    if (pairingSession && event.sessionId === pairingSession.sessionId) pairingSession = null;
    sendToPairingWindow('pairing:event', event);
  },
  onNewPending: (request) => {
    log.info('pairing', `${request.envName} (${request.label}) asks to pair — fingerprint ${request.fingerprint}`);
    openPairingWindow();
  },
});

function sendToPairingWindow(channel, payload) {
  if (pairingWindow && !pairingWindow.isDestroyed()) pairingWindow.webContents.send(channel, payload);
}

function openPairingWindow() {
  if (pairingWindow && !pairingWindow.isDestroyed()) {
    pairingWindow.show();
    pairingWindow.focus();
    return pairingWindow;
  }
  pairingWindow = new BrowserWindow({
    width: 460,
    height: 720,
    title: 'Phones',
    resizable: true,
    minimizable: false,
    fullscreenable: false,
    visibleOnAllWorkspaces: true,
    webPreferences: { preload: path.join(__dirname, 'pairing-preload.js'), contextIsolation: true, sandbox: true },
  });
  pairingWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  pairingWindow.on('closed', () => {
    pairingWindow = null;
    // A QR nobody can see any more is a token nobody should use: burn it.
    if (pairingSession) {
      const { sessionId } = pairingSession;
      pairingSession = null;
      pairingControl.cancel(sessionId).then((res) => { if (!res.ok) log.warn('pairing', `cancel ${sessionId}: ${res.error}`); });
    }
  });
  pairingWindow.loadFile(path.join(__dirname, 'renderer', 'pairing.html'));
  return pairingWindow;
}

ipcMain.handle('pairing:open', () => { openPairingWindow(); return true; });
ipcMain.handle('pairing:state', () => ({ ...pairingControl.state(), session: pairingSession }));
ipcMain.handle('pairing:start', async (_event, label) => {
  if (pairingSession) await pairingControl.cancel(pairingSession.sessionId);
  pairingSession = null;
  const res = await pairingControl.start(typeof label === 'string' ? label.trim().slice(0, 64) : '');
  if (!res.ok) return res;
  pairingSession = { sessionId: res.sessionId, uri: res.uri, expiresAt: res.expiresAt };
  const QRCode = require('qrcode');
  // Low error correction and a trimmed URI: the fewest modules a camera
  // has to resolve (a phone with a damaged autofocus still reads it).
  const svg = await QRCode.toString(pairing.qrUri(res.uri), { type: 'svg', errorCorrectionLevel: 'L', margin: 2 });
  return { ...res, svg };
});
// "Copy link": the full URI, for a phone that can't scan (Universal
// Clipboard carries it to the iPhone, whose app has a paste field).
ipcMain.handle('pairing:copy', () => {
  if (!pairingSession) return { ok: false, error: 'no pairing code on screen' };
  clipboard.writeText(pairingSession.uri);
  return { ok: true };
});
ipcMain.handle('pairing:cancel', async () => {
  if (!pairingSession) return { ok: true };
  const { sessionId } = pairingSession;
  pairingSession = null;
  return pairingControl.cancel(sessionId);
});
ipcMain.handle('pairing:decide', (_event, sessionId, accept) => pairingControl.decide(String(sessionId), !!accept));
ipcMain.handle('pairing:revoke', (_event, envName) => pairingControl.revoke(String(envName)));

async function startDeviceAudio() {
  if (!deviceAudioQueue) {
    deviceAudioQueue = new deviceAudio.DeviceAudioQueue(deviceAudioDeps());
    DEVICE_INBOX_ROOTS.forEach((root) => { scanDeviceInbox(root); watchDeviceInbox(root); });
  }
  let VortexiaClient;
  try {
    ({ VortexiaClient } = await import('vortexia/src/client.js'));
  } catch (err) {
    log.error('device-audio', `vortexia client unavailable: ${err}`);
    return;
  }
  const client = new VortexiaClient();
  const retry = () => setTimeout(startDeviceAudio, 5000);
  client.on('message', (envelope, topic) => {
    if (pairing.TOPICS.includes(topic)) return pairingControl.handle(topic, envelope);
    if (topic === VORTEXIA_PATHS_TOPIC) {
      const dir = envelope && typeof envelope.deviceInboxDir === 'string' ? envelope.deviceInboxDir : null;
      if (dir && path.isAbsolute(dir) && !DEVICE_INBOX_ROOTS.includes(dir)) {
        DEVICE_INBOX_ROOTS.push(dir);
        log.info('device-audio', `broker's device inbox: ${dir}`);
        scanDeviceInbox(dir);
        watchDeviceInbox(dir);
      }
      return;
    }
    const parsed = deviceAudio.parseNotice(envelope);
    if (parsed.ok) deviceAudioQueue.enqueue(parsed.clip);
    else if (envelope && envelope.text && String(envelope.text).includes('device-audio')) {
      log.warn('device-audio', `bad notice from ${(envelope && envelope.from) || '?'}: ${parsed.error}`);
      if (parsed.from) deviceAudioDeps().reply(parsed.from, { type: 'device-audio-result', ok: false, error: parsed.error });
    }
  });
  client.on('close', () => {
    if (deviceAudioClient !== client) return;
    deviceAudioClient = null;
    pairingControl.setConnected(false);
    retry();
  });
  try {
    await client.register(deviceAudio.SYSTEM_MAILBOX, { mailbox: true, presence: false });
    deviceAudioClient = client;
    client.mqttClient.subscribe(VORTEXIA_PATHS_TOPIC, { qos: 0 });
    client.mqttClient.subscribe(pairing.TOPICS, { qos: 1 });
    pairingControl.setConnected(true);
    log.info('device-audio', `holding the ${deviceAudio.SYSTEM_MAILBOX} mailbox; inbox ${DEVICE_INBOX_ROOTS.join(', ')}`);
  } catch (err) {
    log.warn('device-audio', `mailbox connect failed (${err && err.message ? err.message : err}) — retrying`);
    retry();
  }
}

app.whenReady().then(async () => {
  if (process.platform === 'darwin') {
    app.dock?.hide();
  }
  removeWhisperCache();
  startDeviceAudio();
  // No window records at launch: closes any "[mic] recording started" a
  // crash or restart left open, which restart-widget.sh would otherwise
  // wait on forever.
  log.info('mic', 'idle — app started');

  // Mic button (dictation) records via the renderer's MediaRecorder/
  // getUserMedia (transcription itself runs locally in this process — see
  // the "audio transcription" section above), which needs OS mic
  // permission. Electron prompts the OS itself on first getUserMedia call;
  // this just tells Chromium's renderer-facing permission gate to allow
  // 'media' requests through to that OS prompt instead of silently denying
  // them.
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(permission === 'media' && surfaceWindows.mayUseMic(webContents, details && details.requestingUrl));
  });

  // Every agent this Mac ever gave a color, not only the widgets open now:
  // after a `las update` the friends of these agents on other Macs see the
  // real tone without anyone opening anything. Again later, for a backend
  // that came up after this app.
  mirrorAllColors();
  setTimeout(mirrorAllColors, 30000);

  createTray({ registryUrl: REGISTRY_URL, onSelectAgent: openAgent, onReload: () => reloadPages(), onQuit: () => app.quit() });
  createVoiceWindow();
  connectVoice();
  bubbles = createBubbles({ sources: WIDGET_SOURCES, log, onAction: onBubbleAction });

  // Node timers don't fire while the Mac sleeps, and a wake-time reconnect can
  // land before vortexia is reachable: try again on resume, and every few
  // minutes as insurance, so the voice never stays deaf for the day.
  powerMonitor.on('resume', () => connectVoice());
  setInterval(() => connectVoice(), 5 * 60 * 1000);

  // The tile reconciler's heartbeat (see "tile reconciler" above), at the
  // user's chosen rate; restarted whenever the rate changes.
  applyTileSettings(store.get('tiles'));
  let tileHeartbeat = null;
  const startTileHeartbeat = () => {
    if (tileHeartbeat) clearInterval(tileHeartbeat);
    tileHeartbeat = setInterval(() => reconcileTiles(), tileSettings.tickMs);
  };
  startTileHeartbeat();
  ipcMain.handle('tiles:get', () => ({ ...tileSettings, limits: TILE_SETTINGS_LIMITS, defaults: { tickMs: TILE_TICK_MS, collapseSettleMs: TILE_COLLAPSE_SETTLE_MS } }));
  ipcMain.handle('tiles:set', (_event, patch) => {
    const before = { ...tileSettings };
    const next = applyTileSettings(patch);
    store.set('tiles', next);
    if (next.tickMs !== before.tickMs) startTileHeartbeat();
    log.info('tiles', `settings: heartbeat ${next.tickMs}ms, shrink delay ${next.collapseSettleMs}ms`);
    kickTiles();
    if (globalMapWindow && !globalMapWindow.isDestroyed()) globalMapWindow.webContents.send('tiles:changed', next);
    return next;
  });

  // Update notice: the backend fetches the checkout's upstream in the
  // background (backend/updates.py) and answers from memory, so polling it
  // every minute is free; every widget's gear gets a dot and its panel a row
  // the moment a new version is published, even with the widget already open.
  let updateStatus = null;
  const broadcastUpdate = (s) => {
    if (!s || JSON.stringify(s) === JSON.stringify(updateStatus)) return updateStatus;
    updateStatus = s;
    // The global panel shows it the moment a new version is published, even already open.
    if (globalMapWindow && !globalMapWindow.isDestroyed()) globalMapWindow.webContents.send('update:status', s);
    return s;
  };
  const pollUpdate = async (method = 'GET', urlPath = '/update/status') => {
    try {
      const res = await fetch(`${REGISTRY_URL}${urlPath}`, { method, signal: AbortSignal.timeout(UPDATE_CHECK_TIMEOUT_MS) });
      if (res.ok) return broadcastUpdate(await res.json());
    } catch { /* backend restarting — keep the last answer */ }
    return updateStatus;
  };
  pollUpdate();
  setInterval(pollUpdate, UPDATE_POLL_MS);
  ipcMain.handle('update:get', () => updateStatus);
  ipcMain.handle('update:check', () => pollUpdate('POST', '/update/check'));
  ipcMain.handle('update:copy-command', () => { clipboard.writeText(UPDATE_COMMAND); return UPDATE_COMMAND; });

  // Only an explicit --agent= names one: the folder the app happens to start in (Windows passes the caller's cwd) is
  // no request, and every page left open must come back.
  const explicit = process.argv.some((a) => a.startsWith('--agent=')) ? resolveInitialAgentNames(process.argv) : null;
  if (explicit) {
    // A specific agent was named (--agent=) — deliberate, opens even if inactive.
    for (const name of explicit) openAgent(name);
  } else {
    // Bulk "open everything" (`las start`'s plain launch, no args): inactive
    // agents must stay put away here — only a deliberate `las widget NAME`/
    // `las agent activate`, or the vortexia wake-enabled fallback, should
    // bring one back. See main.js's set_inactive/`agent:deactivate` comments.
    const agents = await fetchAgentsWhenRegistryUp();
    forgetDeleted(agents);
    surfaceWindows.restoreAll(agents);
  }
}).catch((err) => {
  // Without this a throw here killed startup with no trace at all (uy-mac, 2026-09-15).
  log.error('startup', `whenReady handler threw: ${err && err.stack ? err.stack : err}`);
});

app.on('window-all-closed', () => {
  // Tray-resident app: stay alive with no windows open, same as the Swift
  // tray (agents can be reopened from the tray menu or via the protocol).
});

let appQuitting = false;
app.on('before-quit', async () => {
  appQuitting = true;
  if (voiceClient) await voiceClient.close().catch(() => {});
});
