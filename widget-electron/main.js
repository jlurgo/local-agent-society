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
 * (Mic/STT dictation IS implemented — via local offline Whisper, not the
 * Web Speech API; see the "audio transcription" section below for why.)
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
    rendererDir: path.dirname(pick('renderer', 'index.html')),
    preloadPath,
    bubbleDir: path.dirname(pick('renderer', 'bubble.html')),
    bubblePreloadPath: pick('bubble-preload.js'),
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

const initialAgentNames = resolveInitialAgentNames(process.argv);
// Scope userData (and therefore the single-instance lock) per agent when we
// know which one this launch is for. A launch with no explicit agent (opens
// "everything known to the registry") keeps the default shared userData —
// there's only ever one such "all agents" launcher instance anyway.
if (initialAgentNames && initialAgentNames.length === 1) {
  app.setPath(
    'userData',
    path.join(app.getPath('appData'), `widget-electron-${initialAgentNames[0]}`)
  );
}

const store = new Store({ name: 'widget-electron-prefs' });

/** @type {Map<string, BrowserWindow>} */
const windows = new Map();
/** @type {Map<string, import('vortexia/src/client.js').VortexiaClient>} */
const vortexiaClients = new Map();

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
    if (url) {
      handleProtocolUrl(url);
    } else {
      // No URL passed (e.g. someone just re-ran `npm start`): bring the
      // most recently used window forward instead of doing nothing.
      const first = windows.values().next().value;
      if (first) {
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
// before 'ready' fires. handleProtocolUrl -> reopenWidget -> createWidgetWindow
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
    reloadWidgets(name || null);
    return;
  }
  // `las map global` — every agent of the Mac; no agent behind it.
  if (action === 'global') {
    openGlobalMapWindow();
    return;
  }
  if (!name) return;

  if (action === 'map') {
    openMapWindow(name);
  } else if (action === 'reopen') {
    reopenWidget(name);
  } else if (action === 'close') {
    closeWidget(name);
  } else if (action === 'rename') {
    const to = parsed.searchParams.get('to');
    if (to) renameWidget(name, to);
  } else {
    openWidget(name);
  }
}

// ── window management ───────────────────────────────────────────────────────

