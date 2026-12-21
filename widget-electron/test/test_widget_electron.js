'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function readSrc(...parts) {
  return fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
}

/**
 * Strip //, /* *\/ comments and string literals are NOT stripped (we still
 * want to catch actual "osascript" calls inside strings) — this only removes
 * comment text so explanatory prose ("we deliberately avoid AppleScript")
 * doesn't trip source-scanning assertions.
 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');
}

function extractFunctionBody(src, needle) {
  const start = src.indexOf(needle);
  assert.notEqual(start, -1, `could not find "${needle}"`);
  let depth = 0;
  let bodyStart = -1;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') {
      if (depth === 0) bodyStart = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(bodyStart, i + 1);
    }
  }
  throw new Error(`unbalanced braces after "${needle}"`);
}

/** Like extractFunctionBody, but returns the whole `function ...() {...}` text. */
function extractFunction(src, needle) {
  const start = src.indexOf(needle);
  assert.notEqual(start, -1, `could not find "${needle}"`);
  const body = extractFunctionBody(src, needle);
  return src.slice(start, src.indexOf(body, start) + body.length);
}

// ── single-instance lock ────────────────────────────────────────────────────

test('main.js requests the single-instance lock', () => {
  const src = readSrc('main.js');
  assert.match(src, /requestSingleInstanceLock\(\)/);
  assert.match(src, /app\.quit\(\)/, 'must quit when the lock is not obtained');
});