// Visible and active are the same thing for now (see the `las agent
// deactivate`/inactive design discussion) — any deliberate single-agent open
// (tray click, `las widget NAME`, the explicit-agent launch path) clears the
// inactive flag, whether or not the window already existed. Fire-and-forget:
// never block window creation on this, and a failed request just means the
// backend hasn't caught up yet, not a reason to refuse opening the widget.
// The BULK "open everything" path (app.whenReady()) filters inactive agents
// out before ever calling openWidget, so this never fires for those.
function clearInactiveRemote(name) {
  fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/inactive`, { method: 'DELETE' }).catch(() => {});
}

/**
 * Focus an existing window for `name`, or create one. Does NOT destroy an
 * existing window — that's reopenWidget's job.
 */
function openWidget(name) {
  clearInactiveRemote(name);
  const existing = windows.get(name);
  if (existing && !existing.isDestroyed()) {
    existing.show();
    existing.focus();
    return existing;
  }
  return createWidgetWindow(name);
}

/**
 * Destroy the existing window for `name` (if any) and create a fresh one.
 * This is what actually moves the widget to the current macOS Space — a
 * plain .focus() does not, which was the whole point of the ?action=reopen
 * fix documented in CLAUDE.md / tests/test_widget_reopen.py.
 */
function reopenWidget(name) {
  clearInactiveRemote(name);
  const existing = windows.get(name);
  if (existing && !existing.isDestroyed()) {
    existing.destroy();
    windows.delete(name);
  }
  return createWidgetWindow(name, { forgetPosition: true });
}

/**
 * Follow a rename: destroy the window open under `oldName` (if any) and
 * open a fresh one under `newName`. `las agent rename` only ever patched
 * the backend registry and the agent's own config file — a widget window
 * already open under the old name kept running unchanged, so a later
 * `las widget` under the new name opened a SECOND, overlapping window
 * instead of updating the first (reported by DataLake).
 *
 * No-op if nothing is open for oldName: a rename with no widget currently
 * open has nothing to migrate — the next `las widget` under the new name
 * opens cleanly on its own, same as any first-time open.
 */
function renameWidget(oldName, newName) {
  const existing = windows.get(oldName);
  if (!existing || existing.isDestroyed()) return;
  existing.destroy();
  windows.delete(oldName);
  createWidgetWindow(newName, { forgetPosition: true });
}

/**
 * Destroy the existing window for `name`, if any, and do NOT recreate it —
 * the "door" button / `las agent deactivate` use this to put a widget away.
 * No-op if the widget isn't currently open.
 */
function closeWidget(name) {
  const existing = windows.get(name);
  if (existing && !existing.isDestroyed()) {
    existing.destroy();
    windows.delete(name);
  }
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

const WIDGET_WIDTH = 300;
const WIDGET_HEIGHT = 160;
// Icon size: the smallest a widget can be — the same square as a mini widget
// on a society panel (renderer/society-model.js TILE). Double-click on the
// widget's top strip toggles sticky ↔ icon (window:toggle-icon); a manual
// resize never does.
const ICON_SIZE = 64;

function createWidgetWindow(name, { forgetPosition = false } = {}) {
  // Random color ONLY the first time this agent ever gets a widget — once a
  // color exists (whether from that first randomization or a manual pick in
  // settings), every later start/reopen respects it, it's never overwritten.
  // Check the raw stored value, not getPrefs()'s defaulted view, so we can
  // tell "never set" apart from "happens to equal the fallback".
  const hasStoredColor = !!(store.get(`agents.${name}`) || {}).color;
  if (!hasStoredColor) {
    setPrefs(name, { color: randomWidgetColor() });
  }
  const prefs = getPrefs(name);
  mirrorColorToConfig(name, prefs.color);
  // Position/size: like Chrome remembering where a window sat before it was
  // closed, reuse the last bounds this agent's widget was left at (see
  // getSavedBounds/saveBounds below). Only first-ever open (or a saved spot
  // that's now off any connected display, e.g. an external monitor got
  // unplugged) falls back to a fresh random spot so widgets don't stack.
  //
  // `forgetPosition` (set by reopenWidget, i.e. `las widget`/the tray "reopen"
  // action) skips the saved bounds on purpose: that command exists to grab a
  // widget that's stuck or hard to find, so reappearing at the exact same
  // spot defeats the point — it needs a fresh, easy-to-spot position instead.
  // A plain relaunch (`las start`) still restores the last position, since
  // that IS the desired continuity there.
  const saved = !forgetPosition && getSavedBounds(name);
  let bounds;
  if (saved && boundsOnScreen(saved)) {
    bounds = saved;
  } else {
    const display = screen.getPrimaryDisplay();
    const { x: sx, y: sy, width: aw, height: ah } = display.workArea;
    bounds = {
      x: sx + Math.floor(Math.random() * Math.max(1, aw - WIDGET_WIDTH)),
      y: sy + Math.floor(Math.random() * Math.max(1, ah - WIDGET_HEIGHT)),
      width: WIDGET_WIDTH,
      height: WIDGET_HEIGHT,
    };
  }

  if (prefs.iconMode) bounds = { ...bounds, width: ICON_SIZE, height: ICON_SIZE };

  const win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    frame: false,
    // A mini widget has one size: no resize, native or by the grip.
    resizable: !prefs.iconMode,
    alwaysOnTop: prefs.alwaysOnTop !== false,
    // Windows shows a taskbar-less (tool) window on EVERY virtual desktop; a
    // widget belongs to the desktop it was opened on, as on a macOS Space.
    // So on Windows it keeps its taskbar button, which also helps find it.
    skipTaskbar: process.platform !== 'win32',
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: WIDGET_SOURCES.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      // sandbox:false so preload.js can `require('./lib/voiceHash')` (a local,
      // pure-JS, dependency-free module) directly. contextIsolation:true still
      // keeps the renderer's main world free of any Node/Electron access —
      // everything is funneled through the explicit contextBridge surface.
      sandbox: false,
      // backgroundThrottling stays at its default (true/on) here — do NOT
      // set false unconditionally. Tried that first: it does make an
      // occluded page keep painting, but Chromium's occlusion-based
      // throttling and its Page Visibility (document.hidden) reporting turn
      // out to share the same underlying signal, so disabling throttling
      // also stops 'hidden' from ever firing at all — confirmed live
      // (zero visibilitychange events across a real Space switch with
      // throttling permanently off, vs. firing correctly with it on).
      // The actual fix is dynamic: the tile reconciler below
      // flips webContents.setBackgroundThrottling() off ONLY once occlusion
      // has already been detected (so detection keeps working via the
      // default throttled behavior), and back on when collapsing.
    },
  });

  // macOS: participate in every Space like the Swift widget's
  // `.collectionBehavior = [.managed, .participatesInCycle]`.
  if (process.platform === 'darwin') {
    win.setVisibleOnAllWorkspaces(false, { visibleOnFullScreen: false });
  }
  if (process.platform === 'win32') lockSizeWhileDragged(win);

  // color/opacity ride along in the query string so widget.js can paint
  // the real widget color on its very first frame instead of a flash of
  // widget.css's placeholder green while waiting on the async
  // window.las.getPrefs() IPC round-trip (see widget.js's initialParams
  // block, right below where agentName is read).
  win.loadFile(path.join(WIDGET_SOURCES.rendererDir, 'index.html'), {
    query: { agent: name, color: prefs.color, opacity: String(prefs.opacity), icon: prefs.iconMode ? '1' : '0' },
  });

  // Space (macOS virtual desktop) memory: a window is only ever placed on
  // whichever Space is currently active at creation time — there's no way to
  // create it "on" a different Space directly. So once it's actually on
  // screen (electron assigns a CGWindowID only once shown — see
  // lib/spaces.js), move it to its saved Space, if any, matching where the
  // agent's own bounds already put it. Own-window-only, see lib/spaces.js.
  //
  // moveWindowToSpace goes through CGSMoveWindowsToManagedSpace — a private,
  // direct connection call that bypasses the normal AppKit window-ordering
  // path. A hide()+show() nudge to force a fresh occlusion notification after
  // this move was tried here and reverted live: show()'ing a window that
  // lives on an inactive Space makes macOS switch the user's ACTIVE SPACE to
  // reveal it — exactly the kind of disruptive, screen-stealing behavior the
  // occlusion-expanded banner is designed to never cause (see the
  // tile reconciler comment below on staying click-through and
  // non-blocking). Do not reintroduce hide()/show() (or any focus/order-front
  // call) as a fix here without confirming live that it does NOT move the
  // user off their current Space. Turned out unnecessary anyway: the priming
  // resync just below (reading document.visibilityState directly, not
  // waiting on the event) already reports the correct post-move state in
  // practice — confirmed live after rebuilding the app (see
  // feedback_widget_electron_build memory: most of one debugging session was
  // actually spent testing a stale prebuilt bundle that had none of these
  // changes in it).
  const savedSpace = getSavedSpace(name);
  if (savedSpace != null) {
    win.once('show', () => {
      setTimeout(() => spaces.moveWindowToSpace(win, savedSpace), 150);
    });
  }

  // Prime occlusion state without waiting to be looked at: a widget that
  // starts life already off the active Space (e.g. `las start` recreates
  // every agent's window while you're sitting on just one Space) may never
  // get an initial 'hidden' visibilitychange event — Chromium/AppKit only
  // push a DELTA when occlusion changes, and a window that's occluded from
  // the moment it's first shown can have no prior "visible" state to change
  // FROM, so the very first push can be missed. Ask the renderer to read its
  // OWN current document.visibilityState directly (a live property, not the
  // event) and apply it — correct immediately, including right after the CGS
  // Space move above.
  win.once('show', () => {
    setTimeout(() => {
      if (!win.isDestroyed()) win.webContents.send('system:resume');
    }, 3000);
  });

  // Forward renderer console output to the main process's stdout — handy
  // for headless smoke-testing and debugging; harmless in normal use.
  win.webContents.on('console-message', (_event, _level, message) => {
    console.log(`[widget:${name}]`, message);
  });

  win.agentName = name;
  win.isIcon = !!prefs.iconMode; // kept by setIconMode; read by iconSafe
  win.iconSize = ICON_SIZE;

  win.on('closed', () => {
    closePopup(name);
    windows.delete(name);
    setMicRecording(name, false); // a window closed mid-dictation must not hold everyone's voice
    occlusionExpandedWindows.delete(win);
    const client = vortexiaClients.get(name);
    if (client) {
      client.close().catch(() => {});
      vortexiaClients.delete(name);
    }
  });

  // Persist bounds like Chrome persists a window's position/size — but only
  // while the widget is in its normal compact face. While a settings/
  // commands panel or the occlusion banner is expanded, 'move'/'resize' keep
  // firing (setBounds triggers them same as a user drag), and saving those
  // would clobber the real collapsed position with the panel's blown-up one.
  const persistBounds = () => {
    if (expandedWindows.has(win) || occlusionExpandedWindows.has(win)) return;
    if (win.isDestroyed()) return;
    saveBounds(name, win.getBounds());
  };
  win.on('move', persistBounds);
  win.on('resize', persistBounds);
  // The icon's popup follows the icon around.
  win.on('move', () => { const p = popups.get(name); if (p && !p.isDestroyed()) followAnchor(p); });

  // Persist which Space this widget is on right now. There's no Electron/
  // AppKit event for "the user dragged this window to another Space" — so
  // this piggybacks on events that correlate with the window having settled
  // somewhere: move/resize (a drag can end on a different Space than it
  // started, e.g. a swipe mid-drag) and focus (switching Spaces to reach a
  // window and clicking it is the single most common way its Space changes).
  const persistSpace = () => {
    if (win.isDestroyed()) return;
    const current = spaces.getSpaceForWindow(win);
    if (current != null) saveSpace(name, current);
  };
  win.on('move', persistSpace);
  win.on('resize', persistSpace);
  win.on('focus', persistSpace);

  windows.set(name, win);
  connectVortexia(name, win);
  return win;
}

// ── window bounds (position/size) persistence ───────────────────────────────
// Chrome-style "reopen where it was" — separate from prefs.color/opacity/etc
// above since it's per-window geometry, not a user setting, and is skipped
// entirely (falls back to random placement) until an agent's widget has
// actually been moved/resized at least once.

function getSavedBounds(name) {
  return store.get(`bounds.${name}`) || null;
}

function saveBounds(name, bounds) {
  store.set(`bounds.${name}`, {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.round(bounds.width),
    height: Math.round(bounds.height),
  });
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

// Space ids (CGSSpaceID) are 64-bit and come back as JS BigInt from
// lib/spaces.js — electron-store's JSON backing can't serialize BigInt
// directly, so store/read them as decimal strings.
function getSavedSpace(name) {
  const raw = store.get(`space.${name}`);
  return raw == null ? null : BigInt(raw);
}

function saveSpace(name, spaceId) {
  store.set(`space.${name}`, spaceId.toString());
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
  // Mic dictation language hint for Whisper — independent of the agent's
  // TTS voice locale (an agent can speak English while being dictated to in
  // Spanish). Defaults to Spanish per explicit request; 'auto' lets Whisper
  // auto-detect instead of forcing a language.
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

function setPrefs(name, patch) {
  const next = { ...getPrefs(name), ...patch };
  store.set(`agents.${name}`, next);
  if (typeof patch.color === 'string') mirrorColorToConfig(name, patch.color);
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
ipcMain.handle('prefs:set', (event, name, patch) => {
  const next = setPrefs(name, patch);
  const win = windows.get(name);
  if (win && !win.isDestroyed() && typeof patch.alwaysOnTop === 'boolean') {
    win.setAlwaysOnTop(patch.alwaysOnTop);
  }
  // Set from ANOTHER widget (a friend's 🔊 in its society panel): that agent's window applies it live.
  if (win && !win.isDestroyed() && win.webContents !== event.sender) {
    win.webContents.send('prefs:changed', next);
  }
  const popup = popups.get(name);
  if (popup && !popup.isDestroyed() && popup.webContents !== event.sender) popup.webContents.send('prefs:changed', next);
  return next;
});

// A society tile's ⚙: that agent's popup, with its settings open, right
// over the mini widget it was asked from (`anchor`, screen px) — its own
// widget is not touched, not even needed.
ipcMain.handle('agent:show-settings', (_event, name, anchor) => {
  if (!name || typeof name !== 'string') return { ok: false, error: 'no agent name' };
  const a = anchor && ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(anchor[k]))
    ? { x: Math.round(anchor.x), y: Math.round(anchor.y), width: Math.round(anchor.width), height: Math.round(anchor.height), cover: !!anchor.cover }
    : null;
  if (!a) return { ok: false, error: 'no anchor' };
  togglePopup(name, 'settings', a);
  log.info('friends', `settings popup of ${name} opened from a society panel`);
  return { ok: true };
});

// Manual resize: frameless windows have no native resize border, and a
// full-window drag region (see widget.css) swallows edge mousedowns before
// the OS can start a native resize anyway (see the CSS comment on
// .resize-handle). The renderer's corner grip sends deltas here instead.
ipcMain.on('window:resize-by', (event, dw, dh) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return;
  // An icon has one size: double-click on its top half brings the sticky back (window:toggle-icon).
  if (win.agentName && getPrefs(win.agentName).iconMode) return;
  const b = win.getBounds();
  const minW = 160;
  const minH = 100;
  win.setBounds({
    x: b.x,
    y: b.y,
    width: Math.max(minW, Math.round(b.width + dw)),
    height: Math.max(minH, Math.round(b.height + dh)),
  });
});

// Double-click on a widget's top strip (or an icon's top half): toggle
// between the sticky and icon size. A resize never changes the size class.
ipcMain.on('window:toggle-icon', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed() || win.isPopup || !win.agentName) return;
  setIconMode(win.agentName, !getPrefs(win.agentName).iconMode);
});

/**
 * Shrink `name`'s widget to icon size, or bring its sticky back at the size
 * it had (prefs.stickySize; the default size the first time). Top-left stays put.
 */
function setIconMode(name, on) {
  const win = windows.get(name);
  if (win && !win.isDestroyed()) collapseDrawer(win);
  const b = win && !win.isDestroyed() ? win.getBounds() : null;
  const sticky = getPrefs(name).stickySize;
  if (on && b && !getPrefs(name).iconMode) setPrefs(name, { stickySize: { width: b.width, height: b.height } });
  setPrefs(name, { iconMode: !!on });
  closePopup(name);
  if (!b) return;
  const size = on ? { width: ICON_SIZE, height: ICON_SIZE }
    : { width: Math.max(160, (sticky && sticky.width) || WIDGET_WIDTH), height: Math.max(100, (sticky && sticky.height) || WIDGET_HEIGHT) };
  win.isIcon = !!on;
  win.setResizable(!on);
  win.setBounds({ x: b.x, y: b.y, ...size });
  win.webContents.send('window:icon-mode', !!on);
  log.info('icon', `${name}: ${on ? 'icon size' : 'sticky size'}`);
}

/**
 * Windows: a transparent frameless window dragged by its app-region grows a few
 * pixels on every move event when the display is scaled (125 %, 150 %…) —
 * Chromium rounds the DIP size each time. A user drag starts with 'will-move'
 * and ends with 'moved' (both Windows-only for user moves; our own setBounds
 * never fires 'will-move'), so the size is pinned for exactly that span.
 */
function lockSizeWhileDragged(win) {
  let pinned = null;
  win.on('will-move', () => { if (!pinned) pinned = win.getSize(); });
  win.on('move', () => {
    if (!pinned || win.isDestroyed()) return;
    const [w, h] = win.getSize();
    if (w !== pinned[0] || h !== pinned[1]) win.setSize(pinned[0], pinned[1]);
  });
  win.on('moved', () => { pinned = null; });
}

/** Move this window by (dx, dy) — the icon face drags itself (it can't be a drag region: it needs its clicks). */
ipcMain.on('window:move-by', (event, dx, dy) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return;
  // The size is read once per drag and reused: re-reading it on every step lets
  // the DIP rounding on a scaled Windows display grow the window a pixel a step.
  const b = win.getBounds();
  if (!win._dragSize) win._dragSize = { width: b.width, height: b.height };
  clearTimeout(win._dragSizeTimer);
  win._dragSizeTimer = setTimeout(() => { win._dragSize = null; }, 400);
  win.setBounds({ x: Math.round(b.x + dx), y: Math.round(b.y + dy), ...win._dragSize });
});

// ── the icon's popup: its button bar and drawers, in a window of its own ──
//
// A widget at icon size has no room for its face buttons or its drawers.
// Double-click or hold on the icon opens a separate frameless window over
// it (below when there's no room above) with the whole button bar; settings,
// the Open menu, the keyboard and the 👥 society drawer open in that window,
// never in the icon. It is the same renderer page in role=popup: no log, no
// vortexia (the icon keeps the agent's connection and voice), its prefs
// changes reach the icon through prefs:changed. One popup per agent; it
// closes when it loses focus (never mid-dictation) or with the icon.

/** @type {Map<string, BrowserWindow>} */
const popups = new Map();
const POPUP_WIDTH = WIDGET_WIDTH;
const POPUP_GAP_PX = 6;
const POPUP_REOPEN_GUARD_MS = 350;
const popupClosedAt = new Map();

function closePopup(name) {
  const p = popups.get(name);
  popups.delete(name);
  if (!p || p.isDestroyed()) return;
  // Hide now, free later: see retire() in bubbles.js (an AX client querying a
  // just-freed window crashed the app on uy-mac).
  p.hide();
  setTimeout(() => { if (!p.isDestroyed()) p.destroy(); }, 2000);
}

// Golden rule: a button the user is looking at never moves. Where a popup
// sits is decided ONCE, when it opens: below its anchor when there's room
// for a drawer under it (it then grows down, its top edge fixed), otherwise
// above (it grows up, its bottom edge fixed, the bar at its bottom). Opening
// or closing a drawer only moves the far edge; it is capped by the screen
// edge and the drawer scrolls — the popup is never re-placed.
const POPUP_ROOM_PX = 360;
const POPUP_PAD_PX = 8; // .role-popup's vertical padding: a covering popup lines its buttons up with what it covers

/**
 * @param {{x:number,y:number,width:number,height:number}} ib the anchor (an icon, a tile's button bar)
 * @param {boolean} cover the popup's bar replaces the anchor in place (a tile's bar) instead of sitting next to it
 */
function popupPlacement(ib, cover, grow = null) {
  const area = screen.getDisplayMatching(ib).workArea;
  const x = Math.max(area.x, Math.min(Math.round(ib.x + ib.width / 2 - POPUP_WIDTH / 2), area.x + area.width - POPUP_WIDTH));
  const top = cover ? ib.y - POPUP_PAD_PX : ib.y + ib.height + POPUP_GAP_PX;
  const bottom = cover ? ib.y + ib.height + POPUP_PAD_PX : ib.y - POPUP_GAP_PX;
  const roomBelow = area.y + area.height - top;
  const roomAbove = bottom - area.y;
  const g = grow || (roomBelow >= POPUP_ROOM_PX || roomBelow >= roomAbove ? 'down' : 'up');
  return { x, grow: g, top, bottom, area };
}

function placePopup(p, height = p.getBounds().height) {
  if (!p.place) return;
  const { x, grow, top, bottom, area } = p.place;
  const h = Math.round(grow === 'down' ? Math.min(height, area.y + area.height - top) : Math.min(height, bottom - area.y));
  p.setBounds({ x, y: grow === 'down' ? top : bottom - h, width: POPUP_WIDTH, height: h });
}

/** The anchor moved (the icon was dragged): same growth direction, new edges. */
function followAnchor(p) {
  const icon = windows.get(p.agentName);
  if (p.anchor || !icon || icon.isDestroyed() || !p.place) return;
  p.place = popupPlacement(icon.getBounds(), false, p.place.grow);
  placePopup(p);
}

/**
 * Toggle `name`'s popup; `drawer` opens that drawer in it (and keeps it
 * open). `anchor` ({x, y, width, height}, screen px) opens it there instead
 * of over the agent's icon — it needs no widget of that agent at all.
 */
function togglePopup(name, drawer = null, anchor = null) {
  const existing = popups.get(name);
  if (existing && !existing.isDestroyed()) {
    if (anchor) {
      // Asked again from somewhere else: start over there (a fresh placement, a fresh page).
      closePopup(name);
      return togglePopup(name, drawer, anchor);
    }
    if (drawer) {
      existing.webContents.send('popup:drawer', drawer);
      existing.focus();
    } else {
      closePopup(name);
    }
    return;
  }
  if (!drawer && Date.now() - (popupClosedAt.get(name) || 0) < POPUP_REOPEN_GUARD_MS) return; // the click that blurred it
  const icon = windows.get(name);
  if (!anchor && (!icon || icon.isDestroyed())) return;
  const prefs = getPrefs(name);
  const place = popupPlacement(anchor || icon.getBounds(), !!(anchor && anchor.cover));
  const p = new BrowserWindow({
    width: POPUP_WIDTH,
    height: 60,
    show: false,
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: { preload: WIDGET_SOURCES.preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  p.agentName = name;
  p.isPopup = true;
  p.anchor = anchor;
  p.place = place;
  p.popupBarHeight = 60;
  popups.set(name, p);
  p.loadFile(path.join(WIDGET_SOURCES.rendererDir, 'index.html'), {
    query: { agent: name, color: prefs.color, opacity: String(prefs.opacity), role: 'popup', drawer: drawer || '', grow: place.grow },
  });
  p.webContents.on('console-message', (_event, _level, message) => console.log(`[popup:${name}]`, message));
  placePopup(p);
  log.info('popup', `${name}: open${drawer ? ` on ${drawer}` : ''}${anchor ? ' (anchored)' : ''}`);
  // Shown when its page has measured the bar (popup:ready); never left invisible if that is late.
  setTimeout(() => { if (!p.isDestroyed() && !p.isVisible()) { log.warn('popup', `${name}: no ready report — shown anyway`); p.show(); } }, 1500);
  p.on('blur', () => {
    setTimeout(() => {
      if (p.isDestroyed() || p.isFocused() || recordingWindows.has(name)) return;
      popupClosedAt.set(name, Date.now());
      if (popups.get(name) === p) closePopup(name);
    }, 120);
  });
  p.on('closed', () => { if (popups.get(name) === p) popups.delete(name); });
}

ipcMain.on('popup:toggle', (event, drawer) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return;
  if (win.isPopup) return closePopup(win.agentName);
  togglePopup(win.agentName, drawer || null);
});

/** The popup measured its bar: that is its closed height. Shown once placed. */
ipcMain.on('popup:ready', (event, barHeight) => {
  const p = BrowserWindow.fromWebContents(event.sender);
  if (!p || p.isDestroyed() || !p.isPopup) return;
  p.popupBarHeight = Math.max(30, Math.round(barHeight) || 60);
  placePopup(p, p.popupBarHeight);
  if (!p.isVisible()) p.show();
});

// Drawers (settings, the Open menu, the children menu) are inline panels
// in normal flow below the button bar — never popovers, never overlays —
// so showing one means the window itself must get taller by the drawer's
// height. The renderer measures the drawer and calls setExpanded(true,
// totalHeight); setExpanded(false) restores the compact bounds remembered
// on the first expand. Re-fitting while already expanded is allowed (a
// drawer re-rendered taller, or one drawer replaced another).
const EXPANDED_HEIGHT = 460;
/** @type {WeakMap<BrowserWindow, {x:number,y:number,width:number,height:number}>} */
const collapsedBounds = new WeakMap();
/** @type {WeakSet<BrowserWindow>} */
const expandedWindows = new WeakSet();

ipcMain.on('window:set-expanded', (event, expanded, height) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return;
  // The icon's popup grows with its drawer and is re-placed whole above (or below) the icon.
  // The icon's popup: only its far edge moves (placePopup) — its bar stays where it opened.
  if (win.isPopup) return placePopup(win, expanded ? (height || EXPANDED_HEIGHT) : win.popupBarHeight);
  if (expanded) {
    // Grow DOWN only: same x/y/width, taller. The compact bounds are
    // remembered once, on the first expand; a later call while already
    // expanded just re-fits the height (a drawer re-rendered, or another
    // drawer replaced it) — see widget.js's fitWindowToDrawer.
    if (!expandedWindows.has(win)) {
      collapsedBounds.set(win, win.getBounds());
      expandedWindows.add(win);
    }
    // Never moved to make room: capped at the screen's bottom edge, the drawer scrolls.
    const b = win.getBounds();
    const area = screen.getDisplayMatching(b).workArea;
    win.setBounds({ x: b.x, y: b.y, width: b.width, height: Math.min(height || EXPANDED_HEIGHT, area.y + area.height - b.y) });
  } else {
    collapseDrawer(win, height);
  }
});

/**
 * Close the drawer: only the height comes back (`compactHeight`, what the
 * face measures as itself without the drawer; else the height it had). The
 * widget stays where it is NOW — moved or widened while the drawer was open
 * is kept, never snapped back to where it was when the drawer opened.
 */
function collapseDrawer(win, compactHeight = null) {
  const given = Number.isFinite(compactHeight) && compactHeight > 0 ? Math.round(compactHeight) : null;
  const wasExpanded = expandedWindows.delete(win);
  // The renderer's word is final: a close it sends with the face height
  // always lands, even when main lost track of the expand — otherwise the
  // window stays tall and the next open measures that as the face and grows
  // again, every time.
  const prev = wasExpanded ? collapsedBounds.get(win) : null;
  const h = given || (prev && prev.height);
  if (!h) return;
  const b = win.getBounds();
  if (b.height !== h) log.info('drawer', `${win.agentName}: collapse ${b.height}px → ${h}px${wasExpanded ? '' : ' (was not tracked as expanded)'}`);
  win.setBounds(iconSafe(win, { x: b.x, y: b.y, width: b.width, height: h }));
}

// ── reload the face without restarting the app ─────────────────────────────
// Re-runs the renderer (and its preload) in place, picking up whatever is
// in the checkout's widget-electron/renderer + preload.js (see
// WIDGET_SOURCES). Main-process state that the fresh renderer can't know is
// pushed back to it once it has loaded: a grown (mosaic) face, the mic
// hold. A drawer main still thinks is open is closed first, or the window
// would stay tall around a panel that no longer exists. A window whose mic
// is recording is skipped — a reload would lose the dictation — and logged;
// `las widgets --reload` waits for an idle mic before asking at all.
function reloadWidgets(name = null) {
  const targets = name ? [windows.get(name)].filter(Boolean) : [...windows.values()];
  let done = 0;
  for (const win of targets) {
    if (win.isDestroyed()) continue;
    if (recordingWindows.has(win.agentName)) {
      log.warn('reload', `${win.agentName}: skipped — mic is recording`);
      continue;
    }
    collapseDrawer(win);
    win.webContents.once('did-finish-load', () => {
      if (win.isDestroyed()) return;
      if (occlusionExpandedWindows.has(win)) win.webContents.send('window:occlusion-state', true);
      if (micGateHeld()) win.webContents.send('mic:held', true);
    });
    win.webContents.reload();
    done += 1;
  }
  log.info('reload', `${done}/${targets.length} widget${targets.length === 1 ? '' : 's'} reloaded${name ? ` (${name})` : ''} from ${WIDGET_SOURCES.live ? WIDGET_SOURCES.rendererDir : 'the packaged app'}`);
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
  if (!st.allowed) return { want: false, why: 'expandWhenHidden off', space: null, mode: 'pref' };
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

/** Bounds to restore, kept at icon size when the widget is an icon (a remembered sticky size must not undo it). */
function iconSafe(win, bounds) {
  return win.isIcon ? { ...bounds, width: win.iconSize, height: win.iconSize } : bounds;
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
  if (prev) win.setBounds(iconSafe(win, prev));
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
  for (const [name, win] of windows) {
    if (win.isDestroyed()) continue;
    const st = tileStateOf(win);
    const grown = occlusionExpandedWindows.has(win);
    const bounds = win.getBounds();
    widgets.push({
      name,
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
  for (const win of windows.values()) {
    if (win.isDestroyed() || !win.isVisible()) continue;
    // A settings/commands panel is open: that mechanism owns the size.
    if (expandedWindows.has(win)) continue;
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

// The renderer reports its visibility (and whether this agent wants to grow
// at all). It no longer decides anything: main does, above.
ipcMain.on('window:report-visibility', (event, hidden, allowed) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed() || win.isPopup) return;
  const st = tileStateOf(win);
  st.reportedHidden = Boolean(hidden);
  st.allowed = allowed !== false;
  kickTiles();
});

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

/** Open a NEW terminal window whose shell starts in `cwd`. Returns the name
 * of the terminal app it used. */
function openTerminalAtPath(cwd) {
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
    // Untested (dev machine is macOS) — best-effort via cmd.exe.
    spawn('cmd', ['/c', 'start', 'cmd', '/k', `cd /d "${dir}"`], { detached: true, stdio: 'ignore', shell: true }).unref();
    return 'cmd';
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

// ── face buttons: vortexia send primitive (mic dictation) ───────────────────
//
// Generalized "send this text to <toName> over vortexia" primitive, used by
// the mic button (dictation -> agent's own inbox, the closest faithful
// equivalent of the retired live-TTY injectToSession). Reuses the already-connected
// per-window VortexiaClient in `vortexiaClients` — does not open a second
// connection.

const SEND_TIMEOUT_MS = 8000;

function nameForWindow(win) {
  for (const [name, w] of windows) {
    if (w === win) return name;
  }
  // An icon's popup speaks for its agent (its mic, its keyboard).
  if (win && win.isPopup && popups.get(win.agentName) === win) return win.agentName;
  return null;
}

// ── dictation audio kept on disk (cli/audio_store.py) ─────────────────────
// The renderer streams a raw copy of each dictation here; it becomes a 24-bit
// WAV at the mic's own rate under ~/.las/audio/<agent>/<date>/. The policy
// (keep the newest N untouched, compress older ones, warn past a budget) runs
// in the backend after each save: POST /audio/maintain.
const AUDIO_DIR = process.env.LAS_AUDIO_DIR || path.join(os.homedir(), '.las', 'audio');
const audioTakes = new Map();   // id -> { fd, tmp, final, rate, channels, frames, agent }

function audioWanted() {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(AUDIO_DIR, 'settings.json'), 'utf8'));
    return s.quality !== 'voice';
  } catch {
    return true;   // no settings yet: the default is max
  }
}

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

ipcMain.handle('audio:wanted', () => audioWanted());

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

ipcMain.handle('vortexia:send', async (event, toName, text, opts) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const fromName = win ? nameForWindow(win) : null;
  if (!fromName) {
    log.error('mic', 'vortexia:send failed: could not resolve sending agent for this window');
    return { ok: false, error: 'could not resolve sending agent for this window' };
  }
  return sendHumanMessage(fromName, toName, text, opts);
});

/** A human's words for `toName`, on behalf of `fromName`'s widget — a mic
 * dictation, or a typed reply from a speech bubble. Same path either way:
 * the backend picks the session (`sessions.target`), the agent's own inbox
 * is the fallback when the backend is unreachable. */
async function sendHumanMessage(fromName, toName, text, opts) {
  const win = windows.get(fromName);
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
  const client = vortexiaClients.get(fromName);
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
    if (vortexiaClients.get(fromName) === client) {
      vortexiaClients.delete(fromName);
      if (win && !win.isDestroyed()) {
        win.webContents.send('vortexia:status', { connected: false, error: 'connection confirmed dead' });
        connectVortexia(fromName, win);
      }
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

function maybeBubble(name, win, envelope) {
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
  const win = windows.get(name);
  if (!bubbles || !win || win.isDestroyed()) return null;
  const prefs = getPrefs(name);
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

/** Bring an agent's widget to the user: macOS switches to its Space when
 * its window is focused. (The exact effect the grown banner must never
 * cause by accident — see the Space-memory comments in createWidgetWindow —
 * done here on purpose, on a click.) */
function focusWidget(name) {
  const win = windows.get(name);
  if (!win || win.isDestroyed()) {
    openWidget(name);
    return;
  }
  win.show();
  app.focus({ steal: true });
  win.focus();
  log.info('bubble', `${name}: focused (Space switch)`);
}

function onBubbleAction(kind, name, payload) {
  payload = payload || {};
  const win = windows.get(name);
  if (kind === 'open') {
    focusWidget(name);
  } else if (kind === 'hush') {
    // 🔇 on a speech bubble: that agent's widget stops the clip it is playing
    // (only this message: the agent is not muted, the next one plays).
    if (win && !win.isDestroyed()) win.webContents.send('speech:stop');
  } else if (kind === 'voice' || kind === 'mic-stop' || kind === 'mic-cancel') {
    // The widget records, transcribes and sends from its own Space, unseen;
    // the bubble shows the phases (mic:status below). No Space switch.
    const command = kind === 'voice' ? 'start' : kind === 'mic-stop' ? 'stop' : 'cancel';
    if (win && !win.isDestroyed()) win.webContents.send('mic:request', command);
    else if (bubbles) bubbles.micStatus(name, 'failed', { error: 'widget not open' });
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
ipcMain.handle('app-volume:set', (_event, v) => {
  const clean = Math.max(0, Math.min(1, Number(v)));
  if (!Number.isFinite(clean)) return getAppVolume();
  store.set('appVolume', clean);
  log.info('volume', `LAS volume → ${Math.round(clean * 100)}%`);
  for (const win of windows.values()) if (!win.isDestroyed()) win.webContents.send('app-volume', clean);
  if (bubbles) bubbles.broadcast('app-volume', clean);
  return clean;
});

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
ipcMain.handle('agent:delete', async (_event, name) => {
  try {
    const win = windows.get(name);
    if (win && !win.isDestroyed()) win.destroy();
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}`, { method: 'DELETE' });
    if (!res.ok && res.status !== 404) {
      log.error('agents', `delete ${name} failed: HTTP ${res.status}`);
      return null;
    }
    log.info('agents', `${name}: unregistered (its folder stays)`);
    return { ok: true };
  } catch (err) {
    log.error('agents', `delete ${name} failed: ${err && err.message ? err.message : err}`);
    return null;
  }
});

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

// A map tile's 🎤 / ⌨ run on the agent's own widget — it owns the recorder
// and the keyboard drawer — exactly as the same buttons in its panel did.
ipcMain.handle('map:item-action', (_event, name, item, action) => {
  if (action !== 'mic' && action !== 'keyboard') return false;
  const win = windows.get(name);
  if (!win || win.isDestroyed()) {
    log.warn('map', `${name}: ${action} on ${item && item.key} — the widget is closed`);
    return false;
  }
  win.webContents.send('map:item-action', item, action);
  if (action === 'keyboard') win.focus();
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
ipcMain.handle('agent:close-widget', async (_event, name) => deactivateAgentWidget(name));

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
  for (const win of windows.values()) {
    if (!win.isDestroyed()) win.webContents.send('mic:held', micGateHeld());
  }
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

// "Door" button: mark this agent inactive on the backend, then close this
// very widget window — mirrors `las agent deactivate`. Does not touch the
// agent's Claude Code session (see backend/main.py's set_inactive comment).
ipcMain.handle('agent:deactivate', async (event, name) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  // 🚪 in an icon's popup closes the widget itself (its 'closed' takes the popup along).
  return deactivateAgentWidget(name, win && win.isPopup ? windows.get(name) : win);
});

// The widget's own ⤓ button: the whole agent goes to the archive (backend
// tree.archived — it also marks it inactive, so the bulk open skips it) and
// its widget closes. Nothing of the agent is touched; the map's 🗄 lists it
// and ↩ brings it back with its widget.
ipcMain.handle('agent:archive-agent', async (event, name) => {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/archived`, { method: 'POST' });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      log.error('archive', `archive agent ${name} failed: HTTP ${res.status} ${json.detail || ''}`);
      return null;
    }
    log.info('archive', `${name}: archived the whole agent`);
    const sender = BrowserWindow.fromWebContents(event.sender);
    // The agent's own widget; or the sender when it is that widget's popup-less self — never a map window.
    const win = windows.get(name) || (sender && !sender.isPopup && !sender.isMap ? sender : null);
    if (win && !win.isDestroyed()) win.destroy();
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
    openWidget(name);
    return { ok: true };
  } catch (err) {
    log.error('archive', `unarchive ${name} failed: ${err && err.message ? err.message : err}`);
    return null;
  }
});

/** Mark `name` inactive on the backend and destroy its widget window (`win`, or the one open for `name`). */
async function deactivateAgentWidget(name, win = windows.get(name)) {
  try {
    const res = await fetch(`${REGISTRY_URL}/agents/${encodeURIComponent(name)}/inactive`, { method: 'POST' });
    const json = await res.json();
    if (win && !win.isDestroyed()) win.destroy();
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

// ── audio transcription (local Whisper via @xenova/transformers) ───────────
//
// The mic button used to rely on Chromium's built-in SpeechRecognition /
// webkitSpeechRecognition. That API is a cloud service tied to a Google API
// key that only official Chrome builds carry — verified live, it fails with
// error:"network" every time in Electron, even though getUserMedia (mic
// permission/access) works fine. This is a well-known Electron limitation
// with no flags/permissions fix; there is no working backend for
// webkitSpeechRecognition in Electron, full stop.
//
// Replacement: local, offline Whisper transcription, run in THIS (main/Node)
// process via @xenova/transformers (transformers.js) — same pattern as the
// vortexia import just below (a CJS file dynamic-import()ing an ESM
// dependency). The renderer keeps owning getUserMedia/MediaRecorder (see
// widget.js's mic section); it decodes the recorded clip to raw mono 16kHz
// PCM with the Web Audio API (a browser API, not Node — no sandbox issue)
// and ships that PCM over IPC. Inference itself never runs in the sandboxed
// renderer, matching every other Node-side feature in this file.
//
// Model: Xenova/whisper-base — multilingual (so it doesn't need a separate
// English-only variant per the locale system in CLAUDE.md), quantized
// (~140MB on disk). Started as whisper-tiny, but that was noticeably poor on
// Spanish dictation in practice (confirmed by the user); base is meaningfully
// more accurate on non-English speech/accents at a modest speed cost. Not
// bundled into the app: transformers.js downloads it into WHISPER_CACHE_DIR
// on first use and reuses it after that. First transcription after a fresh
// cache pays that download (tens of seconds to a couple minutes depending on
// connection) plus model load; every call after only pays inference time
// (a few seconds for a few-second dictation clip on a modern laptop CPU,
// using the onnxruntime-node native backend that ships alongside
// @xenova/transformers — see package.json's asarUnpack for
// why its native binaries must NOT be packed inside asar).
//
// Cache directory: deliberately NOT inside the per-agent userData path (see
// the userData-scoping comment near the top of this file) — that would
// download and store a separate copy of the model per agent. It sits one
// level up, under the app's shared appData root, so every agent's widget on
// this machine shares one cached model.

// whisper-tiny was noticeably poor on Spanish dictation (confirmed by the
// user) — whisper-base is meaningfully more accurate, especially on
// non-English speech and accents, while still small enough to run fast on
// CPU. If accuracy is still not good enough, Xenova/whisper-small is the
// next step up (bigger download, slower inference, better accuracy).
const WHISPER_MODEL = 'Xenova/whisper-base';
const WHISPER_CACHE_DIR = path.join(app.getPath('appData'), 'widget-electron-whisper-cache');

let whisperPipelinePromise = null;

/**
 * Lazily creates (and memoizes) the ASR pipeline. `onProgress` is only ever
 * actually useful the first time (subsequent calls resolve the already-
 * memoized promise without re-invoking the loader), which is fine — that's
 * exactly the "loading model…" case callers care about giving feedback for.
 */
function getWhisperPipeline(onProgress) {
  if (!whisperPipelinePromise) {
    log.info('mic', `whisper: loading model ${WHISPER_MODEL} (first use — cache=${WHISPER_CACHE_DIR})`);
    whisperPipelinePromise = (async () => {
      const { pipeline, env } = await import('@xenova/transformers');
      env.cacheDir = WHISPER_CACHE_DIR;
      return pipeline('automatic-speech-recognition', WHISPER_MODEL, {
        quantized: true,
        progress_callback: onProgress,
      });
    })().then(
      (p) => {
        log.info('mic', 'whisper: model loaded');
        return p;
      },
      (err) => {
        log.error('mic', `whisper: model load failed: ${err && err.stack ? err.stack : err}`);
        whisperPipelinePromise = null; // allow retry on next dictation
        throw err;
      }
    );
  }
  return whisperPipelinePromise;
}

/**
 * @param {BrowserWindow|null} win window to push 'audio:status' progress to
 * @param {Float32Array} pcmFloat32 mono PCM samples at 16kHz (Whisper's
 *   expected input rate — the renderer resamples to this before sending)
 * @param {string|null} languageHint reduced language code (e.g. "en", "es")
 *   from the agent's resolved TTS locale, or null to let Whisper auto-detect
 * @returns {Promise<string>}
 */
async function transcribeAudio(win, pcmFloat32, languageHint, { live = false } = {}) {
  const lvl = live ? 'debug' : 'info'; // a live pass every couple of seconds must not flood the log
  const send = (status) => {
    if (win && !win.isDestroyed()) win.webContents.send('audio:status', status);
  };
  const durationS = (pcmFloat32.length / 16000).toFixed(1);
  log[lvl]('mic', `transcribe: start samples=${pcmFloat32.length} (~${durationS}s) language=${languageHint || 'auto'}`);
  const startedAt = Date.now();
  const modelAlreadyLoaded = whisperPipelinePromise !== null;
  if (!modelAlreadyLoaded) send({ state: 'loading-model' });
  const transcriber = await getWhisperPipeline((progress) => {
    if (progress && progress.status === 'progress') {
      send({ state: 'loading-model', progress: progress.progress, file: progress.file });
    }
  });
  send({ state: 'transcribing' });

  // Whisper's encoder only sees 30s per forward pass; without chunking, any
  // dictation longer than that gets silently truncated instead of erroring
  // (confirmed by the user — dictated bubbles were cutting off). chunk_length_s
  // + stride_length_s makes transformers.js split long-form audio into
  // overlapping 30s windows and stitch the results back together.
  const options = { task: 'transcribe', chunk_length_s: 30, stride_length_s: 5 };
  if (languageHint) options.language = languageHint;
  let output;
  try {
    output = await transcriber(pcmFloat32, options);
  } catch (err) {
    // Not every language hint the locale system produces is guaranteed to
    // be one Whisper's language-token table accepts; degrade to
    // auto-detection rather than failing the whole dictation.
    if (options.language) {
      log.warn('mic', `transcribe: language hint "${options.language}" failed, retrying with auto-detect: ${err && err.message ? err.message : err}`);
      delete options.language;
      output = await transcriber(pcmFloat32, options);
    } else {
      log.error('mic', `transcribe: inference failed: ${err && err.stack ? err.stack : err}`);
      throw err;
    }
  }
  const text = (output && output.text ? output.text : '').trim();
  log[lvl]('mic', `transcribe: done in ${Date.now() - startedAt}ms, ${text.length} chars`);
  return text;
}

// Lets the sandboxed renderer (no fs access) write into session/widget.log
// through the same logger the main process uses — needed because the mic
// click-handling, MediaRecorder, and PCM decode steps all run in the
// renderer, upstream of anything main.js sees.
ipcMain.on('log:write', (_event, level, component, message) => {
  writeLog(String(level || 'INFO'), String(component || 'widget'), String(message || ''));
});

async function fixDictation(text) {
  try {
    const res = await fetch(`${REGISTRY_URL}/dictation/fix`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(3000) });
    const json = await res.json().catch(() => ({}));
    if (res.ok && typeof json.text === 'string') {
      if (json.changed) log.info('mic', `vocabulary: "${text}" → "${json.text}"`);
      return json.text;
    }
  } catch (err) {
    log.warn('mic', `vocabulary fix skipped (backend unreachable): ${err && err.message ? err.message : err}`);
  }
  return text;
}

ipcMain.handle('audio:transcribe', async (event, pcmBuffer, languageHint, opts) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  try {
    const pcm = new Float32Array(pcmBuffer);
    const live = Boolean(opts && opts.live);
    let text = await transcribeAudio(win, pcm, languageHint || null, { live });
    // The final text goes through the dictation vocabulary (backend
    // POST /dictation/fix: agent names, dev terms, ~/.las/vocabulary.txt —
    // "JIT" → "git", "guabi" → "Wavi"). The live preview skips it (it ticks
    // every 1.5 s); an unreachable backend leaves the text as heard.
    if (!live && text) text = await fixDictation(text);
    return { ok: true, text };
  } catch (err) {
    log.error('mic', `audio:transcribe IPC failed: ${err && err.stack ? err.stack : err}`);
    return { ok: false, error: String(err) };
  }
});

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

async function connectVortexia(name, win) {
  if (vortexiaClients.has(name)) return;
  let VortexiaClient;
  try {
    ({ VortexiaClient } = await import('vortexia/src/client.js'));
  } catch (err) {
    win.webContents.send('vortexia:status', { connected: false, error: String(err) });
    return;
  }

  const client = new VortexiaClient();
  vortexiaClients.set(name, client);

  client.on('message', (envelope, topic) => {
    if (win.isDestroyed()) return;
    // las/speak is a shared topic (every agent's widget subscribes to it);
    // only forward speak requests actually addressed to this agent.
    if (envelope && (envelope.kind === 'speak' || envelope.kind === 'react') && envelope.to !== name) return;
    // `las mute` / the tray's "Mute all agents": every widget stops its clip now.
    if (envelope && envelope.kind === 'speak-stop') { win.webContents.send('speech:stop'); return; }
    // A neighbor machine's mic opened/closed (backend/neighbors.py): pause or resume here too.
    if (envelope && envelope.kind === 'speak-hold') {
      remoteMicHeld = Boolean(envelope.held);
      win.webContents.send('mic:held', micGateHeld());
      return;
    }
    win.webContents.send('vortexia:message', envelope, topic);
    maybeBubble(name, win, envelope);
  });

  // The underlying MQTT client never retries on its own (see client.js's
  // reconnectPeriod: 0) — if vortexia restarts (its own crash-restart
  // supervisor, or a manual bounce) the port it claims from the registry
  // can change, so this connection just goes dead in silence: no more
  // messages, no more mic-self-test pong, with the UI still showing
  // connected. Without this, the only fix was quitting and relaunching the
  // whole app. On 'close', drop the stale client and retry connectVortexia
  // (which re-resolves the current port) after a short delay.
  client.on('close', () => {
    if (vortexiaClients.get(name) !== client) return; // already superseded
    vortexiaClients.delete(name);
    if (!win.isDestroyed()) {
      win.webContents.send('vortexia:status', { connected: false, error: 'connection closed' });
    }
    setTimeout(() => {
      if (!win.isDestroyed()) connectVortexia(name, win);
    }, 3000);
  });

  try {
    await client.register(name);
    // register() watches the agent-level inbox as a viewer. A message aimed
    // at ONE session (a dictation for the shell, `send --session`) goes to
    // las/agent/<name>/sessions/<sid>/inbox instead and would never show in
    // the log — watch those too. Still a viewer (clean session): it never
    // consumes anything, the session's own bridge does.
    client.mqttClient.subscribe(`las/agent/${name}/sessions/+/inbox`, { qos: 1 });
    if (!win.isDestroyed()) {
      win.webContents.send('vortexia:status', { connected: true });
    }
  } catch (err) {
    vortexiaClients.delete(name);
    if (!win.isDestroyed()) {
      win.webContents.send('vortexia:status', { connected: false, error: String(err) });
    }
    setTimeout(() => {
      if (!win.isDestroyed()) connectVortexia(name, win);
    }, 3000);
  }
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
// broker queues clips even while this app is down. Each clip is decoded in
// a hidden window, transcribed with the same Whisper as the widget mic and
// delivered to its target {agent, session?} as a mic dictation. The file is
// the source of truth (lib/deviceAudio.js): it is deleted only after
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
const DECODE_TIMEOUT_MS = 120000;
let decoderWindow = null;
let decoderSeq = 0;
const decoderWaiting = new Map();
let deviceAudioClient = null;
let deviceAudioQueue = null;

ipcMain.on('decoder:reply', (_event, id, pcm, error) => {
  const waiting = decoderWaiting.get(id);
  if (!waiting) return;
  decoderWaiting.delete(id);
  clearTimeout(waiting.timer);
  if (error || !pcm) waiting.reject(new Error(`decode failed: ${error || 'no audio'}`));
  else waiting.resolve(new Float32Array(pcm));
});

function getDecoderWindow() {
  if (decoderWindow && !decoderWindow.isDestroyed()) return Promise.resolve(decoderWindow);
  decoderWindow = new BrowserWindow({
    show: false,
    webPreferences: { preload: path.join(__dirname, 'decoder-preload.js'), contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  decoderWindow.on('closed', () => { decoderWindow = null; });
  const win = decoderWindow;
  return win.loadFile(path.join(__dirname, 'renderer', 'decoder.html')).then(() => win);
}

async function decodeCompressedAudio(bytes) {
  const win = await getDecoderWindow();
  const id = ++decoderSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      decoderWaiting.delete(id);
      reject(new Error('decode timed out'));
    }, DECODE_TIMEOUT_MS);
    decoderWaiting.set(id, { resolve, reject, timer });
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    win.webContents.send('decoder:request', id, ab);
  });
}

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
    return { path: kept[0], format: path.extname(kept[0]).slice(1), ...(ms ? { duration_ms: ms } : {}) };
  } catch (err) {
    log.warn('device-audio', `phone recording not kept: ${err && err.message ? err.message : err}`);
    return null;
  }
}

function deviceAudioDeps() {
  return {
    roots: () => DEVICE_INBOX_ROOTS,
    agentExists: async (name) => {
      const res = await fetch(`${REGISTRY_URL}/agents`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`backend answered HTTP ${res.status}`);   // unknown ≠ absent: retry later
      return Object.prototype.hasOwnProperty.call(await res.json(), name);
    },
    decode: (bytes) => decodeCompressedAudio(bytes),
    transcribe: async (pcm, agent) => {
      const language = getPrefs(agent).micLanguage;
      const text = await transcribeAudio(null, pcm, language && language !== 'auto' ? language : null);
      return text ? fixDictation(text) : text;
    },
    // A mic dictation of the target agent, exactly as its widget's mic
    // sends one (from = to = the agent, source human): the backend picks
    // the session unless the phone named one.
    deliver: async (clip, text, clips = [clip]) => {
      // via: the agent's spoken answer goes back to this phone, not the Mac.
      // A page on this Mac (`local-page`) is not a phone: its answer plays here.
      const local = clip.from === LOCAL_PAGE_ENV;
      const body = { message: text, to: clip.target.agent, source: 'human', from_agent: clip.target.agent, ...(local ? {} : { via: `device:${clip.from}` }) };
      if (clip.target.session) body.session = clip.target.session;
      const audio = clip.kept || keepDeviceClips(clip.target.agent, clips);
      if (audio) body.audio = audio;
      const res = await fetch(`${REGISTRY_URL}/agents/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
      const json = await res.json().catch(() => ({}));
      return res.ok && json.injected ? { ok: true } : { ok: false, error: json.detail || `HTTP ${res.status}` };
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
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(permission === 'media');
  });

  // Every agent this Mac ever gave a color, not only the widgets open now:
  // after a `las update` the friends of these agents on other Macs see the
  // real tone without anyone opening anything. Again later, for a backend
  // that came up after this app.
  mirrorAllColors();
  setTimeout(mirrorAllColors, 30000);

  createTray({ registryUrl: REGISTRY_URL, onSelectAgent: openWidget, onReload: () => reloadWidgets(), onQuit: () => app.quit() });
  bubbles = createBubbles({ sources: WIDGET_SOURCES, log, onAction: onBubbleAction });

  // System sleep/wake: the occlusion-expand/mosaic feature (see
  // the tile reconciler below) drives off document.visibilitychange,
  // which tracks real macOS window-occlusion notifications. Those go quiet for
  // the whole sleep duration, and a window that was already occluded going
  // into sleep gets no NEW occlusion notification on wake (same state as
  // before → no event) — so it can wake up stuck compact instead of
  // expanded/mosaic, even though it's still off-Space. Nudge every renderer to
  // re-read its actual visibilityState and re-apply immediately on resume,
  // instead of waiting on an occlusion event that may never re-fire.
  const resyncAllOcclusion = () => {
    for (const win of windows.values()) {
      if (!win.isDestroyed()) win.webContents.send('system:resume');
    }
  };
  powerMonitor.on('resume', resyncAllOcclusion);

  // Same class of bug as occlusion above, but for vortexia: connectVortexia's
  // retry chain is a chain of setTimeout(..., 3000)s, and Node timers don't
  // fire while the Mac is asleep — they queue up and fire in a burst on
  // wake, which is usually fine (confirmed live: a broker restart dropped
  // every widget's connection and they all reconnected together on the next
  // wake). But if a wake-time retry lands before the network/vortexia is
  // actually reachable, whatever's left of the chain up to that point can
  // go quiet — nothing schedules a NEW attempt beyond what was already
  // pending, so a client can just stay dead for the rest of the day
  // (confirmed live: DailyMonkey's connection died at 20:06 and never
  // recovered on its own, only fixed by manually restarting the app).
  // Same fix as above: force a fresh reconnect attempt on resume for any
  // window whose client is missing, plus a periodic sweep as insurance.
  const reconnectDeadVortexiaClients = () => {
    for (const [name, win] of windows) {
      if (win.isDestroyed()) continue;
      if (!vortexiaClients.has(name)) connectVortexia(name, win);
    }
  };
  powerMonitor.on('resume', reconnectDeadVortexiaClients);
  setInterval(reconnectDeadVortexiaClients, 5 * 60 * 1000);

  // Belt-and-suspenders beyond sleep/wake: sleep is the ONE case we can
  // detect and react to (powerMonitor above), but it's not the only way
  // macOS/Chromium's occlusion-notification delivery can go quiet — e.g.
  // rapid Space switching, Mission Control, or long idle stretches are all
  // unconfirmed but plausible ways the underlying push notifications could
  // silently stop arriving with no OS-level event this process gets to hook.
  // Rather than chase each one individually as it's reported, self-heal on a
  // timer: every few minutes, ask every renderer to re-read its OWN current
  // document.visibilityState (a live property, always accurate regardless of
  // whether the 'change' event fired) and re-apply. Cheap — a property read
  // per widget, a no-op when the applied state already matches (see
  // setOcclusionExpanded's early-return) — so this is pure insurance, not a
  // replacement for the event-driven paths above.
  setInterval(resyncAllOcclusion, 5 * 60 * 1000);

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
    // Every window of this instance shows the same two numbers.
    for (const win of windows.values()) {
      if (!win.isDestroyed()) win.webContents.send('tiles:changed', next);
    }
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
    for (const win of windows.values()) {
      if (!win.isDestroyed()) win.webContents.send('update:status', s);
    }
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

  const explicit = resolveInitialAgentNames(process.argv);
  if (explicit) {
    // A specific agent was named (via --agent=/cwd .las-agent.json) — deliberate,
    // opens even if inactive, same as `las widget NAME` from that agent's own
    // folder.
    for (const name of explicit) openWidget(name);
  } else {
    // Bulk "open everything" (`las start`'s plain launch, no args): inactive
    // agents must stay put away here — only a deliberate `las widget NAME`/
    // `las agent activate`, or the vortexia wake-enabled fallback, should
    // bring one back. See main.js's set_inactive/`agent:deactivate` comments.
    const agents = await fetchAgentsWhenRegistryUp();
    for (const name of Object.keys(agents).sort()) {
      if (!agents[name].inactive) openWidget(name);
    }
  }
}).catch((err) => {
  // Without this a throw here killed startup with no trace at all (uy-mac, 2026-09-15).
  log.error('startup', `whenReady handler threw: ${err && err.stack ? err.stack : err}`);
});

app.on('window-all-closed', () => {
  // Tray-resident app: stay alive with no windows open, same as the Swift
  // tray (agents can be reopened from the tray menu or via the protocol).
});

app.on('before-quit', async () => {
  for (const client of vortexiaClients.values()) {
    await client.close().catch(() => {});
  }
});