test('main.js claims the real localagentsociety:// scheme (post-cutover)', () => {
  const src = readSrc('main.js');
  const code = stripComments(src);
  assert.match(code, /PROTOCOL_SCHEME\s*=\s*['"`]localagentsociety['"`]/,
    'PROTOCOL_SCHEME must be the real scheme, not the pre-cutover -dev suffixed one');
  const devSchemeUsages = [...code.matchAll(/['"`]localagentsociety-dev['"`]/g)];
  assert.equal(devSchemeUsages.length, 0,
    'no code should reference the pre-cutover localagentsociety-dev scheme anymore');
});

// ── no IN-PROCESS Apple Events; spawned `osascript` is fine ─────────────────
//
// The historical incident this guards against was the retired Swift tray
// binary's IN-PROCESS NSAppleEventDescriptor calls losing their Apple Events
// TCC grant on every recompile (a code-signing identity problem specific to
// a compiled, frequently-rebuilt app bundle). Spawning the `osascript` CLI
// as a child process is a different mechanism: macOS attributes the
// automation permission to the stable `osascript` binary itself, not to
// this app, so rebuilding widget-electron never affects it — the backend
// (backend/main.py) has safely done exactly this all along for focus/
// terminal. So: ban NSAppleEventDescriptor (in-process) everywhere, and ban
// spawning `osascript` everywhere EXCEPT openTerminalAtPath's macOS branch
// in main.js, which is the one legitimate, reviewed use (a NEW Ghostty/iTerm2
// window at the agent's folder, for the "Open" button).

test('no in-process Apple Events anywhere in the app source', () => {
  const dirs = ['.', 'renderer', 'lib'];
  const offenders = [];
  for (const dir of dirs) {
    const abs = path.join(ROOT, dir);
    for (const entry of fs.readdirSync(abs)) {
      if (!/\.(js|html|css)$/.test(entry)) continue;
      const full = path.join(abs, entry);
      const content = stripComments(fs.readFileSync(full, 'utf8'));
      if (/NSAppleEventDescriptor/i.test(content)) {
        offenders.push(path.relative(ROOT, full));
      }
    }
  }
  assert.deepEqual(offenders, [], `found in-process Apple Events usage in: ${offenders.join(', ')}`);
});

test('osascript is only spawned from runOsascript in main.js, nowhere else', () => {
  const dirs = ['.', 'renderer', 'lib'];
  const offenders = [];
  for (const dir of dirs) {
    const abs = path.join(ROOT, dir);
    for (const entry of fs.readdirSync(abs)) {
      if (!/\.(js|html|css)$/.test(entry)) continue;
      const full = path.join(abs, entry);
      if (full === path.join(ROOT, 'main.js')) continue; // checked separately below
      const content = stripComments(fs.readFileSync(full, 'utf8'));
      if (/osascript|AppleScript/i.test(content)) {
        offenders.push(path.relative(ROOT, full));
      }
    }
  }
  assert.deepEqual(offenders, [], `found unexpected osascript/AppleScript references in: ${offenders.join(', ')}`);

  const mainSrc = stripComments(readSrc('main.js'));
  const body = extractFunctionBody(readSrc('main.js'), "function runOsascript(script, args = [])");
  assert.match(stripComments(body), /execFile\('osascript'/, 'runOsascript spawns the osascript CLI');
  const spawns = [...mainSrc.matchAll(/['"]osascript['"]/g)].length;
  assert.equal(spawns, 1, 'osascript must only be spawned inside runOsascript');
});

test('a map tile finds and closes a session through the backend, with the beacon passed as argv', () => {
  const mainSrc = readSrc('main.js');
  assert.match(mainSrc, /ipcMain\.handle\('agent:session-find'[\s\S]*?\/beacon`/);
  assert.match(mainSrc, /ipcMain\.handle\('agent:session-close'[\s\S]*?\/close`/);
  assert.match(mainSrc, /runOsascript\(GHOSTTY_FOCUS_TITLE_SCRIPT, \[json\.beacon\]\)/,
    'the beacon is an argument, never interpolated into the script');
  const map = readSrc('renderer', 'map.js');
  assert.match(map, /if \(action === 'find'\) return window\.las\.findSession\(agentName, item\.sid\);/);
  assert.match(map, /guard\([^;]*window\.las\.closeSession\(agentName, item\.sid\)/, 'closing goes through the security gate');
  assert.doesNotMatch(stripComments(map), /\bconfirm\(/, 'never a blocking dialog');
});

test('a detached session (ADR 0006) gets 📄 open-log instead of find, and only a session log can be opened', () => {
  assert.match(readSrc('renderer', 'map.js'), /if \(action === 'log'\) return window\.las\.openSessionLog\(item\.detached && item\.detached\.log\);/);
  assert.match(readSrc('preload.js'), /openSessionLog: \(logPath\) => ipcRenderer\.invoke\('agent:session-log', logPath\)/);
  const mainSrc = readSrc('main.js');
  assert.match(mainSrc, /ipcMain\.handle\('agent:session-log'[\s\S]*?path\.dirname\(resolved\) !== SESSION_LOG_DIR[\s\S]*?shell\.openPath\(resolved\)/);
});

// ── voice-selection hashing ──────────────────────────────────────────────────

const { hashString, hashIndex, pickVoice } = require('../lib/voiceHash');

test('hashString is a pure deterministic function of its input', () => {
  assert.equal(hashString('Alpha'), hashString('Alpha'));
  assert.notEqual(hashString('Alpha'), hashString('Beta'));
});

test('pickVoice is deterministic for a given agent name + locale + voice list', () => {
  const voices = [
    { name: 'V1', lang: 'en-US' },
    { name: 'V2', lang: 'en-GB' },
    { name: 'V3', lang: 'es-MX' },
  ];
  const a = pickVoice('AgentSmith', 'en-US', voices);
  const b = pickVoice('AgentSmith', 'en-US', voices);
  assert.deepEqual(a, b);
  assert.notEqual(a.voice, null);
  assert.match(a.voice.lang, /^en/);
});

test('pickVoice filters by language prefix, ignoring region', () => {
  const voices = [
    { name: 'EnUS', lang: 'en-US' },
    { name: 'EsMX', lang: 'es-MX' },
    { name: 'EsES', lang: 'es-ES' },
  ];
  const { voice } = pickVoice('Bot', 'es-ES', voices);
  assert.match(voice.lang, /^es/);
});

test('pickVoice falls back gracefully with a warning when no voice matches the locale', () => {
  const voices = [{ name: 'OnlyFrench', lang: 'fr-FR' }];
  const { voice, warning } = pickVoice('Bot', 'en-US', voices);
  assert.notEqual(voice, null);
  assert.match(warning, /falling back/i);
});

test('pickVoice handles an empty voice list without throwing', () => {
  const { voice, warning } = pickVoice('Bot', 'en-US', []);
  assert.equal(voice, null);
  assert.match(warning, /no voices/i);
});

test('hashIndex is stable across repeated calls and within bounds', () => {
  const list = ['a', 'b', 'c', 'd'];
  const idx = hashIndex('SomeAgentName', list);
  assert.equal(idx, hashIndex('SomeAgentName', list));
  assert.ok(idx >= 0 && idx < list.length);
});

// ── widget/ (Swift) retired ──────────────────────────────────────────────────
// The native Swift widget was deleted after this Electron app reached full
// parity with `las start`/`las widget`/`las stop` (see swift-widget-final git
// tag for the retired source, if it's ever needed again).

test('widget/ (Swift) has been removed — this Electron app is the sole widget', () => {
  const swiftDir = path.join(ROOT, '..', 'widget');
  assert.ok(!fs.existsSync(swiftDir));
});

// ── the map and global panel bridge (preload.js) ───────────────────────────

test('preload.js exposes exactly what the map and the global panel call on window.las, each to a channel main handles', () => {
  const preload = readSrc('preload.js');
  const exposed = [...preload.matchAll(/^ {2}([a-zA-Z]+):/gm)].map((m) => m[1]);
  const callers = ['map.js', 'global.js', 'society-views.js', 'society-model.js', 'map-model.js'].map((f) => readSrc('renderer', f));
  const used = new Set(callers.flatMap((src) => [...stripComments(src).matchAll(/\blas\.([a-zA-Z]+)\b/g)].map((m) => m[1])));
  for (const k of used) assert.ok(exposed.includes(k), `window.las.${k} is called but preload.js does not expose it`);
  for (const k of exposed) assert.ok(used.has(k), `preload.js exposes ${k}, nothing calls it`);
  for (const html of ['map.html', 'global.html']) assert.doesNotMatch(readSrc('renderer', html), /<script>(?!\s*<\/script>)/, `${html}: no inline script calling the bridge`);
  const main = readSrc('main.js');
  for (const m of preload.matchAll(/ipcRenderer\.(invoke|send)\('([^']+)'/g)) {
    const handled = main.includes(`ipcMain.handle('${m[2]}'`) || main.includes(`ipcMain.on('${m[2]}'`);
    assert.ok(handled, `main handles ${m[2]}`);
  }
  for (const m of preload.matchAll(/ipcRenderer\.on\('([^']+)'/g)) assert.ok(main.includes(`'${m[1]}'`), `something in main knows ${m[1]}`);
});

// ── a voice answer: recorded raw, sent as audio, never transcribed ──────────

test('LAS never transcribes: no Whisper, no transcription IPC, the old model cache is removed', () => {
  const main = stripComments(readSrc('main.js'));
  assert.doesNotMatch(main, /audio:transcribe|@xenova\/transformers|automatic-speech-recognition|dictation\/fix/);
  assert.match(main, /removeWhisperCache\(\);/);
  const pkg = JSON.parse(readSrc('package.json'));
  assert.equal(pkg.dependencies['@xenova/transformers'], undefined);
  assert.doesNotMatch(stripComments(readSrc('renderer', 'voice.js')), /transcribeAudio|blobToMono16kPCM|MediaRecorder|SpeechRecognition/);
});

test('a voice answer goes as an audio message through the backend, never into a terminal', () => {
  const main = readSrc('main.js');
  const handler = extractFunctionBody(main, "ipcMain.handle('voice:send-audio', async (_event, from, toName, audio, session) => {");
  assert.match(handler, /typeof audio\.path !== 'string'\) return \{ ok: false/, 'only a kept recording is sent');
  assert.match(handler, /return sendAudioMessage\(from, toName \|\| from, audio/);
  assert.match(main, /async function sendAudioMessage[\s\S]{0,600}\/agents\/\$\{encodeURIComponent\(toName\)\}\/audio`/);
  assert.doesNotMatch(stripComments(main), /ipcMain\.handle\('audio:send'/, 'the classic widget\'s path is gone');
  assert.doesNotMatch(readSrc('preload.js'), /audioBegin|sendAudio|transcribeAudio/, 'the map and global panel never record');
});

test('preload/main.js no longer expose the old speak-selftest-ok IPC channel (replaced by a real inbox ping)', () => {
  const preloadSrc = readSrc('preload.js');
  const mainSrc = readSrc('main.js');
  assert.doesNotMatch(preloadSrc, /speak-selftest-ok/);
  assert.doesNotMatch(mainSrc, /speak-selftest-ok/);
});

test('main.js holds two vortexia connections: LAS\'s voice (a viewer) and the phone clips\' mailbox — a typed reply reuses the voice one', () => {
  const src = readSrc('main.js');
  const matches = [...src.matchAll(/new VortexiaClient\(/g)];
  assert.equal(matches.length, 2, 'expected exactly two `new VortexiaClient(` call sites (connectVoice, startDeviceAudio)');
  assert.equal([...extractFunctionBody(src, 'async function connectVoice() {').matchAll(/new VortexiaClient\(/g)].length, 1);
  assert.equal([...extractFunctionBody(src, 'async function startDeviceAudio() {').matchAll(/new VortexiaClient\(/g)].length, 1);
  const send = extractFunctionBody(src, 'async function sendHumanMessage(fromName, toName, text, opts) {');
  assert.match(send, /const client = voiceClient;/, 'the fallback publish rides the voice connection');
  assert.match(send, /client\.sendConfirmed\(toName, text, \{ from: fromName, source: 'human' \}\)/, 'still on behalf of the agent, not as las-voice');
});

// ── "Open" button (replaced the command palette) ────────────────────────────

test('command palette is gone: no saved-command store or bridge methods remain', () => {
  const main = stripComments(readSrc('main.js'));
  const preload = stripComments(readSrc('preload.js'));
  for (const needle of ["'commands:get'", "'commands:set'", "'terminal:open'", 'function getCommands', 'function setCommands']) {
    assert.ok(!main.includes(needle), `main.js still has ${needle}`);
  }
  for (const needle of ['getCommands', 'setCommands', 'openTerminal:']) {
    assert.ok(!preload.includes(needle), `preload.js still exposes ${needle}`);
  }
});

test('DEFAULT_PREFS.openOrder defaults to terminal first, then folder, then the voice sessions', () => {
  const body = extractFunctionBody(readSrc('main.js'), 'const DEFAULT_PREFS = {');
  assert.match(body, /openOrder:\s*\['terminal',\s*'folder',\s*'claude-voice',\s*'codex-voice'\]/);
});

test('open menu: claude-voice / codex-voice open a voice session (no terminal) through the backend', () => {
  const src = readSrc('main.js');
  assert.match(src, /OPEN_ACTIONS = \['terminal', 'folder', 'claude-voice', 'codex-voice'\]/);
  const body = extractFunctionBody(src, "ipcMain.handle('agent:open', async (_event, name, action) => {");
  assert.match(body, /OPEN_VOICE_RUNTIMES\[action\][\s\S]{0,200}\/sessions\/voice/);
});

test('agent:open resolves the folder from the backend registry (never a typed cwd) and dispatches terminal / folder', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, "ipcMain.handle('agent:open', async (_event, name, action) => {");
  assert.match(body, /OPEN_ACTIONS\.includes\(action\)/, 'unknown actions must be rejected');
  assert.match(body, /await resolveAgentPath\(name\)/, 'the directory comes from the registry');
  assert.match(body, /shell\.openPath\(dir\)/, "'folder' reveals the directory via Electron's shell, no AppleScript");
  assert.match(body, /openTerminalAtPath\(dir\)/, "'terminal' opens a new terminal window at the directory");
  assert.doesNotMatch(body, /cwd/, 'no caller-supplied cwd is accepted');
  const resolver = extractFunctionBody(src, 'async function resolveAgentPath(name)');
  assert.match(resolver, /fetchAgents\(\)/);
  assert.match(resolver, /\.path/);
});

test('openTerminalAtPath opens a NEW WINDOW: Ghostty (preferred, via its scripting dictionary with an initial working directory), iTerm2 next, Terminal.app last', () => {
  const src = readSrc('main.js');
  assert.match(src, /TERMINAL_APP_CANDIDATES = \['Ghostty', 'iTerm', 'Terminal'\]/, 'Ghostty is this machine\'s default terminal; the rest are fallbacks in order');
  assert.match(src, /new window with configuration \{initial working directory:dir\}/, 'Ghostty must get a NEW WINDOW at the directory — `open -a Ghostty <dir>` only adds a tab to the frontmost window');
  const body = extractFunctionBody(src, 'function openTerminalAtPath(cwd) {');
  assert.match(body, /resolveTerminalApp\(\)/);
  assert.match(body, /GHOSTTY_NEW_WINDOW_SCRIPT/);
  assert.match(body, /ITERM_NEW_WINDOW_SCRIPT/);
  assert.match(body, /runOsascript\(script,\s*\[dir\]\)/, 'the directory is passed as an argv item, never interpolated into the script text');
  assert.match(body, /spawn\('open',\s*\['-a',\s*appName,\s*dir\]/, 'Terminal.app / custom apps open via `open -a <App> <dir>`');
  assert.doesNotMatch(src, /'-a',\s*'Ghostty'/, 'never `open -a Ghostty` (tab, not window)');
});

// ── packaging: the sibling vortexia checkout is a `file:` dependency, so
// `node_modules/vortexia` is a symlink to the WHOLE repo of a broker that is
// running while we build. Packing its live log (20MB and growing) and its
// mailbox snapshot shifted every asar data offset after them (seen twice on
// 2026-09-30: main.js began with the tail of another file, the app exited 1
// with no output). Its env file holds secrets, and its port file read from
// inside the asar would shadow the live port registry. Only src + package.json
// + its own node_modules belong in the bundle.

test('electron-builder never packs vortexia\'s live data, logs, secrets or port file', () => {
  const files = JSON.parse(readSrc('package.json')).build.files;
  assert.ok(files.some((f) => /^!node_modules\/vortexia\/\{[^}]*\blogs\b[^}]*\}\/\*\*\/\*$/.test(f)), 'logs/ excluded');
  assert.ok(files.some((f) => /^!node_modules\/vortexia\/\{[^}]*\bdata\b[^}]*\}\/\*\*\/\*$/.test(f)), 'data/ excluded');
  assert.ok(files.some((f) => f.startsWith('!node_modules/vortexia/{') && f.includes('vortexia.env') && f.includes('vortexia.port.json')), 'env + port file excluded');
});

// ── expand when hidden (retired Swift "Expand on space change") ────────────

test('growing makes the page click-through, shrinking restores the mouse', () => {
  const src = readSrc('main.js');
  assert.match(extractFunctionBody(src, 'function expandToTile(win, st) {'), /setIgnoreMouseEvents\(true/, 'grown face must be click-through: it can never block typing');
  assert.match(extractFunctionBody(src, 'function collapseFromTile(win, st) {'), /setIgnoreMouseEvents\(false\)/);
});

test('expandWhenHidden defaults to true, per explicit request (was off by default, matching the retired Prefs.expandOnSpaceChange default, until changed)', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'const DEFAULT_PREFS = {');
  assert.match(body, /expandWhenHidden:\s*true/);
});

// ── dictation language is a user setting, independent of the agent's TTS voice ─

test('micLanguage defaults to Spanish and is NOT derived from the agent\'s TTS voice locale', () => {
  const body = extractFunctionBody(readSrc('main.js'), 'const DEFAULT_PREFS = {');
  assert.match(body, /micLanguage:\s*['"`]es['"`]/);
  const end = extractFunctionBody(readSrc('renderer', 'voice.js'), 'async function endTake(send) {');
  assert.match(end, /prefs\.micLanguage && prefs\.micLanguage !== 'auto' \? prefs\.micLanguage : null/, 'the recording carries the dictation language hint');
  assert.doesNotMatch(end, /locale/, 'an agent can speak English while being dictated to in Spanish');
});

// ── backgroundThrottling:false only while grown, so the banner paints ──────

test('a page window keeps background throttling on by default (only a grown one turns it off)', () => {
  const src = readSrc('surfaces.js');
  const create = src.slice(src.indexOf('new BrowserWindow({'), src.indexOf('});', src.indexOf('new BrowserWindow({')));
  assert.doesNotMatch(create, /backgroundThrottling/);
});

test('backgroundThrottling goes off only while grown (so the banner paints off-Space) and back on when shrinking', () => {
  const src = readSrc('main.js');
  assert.match(extractFunctionBody(src, 'function expandToTile(win, st) {'), /setBackgroundThrottling\(false\)/);
  assert.match(extractFunctionBody(src, 'function collapseFromTile(win, st) {'), /setBackgroundThrottling\(true\)/);
});

// ── mosaic tiling for multiple occlusion-expanded widgets on one display ───
// Ported from the retired Swift widget's AppDelegate.mosaicTiles/
// applyMosaicLayout (swift-widget-final tag, tray.swift) — without this,
// several widgets going occlusion-expanded on the same screen at once just
// stack exactly on top of each other instead of tiling.

test('mosaic grouping key is (display, macOS Space), not display alone — every widget on the machine sharing one physical display must not be lumped into a single giant grid', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'function mosaicKeyFor(win, spaceId = spaces.getSpaceForWindow(win)) {');
  assert.match(body, /`\$\{displayId\}:\$\{spaceId/, 'key must combine displayId with spaceId, not displayId alone');
});

test('mosaicTiles returns the full work area for 0 or 1 windows, and non-overlapping tiles otherwise', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'function mosaicTiles(count, workArea, seed = 0) {');
  const fn = new Function(`function mosaicTiles(count, workArea, seed = 0) ${body} return mosaicTiles;`)();
  const area = { x: 0, y: 0, width: 1000, height: 800 };

  assert.deepEqual(fn(0, area), []);
  assert.deepEqual(fn(1, area), [{ x: 0, y: 0, width: 1000, height: 800 }]);

  // 2, 3, and even counts >=4 (full 2xN grid) cover the work area exactly;
  // an odd count >=4 (e.g. 5 = 2 cols x 3 rows) leaves one grid cell empty,
  // same as the ported Swift layout.
  for (const count of [2, 3, 4, 5, 6]) {
    const tiles = fn(count, area);
    assert.equal(tiles.length, count, `expected ${count} tiles`);
    const totalArea = tiles.reduce((sum, t) => sum + t.width * t.height, 0);
    if (count < 4 || count % 2 === 0) {
      assert.ok(
        Math.abs(totalArea - area.width * area.height) < 1,
        `tiles for count=${count} should exactly cover the work area, got total ${totalArea}`
      );
    }
    for (const t of tiles) {
      assert.ok(t.x >= area.x && t.y >= area.y, `tile out of bounds for count=${count}`);
      assert.ok(t.x + t.width <= area.x + area.width + 0.01, `tile overflows width for count=${count}`);
      assert.ok(t.y + t.height <= area.y + area.height + 0.01, `tile overflows height for count=${count}`);
    }
  }
});

test('mosaicTiles is deterministic per seed and uses whole pixels that meet exactly', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'function mosaicTiles(count, workArea, seed = 0) {');
  const fn = new Function(`function mosaicTiles(count, workArea, seed = 0) ${body} return mosaicTiles;`)();
  const area = { x: 0, y: 25, width: 1511, height: 957 };
  for (const count of [2, 3, 4, 5, 7]) {
    for (const seed of [0, 1, 2, 3, 4, 17]) {
      assert.deepEqual(fn(count, area, seed), fn(count, area, seed), 'same group, same layout — a re-layout never reshuffles');
      for (const t of fn(count, area, seed)) {
        for (const k of ['x', 'y', 'width', 'height']) assert.ok(Number.isInteger(t[k]), `fractional ${k} for count=${count}`);
      }
    }
  }
});

// ── the tile reconciler, run for real against fake windows and Spaces ──────
// The section of main.js from mosaicTiles to the face buttons is evaluated
// with stand-ins for the page windows, Electron's screen, lib/spaces.js and
// the log, so the decisions below are the shipped code's, not a re-statement.

function loadReconciler({ platform = 'darwin' } = {}) {
  const src = readSrc('main.js');
  const start = src.indexOf('function mosaicTiles(count, workArea, seed = 0) {');
  const end = src.indexOf('// ── face buttons: "Open"');
  const section = src.slice(start, end);
  const env = {
    surfaces: new Map(),       // name -> page window: the only windows the reconciler tiles
    prefs: new Map(),          // name -> prefs patch (getPrefs)
    spaceOf: new Map(),        // win -> space id (bigint) or null
    current: 1n,               // the Space the display shows
    logs: [],
    occlusionExpandedWindows: new Set(),
    collapsedBounds: new WeakMap(),
  };
  const spaces = {
    getSpaceForWindow: (w) => (env.spaceOf.has(w) ? env.spaceOf.get(w) : null),
    getCurrentSpaceForWindow: () => env.current,
  };
  const screen = { getDisplayMatching: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1000, height: 800 } }) };
  const log = { info: (c, m) => env.logs.push(['info', m]), warn: (c, m) => env.logs.push(['warn', m]), error: (c, m) => env.logs.push(['error', m]) };
  const fakeFs = { writeFileSync: () => {} };
  const make = new Function(
    'spaces', 'screen', 'log', 'fs', 'path', 'SESSION_LOG_PATH',
    'occlusionExpandedWindows', 'collapsedBounds', 'setTimeout', 'process', 'surfaces', 'getPrefs',
    `${section}\nreturn { reconcileTiles, tileStateOf, mosaicTiles, applyTileSettings, tileSettings, TILE_EXPAND_SETTLE_MS, TILE_COLLAPSE_SETTLE_MS, TILE_FLAP_MAX, TILE_SETTINGS_LIMITS };`
  );
  const api = make(spaces, screen, log, fakeFs, path, '/tmp/widget.log',
    env.occlusionExpandedWindows, env.collapsedBounds, () => 0, { platform }, env.surfaces, (name) => ({ ...(env.prefs.get(name) || {}) }));
  /** An agent's page on `space`. */
  env.add = (name, space, { stubborn = false, bounds: at = { x: 10, y: 10, width: 200, height: 120 } } = {}) => {
    let bounds = { ...at };
    const win = {
      agentName: name,
      isDestroyed: () => false,
      isVisible: () => true,
      getBounds: () => ({ ...bounds }),
      setBounds: (b) => { if (!stubborn) bounds = { ...b }; },
      setIgnoreMouseEvents: () => {},
      webContents: { setBackgroundThrottling: () => {}, send: () => {} },
    };
    env.surfaces.set(name, win);
    env.spaceOf.set(win, space);
    return win;
  };
  return { ...api, env };
}

/** Run the reconciler across `ms` of fake time in heartbeat steps. */
function runFor(r, fromMs, ms, step = 500) {
  let t = fromMs;
  for (; t <= fromMs + ms; t += step) r.reconcileTiles(t);
  return t;
}

test('reconciler: a page covered by another app on the CURRENT Space never grows (no Meet fight)', () => {
  const r = loadReconciler();
  const win = r.env.add('Wavi', 1n);                // on the Space being shown
  r.tileStateOf(win).reportedHidden = true;          // occluded — Meet's window on top
  runFor(r, 0, 60 * 1000);
  assert.equal(r.env.occlusionExpandedWindows.has(win), false, 'covered on screen must stay compact');
  assert.equal(r.env.logs.filter(([, m]) => /grow|shrink/.test(m)).length, 0, 'not a single grow/shrink');
});

test('reconciler: every page of an off-Space group gets its tile — late ones join the grid', () => {
  const r = loadReconciler();
  const a = r.env.add('bau', 2n);
  const b = r.env.add('coach', 2n);
  let t = runFor(r, 0, 5000);
  assert.ok(r.env.occlusionExpandedWindows.has(a) && r.env.occlusionExpandedWindows.has(b));
  assert.equal(a.getBounds().width * a.getBounds().height, 1000 * 800 / 2, 'two pages: each a half of the screen (the seed picks the split)');
  // two more pages show up on that Space later (stragglers)
  const c = r.env.add('billing', 2n);
  const d = r.env.add('dev-simulator', 2n);
  t = runFor(r, t, 5000);
  for (const w of [a, b, c, d]) {
    const bb = w.getBounds();
    assert.deepEqual([bb.width, bb.height], [500, 400], `${w.agentName} must fill its quarter of the screen, not stay small`);
  }
  const tiles = [a, b, c, d].map((w) => JSON.stringify(w.getBounds()));
  assert.equal(new Set(tiles).size, 4, 'four distinct tiles, no stacking');
});

test('reconciler: a page that follows the user from Space to Space never grows', () => {
  const r = loadReconciler();
  const page = r.env.add('Pulpo', 2n);
  page.follows = true;
  const other = r.env.add('Arca', 2n);
  runFor(r, 0, 5000);
  assert.ok(!r.env.occlusionExpandedWindows.has(page), 'it is on every desktop: never a sign of one');
  assert.ok(r.env.occlusionExpandedWindows.has(other));
  assert.deepEqual(other.getBounds(), { x: 0, y: 0, width: 1000, height: 800 }, 'and takes no tile from the others');
});

test('reconciler: a quick swipe away and back (shorter than the settle time) changes nothing', () => {
  const r = loadReconciler();
  const win = r.env.add('Pulpo', 1n);
  runFor(r, 0, 3000);
  r.env.current = 9n;                                       // swipe to another Space...
  runFor(r, 3500, r.TILE_EXPAND_SETTLE_MS - 1000);
  r.env.current = 1n;                                       // ...and straight back
  runFor(r, 3500 + r.TILE_EXPAND_SETTLE_MS, 10 * 1000);
  assert.equal(r.env.logs.filter(([, m]) => /grow|shrink/.test(m)).length, 0, 'no grow/shrink pump on a glance');
});

test('reconciler: grows after the settle time off-Space, shrinks after coming back', () => {
  const r = loadReconciler();
  const win = r.env.add('DataLake', 1n);
  r.env.current = 5n;
  let t = runFor(r, 0, r.TILE_EXPAND_SETTLE_MS + 1000);
  assert.ok(r.env.occlusionExpandedWindows.has(win));
  assert.deepEqual(win.getBounds(), { x: 0, y: 0, width: 1000, height: 800 }, 'alone on its Space: the full work area');
  r.env.current = 1n;
  runFor(r, t, r.TILE_COLLAPSE_SETTLE_MS + 1000);
  assert.ok(!r.env.occlusionExpandedWindows.has(win));
  assert.deepEqual(win.getBounds(), { x: 10, y: 10, width: 200, height: 120 }, 'back to its compact place');
});

test('reconciler: a tile macOS does not apply is retried and reported in the log (audit)', () => {
  const r = loadReconciler();
  const win = r.env.add('Luganense', 2n, { stubborn: true });
  runFor(r, 0, 10 * 1000);
  assert.ok(r.env.logs.some(([lvl, m]) => lvl === 'warn' && /not on its tile/.test(m)), 'a miss is logged');
  assert.ok(r.env.logs.some(([lvl, m]) => lvl === 'error' && /still off its tile/.test(m)), 'a persistent miss escalates once');
});

test('reconciler: without Space info, an occlusion fight latches compact instead of pumping forever', () => {
  const r = loadReconciler();
  const win = r.env.add('Monkey', null);                  // CGS unavailable → visibility fallback
  const st = r.tileStateOf(win);
  let t = 0;
  let grows = 0;
  for (let i = 0; i < 20; i++) {                           // grow makes it visible, shrink makes it hidden...
    st.reportedHidden = !r.env.occlusionExpandedWindows.has(win);
    t = runFor(r, t, 4000);
  }
  grows = r.env.logs.filter(([, m]) => /: grow/.test(m)).length;
  assert.ok(grows <= r.TILE_FLAP_MAX, `grew ${grows} times in a fight — must latch after ${r.TILE_FLAP_MAX}`);
  assert.ok(r.env.logs.some(([lvl, m]) => lvl === 'warn' && /staying compact/.test(m)), 'the latch is logged');
});

test('reconciler: on Windows a covered page never grows, and a grown one comes back to its place', () => {
  const r = loadReconciler({ platform: 'win32' });
  const win = r.env.add('System', null);                  // no Spaces on Windows
  const st = r.tileStateOf(win);
  st.reportedHidden = true;                               // covered by another app's window
  let t = runFor(r, 0, 60 * 1000);
  assert.equal(r.env.occlusionExpandedWindows.has(win), false, 'covered on Windows must stay compact');
  assert.deepEqual(win.getBounds(), { x: 10, y: 10, width: 200, height: 120 });
  // A widget left grown (by an older build) shrinks back even if Windows still says "hidden".
  r.env.collapsedBounds.set(win, win.getBounds());
  r.env.occlusionExpandedWindows.add(win);
  win.setBounds({ x: 0, y: 0, width: 1000, height: 800 });
  runFor(r, t, r.TILE_COLLAPSE_SETTLE_MS + 1000);
  assert.equal(r.env.occlusionExpandedWindows.has(win), false);
  assert.deepEqual(win.getBounds(), { x: 10, y: 10, width: 200, height: 120 }, 'back to its compact place');
});

test('reconciler: a page at icon size grows into its desktop\'s banner and comes back an icon, only with the setting on', () => {
  const r = loadReconciler();
  const win = r.env.add('Arca', 2n, { bounds: { x: 500, y: 400, width: 64, height: 64 } });   // off the Space being shown
  r.env.prefs.set('Arca', { expandWhenHidden: false });
  let t = runFor(r, 1_000_000, 10_000);
  assert.equal(win.getBounds().width, 64, 'setting off: it stays an icon');
  r.env.prefs.set('Arca', { expandWhenHidden: true });
  t = runFor(r, t, 10_000);
  assert.ok(win.getBounds().width > 500, 'setting on: the whole desktop');
  r.env.spaceOf.set(win, 1n);                            // the human is back on its Space
  runFor(r, t, 5_000);
  assert.deepEqual(win.getBounds(), { x: 500, y: 400, width: 64, height: 64 }, 'same icon, same place');
});

test('reconciler: the shrink delay is a live setting — raising it holds the banner longer', () => {
  const r = loadReconciler();
  const win = r.env.add('Tortuga', 1n);
  r.applyTileSettings({ collapseSettleMs: 5000 });
  r.env.current = 7n;
  let t = runFor(r, 0, r.TILE_EXPAND_SETTLE_MS + 1000);
  assert.ok(r.env.occlusionExpandedWindows.has(win), 'grown off-Space');
  r.env.current = 1n;
  t = runFor(r, t, 4000);
  assert.ok(r.env.occlusionExpandedWindows.has(win), 'still big: the raised shrink delay has not elapsed');
  runFor(r, t, 2000);
  assert.ok(!r.env.occlusionExpandedWindows.has(win), 'shrinks once it has');
});

test('tile settings: a patch is clamped to the limits, garbage is ignored, unknown keys dropped', () => {
  const r = loadReconciler();
  assert.deepEqual(r.applyTileSettings(null), { tickMs: r.tileSettings.tickMs, collapseSettleMs: r.tileSettings.collapseSettleMs }, 'null patch: unchanged');
  const out = r.applyTileSettings({ tickMs: '50', collapseSettleMs: 99999, bogus: 1, nested: { tickMs: 1 } });
  assert.equal(out.tickMs, r.TILE_SETTINGS_LIMITS.tickMs[0], 'too-low heartbeat (as a string) clamps up');
  assert.equal(out.collapseSettleMs, r.TILE_SETTINGS_LIMITS.collapseSettleMs[1], 'too-high shrink delay clamps down');
  assert.ok(!('bogus' in out) && !('nested' in out), 'only the known keys come back');
  const again = r.applyTileSettings({ tickMs: 'abc', collapseSettleMs: NaN });
  assert.deepEqual(again, out, 'non-numbers leave the settings as they were');
  assert.equal(r.applyTileSettings({ collapseSettleMs: 749.6 }).collapseSettleMs, 750, 'rounded to whole ms');
});

test('widget.log path: resolved from the checkout, never a hardcoded home directory', () => {
  const src = stripComments(readSrc('main.js'));
  assert.ok(!/\/Users\/[a-z]/.test(src), 'main.js must not hardcode any /Users/<name> path');
  assert.ok(src.includes('function findCheckoutRoot('), 'the checkout is located by walking up to its markers');
  assert.ok(src.includes("path.join(dir, 'start.sh')") && src.includes("path.join(dir, 'backend', 'main.py')"), 'markers are the repo\'s own files');
});

// ── speech bubbles (bubbles.js) ────────────────────────────────────────────

test('every file main.js requires, loads as a preload or as a page is on electron-builder\'s files whitelist (a missing one crashes or silences the packaged app)', () => {
  const files = JSON.parse(readSrc('package.json')).build.files;
  const listed = (rel) => files.some((f) => f === rel || (f.endsWith('/**/*') && rel.startsWith(f.slice(0, -4))));
  const src = stripComments(readSrc('main.js'));
  const wanted = new Set();
  for (const m of src.matchAll(/require\('\.\/([^']+)'\)/g)) wanted.add(m[1].endsWith('.js') ? m[1] : `${m[1]}.js`);
  // resolveWidgetSources' pick('a', 'b.js'): the checkout's copy, else the packaged one — which must exist.
  for (const m of src.matchAll(/pick\(([^)]+)\)/g)) {
    const parts = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
    if (parts.length) wanted.add(parts.join('/'));
  }
  for (const m of src.matchAll(/path\.join\(__dirname, '([^']+\.(?:js|html))'\)/g)) wanted.add(m[1]);
  for (const m of src.matchAll(/path\.join\(WIDGET_SOURCES\.rendererDir, '([^']+)'\)/g)) wanted.add(`renderer/${m[1]}`);
  for (const rel of ['preload.js', 'voice-preload.js', 'surface-preload.js', 'bubble-preload.js', 'pairing-preload.js', 'renderer/voice.html', 'renderer/bubble.html']) {
    assert.ok(wanted.has(rel), `${rel} was expected among main.js's files (the scan missed it)`);
  }
  for (const rel of wanted) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `${rel} is used by main.js but does not exist`);
    assert.ok(listed(rel), `${rel} is used by main.js but not in package.json build.files`);
  }
});

test('bubbles: stackPositions hugs the given screen edge and piles up from the bottom, newest lowest', () => {
  const src = readSrc('bubbles.js');
  const body = extractFunctionBody(src, 'function stackPositions(workArea, heights, side, width = BUBBLE_WIDTH) {');
  const fn = new Function('BUBBLE_WIDTH', 'BUBBLE_MARGIN', 'BUBBLE_BOTTOM', `function stackPositions(workArea, heights, side, width = BUBBLE_WIDTH) ${body} return stackPositions;`)(340, 10, 12);
  const area = { x: 100, y: 25, width: 1000, height: 800 };
  const right = fn(area, [80, 120], 'right');       // oldest first
  const bottom = 25 + 800 - 12;
  assert.deepEqual(right[1], { x: 100 + 1000 - 340 - 10, y: bottom - 120, width: 340, height: 120 }, 'the newest sits at the bottom');
  assert.equal(right[0].y, bottom - 120 - 10 - 80, 'the older one is pushed up above it plus the gap');
  const left = fn(area, [80], 'left');
  assert.equal(left[0].x, 110, 'left side: a margin in from the left edge');
});

test('bubbles: every speak LAS\'s voice hears is offered to the bubbles, remembered until it is spoken', () => {
  const src = readSrc('main.js');
  const hook = extractFunctionBody(src, 'async function connectVoice() {');
  assert.match(hook, /toVoice\('voice:speak', envelope\);\s*maybeBubble\(envelope\.to, envelope\);/, 'every forwarded speak is offered to the bubbles');
  const body = extractFunctionBody(src, 'function maybeBubble(name, envelope) {');
  assert.match(body, /envelope\.kind !== 'speak'\) return/, 'only what the agent says out loud');
  assert.match(body, /prefs\.speechBubbles === false\) return/, 'per-agent opt-out');
  assert.match(body, /if \(!getBubblesAll\(\)\) return/, 'the machine-wide switch, before anything else');
  assert.match(body, /seenSpeakIds/, 'a redelivered envelope never bubbles twice');
  assert.match(body, /pendingBubbles\.set\(envelope\.id/, 'an envelope is remembered, not shown: the bubble comes with the voice');
  assert.match(body, /!envelope\.id \|\| envelope\.muted\) \{[^}]*showBubble\(name, text\)/s, 'a muted agent\'s words bubble at once: no voice will ever ack them');
});

test('bubbles are a switch of their own, apart from muting: machine-wide in the store, set from any settings panel', () => {
  const src = readSrc('main.js');
  assert.match(src, /function getBubblesAll\(\) \{\s*return store\.get\('speechBubbles'\) !== false;/, 'on unless switched off');
  assert.match(src, /bubblesAll: \{ get: \(\) => getBubblesAll\(\), set: \(on\) => setBubblesAll\(on\) \}/, 'handed to the surfaces like the LAS volume');
  const surfaces = readSrc('surfaces.js');
  assert.match(surfaces, /bubbles: bubblesAll\.get\(\) \}/, 'the panel reads it with the prefs');
  assert.match(surfaces, /typeof patch\.bubbles === 'boolean'\) bubblesAll\.set\(patch\.bubbles\)/, 'and sets it with a patch, from any page');
  const panel = fs.readFileSync(path.join(__dirname, '..', '..', 'cli', 'panel.js'), 'utf8');
  assert.match(panel, /flip\(t\('Globos con lo que dicen', 'Bubbles with what they say'\)[^\n]*p\.bubbles !== false, on => shell\.set\(null, \{ bubbles: on \}\)/, 'the flip in the voices group');
  const voice = readSrc('renderer/voice.js');
  assert.match(voice, /if \(env\.muted\) return;/, 'the voice window never claims a silent envelope');
});

test('bubbles: anchored on the agent\'s page — beside it on its Space, toward its Space off it; no page, the main screen\'s right edge', () => {
  const src = readSrc('main.js');
  const fn = `function bubbleSpec(name, text) ${extractFunctionBody(src, 'function bubbleSpec(name, text) {')}`;
  const area = { x: 0, y: 0, width: 1000, height: 800 };
  const display = { id: 1, workArea: area };
  const primary = { id: 0, workArea: area };
  const make = (surfaces, order) => new Function('bubbles', 'getPrefs', 'surfaces', 'collapsedBounds', 'screen', 'spaces', `${fn}; return bubbleSpec;`)(
    {}, () => ({ color: '#123456', opacity: 0.7 }), surfaces, new WeakMap(),
    { getDisplayMatching: () => display, getPrimaryDisplay: () => primary },
    { getSpaceOrderForWindow: () => order, getSpaceForWindow: () => null, getCurrentSpaceForWindow: () => null });
  const page = (x) => ({ isDestroyed: () => false, getBounds: () => ({ x, y: 10, width: 100, height: 100 }), isVisible: () => true, isMinimized: () => false });
  const none = make(new Map(), null)('Arca', 'hi');
  assert.deepEqual([none.side, none.display, none.offSpace], ['right', primary, true], 'no page open: the bubble is all there is of the agent');
  const here = make(new Map([['Arca', page(50)]]), { index: 2, currentIndex: 2 })('Arca', 'hi');
  assert.deepEqual([here.side, here.offSpace], ['left', false], 'on its Space: on the side its page is');
  const right = make(new Map([['Arca', page(50)]]), { index: 3, currentIndex: 2 })('Arca', 'hi');
  assert.deepEqual([right.side, right.offSpace], ['right', true], 'its Space is to the right');
  const left = make(new Map([['Arca', page(900)]]), { index: 1, currentIndex: 2 })('Arca', 'hi');
  assert.deepEqual([left.side, left.offSpace], ['left', true]);
  assert.equal(here.color, '#123456');
});

test('bubbles: shown by the speak ack — at playing, or at skipped (muted); dropped on any other end of the turn', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'function bubbleOnSpeakAck(id, phase, reason, refused) {');
  const fn = new Function('pendingBubbles', 'showBubble', `function bubbleOnSpeakAck(id, phase, reason, refused) ${body} return bubbleOnSpeakAck;`);
  const run = (phase, reason, refused) => {
    const shown = [];
    const pending = new Map([['s1', { name: 'A', text: 'hi', at: 0 }]]);
    fn(pending, (n, t) => shown.push([n, t]))('s1', phase, reason, refused);
    return { shown, left: pending.size };
  };
  assert.deepEqual(run('playing', null, false), { shown: [['A', 'hi']], left: 0 });
  assert.deepEqual(run('skipped', 'muted', false), { shown: [['A', 'hi']], left: 0 }, 'a muted agent still says it, silently');
  assert.deepEqual(run('started', null, false), { shown: [], left: 1 }, 'started is not yet the voice');
  assert.deepEqual(run('playing', null, true), { shown: [], left: 0 }, 'refused by the speaker lock: no voice, no bubble');
  assert.deepEqual(run('skipped', 'playback-error', false), { shown: [], left: 0 });
  assert.deepEqual(run('done', null, false), { shown: [], left: 0 });
  const ack = extractFunctionBody(src, "ipcMain.handle('queue:ack', async (_event, id, phase, reason, durationMs) => {");
  assert.match(ack, /bubbleOnSpeakAck\(id, phase, reason/, 'the ack handler drives the bubbles');
});

test('bubbles: the actions go to the agent — its page (Space switch), LAS\'s voice records the answer, or the same human-message send as a dictation', () => {
  const src = readSrc('main.js');
  const fn = `function onBubbleAction(kind, name, payload) ${extractFunctionBody(src, 'function onBubbleAction(kind, name, payload) {')}`;
  const calls = [];
  const act = new Function('focusAgent', 'toVoice', 'sendHumanMessage', 'log', `${fn}; return onBubbleAction;`)(
    (n) => calls.push(['focus', n]), (...a) => calls.push(['voice', ...a]),
    async (...a) => { calls.push(['send', ...a]); return { ok: true }; }, { error: () => {} });
  act('open', 'Arca');
  act('hush', 'Arca');
  act('voice', 'Arca');
  act('mic-stop', 'Arca');
  act('mic-cancel', 'Arca');
  act('reply', 'Arca', { text: '  yes, go  ' });
  act('reply', 'Arca', { text: '   ' });
  assert.deepEqual(calls, [
    ['focus', 'Arca'],
    ['voice', 'voice:stop', 'Arca'],
    ['voice', 'voice:mic', 'start', 'Arca', null],
    ['voice', 'voice:mic', 'stop', 'Arca', null],
    ['voice', 'voice:mic', 'cancel', 'Arca', null],
    ['send', 'Arca', 'Arca', 'yes, go'],
  ], 'a voice answer never switches Space; a typed reply is a dictation: from the agent, to the agent, no session of its own');
  const focus = `function focusAgent(name) ${extractFunctionBody(src, 'function focusAgent(name) {')}`;
  const seen = [];
  const win = { isDestroyed: () => false, show: () => seen.push('show'), focus: () => seen.push('focus') };
  const focusAgent = new Function('surfaces', 'openAgent', 'app', 'log', `${focus}; return focusAgent;`)(
    new Map([['Arca', win]]), (n) => seen.push(`open ${n}`), { focus: () => seen.push('app') }, { info: () => {} });
  focusAgent('Arca');
  focusAgent('Pulpo');
  assert.deepEqual(seen, ['show', 'app', 'focus', 'open Pulpo'], 'its page focused (macOS switches Space); no page: it opens here');
  const bubblesSrc = readSrc('bubbles.js');
  assert.match(bubblesSrc, /state === 'listening' \|\| state === 'sending'/, 'sending holds the bubble like listening does');
  const micStatus = extractFunctionBody(bubblesSrc, 'function micStatus(agentName, state, detail) {');
  assert.match(micStatus, /!b\.voice/, 'only the bubble that asked shows the recording');
  assert.match(micStatus, /state === 'sent'[\s\S]*close\(b\)/, 'closes itself once sent');
  const arm = extractFunctionBody(bubblesSrc, 'function armTimer(b) {');
  assert.match(arm, /^\s*\{?\s*(\/\/[^\n]*\n\s*)*if \(b\.closing\) return;/, 'a hover after sent must not cancel the pending close (left a bubble nobody could dismiss)');
  assert.match(bubblesSrc, /case 'mic-cancel':[\s\S]*?close\(b\);\s*return;/, "the row's ✕ always closes the bubble, recording or not");
  assert.ok(fs.existsSync(path.join(ROOT, 'renderer', 'bubble.html')) && fs.existsSync(path.join(ROOT, 'bubble-preload.js')));
  assert.match(bubblesSrc, /showInactive\(\)/, 'a bubble never steals focus when it appears');
  assert.match(bubblesSrc, /setVisibleOnAllWorkspaces\(true/, 'it must show on the Space being looked at');
});

test('spaces.js exports the Space order reader, bound to CGSCopyManagedDisplaySpaces', () => {
  const src = readSrc('lib', 'spaces.js');
  assert.match(src, /CGSCopyManagedDisplaySpaces/);
  assert.match(src, /module\.exports = \{[^}]*getSpaceOrderForWindow/);
  const body = extractFunctionBody(src, 'function getSpaceOrderForWindow(win) {');
  assert.match(body, /releaseAll\(displays, \.\.\.keys\)/, 'the copied array and the created keys are released');
});

// ── protocol routing, reload, `las agent deactivate` ───────────────────────

test('handleProtocolUrl: reload → reloadPages (no name: all), close/rename → the page, default/reopen → openAgent', () => {
  const src = readSrc('main.js');
  const fn = `function handleProtocolUrl(rawUrl) ${extractFunctionBody(src, 'function handleProtocolUrl(rawUrl) {')}`;
  let calls = [];
  const rec = (tag) => (...a) => calls.push([tag, ...a]);
  const surfaces = new Map([['Open One', { isDestroyed: () => false }]]);
  const route = new Function('PROTOCOL_SCHEME', 'reloadPages', 'openGlobalMapWindow', 'surfaceWindows', 'HOME', 'openMapWindow', 'surfaces', 'openAgent',
    `${fn}; return handleProtocolUrl;`)('localagentsociety', rec('reload'), rec('global'),
    { open: rec('page'), replace: rec('replace'), close: rec('close'), rename: rec('rename') }, '~las', rec('map'), surfaces, rec('openAgent'));
  const go = (url) => { calls = []; route(url); return calls; };
  assert.deepEqual(go('localagentsociety://?action=reload'), [['reload', null]], 'no name: every page');
  assert.deepEqual(go('localagentsociety://Arca?action=reload'), [['reload', 'Arca']]);
  assert.deepEqual(go('localagentsociety://Arca?action=close'), [['close', 'Arca']]);
  assert.deepEqual(go('localagentsociety://Arca?action=rename&to=Barca'), [['rename', 'Arca', 'Barca']]);
  assert.deepEqual(go('localagentsociety://Arca?action=rename'), [], 'a rename with no new name does nothing');
  assert.deepEqual(go('localagentsociety://Arca?action=reopen'), [['openAgent', 'Arca']]);
  assert.deepEqual(go('localagentsociety://Minis%20App?action=open'), [['openAgent', 'Minis App']], 'the name is decoded');
  assert.deepEqual(go('localagentsociety://Arca'), [['openAgent', 'Arca']]);
  assert.deepEqual(go('localagentsociety://Arca?action=ensure'), [['openAgent', 'Arca']]);
  assert.deepEqual(go('localagentsociety://Open%20One?action=ensure'), [], 'ensure: an open page is left alone');
  assert.deepEqual(go('localagentsociety://Arca?action=page-replace'), [['replace', 'Arca']]);
  assert.deepEqual(go('localagentsociety://society?action=global'), [['global']]);
  assert.deepEqual(go('other://Arca'), []);
});

test('reloadPages reloads every page (or NAME\'s), and LAS\'s voice window only with all of them and never mid-recording', () => {
  const src = readSrc('main.js');
  const fn = `function reloadPages(name = null) ${extractFunctionBody(src, 'function reloadPages(name = null) {')}`;
  const page = (n) => ({ n, reloads: 0, isDestroyed: () => false, webContents: { reload() { page.log.push(n); } } });
  page.log = [];
  const surfaces = new Map([['A', page('A')], ['B', page('B')]]);
  const voiceWin = page('voice');
  const run = (name, recording) => {
    page.log = [];
    new Function('surfaces', 'voiceWin', 'recordingWindows', 'log', `${fn}; return reloadPages;`)(surfaces, voiceWin, new Set(recording), { info: () => {} })(name);
    return page.log;
  };
  assert.deepEqual(run(null, []), ['A', 'B', 'voice']);
  assert.deepEqual(run('B', []), ['B'], 'one page: the voice is left alone');
  assert.deepEqual(run(null, ['A']), ['A', 'B'], 'a reload never cuts a recording in progress');
  assert.deepEqual(run('Nope', []), []);
});

test('the voice, bubble, page and map files load from the checkout when there is one, else from the packaged copy', () => {
  const src = stripComments(readSrc('main.js'));
  assert.match(src, /preload: WIDGET_SOURCES\.voicePreloadPath/);
  assert.match(src, /preload: WIDGET_SOURCES\.preloadPath/, 'the map and the global panel');
  assert.match(src, /loadFile\(path\.join\(WIDGET_SOURCES\.rendererDir, 'voice\.html'\)\)/);
  const body = extractFunctionBody(src, 'function resolveWidgetSources() {');
  assert.match(body, /findCheckoutRoot\(\)/);
  assert.match(body, /path\.join\(__dirname, \.\.\.rel\)/, 'the packaged copy stays the fallback, file by file');
  assert.match(body, /rendererDir: path\.dirname\(pick\('renderer', 'voice\.html'\)\)/, 'the renderer dir is found by a file that exists');
  for (const k of ['voicePreloadPath', 'surfacePreloadPath', 'bubblePreloadPath']) assert.match(body, new RegExp(k));
});

test('agent:deactivate calls the backend inactive endpoint and closes the agent\'s page', () => {
  const src = readSrc('main.js');
  assert.match(src, /ipcMain\.handle\('agent:deactivate', async \(_event, name\) => deactivateAgent\(name\)\);/);
  assert.match(src, /ipcMain\.handle\('agent:close-widget', async \(_event, name\) => deactivateAgent\(name\)\);/, 'a friend\'s ✕ → close does the same');
  const body = extractFunctionBody(src, 'async function deactivateAgent(name) {');
  assert.match(body, /\/agents\/\$\{encodeURIComponent\(name\)\}\/inactive/, 'must POST to the inactive endpoint');
  assert.match(body, /method:\s*'POST'/);
  assert.match(body, /surfaceWindows\.close\(name\)/, 'its page closes');
});

// ── wake-enabled IPC handlers ────────────────────────────────────────────────

test('agent:set-wake-enabled toggles POST/DELETE on the wake-enabled endpoint based on the enabled flag', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, "ipcMain.handle('agent:set-wake-enabled', async (_event, name, enabled) => {");
  assert.match(body, /\/wake-enabled/);
  assert.match(body, /method:\s*enabled \? 'POST' : 'DELETE'/);
});

// ── inactive agents must NOT come back on a bulk/auto open ──────────────────
// `las start`'s plain launch (no args) hits the "open everything" branch;
// only a deliberate single-agent open (explicit --agent=/cwd .las-agent.json, or
// `las widget NAME`/wake-via-vortexia — neither goes through this branch)
// should ever open an inactive widget.

test('the bulk "open everything" startup branch restores the pages (restoreAll skips inactive agents)', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'app.whenReady().then(async () => {');
  const bulkBranch = body.slice(body.indexOf('} else {'));
  assert.match(bulkBranch, /const agents = await fetchAgentsWhenRegistryUp\(\);\s*forgetDeleted\(agents\);\s*surfaceWindows\.restoreAll\(agents\);/);
  assert.match(body.slice(0, body.indexOf('} else {')), /for \(const name of explicit\) openAgent\(name\);/, 'a named agent opens even if inactive');
});

test('visible and active are correlated: every deliberate open clears the inactive flag (and the archived one) remotely', () => {
  const src = readSrc('main.js');
  assert.match(src, /function clearInactiveRemote\(name\) \{[\s\S]*?method: 'DELETE'/, 'clearInactiveRemote must DELETE the inactive flag');
  assert.match(extractFunctionBody(src, 'function openAgent(name) {'), /clearInactiveRemote\(name\)/);
  const opened = src.slice(src.indexOf('onOpened: (name) => {'), src.indexOf('onOpened: (name) => {') + 400);
  assert.match(opened, /\/archived`, \{ method: 'DELETE' \}/);
  assert.match(opened, /clearInactiveRemote\(name\)/);
});

// ── local Kokoro TTS (replaces window.speechSynthesis) ──────────────────────

const { KOKORO_VOICES } = require('../lib/kokoroVoices');

test('KOKORO_VOICES only lists en-US/en-GB/es-ES voices, each with a unique name and a kokoroLang', () => {
  assert.ok(KOKORO_VOICES.length > 0);
  const names = new Set();
  for (const v of KOKORO_VOICES) {
    assert.match(v.lang, /^(en-US|en-GB|es-ES)$/, `unexpected lang "${v.lang}" for voice "${v.name}"`);
    assert.equal(typeof v.kokoroLang, 'string', `voice "${v.name}" must carry the kokoro-onnx lang code`);
    assert.equal(names.has(v.name), false, `duplicate voice name "${v.name}"`);
    names.add(v.name);
  }
});

test('every Spanish voice in KOKORO_VOICES maps to kokoroLang "es"', () => {
  const esVoices = KOKORO_VOICES.filter((v) => v.lang === 'es-ES');
  assert.ok(esVoices.length > 0, 'expected at least one Spanish voice');
  for (const v of esVoices) assert.equal(v.kokoroLang, 'es');
});

test('pickVoice resolves a real Kokoro voice id for an English-locale agent', () => {
  const { voice, warning } = pickVoice('SomeAgent', 'en-US', KOKORO_VOICES);
  assert.equal(warning, null);
  assert.ok(KOKORO_VOICES.some((v) => v.name === voice.name), 'resolved voice must come from the Kokoro pool');
});

test('main.js exposes a tts:synthesize IPC handler that calls the backend, not in-process ONNX', () => {
  const src = readSrc('main.js');
  assert.match(src, /ipcMain\.handle\('tts:synthesize'/);
  const body = extractFunctionBody(src, 'async function synthesizeSpeech(text, voiceId, lang, speed = 1) {');
  assert.match(body, /\$\{REGISTRY_URL\}\/tts\/synthesize/, 'synthesis must go through the backend, not kokoro-js/onnxruntime-node in this process');
  assert.doesNotMatch(stripComments(readSrc('main.js')), /kokoro-js/, 'kokoro-js must not be loaded in the Electron process (packaging conflict with onnxruntime-node — see backend/main.py instead)');
});

test("main.js's agent:info takes locale and tts_voice from the agent's own .las-agent.json", async () => {
  const src = readSrc('main.js');
  const legacy = src.slice(src.indexOf('const LEGACY_VOICE_LOCALES'), src.indexOf('});', src.indexOf('const LEGACY_VOICE_LOCALES')) + 3);
  const body = extractFunctionBody(src, 'async function fetchVoiceConfig(name) {');
  const speedOf = extractFunctionBody(src, 'function ttsSpeedOf(config) {');
  const make = (config, ok = true) => new Function('fetch', 'REGISTRY_URL',
    `${legacy}\nfunction ttsSpeedOf(config) ${speedOf}\nreturn async function fetchVoiceConfig(name) ${body};`)(
    async (url) => { assert.match(url, /\/agents\/Some%20One\/config$/); return { ok, json: async () => ({ config }) }; }, 'http://x');
  assert.deepEqual(await make({ locale: 'es-MX', tts_voice: ' em_alex+am_onyx ' })('Some One'), { locale: 'es-MX', ttsVoice: 'em_alex+am_onyx', ttsSpeed: 1 });
  // a file not yet normalized: the legacy macOS name still gives the language
  assert.deepEqual(await make({ voice: 'Jorge' })('Some One'), { locale: 'es-ES', ttsVoice: null, ttsSpeed: 1 });
  assert.deepEqual(await make({})('Some One'), { locale: 'en-US', ttsVoice: null, ttsSpeed: 1 });
  assert.deepEqual(await make({}, false)('Some One'), { locale: 'en-US', ttsVoice: null, ttsSpeed: 1 });
  // tts_speed: the agent's rate, within Kokoro's 0.5–2; anything else is normal speed
  assert.equal((await make({ tts_speed: 0.8 })('Some One')).ttsSpeed, 0.8);
  for (const bad of [0.2, 3, 'slow', null]) assert.equal((await make({ tts_speed: bad })('Some One')).ttsSpeed, 1);
  assert.match(src, /ipcMain\.handle\('agent:info', async \(_event, name\) => fetchVoiceConfig\(name\)\);/);
  assert.doesNotMatch(src, /\/voices\/\$\{encodeURIComponent\(voice\)\}/, 'no macOS voice-name lookup left');
});

// ── children: which connected session hears the mic (docs/adr/0005) ────────
// The target is the AGENT's choice, in its .las-agent.json, applied by the
// backend — never a window pref, never decided in this app.

test('the mic target is not a window pref: DEFAULT_PREFS has no micTarget', () => {
  const body = extractFunctionBody(readSrc('main.js'), 'const DEFAULT_PREFS = {');
  assert.doesNotMatch(body, /micTarget/);
});

test('vortexia:send goes through the backend /agents/send (source human, no session choice of its own) and falls back to a direct agent-inbox publish only when the backend is unreachable', () => {
  const body = extractFunctionBody(readSrc('main.js'), 'async function sendHumanMessage(fromName, toName, text, opts) {');
  assert.match(body, /\/agents\/send/);
  assert.match(body, /source: 'human'/);
  assert.doesNotMatch(body, /all_sessions|session: target/, 'the window never picks a session on its own — that is the agent\'s sessions.target, read by the backend');
  assert.match(body, /if \(opts && typeof opts\.session === 'string' && opts\.session\) body\.session = opts\.session;/, 'only an explicit pick (a society tile/row mic) names one session');
  const backendCall = body.indexOf('/agents/send');
  const direct = body.indexOf('client.sendConfirmed(toName, text');
  assert.ok(backendCall !== -1 && direct !== -1 && backendCall < direct, 'backend first, direct publish as the fallback');
  assert.match(body, /fallback_from/, 'reports when the configured target was not connected');
  assert.match(body, /reachedBackend/, 'any HTTP answer means the backend may have published: never republish');
  assert.match(body, /AbortSignal\.timeout\(SEND_TIMEOUT_MS\)/, 'a hung backend is bounded, and a timeout is an error, not a fallback');
});

test('agent:sessions reports an UNKNOWN policy (target: null) on failure; agent:config-sessions PATCHes .las-agent.json', () => {
  const body = extractFunctionBody(readSrc('main.js'), "ipcMain.handle('agent:sessions', async (_event, name) => {");
  assert.doesNotMatch(body, /target: 'default'/);
  assert.match(body, /target: null/);
  const patch = extractFunctionBody(readSrc('main.js'), "ipcMain.handle('agent:config-sessions', async (_event, name, patch) => {");
  assert.match(patch, /method: 'PATCH'/);
  assert.match(patch, /\/config`/);
  assert.match(patch, /sessions: patch/);
});

// ── speak-queue handshake: never two agents talking at once ────────────────
// The backend drainer (backend/main.py's _drain_one) publishes ONE speak
// envelope and blocks until LAS's voice window acks 'done'/'skipped'.
// Playback lives in this app, so the ack has to come from here — if any of
// these regress, the queue silently degrades back to publish-as-fast-as-
// you-can and overlapping voices (heard live 2026-09-28).

test('main.js forwards queue:ack to the backend as POST /queue/ack', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, "ipcMain.handle('queue:ack'");
  assert.match(body, /\/queue\/ack/);
  assert.match(body, /method:\s*'POST'/);
  assert.match(body, /JSON\.stringify\(\{\s*id,\s*phase,\s*reason/);
});

test('session titles: the map\'s 🙏 asks the intelligent sessions for one through the backend', () => {
  assert.match(readSrc('preload.js'), /requestSessionTitles: \(name\) => ipcRenderer\.invoke\('agent:request-session-titles', name\)/);
  const ipc = extractFunctionBody(readSrc('main.js'), "ipcMain.handle('agent:request-session-titles', async (_event, name) => {");
  assert.match(ipc, /\/sessions\/titles\/request`/);
  assert.match(ipc, /postBackend\(/);
  assert.match(extractFunctionBody(readSrc('main.js'), 'async function postBackend(urlPath, what, body)'), /method: 'POST'/);
});

// ── mute: cuts the clip in flight, not only the next one ───────────────────

test('muting stops the clip that is playing right now: one agent from anywhere, every agent with mute-all', () => {
  const src = readSrc('main.js');
  const fn = `function setPrefs(name, patch) ${extractFunctionBody(src, 'function setPrefs(name, patch) {')}`;
  const sent = [];
  const data = {};
  const told = [];
  const page = { isDestroyed: () => false, webContents: { send: (...a) => told.push(a) } };
  const setPrefs = new Function('getPrefs', 'store', 'mirrorColorToConfig', 'toVoice', 'surfaces', 'colorMirrors', `${fn}; return setPrefs;`)(
    (n) => ({ mute: false, ...(data[n] || {}) }), { set: (k, v) => { data[k.slice('agents.'.length)] = v; } }, () => {}, (...a) => sent.push(a), new Map([['Arca', page]]), new Map());
  setPrefs('Arca', { opacity: 0.5 });
  setPrefs('Arca', { mute: false });
  assert.deepEqual(sent, []);
  setPrefs('Arca', { mute: true });
  assert.deepEqual(sent, [['voice:stop', 'Arca']], 'only that agent\'s clip');
  assert.equal(told.length, 3, 'its page is told of every change, whoever made it');
  assert.deepEqual(told[0], ['prefs:changed', { mute: false, opacity: 0.5 }]);
  assert.match(extractFunctionBody(src, 'async function connectVoice() {'), /envelope\.kind === 'speak-stop'\) \{ toVoice\('voice:stop', null\); return; \}/, '`las mute`: any clip');
});

// ── mic gate: nothing speaks while anything records  ────────────────────────
//
// 2026-10-20: LAS voices played over the user's dictation and the agent
// misheard it; a long dictation may be impossible to repeat. While ANY
// window records, every clip pauses or waits — app-wide, and the backend's
// queue is held too. Nothing is dropped.

test('recording raises the app-wide mic gate: LAS\'s voice holds, the backend queue is held and renewed; stopping lowers it', () => {
  const main = readSrc('main.js');
  const fn = `function setMicRecording(name, recording) ${extractFunctionBody(main, 'function setMicRecording(name, recording) {')}`;
  const sent = [];
  const posted = [];
  let interval = null;
  const set = new Function('recordingWindows', 'log', 'toVoice', 'micGateHeld', 'postBackend', 'setInterval', 'clearInterval', 'MIC_HOLD_RENEW_MS',
    `let micHoldRenewTimer = null; ${fn}; return setMicRecording;`);
  const rec = new Set();
  const go = set(rec, { info: () => {} }, (...a) => sent.push(a), () => rec.size > 0, (p, _w, body) => posted.push([p, body.holding]),
    (cb) => { interval = cb; return 1; }, () => { interval = null; }, 10000);
  go('Arca', true);
  go('Pulpo', true);   // already held: nothing new
  go('Arca', false);
  go('Pulpo', false);
  assert.deepEqual(sent, [['voice:held', true], ['voice:held', false]]);
  assert.deepEqual(posted, [['/queue/hold', true], ['/queue/hold', false]]);
  assert.equal(interval, null, 'the renewal stops with the hold');
});

test('update notice: main polls the backend; the global panel reads it and checks now', () => {
  const mainSrc = readSrc('main.js');
  assert.match(mainSrc, /\/update\/status/);
  assert.match(mainSrc, /setInterval\(pollUpdate, UPDATE_POLL_MS\)/);
  assert.match(mainSrc, /globalMapWindow\.webContents\.send\('update:status', s\)/, 'an open global panel learns it at once');
  for (const ch of ['update:get', 'update:check']) assert.ok(mainSrc.includes(`ipcMain.handle('${ch}'`), ch);
  const preload = readSrc('preload.js');
  for (const fn of ['getUpdateStatus', 'checkUpdate', 'onUpdateStatus']) assert.ok(preload.includes(`${fn}:`), fn);
  assert.match(readSrc('renderer/global.html'), /id="updateCheck"/, 'Check now lives in the global panel');
  const global = readSrc('renderer/global.js');
  assert.match(global, /window\.las\.getUpdateStatus\(\)/);
  assert.match(global, /window\.las\.checkUpdate\(\)/);
});


test('no vocabulary fix: there is no transcript to repair', () => {
  assert.doesNotMatch(stripComments(readSrc('main.js')), /fixDictation|\/dictation\/fix/);
});


// ── a friend's color: its own tone, from its .las-agent.json ───────────────

test('an agent keeps a copy of its color in its .las-agent.json, so other Macs can see it; it gets one the first time it shows', () => {
  const main = readSrc('main.js');
  assert.match(extractFunctionBody(main, 'function setPrefs(name, patch)'), /mirrorColorToConfig\(name, patch\.color\)/);
  assert.match(extractFunctionBody(main, 'function openAgent(name) {'), /if \(!\(store\.get\(`agents\.\$\{name\}`\) \|\| \{\}\)\.color\) setPrefs\(name, \{ color: randomWidgetColor\(\) \}\)/);
  const mirror = extractFunctionBody(main, 'async function mirrorColorToConfig(name, color)');
  assert.match(mirror, /method: 'PATCH'/);
  assert.match(mirror, /JSON\.stringify\(\{ color \}\)/);
  assert.match(mirror, /config\.color === color\)\) return/, 'no write when the file already says so');
});

test('at launch the app writes every stored agent color to its file, open widget or not', () => {
  const main = readSrc('main.js');
  const all = extractFunctionBody(main, 'function mirrorAllColors()');
  assert.match(all, /store\.get\('agents'\)/);
  assert.match(all, /mirrorColorToConfig\(name, p\.color\)/);
  const ready = main.slice(main.indexOf('app.whenReady().then(async () => {'));
  assert.match(ready.slice(0, 3000), /mirrorAllColors\(\);\s*setTimeout\(mirrorAllColors, 30000\)/);
});

test('pin-only Spanish female blends are pinnable but never in the hash pool', () => {
  const { KOKORO_HASH_POOL } = require('../lib/kokoroVoices');
  const wanted = ['af_heart', 'af_bella', 'bf_emma', 'af_nicole', 'bf_isabella', 'af_sky',
    'af_aoede', 'af_kore', 'af_river', 'bf_alice', 'bf_lily'].map((b) => `ef_dora+${b}`);
  for (const id of wanted) {
    const v = KOKORO_VOICES.find((x) => x.name === id);
    assert.ok(v, `${id} must be pinnable`);
    assert.equal(v.kokoroLang, 'es');
    assert.equal(v.pinOnly, true);
    assert.ok(!KOKORO_HASH_POOL.includes(v), `${id} must stay out of the hash pool`);
  }
  // The hash pool is exactly the voices that were there before — no agent's hashed voice moves.
  assert.equal(KOKORO_HASH_POOL.length, KOKORO_VOICES.filter((v) => !v.pinOnly).length);
  assert.equal(KOKORO_HASH_POOL.length, 37, "the hashed pool keeps its 37 original voices");
  assert.match(readSrc('renderer', 'voice.js'), /voice\.pickVoice\(name, info\.locale \|\| 'en-US', voice\.hashPool \|\| voice\.voices\)/, 'a name hashes into the pool, never into a pin-only voice');
  assert.match(readSrc('voice-preload.js'), /hashPool: KOKORO_HASH_POOL/);
});

test('pin-only male Spanish blends: em_alex, em_santa and their blend with every English man', () => {
  const { KOKORO_HASH_POOL } = require('../lib/kokoroVoices');
  const men = KOKORO_VOICES.filter((v) => /^(am|bm)_[a-z]+$/.test(v.name)).map((v) => v.name);
  for (const base of ['em_alex', 'em_santa', 'em_alex+em_santa']) {
    for (const m of men) {
      const v = KOKORO_VOICES.find((x) => x.name === `${base}+${m}`);
      assert.ok(v, `${base}+${m} must be pinnable`);
      assert.equal(v.kokoroLang, 'es');
      assert.ok(v.pinOnly && !KOKORO_HASH_POOL.includes(v));
    }
  }
});

test('English pin-only pair blends widen the English pool for `las lang en`, spoken with the English phonemizer', () => {
  const { KOKORO_HASH_POOL } = require('../lib/kokoroVoices');
  const pairs = KOKORO_VOICES.filter((v) => /^(af|am|bf|bm)_[a-z]+\+(af|am|bf|bm)_[a-z]+$/.test(v.name));
  assert.equal(pairs.length, 78 + 105, 'every pair of English men (13) and of English women (15)');
  for (const v of pairs) {
    assert.ok(v.pinOnly && !KOKORO_HASH_POOL.includes(v), `${v.name} is pin-only`);
    assert.ok(v.kokoroLang.startsWith('en'), `${v.name} speaks English`);
  }
});

test('every synthesized speak is also shared with a paired phone, off the playback path', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const handler = src.slice(src.indexOf("ipcMain.handle('tts:synthesize'"), src.indexOf("ipcMain.handle('tts:synthesize'") + 600);
  assert.match(handler, /\n    shareSpeechWithDevices\(wav, String\(text \|\| ''\), speech\);/, 'not awaited: playback never waits for it');
  assert.match(src, /'\/usr\/bin\/afconvert', \['-f', 'm4af', '-d', 'aac'/);
});


test('main.js archives a whole agent from its ⤓, and ↩ from the global panel brings it back with its page', () => {
  const src = readSrc('main.js');
  const archive = src.slice(src.indexOf("ipcMain.handle('agent:archive-agent'"), src.indexOf("ipcMain.handle('agent:archived-agents'"));
  assert.match(archive, /\/agents\/\$\{encodeURIComponent\(name\)\}\/archived`, \{ method: 'POST' \}/);
  assert.match(archive, /surfaceWindows\.close\(name\)/, 'its page closes');
  const back = src.slice(src.indexOf("ipcMain.handle('agent:unarchive-agent'"), src.indexOf("ipcMain.handle('agent:unarchive-agent'") + 600);
  assert.match(back, /method: 'DELETE'/);
  assert.match(back, /openAgent\(name\)/, 'and its page opens again');
  const pre = readSrc('preload.js');
  for (const k of ['archiveAgent', 'unarchiveAgent']) assert.match(pre, new RegExp(`${k}:`));
  // The society's archive lives in the global panel; the map's Archive is the agent's own.
  assert.doesNotMatch(readSrc('renderer', 'map.js'), /getArchivedAgents|unarchiveAgent/, "the map's Archive lists only this agent's own archive");
  const global = readSrc('renderer', 'global.js');
  assert.match(global, /tree && tree\.archived/);
  assert.match(global, /window\.las\.unarchiveAgent\(a\.name\)/);
  assert.match(global, /window\.las\.deleteAgent\(a\.name\)/);
});

test('las map global opens the global panel from any folder, with the LAS-wide settings', () => {
  const src = readSrc('main.js');
  const route = src.slice(src.indexOf("if (action === 'global')"), src.indexOf('if (!name) return;'));
  assert.match(route, /openGlobalMapWindow\(\)/, 'routed before the agent name is required');
  assert.match(src, /win\.loadFile\(path\.join\(WIDGET_SOURCES\.rendererDir, 'global\.html'\)\)/);
  const cli = fs.readFileSync(path.join(__dirname, '..', '..', 'cli', 'commands', 'map.py'), 'utf8');
  assert.match(cli, /localagentsociety:\/\/society\?action=global/);
  for (const id of ['tileShrinkMs', 'tileTickMs', 'updateCheck', 'pairingOpen']) {
    assert.match(readSrc('renderer', 'global.html'), new RegExp(`id="${id}"`));
  }
  const pre = readSrc('preload.js');
  for (const k of ['getSocietyTree', 'deleteAgent', 'getTileSettings', 'setTileSettings']) assert.match(pre, new RegExp(`${k}:`));
});

test('a friend\'s ✕ in the map asks what to do', () => {
  assert.match(readSrc('renderer', 'map.js'), /V\.closeAgentTile\(item, agentName\)/);
  const views = readSrc('renderer', 'society-views.js');
  const flow = extractFunctionBody(views, 'async function closeAgentTile(item, owner) {');
  assert.match(flow, /choice === 'unfriend-archive'[\s\S]*linkFriend\(owner, item\.agent, false\)[\s\S]*archiveAgent\(item\.agent\)/);
  assert.match(flow, /choice === 'delete'[\s\S]*confirmPopup/, 'deleting asks once more');
});

test('map: Archive is a third choice next to Canvas/List, not a button in the tools pill', () => {
  const html = readSrc('renderer', 'map.html');
  const seg = html.slice(html.indexOf('id="layoutSeg"'), html.indexOf('</div>', html.indexOf('id="layoutSeg"')));
  assert.match(seg, /data-value="canvas"/);
  assert.match(seg, /data-value="list"/);
  assert.match(seg, /id="archiveBtn"[^>]*data-value="archive"[^>]*>Archive</);
  const tools = html.slice(html.indexOf('id="toolsPill"'), html.indexOf('</div>', html.indexOf('id="toolsPill"')));
  assert.doesNotMatch(tools, /archiveBtn|🗄/);
});

test('map: the 🎤 badge sits on the tile the mic talks to; dropping it moves sessions.target or sessions.mic_to', () => {
  const map = readSrc('renderer', 'map.js');
  const keys = extractFunctionBody(map, 'function micKeys()');
  assert.match(keys, /mic\.mic_to/, 'a friend holds it when mic_to names it');
  assert.match(keys, /isDefault/, 'an unconnected or default target falls back to the last-used session');
  const drop = extractFunctionBody(map, 'function dropMicOn(item)');
  assert.match(drop, /moveMic\(\{\s*mic_to:\s*item\.agent\s*\}\)/);
  assert.match(drop, /moveMic\(\{\s*target:[^}]*mic_to:\s*''\s*\}\)/);
  assert.match(map, /window\.las\.setSessionsConfig\(agentName,\s*patch\)/);
  assert.match(keys, /items\.find\(takesMic\)/, 'nothing marked: the first tile that can take it holds the mic');
  assert.doesNotMatch(readSrc('renderer', 'map.html'), /micHome/, 'the mic is picked up from a tile, never from a corner button');
  const takes = extractFunctionBody(map, 'function takesMic(item)');
  assert.match(takes, /registered === false/, 'an unregistered friend cannot take it');
});

test('🔇 on a speech bubble stops that agent\'s current message, without muting it', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'bubble.html'), 'utf8');
  assert.match(html, /id="hush"/);
  // UX: 🔊 while it speaks; pressed, it shows 🔇 with a red ring (state, not the action).
  assert.match(html, /id="hush"[^>]*>🔊</);
  assert.match(html, /act\('hush'\);\s*hush\.textContent = '🔇';\s*hush\.classList\.add\('hushed'\)/);
  assert.match(html, /\.circle\.hushed[^{]*\{[^}]*#d33/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'bubbles.js'), 'utf8'), /case 'hush':/);
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /kind === 'hush'[\s\S]{0,300}toVoice\('voice:stop', name\)/, 'LAS\'s voice stops that agent\'s clip only (test_voice.js)');
});

test('mic: a gate dies with the page that took it — closed, reloaded or crashed', () => {
  const src = readSrc('main.js');
  const h = extractFunctionBody(src, "ipcMain.handle('mic:recording', (event, name, recording) => {");
  assert.match(h, /micGateOwners\.set\(name, event\.sender\.id\)/);
  const w = extractFunctionBody(src, 'function watchGateOwner(wc) {');
  for (const ev of ['did-start-navigation', 'render-process-gone', 'destroyed']) assert.ok(w.includes(`'${ev}'`), ev);
  assert.match(extractFunctionBody(src, 'function releaseGatesOf(wcId, why) {'), /setMicRecording\(gate, false\)/);
});

test('mic: a dictation that starts off-Space brings a dictation bubble to the Space being looked at', () => {
  const src = readSrc('main.js');
  const h = extractFunctionBody(src, "ipcMain.on('mic:status', (_event, name, state, detail) => {");
  assert.match(h, /state === 'listening' && !bubbles\.hasDictation\(name\)/);
  assert.match(h, /spec\.offSpace/);
  assert.match(h, /bubbles\.showDictation\(spec\)/);
  assert.match(readSrc('renderer/bubble.html'), /state === 'listening'\) \{\s*document\.body\.classList\.add\('voice'\)/);
});

test('global ⚙: "Summarize after" reads and writes the backend queue settings', () => {
  assert.match(readSrc('renderer/global.html'), /id="summarizeAfter"/);
  assert.match(readSrc('renderer/global.js'), /setSpeechSettings\(\{ summarize_after: Number\(summarizeEl\.value\) \}\)/);
  const main = readSrc('main.js');
  assert.match(main, /ipcMain\.handle\('speech-settings:get'/);
  assert.match(main, /\/queue\/settings`, \{\s*method: 'PUT'/);
});

test('volume: holding 🔊 on a bubble opens one LAS-wide volume slider; the voice and every bubble follow it', () => {
  const V = require('../renderer/volume-slider.js');
  assert.equal(V.volumeFromX(50, 0, 100), 0.5);
  assert.equal(V.volumeFromX(-10, 0, 100), 0);
  assert.equal(V.volumeFromX(500, 0, 100), 1);
  const slider = readSrc('renderer/volume-slider.js');
  assert.match(slider, /e\.stopImmediatePropagation\(\)/, 'the click that ends a hold is swallowed');
  const bubble = readSrc('renderer/bubble.html');
  assert.match(bubble, /<script src="volume-slider\.js"><\/script>/);
  assert.match(bubble, /attachVolumeHold\(hush,/);
  const main = readSrc('main.js');
  const set = extractFunctionBody(main, 'function setAppVolume(v) {');
  assert.match(set, /store\.set\('appVolume', clean\)/);
  assert.match(set, /toVoice\('voice:volume', clean\)/, 'the clip playing follows it (test_voice.js)');
  assert.match(set, /bubbles\.broadcast\('app-volume', clean\)/);
});

test('volume slider hides by itself once a value is chosen, hover does not pin it', () => {
  const src = fs.readFileSync(path.join(ROOT, 'renderer', 'volume-slider.js'), 'utf8');
  assert.match(src, /const commit = async \(v\) => \{\s*show\(v\);\s*scheduleHide\(CHOSEN_MS\);/);
  assert.doesNotMatch(src, /pointerenter', \(\) => clearTimeout\(hideTimer\)/);
  assert.match(src, /window\.addEventListener\('blur'/);
});

test('one app per machine: no per-agent userData, so a launch from an agent folder never starts a second voice (joel-win, 2026-12-18)', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.doesNotMatch(main, /setPath\(\s*'userData'/);
  assert.match(main, /named = argv\.find\(\(a\) => a\.startsWith\('--agent='\)\)/, 'a second launch for an agent opens its page in the one app');
});
