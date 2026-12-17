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

// ── reopen destroys-and-recreates ───────────────────────────────────────────

test('reopenWidget destroys the existing window before creating a new one', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'function reopenWidget(name)');
  const destroyPos = body.indexOf('.destroy()');
  const createPos = body.indexOf('createWidgetWindow(name');
  assert.notEqual(destroyPos, -1, 'reopenWidget must call .destroy() on the existing window');
  assert.notEqual(createPos, -1, 'reopenWidget must call createWidgetWindow(name, ...)');
  assert.ok(
    destroyPos < createPos,
    'destroy() must happen before createWidgetWindow so the old window is gone before the new one is made (matches the Swift reopen-not-focus fix)'
  );
});

test('openWidget does NOT destroy an existing window (that would defeat single-instance dedup)', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'function openWidget(name)');
  assert.doesNotMatch(body, /\.destroy\(\)/);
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

test('the children menu finds and closes a session through the backend, with the beacon passed as argv', () => {
  const mainSrc = readSrc('main.js');
  assert.match(mainSrc, /ipcMain\.handle\('agent:session-find'[\s\S]*?\/beacon`/);
  assert.match(mainSrc, /ipcMain\.handle\('agent:session-close'[\s\S]*?\/close`/);
  assert.match(mainSrc, /runOsascript\(GHOSTTY_FOCUS_TITLE_SCRIPT, \[json\.beacon\]\)/,
    'the beacon is an argument, never interpolated into the script');
  const widgetSrc = readSrc('renderer/widget.js');
  assert.match(widgetSrc, /if \(row\.sid\) el\.append\(\.\.\.sessionActionButtons\(row\.sid, row\.detached\)\)/,
    'only session rows (not default/all) get find/close');
  assert.doesNotMatch(stripComments(widgetSrc), /\bconfirm\(/, 'close confirms with a second click, never a blocking dialog');
});

test('a detached session (ADR 0006) gets 📄 open-log instead of find, and only a session log can be opened', () => {
  const widgetSrc = readSrc('renderer/widget.js');
  assert.match(widgetSrc, /detached \? iconButton\('📄'[^)]*\(\) => window\.las\.openSessionLog\(detached\.log\)\)/);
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

// ── face buttons (restored from widget/tray.swift) ──────────────────────────

test('index.html renders all 5 face buttons (gear + 4, "open" in the retired palette\'s slot, "children" in the retired focus/scope slot; no 🧭 — a command is connected from a terminal with `las <command>`)', () => {
  const html = readSrc('renderer', 'index.html');
  for (const id of ['gear', 'open', 'speaker', 'mic', 'children']) {
    assert.match(html, new RegExp(`id="${id}"`), `missing button #${id}`);
  }
});

test('the ⌨ keyboard button sits next to the mic and sends exactly where a dictation goes', () => {
  const html = readSrc('renderer', 'index.html');
  assert.match(html, /id="keyboard"[^>]*>[^<]*<\/button>\s*<button id="mic"/, '⌨ must sit right before the mic');
  assert.match(html, /id="keyboardDrawer"[\s\S]*id="keyboardInput"/);
  const js = stripComments(readSrc('renderer', 'widget.js'));
  // Same path as the mic: the face ⌨ aims at nothing (null = the agent's own
  // inbox, its sessions.target picks the terminal); a society tile's ⌨ aims it.
  assert.match(js, /sendDictation\(keyboardDestination, text[,)]/);
  assert.match(js, /keyboardEl\.addEventListener\('click'[\s\S]{0,160}setKeyboardDestination\(null\)/);
  // Typing anywhere on the focused widget opens it — outside form fields, never on shortcuts.
  assert.match(js, /document\.addEventListener\('keydown'/);
  assert.match(js, /e\.metaKey \|\| e\.ctrlKey/);
  assert.match(js, /isFormField\(e\.target\)/);
});

test('the 🧹 clear button is gone from every layer (it never reached a terminal reliably)', () => {
  assert.doesNotMatch(readSrc('renderer', 'index.html'), /id="clear"/);
  assert.doesNotMatch(stripComments(readSrc('renderer', 'widget.js')), /getElementById\('clear'\)|writeToTty/);
  assert.doesNotMatch(stripComments(readSrc('preload.js')), /writeToTty|agent:tty-write/);
  assert.doesNotMatch(stripComments(readSrc('main.js')), /agent:tty-write/);
});

test('the focus/scope button and its TTY picker are gone from every layer (delivery is vortexia, not a TTY)', () => {
  assert.doesNotMatch(readSrc('renderer', 'index.html'), /id="focus"|ttyPicker|ttyList/);
  const widget = stripComments(readSrc('renderer', 'widget.js'));
  assert.doesNotMatch(widget, /focusAgent|getAgentTtys|pinTty|openTtyPicker/);
  const preload = stripComments(readSrc('preload.js'));
  assert.doesNotMatch(preload, /focusAgent|getAgentTtys|pinTty|agent:focus|agent:ttys|agent:pin-tty/);
  const main = stripComments(readSrc('main.js'));
  assert.doesNotMatch(main, /agent:focus|agent:ttys|agent:pin-tty/);
});

test('preload.js exposes the face-button bridge methods on window.las', () => {
  const src = readSrc('preload.js');
  for (const method of [
    'getAgentInfo',
    'vortexiaSend',
    'sendToSelf',
    'openAgent',
    'getDefaultTerminalApp',
    'getAgentSessions',
    'getAgentConfig',
    'setSessionsConfig',
  ]) {
    assert.match(src, new RegExp(`${method}\\s*:`), `preload.js missing window.las.${method}`);
  }
});

test('speaker button toggles the existing mute pref (no new pref key)', () => {
  const src = readSrc('renderer', 'widget.js');
  const body = extractFunctionBody(src, "speakerEl.addEventListener('click', async () => {");
  assert.match(body, /persist\(\s*\{\s*mute:\s*!prefs\.mute\s*\}\s*\)/);
});

test('the mic sends an audio message through the backend, never a direct write into the linked terminal', () => {
  const src = readSrc('renderer', 'widget.js');
  const body = extractFunctionBody(src, 'async function stopRecordingAndSend()');
  assert.match(body, /sendAudio\(destination, audio\)/);
  assert.match(extractFunctionBody(src, 'async function sendAudio(destination, audio)'), /window\.las\.sendAudio\(to, audio/);
  assert.doesNotMatch(body, /window\.las\.writeToTty/);
  const main = readSrc('main.js');
  assert.match(main, /async function sendAudioMessage[\s\S]{0,600}\/agents\/\$\{encodeURIComponent\(toName\)\}\/audio`/);
});

test('the mic does not double-log: the audio message loops back via the agent\'s own vortexia subscription', () => {
  const src = readSrc('renderer', 'widget.js');
  const body = extractFunctionBody(src, 'async function stopRecordingAndSend()');
  assert.doesNotMatch(body, /appendLogEntry\(/);
});

// ── mic dictation: local Whisper transcription (replaces the broken ────────
// Electron SpeechRecognition/webkitSpeechRecognition — see main.js's "audio
// transcription" section and widget.js's mic section for the full writeup.
// webkitSpeechRecognition is a cloud API tied to a Google key only official
// Chrome builds have; it cannot work in Electron under any configuration.

test('mic dictation no longer USES the broken SpeechRecognition/webkitSpeechRecognition API (comments explaining why it was replaced are fine)', () => {
  const src = stripComments(readSrc('renderer', 'widget.js'));
  assert.doesNotMatch(src, /webkitSpeechRecognition|window\.SpeechRecognition\b/,
    'SpeechRecognition has no working backend in Electron and must not be used');
});

test('LAS never transcribes: no Whisper, no transcription IPC, the old model cache is removed', () => {
  const main = stripComments(readSrc('main.js'));
  assert.doesNotMatch(main, /audio:transcribe|@xenova\/transformers|automatic-speech-recognition|dictation\/fix/);
  assert.match(main, /removeWhisperCache\(\);/);
  const pkg = JSON.parse(readSrc('package.json'));
  assert.equal(pkg.dependencies['@xenova/transformers'], undefined);
  assert.doesNotMatch(stripComments(readSrc('renderer', 'widget.js')), /transcribeAudio|blobToMono16kPCM|MediaRecorder/);
});

test('preload.js bridges the recording and the audio message, and no transcription', () => {
  const src = readSrc('preload.js');
  assert.match(src, /sendAudio: \(toName, audio, opts\) => ipcRenderer\.invoke\('audio:send'/);
  assert.match(src, /audioBegin\s*:/);
  assert.doesNotMatch(src, /transcribeAudio|onAudioStatus|audioWanted/);
});

test('the recording is raw: no echo cancellation, noise suppression or auto gain, the mic\'s own rate, 24-bit WAV', () => {
  const src = readSrc('renderer', 'widget.js');
  const cap = extractFunctionBody(src, 'async function startCapture()');
  assert.match(cap, /echoCancellation: false, noiseSuppression: false, autoGainControl: false/);
  assert.match(cap, /watch\.feed\(d\)/, 'the same samples feed the signal watchdog');
  assert.match(readSrc('main.js'), /h\.writeUInt16LE\(24, 34\)/);
});

test('stop keeps the recording and sends it; a cancel or an empty take sends nothing', () => {
  const src = readSrc('renderer', 'widget.js');
  const body = extractFunctionBody(src, 'async function stopRecordingAndSend()');
  assert.match(body, /const audio = await take\.stop\(!discard\)/);
  assert.match(body, /if \(discard\) \{[\s\S]*reportMic\('cancelled'\);\s*return;/);
  assert.match(body, /if \(!audio\) \{[\s\S]*return;/);
  assert.match(body, /reportMic\('sent', \{ audio: true/);
});

test('mic button has a distinct busy/sending visual state, separate from the recording (active) state', () => {
  const src = readSrc('renderer', 'widget.js');
  const body = extractFunctionBody(src, "function setMicState(next) {");
  assert.match(body, /micEl\.classList\.toggle\('active',\s*next === 'listening'\)/);
  assert.match(body, /micEl\.classList\.toggle\('busy',\s*next === 'sending'\)/);
});

test('mic recording has a max-duration safety net so a forgotten click-to-stop does not record forever', () => {
  const src = readSrc('renderer', 'widget.js');
  assert.match(src, /MAX_RECORDING_MS/);
  assert.match(src, /maxDurationTimer = setTimeout\(\(\) => \{[\s\S]*?stopRecordingAndSend\(\);[\s\S]*?\}, MAX_RECORDING_MS\);/);
});

test('mic recording schedules countdown beeps (halfway/10s/5s) before the max-duration cutoff, cleared on manual stop', () => {
  const src = readSrc('renderer', 'widget.js');
  assert.match(src, /scheduleCountdownBeeps/);
  assert.match(src, /MAX_RECORDING_MS \/ 2/);
  assert.match(src, /MAX_RECORDING_MS - 10000/);
  assert.match(src, /MAX_RECORDING_MS - 5000/);
  assert.doesNotMatch(src, /MAX_RECORDING_MS - 2000/);
  const stopBody = extractFunctionBody(src, 'async function stopRecordingAndSend() {');
  assert.match(stopBody, /clearCountdownTimers\(\)/);
});

test('double-clicking the mic runs a self-test (not a real recording), shows a floating toast, and on success pings its OWN inbox via sendToSelf (not a hardcoded TTS reply)', () => {
  const src = readSrc('renderer', 'widget.js');
  assert.match(src, /micEl\.addEventListener\('dblclick', \(\) => \{/);
  const testBody = extractFunctionBody(src, 'async function runMicSelfTest() {');
  assert.match(testBody, /getUserMedia/);
  assert.match(testBody, /showMicToast\('👍'\)/);
  assert.match(testBody, /window\.las\.sendToSelf\(agentName, MIC_SELFTEST_PING\)/);
  assert.doesNotMatch(src, /speakSelfTestOk/, 'the old hardcoded-TTS self-test path must be fully removed');
});

test('the mic self-test ping is a recognizable sentinel string a live session can pattern-match on to reply "OK"', () => {
  const src = readSrc('renderer', 'widget.js');
  assert.match(src, /const MIC_SELFTEST_PING = '\[las-mic-selftest\]/);
});

test('mic self-test waits for the actual "OK" reply before showing thumbs-up — mic capture alone only gets a neutral toast, not 👍', () => {
  const src = readSrc('renderer', 'widget.js');
  const testBody = extractFunctionBody(src, 'async function runMicSelfTest() {');
  // The success path must publish the ping, await a reply, and only THEN
  // show 👍 — not flash 👍 synchronously off of mic capture succeeding.
  assert.match(testBody, /showMicToast\('🎙️'\)/, 'capture-only feedback must not be the thumbs-up emoji');
  assert.match(testBody, /await window\.las\.sendToSelf\(agentName, MIC_SELFTEST_PING\)/);
  assert.match(testBody, /await waitForMicSelfTestReply\(MIC_SELFTEST_REPLY_TIMEOUT_MS\)/);
  // showMicToast('👍') must appear strictly after the await for the reply,
  // not before it (guards against reintroducing the old fire-and-forget bug).
  const sendIdx = testBody.indexOf('await window.las.sendToSelf(agentName, MIC_SELFTEST_PING)');
  const thumbsUpIdx = testBody.indexOf("showMicToast('👍')");
  assert.ok(sendIdx >= 0 && thumbsUpIdx >= 0 && thumbsUpIdx > sendIdx);
});

test('mic self-test shows thumbs-down (not thumbs-up) when no live session replies within the timeout', () => {
  const src = readSrc('renderer', 'widget.js');
  const testBody = extractFunctionBody(src, 'async function runMicSelfTest() {');
  assert.match(testBody, /if \(replied\) \{[\s\S]*?showMicToast\('👍'\);[\s\S]*?\} else \{[\s\S]*?showMicToast\('👎'\);/);
});

test('a mic-selftest-pong envelope resolves the pending self-test silently — no speak(), no appendLogEntry, no TTS — distinct from the audible "OK" speak-kind path', () => {
  const src = readSrc('renderer', 'widget.js');
  const handlerBody = extractFunctionBody(src, "window.las.onVortexiaMessage((envelope) => {");
  const pongMatch = handlerBody.match(/if \(envelope && envelope\.kind === 'mic-selftest-pong'\) \{([\s\S]*?)\n  \}\n  if \(envelope && envelope\.kind === 'speak'\)/);
  assert.ok(pongMatch, 'mic-selftest-pong branch must come before the speak-kind branch');
  const pongBranch = pongMatch[1];
  assert.doesNotMatch(pongBranch, /speak\(/, 'the silent mechanical pong must never trigger TTS');
  assert.doesNotMatch(pongBranch, /appendLogEntry/, 'the silent mechanical pong must not show a chat bubble');
  assert.match(pongBranch, /pendingMicSelfTestResolve\(true\)/);
});

test('waitForMicSelfTestReply resolves via a live-session "OK" speak-envelope reply, and stale timeouts from an overlapping earlier call cannot swallow a still-pending resolver', () => {
  const src = readSrc('renderer', 'widget.js');
  assert.match(src, /let pendingMicSelfTestResolve = null;/);
  assert.match(src, /envelope\.text\.trim\(\)\.toLowerCase\(\) === 'ok'/);
  const waitBody = extractFunctionBody(src, 'function waitForMicSelfTestReply(timeoutMs) {');
  assert.match(waitBody, /micSelfTestGeneration/, 'must guard against an overlapping earlier self-test\'s timeout nulling a newer pending resolver');
});

test('preload/main.js no longer expose the old speak-selftest-ok IPC channel (replaced by a real inbox ping)', () => {
  const preloadSrc = readSrc('preload.js');
  const mainSrc = readSrc('main.js');
  assert.doesNotMatch(preloadSrc, /speak-selftest-ok/);
  assert.doesNotMatch(mainSrc, /speak-selftest-ok/);
});

test('main.js vortexia:send handler resolves the sending agent from the window map (reuses the existing per-window VortexiaClient)', () => {
  const src = readSrc('main.js');
  const handler = extractFunctionBody(src, "ipcMain.handle('vortexia:send', async (event, toName, text, opts) => {");
  assert.match(handler, /nameForWindow\(win\)/);
  assert.match(handler, /return sendHumanMessage\(fromName, toName, text, opts\)/, 'the handler only resolves the sender; the send itself is shared with the speech bubbles');
  const body = extractFunctionBody(src, 'async function sendHumanMessage(fromName, toName, text, opts) {');
  assert.match(body, /vortexiaClients\.get\(fromName\)/);
});

test('main.js never opens a second vortexia connection for face-button sends (no new VortexiaClient construction outside connectVortexia)', () => {
  const src = readSrc('main.js');
  const matches = [...src.matchAll(/new VortexiaClient\(/g)];
  // One per widget window (connectVortexia), plus the system mailbox that
  // consumes a paired phone's clips (startDeviceAudio, lib/deviceAudio.js) —
  // a different identity (`las-device-audio`), never used for face buttons.
  assert.equal(matches.length, 2, 'expected exactly two `new VortexiaClient(` call sites (connectVortexia, startDeviceAudio)');
  assert.equal([...extractFunctionBody(src, 'async function connectVortexia(name, win) {').matchAll(/new VortexiaClient\(/g)].length, 1);
  assert.equal([...extractFunctionBody(src, 'async function startDeviceAudio() {').matchAll(/new VortexiaClient\(/g)].length, 1);
});

// ── "Open" button (replaced the command palette) ────────────────────────────

test('command palette is gone: no saved-command store, overlays or bridge methods remain', () => {
  const main = stripComments(readSrc('main.js'));
  const preload = stripComments(readSrc('preload.js'));
  const html = readSrc('renderer', 'index.html');
  const widget = stripComments(readSrc('renderer', 'widget.js'));
  for (const needle of ["'commands:get'", "'commands:set'", "'terminal:open'", 'function getCommands', 'function setCommands']) {
    assert.ok(!main.includes(needle), `main.js still has ${needle}`);
  }
  for (const needle of ['getCommands', 'setCommands', 'openTerminal:']) {
    assert.ok(!preload.includes(needle), `preload.js still exposes ${needle}`);
  }
  for (const needle of ['id="commands"', 'id="commandEdit"', 'id="terminal"']) {
    assert.ok(!html.includes(needle), `index.html still has ${needle}`);
  }
  for (const needle of ['renderCommandsList', 'openCommandEdit', 'window.las.getCommands', 'window.las.openTerminal(']) {
    assert.ok(!widget.includes(needle), `widget.js still has ${needle}`);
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
  assert.match(readSrc('renderer', 'widget.js'), /DEFAULT_OPEN_ORDER = \['terminal', 'folder', 'claude-voice', 'codex-voice'\]/);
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

test('open button: a plain click runs the FIRST entry of the (sanitized) openOrder', () => {
  const src = readSrc('renderer', 'widget.js');
  const body = extractFunctionBody(src, "openEl.addEventListener('click', () => {");
  assert.match(body, /runOpenAction\(currentOpenOrder\(\)\[0\]\)/);
  assert.match(body, /openLongPressFired/, 'the release of a long press must not also fire the default action');
  const run = extractFunctionBody(src, 'async function runOpenAction(action)');
  assert.match(run, /window\.las\.openAgent\(agentName,\s*action\)/);
});

test('open button: press-and-hold (and right-click) shows the menu instead of running anything', () => {
  const src = readSrc('renderer', 'widget.js');
  const down = extractFunctionBody(src, "openEl.addEventListener('mousedown', (e) => {");
  assert.match(down, /setTimeout\(/);
  assert.match(down, /showOpenMenu\(\)/);
  assert.match(down, /OPEN_LONG_PRESS_MS/);
  assert.doesNotMatch(down, /runOpenAction/);
  assert.match(src, /openEl\.addEventListener\('mouseup',\s*cancelOpenLongPress\)/);
  assert.match(src, /openEl\.addEventListener\('mouseleave',\s*cancelOpenLongPress\)/);
  const ctx = extractFunctionBody(src, "openEl.addEventListener('contextmenu', (e) => {");
  assert.match(ctx, /e\.preventDefault\(\)/);
  assert.match(ctx, /showOpenMenu\(\)/);
});

test('open menu: rows can be moved up/down and the new order persists as the openOrder pref', () => {
  const src = readSrc('renderer', 'widget.js');
  const render = extractFunctionBody(src, 'function renderOpenMenu()');
  assert.match(render, /moveOpenAction\(index,\s*index - 1\)/);
  assert.match(render, /moveOpenAction\(index,\s*index \+ 1\)/);
  assert.match(render, /index === 0 \? ' default' : ''/, 'the top row is marked as the default');
  const move = extractFunctionBody(src, 'async function moveOpenAction(from, to)');
  assert.match(move, /persist\(\{\s*openOrder:\s*order\s*\}\)/);
});

test('currentOpenOrder sanitizes the pref: drops unknown entries, collapses duplicates, appends missing actions', () => {
  const src = readSrc('renderer', 'widget.js');
  const fn = extractFunction(src, 'function currentOpenOrder()');
  const run = (openOrder) => new Function('prefs', `const DEFAULT_OPEN_ORDER = ['terminal', 'folder']; ${fn}; return currentOpenOrder();`)({ openOrder });
  assert.deepEqual(run(undefined), ['terminal', 'folder'], 'no pref -> default order');
  assert.deepEqual(run(['folder', 'terminal']), ['folder', 'terminal'], 'a reordered pref is honored');
  assert.deepEqual(run(['folder']), ['folder', 'terminal'], 'a missing action is appended');
  assert.deepEqual(run(['bogus', 'folder', 'folder', 'terminal']), ['folder', 'terminal'], 'unknown + duplicate entries are cleaned');
  assert.deepEqual(run('garbage'), ['terminal', 'folder'], 'a non-array pref falls back to the default');
});

// ── auto-expand for overlay panels (settings) ──────────────────────────────

test('main.js exposes an idempotent window:set-expanded handler that remembers collapsed bounds', () => {
  const src = readSrc('main.js');
  assert.match(src, /ipcMain\.on\('window:set-expanded'/);
  assert.match(src, /collapsedBounds/);
  assert.match(src, /expandedWindows/);
});

test('preload.js exposes setExpanded on window.las', () => {
  const src = readSrc('preload.js');
  assert.match(src, /setExpanded\s*:/);
});

test('gear button toggles settings mode: the settings drawer opens/closes and the gear shows pressed', () => {
  const src = readSrc('renderer', 'widget.js');
  assert.match(src, /gearEl\.addEventListener\('click',\s*\(\)\s*=>\s*setSettingsOpen\(!settingsOpen\)\)/);
  const body = extractFunctionBody(src, 'function setSettingsOpen(open, fromDrawer = false) {');
  assert.match(body, /openDrawer\('settings'\)/);
  assert.match(body, /closeDrawer\('settings'\)/);
  assert.match(body, /gearEl\.classList\.toggle\('active', open\)/, "gear must visually show 'pressed' while settings is open");
});

// ── drawers: one inline panel below the buttons, the window grows DOWN ────
// Per explicit request: no popovers floating over the log (unreadable on a
// translucent face), no separate settings UI — settings, the Open menu and
// the children menu are the same kind of thing, a drawer under the button
// bar, and the widget resizes itself down to show it.

test('settings, Open and children are drawers of one controller; exactly one open at a time', () => {
  const src = readSrc('renderer', 'widget.js');
  assert.match(src, /registerDrawer\('settings',\s*settingsEl/);
  assert.match(src, /registerDrawer\('open',\s*openMenuEl/);
  assert.match(src, /registerDrawer\('children',\s*childrenMenuEl/);
  const open = extractFunctionBody(src, 'function openDrawer(name) {');
  assert.match(open, /activeDrawer && activeDrawer !== name/, 'opening one closes the other');
  assert.match(open, /compactHeight = window\.innerHeight/, 'remembers the compact height before the first drawer');
  assert.match(extractFunctionBody(src, 'async function showChildrenMenu()'), /openDrawer\('children'\)/);
  assert.match(extractFunctionBody(src, 'async function showOpenMenu()'), /openDrawer\('open'\)/);
  assert.match(extractFunctionBody(src, 'function closeChildrenMenu()'), /closeDrawer\('children'\)/);
  assert.match(extractFunctionBody(src, 'function closeOpenMenu()'), /closeDrawer\('open'\)/);
});

test('a drawer grows the window by its own measured height and shrinks it back on close; re-renders re-fit', () => {
  const src = readSrc('renderer', 'widget.js');
  const fit = extractFunctionBody(src, 'function fitWindowToDrawer() {');
  assert.match(fit, /window\.las\.setExpanded\(true,\s*compactHeight \+ el\.offsetHeight \+ drawerSplitterEl\.offsetHeight \+ DRAWER_GAP_PX\)/);
  const close = extractFunctionBody(src, 'function closeDrawer(name) {');
  assert.match(close, /window\.las\.setExpanded\(false, face\)/, 'closing hands back the face height as it is now');
  assert.match(extractFunctionBody(src, 'async function moveOpenAction(from, to)'), /fitWindowToDrawer\(\)/, 'reordering re-renders the Open menu');
  assert.match(extractFunctionBody(src, 'async function showChildrenMenu()'), /fitWindowToDrawer\(\)/, 'the sessions list loads after the drawer opened');
  assert.doesNotMatch(stripComments(src), /SETTINGS_HEIGHT/, 'no fixed settings height any more — measured like every other drawer');
});

test('main.js grows the window down only (same x/y/width) and re-fits an already-expanded window', () => {
  const body = extractFunctionBody(readSrc('main.js'), "ipcMain.on('window:set-expanded', (event, expanded, height) => {");
  assert.match(body, /width: b\.width/, 'never changes the width');
  assert.doesNotMatch(body, /EXPANDED_WIDTH/);
  assert.match(body, /if \(expanded\) \{/, 'an expand while expanded re-fits instead of being ignored');
  assert.match(body, /if \(!expandedWindows\.has\(win\)\) \{\s*collapsedBounds\.set\(win, win\.getBounds\(\)\)/, 'compact bounds remembered once, on the first expand');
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

test('no drawer is a popover or an overlay: menus and settings sit in normal flow below the button bar', () => {
  const css = readSrc('renderer', 'widget.css');
  const openMenu = css.slice(css.indexOf('.open-menu {'), css.indexOf('.open-menu.hidden'));
  assert.doesNotMatch(openMenu, /position:\s*fixed/);
  assert.match(openMenu, /position:\s*relative/);
  const settings = css.slice(css.indexOf('.settings {'), css.indexOf('.settings.hidden'));
  assert.doesNotMatch(settings, /position:\s*fixed|100vw|100vh/);
  assert.match(settings, /flex:\s*none/, 'natural height, so it can be measured');
});

test('window:set-expanded accepts an optional height override, falling back to EXPANDED_HEIGHT', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, "ipcMain.on('window:set-expanded', (event, expanded, height) => {");
  assert.match(body, /height\s*\|\|\s*EXPANDED_HEIGHT/);
});

// ── expand when hidden (retired Swift "Expand on space change") ────────────

test('growing makes the window click-through, shrinking restores the mouse; the panel-expand always wins', () => {
  const src = readSrc('main.js');
  assert.match(extractFunctionBody(src, 'function expandToTile(win, st) {'), /setIgnoreMouseEvents\(true/, 'grown face must be click-through: it can never block typing');
  assert.match(extractFunctionBody(src, 'function collapseFromTile(win, st) {'), /setIgnoreMouseEvents\(false\)/);
  assert.match(extractFunctionBody(src, 'function reconcileTiles(now = Date.now()) {'), /expandedWindows\.has\(win\)/, 'must not fight the settings/commands panel');
});

test('expandWhenHidden defaults to true, per explicit request (was off by default, matching the retired Prefs.expandOnSpaceChange default, until changed)', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'const DEFAULT_PREFS = {');
  assert.match(body, /expandWhenHidden:\s*true/);
});

test('visibilitychange handler is debounced and gated by the expandWhenHidden pref', () => {
  const src = readSrc('renderer', 'widget.js');
  const body = extractFunctionBody(src, "document.addEventListener('visibilitychange', () => {");
  assert.match(body, /setTimeout/, 'expected a debounce so brief occlusion flickers do not trigger a resize cycle');
  assert.match(body, /prefs\.expandWhenHidden/);
});

// ── dictation language is a user setting, independent of the agent's TTS voice ─

test('micLanguage defaults to Spanish and is NOT derived from the agent\'s TTS voice locale', () => {
  const mainSrc = readSrc('main.js');
  const body = extractFunctionBody(mainSrc, 'const DEFAULT_PREFS = {');
  assert.match(body, /micLanguage:\s*['"`]es['"`]/);

  const widgetSrc = readSrc('renderer', 'widget.js');
  assert.match(widgetSrc, /prefs\.micLanguage/, 'expected the mic pipeline to read prefs.micLanguage');
  assert.doesNotMatch(
    widgetSrc,
    /languageHint\s*=\s*\(locale/,
    'dictation language must not be derived from the agent\'s TTS locale — an agent can speak English while being dictated to in Spanish'
  );
});

test('index.html exposes a dictation-language picker defaulting to Spanish', () => {
  const html = readSrc('renderer', 'index.html');
  assert.match(html, /id="micLanguage"/);
  assert.match(html, /<option value="es">/);
});

test('user-msg (mic dictation) bubble always carries a "mic" description', () => {
  const src = readSrc('renderer', 'widget.js');
  const appendLogEntryIdx = src.indexOf('function appendLogEntry(envelope, { speak } = {}) {');
  const nextFnIdx = src.indexOf('\nfunction ', appendLogEntryIdx + 1);
  const body = src.slice(appendLogEntryIdx, nextFnIdx === -1 ? undefined : nextFnIdx);
  assert.match(body, /desc\.className = 'desc'/);
  assert.match(body, /desc\.textContent = 'mic'/);
  const css = readSrc('renderer', 'widget.css');
  assert.match(css, /\.log \.entry\.user-msg \.desc \{/);
});

test('local-msg (this agent\'s own voice) has a centered gradient accent segment on the bubble\'s TOP edge, half its width, no icon', () => {
  const css = readSrc('renderer', 'widget.css');
  assert.match(css, /\.log \.entry\.local-msg \.bubble::before \{[^}]*width:\s*50%/s);
  assert.match(css, /\.log \.entry\.local-msg \.bubble::before \{[^}]*left:\s*25%/s);
  assert.match(css, /\.log \.entry\.local-msg \.bubble::before \{[^}]*linear-gradient\(to right, transparent/s);
  assert.match(css, /\.log \.entry\.local-msg \.bubble \{[^}]*max-width:\s*92%/s);
  assert.doesNotMatch(css, /agent-icon/);
  const jsSrc = readSrc('renderer', 'widget.js');
  assert.doesNotMatch(jsSrc, /agent-icon/);
});

test('local-msg accent segment color is tied to the widget\'s own color (--local-accent), not the neutral --bubble-tint', () => {
  const jsSrc = readSrc('renderer', 'widget.js');
  assert.match(jsSrc, /--local-accent['"]?,\s*darkenHexToRgba\(color/);
  const css = readSrc('renderer', 'widget.css');
  assert.match(css, /\.log \.entry\.local-msg \.bubble::before \{[^}]*var\(--local-accent/s);
});

test('log entries have breathing room between bubbles (margin-bottom on .entry)', () => {
  const css = readSrc('renderer', 'widget.css');
  assert.match(css, /\.log \.entry \{[^}]*margin-bottom:\s*6px/s);
});

test('external-msg always renders a name chip tinted with the SENDER\'s own widget color (not this widget\'s), fetched via getPrefs', () => {
  const src = readSrc('renderer', 'widget.js');
  const appendLogEntryIdx = src.indexOf('function appendLogEntry(envelope, { speak } = {}) {');
  const nextFnIdx = src.indexOf('\nfunction ', appendLogEntryIdx + 1);
  const body = src.slice(appendLogEntryIdx, nextFnIdx === -1 ? undefined : nextFnIdx);
  assert.match(body, /chip\.className = 'from-chip'/);
  assert.match(body, /chip\.textContent = envelope\.from/);
  assert.match(body, /getAgentColor\(envelope\.from\)/);
  const css = readSrc('renderer', 'widget.css');
  assert.match(css, /\.log \.entry\.external-msg \.from-chip \{/);
});

test('user-msg and external-msg bubbles have no triangular tail — instead a square corner (pointing at their desc/chip) plus a radial gradient anchored there', () => {
  const css = readSrc('renderer', 'widget.css');
  assert.doesNotMatch(css, /clip-path:\s*polygon/, 'no more triangle clip-path tails');
  assert.match(css, /\.log \.entry\.user-msg \.bubble \{[^}]*border-radius:\s*12px 12px 0 12px/s);
  assert.match(css, /\.log \.entry\.external-msg \.bubble \{[^}]*border-radius:\s*12px 12px 12px 0/s);
  assert.match(css, /\.log \.entry\.user-msg \.bubble::after \{[^}]*radial-gradient\(circle at 100% 100%/s);
  assert.match(css, /\.log \.entry\.external-msg \.bubble::after \{[^}]*radial-gradient\(circle at 0% 100%/s);
});

test('external-msg name chip has a square top-left corner matching the bubble\'s square corner, sharing the same left inset (no extra margin)', () => {
  const css = readSrc('renderer', 'widget.css');
  assert.match(css, /\.log \.entry\.external-msg \.from-chip \{[^}]*border-radius:\s*0 999px 999px 999px/s);
  assert.doesNotMatch(css, /\.log \.entry\.external-msg \.from-chip \{[^}]*margin-left/s);
});

test('own dictation (self-send: from===to===agentName, source==="human") is labeled as the user, not the agent\'s own name', () => {
  // Not using extractFunctionBody here: appendLogEntry's own signature
  // contains braces in its destructured param ({ speak } = {}), which
  // confuses that helper's brace-balancing (it'd stop at the param's `{}`,
  // never reaching the real function body). Simple substring checks instead.
  const src = readSrc('renderer', 'widget.js');
  const appendLogEntryIdx = src.indexOf('function appendLogEntry(envelope, { speak } = {}) {');
  assert.notEqual(appendLogEntryIdx, -1, 'could not find appendLogEntry');
  const nextFnIdx = src.indexOf('\nfunction ', appendLogEntryIdx + 1);
  const body = src.slice(appendLogEntryIdx, nextFnIdx === -1 ? undefined : nextFnIdx);
  assert.match(body, /isOwnDictation/);
  assert.match(body, /source\s*===\s*['"`]human['"`]/);
});

// ── all face buttons in one bottom row (gear moved down on request) ────────

test('gear button lives inside .buttonbar, not floating separately at the top', () => {
  const html = readSrc('renderer', 'index.html');
  const barIdx = html.indexOf('class="buttonbar"');
  assert.notEqual(barIdx, -1, 'could not find .buttonbar');
  const barEndIdx = html.indexOf('</div>\n\n', barIdx); // buttonbar's closing div
  const barSection = html.slice(barIdx, barEndIdx === -1 ? undefined : barEndIdx);
  assert.match(barSection, /id="gear"/, 'gear button must be inside .buttonbar');
});

test('no CSS rule positions a face button absolutely at the top (all six sit in the bottom flex row)', () => {
  const css = readSrc('renderer', 'widget.css');
  assert.doesNotMatch(css, /^\.gear\s*\{/m, '.gear should no longer exist as a standalone top-positioned rule');
});

// ── backgroundThrottling:false so "expand when hidden" actually paints ─────

test('backgroundThrottling is NOT disabled unconditionally at window creation — it must stay on by default so occlusion detection keeps working', () => {
  // Confirmed live, twice: `backgroundThrottling: false` set unconditionally
  // in the BrowserWindow constructor DOES let a resize while occluded
  // actually paint — but it also stops document.visibilitychange from ever
  // firing 'hidden' at all (zero events across a real Space switch), since
  // Chromium's occlusion-based throttling and Page Visibility reporting
  // share the same underlying signal. Detection must stay on by default;
  // see the next test for the correct dynamic approach.
  const src = readSrc('main.js');
  const start = src.indexOf('function createWidgetWindow(name');
  assert.notEqual(start, -1, 'could not find createWidgetWindow');
  const end = src.indexOf('\nfunction ', start + 1);
  const body = src.slice(start, end === -1 ? undefined : end);
  assert.doesNotMatch(body, /webPreferences:\s*\{[^}]*backgroundThrottling:\s*false/s);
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
// with stand-ins for Electron (windows, screen, ipcMain), lib/spaces.js and
// the log, so the decisions below are the shipped code's, not a re-statement.

function loadReconciler({ platform = 'darwin' } = {}) {
  const src = readSrc('main.js');
  const start = src.indexOf('function mosaicTiles(count, workArea, seed = 0) {');
  const end = src.indexOf('// ── face buttons: "Open"');
  const section = src.slice(start, end);
  const env = {
    windows: new Map(),
    surfaces: new Map(),
    spaceOf: new Map(),        // win -> space id (bigint) or null
    current: 1n,               // the Space the display shows
    logs: [],
    occlusionExpandedWindows: new Set(),
    collapsedBounds: new WeakMap(),
    expandedWindows: new WeakSet(),
  };
  const spaces = {
    getSpaceForWindow: (w) => (env.spaceOf.has(w) ? env.spaceOf.get(w) : null),
    getCurrentSpaceForWindow: () => env.current,
  };
  const screen = { getDisplayMatching: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1000, height: 800 } }) };
  const log = { info: (c, m) => env.logs.push(['info', m]), warn: (c, m) => env.logs.push(['warn', m]), error: (c, m) => env.logs.push(['error', m]) };
  const ipcMain = { on: () => {} };
  const fakeFs = { writeFileSync: () => {} };
  const make = new Function(
    'windows', 'spaces', 'screen', 'log', 'ipcMain', 'BrowserWindow', 'fs', 'path', 'SESSION_LOG_PATH',
    'occlusionExpandedWindows', 'collapsedBounds', 'expandedWindows', 'setTimeout', 'process', 'surfaces', 'getPrefs',
    `${section}\nreturn { reconcileTiles, tileStateOf, mosaicTiles, applyTileSettings, tileSettings, TILE_EXPAND_SETTLE_MS, TILE_COLLAPSE_SETTLE_MS, TILE_FLAP_MAX, TILE_SETTINGS_LIMITS };`
  );
  const api = make(env.windows, spaces, screen, log, ipcMain, {}, fakeFs, path, '/tmp/widget.log',
    env.occlusionExpandedWindows, env.collapsedBounds, env.expandedWindows, () => 0, { platform }, env.surfaces, () => ({}));
  env.add = (name, space, { stubborn = false } = {}) => {
    let bounds = { x: 10, y: 10, width: 200, height: 120 };
    const win = {
      agentName: name,
      isDestroyed: () => false,
      isVisible: () => true,
      getBounds: () => ({ ...bounds }),
      setBounds: (b) => { if (!stubborn) bounds = { ...b }; },
      setIgnoreMouseEvents: () => {},
      setOpacity: () => {},
      webContents: { setBackgroundThrottling: () => {}, send: () => {} },
    };
    env.windows.set(name, win);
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

test('reconciler: a widget covered by another app on the CURRENT Space never grows (no Meet fight)', () => {
  const r = loadReconciler();
  const win = r.env.add('Wavi', 1n);                // on the Space being shown
  r.tileStateOf(win).reportedHidden = true;          // Chromium says "occluded" — Meet's window on top
  runFor(r, 0, 60 * 1000);
  assert.equal(r.env.occlusionExpandedWindows.has(win), false, 'covered on screen must stay compact');
  assert.equal(r.env.logs.filter(([, m]) => /grow|shrink/.test(m)).length, 0, 'not a single grow/shrink');
});

test('reconciler: every widget of an off-Space group gets its tile — late ones join the grid', () => {
  const r = loadReconciler();
  const a = r.env.add('bau', 2n);
  const b = r.env.add('coach', 2n);
  let t = runFor(r, 0, 5000);
  assert.ok(r.env.occlusionExpandedWindows.has(a) && r.env.occlusionExpandedWindows.has(b));
  assert.equal(a.getBounds().width * a.getBounds().height, 1000 * 800 / 2, 'two widgets: each a half of the screen (the seed picks the split)');
  // two more widgets show up on that Space later (stragglers)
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

test('reconciler: the agent\'s page is the sign of its desktop; its widget steps aside, and is back when the page closes', () => {
  const r = loadReconciler();
  const widget = r.env.add('Pulpo', 2n);
  const page = r.env.add('Pulpo', 2n);                // same fake, moved to the surfaces map
  page.isSurface = true;
  r.env.windows.set('Pulpo', widget);
  r.env.surfaces.set('Pulpo', page);
  for (const w of [widget, page]) { w.opacity = 1; w.setOpacity = (o) => { w.opacity = o; }; }
  const t = runFor(r, 0, 5000);
  assert.ok(r.env.occlusionExpandedWindows.has(page));
  assert.ok(!r.env.occlusionExpandedWindows.has(widget));
  assert.equal(page.getBounds().width, 1000, 'the whole desktop, not half of it');
  assert.equal(widget.opacity, 0);
  r.env.current = 2n;
  runFor(r, t, 3000);
  assert.ok(!r.env.occlusionExpandedWindows.has(page));
  assert.equal(widget.opacity, 0, 'one face per agent: unseen while its page is open');
  r.env.surfaces.delete('Pulpo');
  runFor(r, t + 4000, 1000);
  assert.equal(widget.opacity, 1);
});

test('reconciler: a page that follows the user is never a door, and leaves the sign to the widget', () => {
  const r = loadReconciler();
  const widget = r.env.add('Pulpo', 2n);
  const page = r.env.add('Pulpo', 2n);
  page.isSurface = page.follows = true;
  r.env.windows.set('Pulpo', widget);
  r.env.surfaces.set('Pulpo', page);
  runFor(r, 0, 5000);
  assert.ok(!r.env.occlusionExpandedWindows.has(page));
  assert.ok(r.env.occlusionExpandedWindows.has(widget));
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

test('reconciler: on Windows a covered widget never grows, and a grown one comes back to its place', () => {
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

test('reconciler: an icon grows into its desktop\'s banner and comes back an icon, only with the setting on', () => {
  const r = loadReconciler();
  const win = r.env.add('Arca', 2n);                     // off the Space being shown
  win.isIcon = true; win.iconSize = 64;
  win.setBounds({ x: 500, y: 400, width: 64, height: 64 });
  r.tileStateOf(win).allowed = false;
  let t = runFor(r, 1_000_000, 10_000);
  assert.equal(win.getBounds().width, 64, 'setting off: it stays an icon');
  r.tileStateOf(win).allowed = true;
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

test('every local module main.js requires is on electron-builder\'s files whitelist (a missing one crashes the packaged app at startup)', () => {
  const files = JSON.parse(readSrc('package.json')).build.files;
  const src = stripComments(readSrc('main.js'));
  for (const m of src.matchAll(/require\('\.\/([^']+)'\)/g)) {
    const rel = m[1].endsWith('.js') ? m[1] : `${m[1]}.js`;
    const listed = files.some((f) => f === rel || (f.endsWith('/**/*') && rel.startsWith(f.slice(0, -4))));
    assert.ok(listed, `${rel} is required by main.js but not in package.json build.files`);
  }
  for (const rel of ['bubble-preload.js', 'renderer/bubble.html']) {
    assert.ok(files.some((f) => f === rel || (f.endsWith('/**/*') && rel.startsWith(f.slice(0, -4)))), `${rel} must be packaged`);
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

test('bubbles: a speak envelope bubbles only when the agent is off the Space being looked at, on the side its Space lies', () => {
  const src = readSrc('main.js');
  const hook = extractFunctionBody(src, "client.on('message', (envelope, topic) => {");
  assert.match(hook, /maybeBubble\(name, win, envelope\)/, 'every forwarded envelope is offered to the bubbles');
  const body = extractFunctionBody(src, 'function maybeBubble(name, win, envelope) {');
  assert.match(body, /envelope\.kind !== 'speak'\) return/, 'only what the agent says out loud');
  assert.match(body, /prefs\.speechBubbles === false\) return/, 'per-agent opt-out');
  assert.match(body, /seenSpeakIds/, 'a redelivered envelope never bubbles twice');
  assert.match(body, /pendingBubbles\.set\(envelope\.id/, 'an envelope is remembered, not shown: the bubble comes with the voice');
  const show = extractFunctionBody(src, 'function bubbleSpec(name, text) {');
  assert.match(show, /spaces\.getSpaceOrderForWindow\(win\)/);
  assert.doesNotMatch(show, /currentIndex\) return/, 'on the current Space a bubble shows too (next to the widget)');
  assert.match(show, /offSpace = order\.index !== order\.currentIndex/);
  assert.match(show, /!offSpace \? nearSide\(\)/);
  assert.match(show, /order\.index < order\.currentIndex \? 'left' : 'right'/);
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

test('bubbles: the actions go to the agent — focus (Space switch), focus + mic, or the same human-message send as a dictation', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'function onBubbleAction(kind, name, payload) {');
  assert.match(body, /kind === 'open'[\s\S]*focusWidget\(name\)/);
  assert.match(body, /kind === 'voice' \|\| kind === 'mic-stop' \|\| kind === 'mic-cancel'/, 'voice is driven from the bubble: start, stop-and-send, cancel');
  assert.match(body, /send\('mic:request', command\)/);
  assert.doesNotMatch(body.slice(body.indexOf("kind === 'voice'")), /focusWidget/, 'a voice answer never switches Space: the widget records unseen');
  assert.match(body, /kind === 'reply'[\s\S]*sendHumanMessage\(name, name, text\)/, 'a typed reply is exactly a dictation: from the agent, to the agent, source human');
  const focus = extractFunctionBody(src, 'function focusWidget(name) {');
  assert.match(focus, /win\.focus\(\)/);
  const preload = readSrc('preload.js');
  assert.match(preload, /onMicRequest/);
  const renderer = readSrc('renderer', 'widget.js');
  assert.match(renderer, /onMicRequest\(\(command\) => \{/);
  assert.match(renderer, /else if \(micState === 'idle'\) \{\s*startRecording\(null, 'speech bubble 🎤'\);/, 'a voice answer never interrupts a recording in flight');
  assert.match(renderer, /command === 'cancel'[\s\S]*discardRecording = true/, 'cancel throws the audio away');
  assert.match(renderer, /const discard = discardRecording;[\s\S]*take\.stop\(!discard\)[\s\S]*reportMic\('cancelled'\)/, 'a cancelled recording is thrown away and sends nothing');
  assert.match(renderer, /reportMic\('sent', \{ audio: true/, 'the bubble learns an audio was sent');
  assert.match(readSrc('bubbles.js'), /state === 'listening' \|\| state === 'sending'/, 'sending holds the bubble like listening does');
  assert.match(preload, /micStatus: \(name, state, detail\) => ipcRenderer\.send\('mic:status'/);
  const bubblesSrc = readSrc('bubbles.js');
  const micStatus = extractFunctionBody(bubblesSrc, 'function micStatus(agentName, state, detail) {');
  assert.match(micStatus, /!b\.voice/, 'only the bubble that asked shows the dictation');
  assert.match(micStatus, /state === 'sent'[\s\S]*close\(b\)/, 'closes itself once sent');
  const arm = extractFunctionBody(bubblesSrc, 'function armTimer(b) {');
  assert.match(arm, /^\s*\{?\s*(\/\/[^\n]*\n\s*)*if \(b\.closing\) return;/, 'a hover after sent must not cancel the pending close (left a bubble nobody could dismiss)');
  assert.match(bubblesSrc, /case 'mic-cancel':[\s\S]*?close\(b\);\s*return;/, "the row's ✕ always closes the bubble, recording or not");
  assert.match(renderer, /reportMic\('failed', \{ error: `mic busy/, 'a refused start is visible in the bubble');
  assert.ok(fs.existsSync(path.join(ROOT, 'renderer', 'bubble.html')) && fs.existsSync(path.join(ROOT, 'bubble-preload.js')));
  const bubbles = readSrc('bubbles.js');
  assert.match(bubbles, /showInactive\(\)/, 'a bubble never steals focus when it appears');
  assert.match(bubbles, /setVisibleOnAllWorkspaces\(true/, 'it must show on the Space being looked at');
});

test('spaces.js exports the Space order reader, bound to CGSCopyManagedDisplaySpaces', () => {
  const src = readSrc('lib', 'spaces.js');
  assert.match(src, /CGSCopyManagedDisplaySpaces/);
  assert.match(src, /module\.exports = \{[^}]*getSpaceOrderForWindow/);
  const body = extractFunctionBody(src, 'function getSpaceOrderForWindow(win) {');
  assert.match(body, /releaseAll\(displays, \.\.\.keys\)/, 'the copied array and the created keys are released');
});

// ── reopen (`las widget`) forgets saved position, keeps color/prefs ────────
// The saved-bounds restore is meant for a plain relaunch (`las start`); the
// explicit reopen command exists to grab a widget that is stuck or hard to
// find, so reappearing at the exact same spot would defeat the point.

test('reopenWidget passes forgetPosition so createWidgetWindow skips the saved bounds', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'function reopenWidget(name)');
  assert.match(body, /createWidgetWindow\(name,\s*\{\s*forgetPosition:\s*true\s*\}\)/);
});

test('createWidgetWindow only consults getSavedBounds when forgetPosition is false', () => {
  const src = readSrc('main.js');
  assert.match(src, /const saved = !forgetPosition && getSavedBounds\(name\);/);
});

test('openWidget (plain relaunch path) does not pass forgetPosition, so it keeps restoring the last position', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'function openWidget(name)');
  assert.match(body, /createWidgetWindow\(name\)\s*;/, 'openWidget should call createWidgetWindow(name) with no options, preserving saved-bounds restore');
});

// ── door button / `las agent deactivate` (close widget, mark inactive) ─────

test('handleProtocolUrl routes action=close to closeWidget, distinct from reopen/open', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'function handleProtocolUrl(rawUrl) {');
  assert.match(body, /action === 'close'/);
  assert.match(body, /closeWidget\(name\)/);
});

test('handleProtocolUrl routes action=reload to reloadWidgets, with no name meaning every widget', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'function handleProtocolUrl(rawUrl) {');
  assert.match(body, /action === 'reload'/);
  assert.match(body, /reloadWidgets\(name \|\| null\)/, 'an empty name reloads them all');
  assert.ok(body.indexOf("action === 'reload'") < body.indexOf('if (!name) return;'), 'reload is routed BEFORE the name check, or the all-widgets form would be dropped');
});

test('reloadWidgets skips a widget whose mic is recording, closes a stale drawer, and re-pushes main-side state', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'function reloadWidgets(name = null) {');
  assert.match(body, /recordingWindows\.has\(win\.agentName\)/, 'a reload must never cut a dictation');
  assert.match(body, /collapseDrawer\(win\)/);
  assert.match(body, /did-finish-load/);
  assert.match(body, /window:occlusion-state/, 'a grown face must come back grown');
  assert.match(body, /webContents\.reload\(\)/);
});

test('the face and preload load from the checkout when there is one, else from the packaged copy', () => {
  const src = stripComments(readSrc('main.js'));
  assert.match(src, /preload: WIDGET_SOURCES\.preloadPath/);
  assert.match(src, /loadFile\(path\.join\(WIDGET_SOURCES\.rendererDir, 'index\.html'\)/);
  const body = extractFunctionBody(src, 'function resolveWidgetSources() {');
  assert.match(body, /findCheckoutRoot\(\)/);
  assert.match(body, /path\.join\(__dirname, \.\.\.rel\)/, 'the packaged copy stays the fallback, file by file');
  assert.match(body, /bubblePreloadPath/, 'the speech bubble face and preload resolve the same way');
});

test('closeWidget destroys the existing window and does NOT recreate one', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'function closeWidget(name) {');
  assert.match(body, /\.destroy\(\)/);
  assert.doesNotMatch(body, /createWidgetWindow/, 'closeWidget must not reopen the widget — that would defeat "put it away"');
});

// ── `las agent rename` (an open widget window must follow the rename) ──────

test('handleProtocolUrl routes action=rename with a `to` param to renameWidget, distinct from close/reopen/open', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'function handleProtocolUrl(rawUrl) {');
  assert.match(body, /action === 'rename'/);
  assert.match(body, /renameWidget\(name,\s*to\)/);
});

test('renameWidget destroys the old-name window and creates one under the new name', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'function renameWidget(oldName, newName) {');
  assert.match(body, /windows\.get\(oldName\)/, 'must look up the window under the OLD name');
  assert.match(body, /\.destroy\(\)/);
  assert.match(body, /windows\.delete\(oldName\)/, 'must not leave a stale map entry under the old name');
  assert.match(body, /createWidgetWindow\(newName/, 'must open the replacement window under the NEW name');
});

test('renameWidget is a no-op when no window is open under the old name', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'function renameWidget(oldName, newName) {');
  assert.match(body, /if \(!existing \|\| existing\.isDestroyed\(\)\) return;/, 'a rename with nothing open for oldName must not create a window either — that\'s openWidget\'s job, not rename\'s');
});

test('agent:deactivate calls the backend inactive endpoint and destroys the calling window', () => {
  const src = readSrc('main.js');
  assert.match(src, /ipcMain\.handle\('agent:deactivate', async \(event, name\) => \{[\s\S]{0,300}deactivateAgentWidget\(name, win && win\.isPopup \? windows\.get\(name\) : win\)/,
    'the door closes the window the request came from — from an icon\'s popup, the widget itself');
  const body = extractFunctionBody(src, 'async function deactivateAgentWidget(name, win = windows.get(name)) {');
  assert.match(body, /\/agents\/\$\{encodeURIComponent\(name\)\}\/inactive/, 'must POST to the inactive endpoint');
  assert.match(body, /method:\s*'POST'/);
  assert.match(body, /win\.destroy\(\)/, 'must destroy the widget window');
});

test('preload.js exposes deactivateAgent and the wake-enabled getter/setter', () => {
  const src = readSrc('preload.js');
  assert.match(src, /deactivateAgent\s*:/);
  assert.match(src, /setWakeEnabled\s*:/);
  assert.match(src, /getWakeEnabled\s*:/);
});

test('index.html has a door button and a wake-enabled settings checkbox', () => {
  const src = readSrc('renderer', 'index.html');
  assert.match(src, /id="door"/);
  assert.match(src, /id="wakeEnabled"/);
});

test('widget.js wires the ⤓ (old door) button to archiveAgent and the wake checkbox to setWakeEnabled', () => {
  const src = readSrc('renderer', 'widget.js');
  assert.match(src, /doorEl\.addEventListener\('click'/);
  assert.match(src, /window\.las\.archiveAgent\(agentName\)/);
  assert.doesNotMatch(src, /window\.las\.deactivateAgent\(agentName\)/, 'the button archives now, it no longer just closes');
  assert.match(readSrc('renderer', 'index.html'), /id="door"[^>]*>&#10515;</, 'an arrow down into the archive, not a door');
  assert.match(src, /wakeEnabledEl\.addEventListener\('change'/);
  assert.match(src, /window\.las\.setWakeEnabled\(agentName,\s*wakeEnabledEl\.checked\)/);
});

// ── wake-enabled IPC handlers ────────────────────────────────────────────────

test('agent:set-wake-enabled toggles POST/DELETE on the wake-enabled endpoint based on the enabled flag', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, "ipcMain.handle('agent:set-wake-enabled', async (_event, name, enabled) => {");
  assert.match(body, /\/wake-enabled/);
  assert.match(body, /method:\s*enabled \? 'POST' : 'DELETE'/);
});

// ── name sizing/line-breaking (ported smartSplit/fitFontSizeAndSplit) ──────

test('smartSplit breaks at the space/hyphen closest to the middle, else the camelCase boundary closest to the middle, else leaves text alone', () => {
  const src = readSrc('renderer', 'widget.js');
  const body = extractFunctionBody(src, 'function smartSplit(text) {');
  const smartSplit = new Function(`function smartSplit(text) ${body} return smartSplit;`)();
  assert.equal(smartSplit('Minis App Acces'), 'Minis App\nAcces');
  assert.equal(smartSplit('LocalAgentSociety'), 'LocalAgent\nSociety');
  assert.equal(smartSplit('agentname'), 'agentname');
});

test('fitNameToBox shrinks the compact font from COMPACT_START_SIZE down to fit, and applies pre-line white-space only when split', () => {
  const src = readSrc('renderer', 'widget.js');
  assert.match(src, /const COMPACT_START_SIZE = 32;/);
  assert.match(src, /const COMPACT_MIN_SIZE = 13;/);
  const body = extractFunctionBody(src, 'function fitNameToBox() {');
  assert.match(body, /nameEl\.style\.whiteSpace = isSplit \? 'pre-line' : 'nowrap';/);
});

// ── hover reveal (cursor-depth-driven face) ─────────────────────────────────

test('#name is the SAME element in both states — no second/decorative title element in the markup', () => {
  const html = readSrc('renderer', 'index.html');
  assert.doesNotMatch(html, /nameRest/);
  assert.match(html, /<div id="name" class="name">/);
});

test('updateNameCenterOffset measures the actual rendered text width (canvas metrics), not #name\'s flex-stretched box width', () => {
  const src = readSrc('renderer', 'widget.js');
  const body = extractFunctionBody(src, 'function updateNameCenterOffset(size, text) {');
  assert.match(body, /measureTextWidth\(l, size\)/);
  assert.match(body, /nameEl\.offsetLeft/);
  assert.match(body, /nameEl\.offsetTop/);
  assert.doesNotMatch(body, /doorEl/, 'centers on the widget\'s own box, not the topbar minus the door button');
});

test('updateNameCenterOffset writes --name-cx/--name-cy/--name-origin-x, and fitNameToBox calls it (except for the occlusion-expanded banner)', () => {
  const src = readSrc('renderer', 'widget.js');
  const offsetBody = extractFunctionBody(src, 'function updateNameCenterOffset(size, text) {');
  assert.match(offsetBody, /--name-cx/);
  assert.match(offsetBody, /--name-cy/);
  assert.match(offsetBody, /--name-origin-x/);
  const fitBody = extractFunctionBody(src, 'function fitNameToBox() {');
  assert.match(fitBody, /if \(!expanded\) updateNameCenterOffset\(size, text\);/);
});

test('#name itself carries the hover-reveal transform (translate to widget center + scale up at rest) — one element, not a crossfade', () => {
  const css = readSrc('renderer', 'widget.css');
  const idx = css.indexOf('.name {');
  assert.notEqual(idx, -1);
  const block = css.slice(idx, css.indexOf('\n}\n', idx));
  assert.match(block, /transform-origin:\s*var\(--name-origin-x/);
  assert.match(block, /translate\(calc\(\(1 - var\(--reveal\)\) \* var\(--name-cx/);
  assert.match(block, /scale\(calc\(1 \+ \(1 - var\(--reveal\)\) \* 0\.15\)\)/);
  assert.match(block, /transition:\s*transform var\(--reveal-speed\)/);
});

test('.door-corner, .log and .buttonbar fade in with --reveal (the icons/conversation, not the title)', () => {
  const css = readSrc('renderer', 'widget.css');
  for (const selector of ['.door-corner {', '.log {', '.buttonbar {']) {
    const idx = css.indexOf(selector);
    assert.notEqual(idx, -1, `missing ${selector}`);
    const block = css.slice(idx, css.indexOf('}', idx));
    assert.match(block, /opacity:\s*var\(--reveal\)/, `${selector} must fade in with --reveal`);
    assert.match(block, /transition:[^;]*var\(--reveal-speed\)/, `${selector} must use the JS-controlled --reveal-speed, not a fixed duration`);
  }
});

test('invisible/faded-out door, log and buttonbar are non-interactive below the reveal threshold', () => {
  const css = readSrc('renderer', 'widget.css');
  assert.match(css, /\.widget:not\(\.reveal-interactive\) \.door-corner,\s*\n\.widget:not\(\.reveal-interactive\) \.log,\s*\n\.widget:not\(\.reveal-interactive\) \.buttonbar \{\s*\n\s*pointer-events:\s*none;/);
});

test('revealMarginPx reads the widget\'s own padding live (the "icon margin from the border") instead of a hardcoded constant', () => {
  const src = readSrc('renderer', 'widget.js');
  const body = extractFunctionBody(src, 'function revealMarginPx() {');
  assert.match(body, /getComputedStyle\(widgetEl\)/);
  assert.match(body, /paddingLeft/);
  assert.match(body, /paddingTop/);
});

test('setReveal caps tracking to REVEAL_TRACK_MS (not 0s) so even a fast entrance still animates a little, and uses the longer REVEAL_SETTLE_MS otherwise', () => {
  const src = readSrc('renderer', 'widget.js');
  assert.match(src, /const REVEAL_TRACK_MS = 70;/);
  // extractFunctionBody's brace counter can't be used here — the destructured
  // default parameter `{ settle } = {}` contains braces of its own before the
  // real function body starts, so this greps the body window directly.
  const start = src.indexOf('function setReveal(value, { settle } = {}) {');
  assert.notEqual(start, -1);
  const body = src.slice(start, src.indexOf('setReveal(0);', start));
  assert.match(body, /`\$\{settle \? REVEAL_SETTLE_MS : REVEAL_TRACK_MS\}ms`/);
});

test('mousemove only drives depth-tracking BEFORE the widget latches revealed — no live recomputation once inside', () => {
  const src = readSrc('renderer', 'widget.js');
  const idx = src.indexOf("widgetEl.addEventListener('mousemove'");
  assert.notEqual(idx, -1);
  const body = src.slice(idx, src.indexOf('});', idx) + 3);
  assert.match(body, /if \(revealed\) return;/, 'must bail out once latched, or hovering an icon near the border would recompute a shallow depth and collapse the face');
  assert.match(body, /Math\.min\(x, rect\.width - x, y, rect\.height - y\)/);
  assert.match(body, /trackEntrance\(depth \/ revealMarginPx\(\)\)/);
});

test('trackEntrance is a one-shot latch: --reveal follows depth only until it crosses 1, then "revealed" freezes it there for good', () => {
  const src = readSrc('renderer', 'widget.js');
  const body = extractFunctionBody(src, 'function trackEntrance(depthRatio) {');
  assert.match(body, /if \(revealed\) return;/);
  assert.match(body, /revealed = true;/);
  assert.match(body, /setReveal\(1, \{ settle: false \}\);/);
  assert.match(body, /setReveal\(depthRatio, \{ settle: false \}\);/);
});

test('mouseleave does not reset immediately — it arms a debounced timer, so grazing the border does not collapse the face', () => {
  const src = readSrc('renderer', 'widget.js');
  const idx = src.indexOf("widgetEl.addEventListener('mouseleave'");
  assert.notEqual(idx, -1);
  // The naive "first '});' after idx" landed inside setReveal(0, { settle:
  // true }) — that call's own closing also happens to read "});" — so this
  // anchors on the debounce's actual outer close instead.
  const endMarker = '}, REVEAL_LEAVE_DEBOUNCE_MS);\n});';
  const endIdx = src.indexOf(endMarker, idx);
  assert.notEqual(endIdx, -1);
  const body = src.slice(idx, endIdx + endMarker.length);
  assert.match(body, /leaveTimer = setTimeout\(\(\) => \{/);
  assert.match(body, /revealed = false;/);
  assert.match(body, /setReveal\(0, \{ settle: true \}\)/);
});

test('mouseleave ignores resize drags — dragging #resizeHandle moves the window via IPC with enough lag that the cursor briefly reads as outside widgetEl, which is not the user actually leaving', () => {
  const src = readSrc('renderer', 'widget.js');
  const idx = src.indexOf("widgetEl.addEventListener('mouseleave'");
  assert.notEqual(idx, -1);
  const body = src.slice(idx, src.indexOf('if (revealLocked()', idx) + 60);
  assert.match(body, /if \(revealLocked\(\) \|\| resizing\) return;/);
});

test('mousemove and mouseenter cancel a pending leave — re-entering before the debounce fires keeps the widget revealed', () => {
  const src = readSrc('renderer', 'widget.js');
  const mousemoveIdx = src.indexOf("widgetEl.addEventListener('mousemove'");
  const mousemoveBody = src.slice(mousemoveIdx, src.indexOf('});', mousemoveIdx) + 3);
  assert.match(mousemoveBody, /cancelPendingLeave\(\);/);

  const mouseenterIdx = src.indexOf("widgetEl.addEventListener('mouseenter'");
  assert.notEqual(mouseenterIdx, -1);
  const mouseenterBody = src.slice(mouseenterIdx, src.indexOf('});', mouseenterIdx) + 3);
  assert.match(mouseenterBody, /cancelPendingLeave\(\);/);

  const cancelBody = extractFunctionBody(src, 'function cancelPendingLeave() {');
  assert.match(cancelBody, /clearTimeout\(leaveTimer\)/);
});

test('reveal is locked (ignores mouse depth) while ANY drawer is open or the occlusion-expanded banner is active', () => {
  const src = readSrc('renderer', 'widget.js');
  const body = extractFunctionBody(src, 'function revealLocked() {');
  assert.match(body, /activeDrawer !== null/, 'settings, Open menu and children menu all lock it');
  assert.doesNotMatch(body, /settingsOpen/, 'no longer settings-only');
  assert.match(body, /occlusion-expanded/);
});

test('settings drawer uses the children/Open menu box: same padding, radius, border and row dividers', () => {
  const css = readSrc('renderer', 'widget.css');
  const block = (sel) => css.slice(css.indexOf(`${sel} {`), css.indexOf('}', css.indexOf(`${sel} {`)));
  const menu = block('.open-menu');
  const settings = block('.settings');
  for (const prop of ['padding', 'border-radius', 'border']) {
    const re = new RegExp(`\\n\\s*${prop}:\\s*([^;]+);`);
    assert.equal(settings.match(re)?.[1], menu.match(re)?.[1], `${prop} matches .open-menu`);
  }
  assert.match(css, /\.settings-row \+ \.settings-row\s*\{\s*border-top:\s*1px solid rgba\(0, 0, 0, 0\.12\);/);
  assert.doesNotMatch(block('.settings-row'), /margin-bottom/);
});

test('opening any drawer forces a fully revealed, settled face and keeps the "revealed" latch in sync', () => {
  const src = readSrc('renderer', 'widget.js');
  const body = extractFunctionBody(src, 'function openDrawer(name) {');
  assert.match(body, /revealed = true;/);
  assert.match(body, /setReveal\(1, \{ settle: true \}\);/);
});

test('occlusion-expanded overrides switch off the hover-reveal transform on .name entirely, per its own always-centered banner styling', () => {
  const css = readSrc('renderer', 'widget.css');
  const idx = css.indexOf('.widget.occlusion-expanded .name {');
  assert.notEqual(idx, -1);
  const block = css.slice(idx, css.indexOf('}', idx));
  assert.match(block, /transform:\s*none/);
});

test('occlusion-expanded name fill is solid black with no text-stroke, per explicit request', () => {
  const src = readSrc('renderer', 'widget.css');
  const idx = src.indexOf('.widget.occlusion-expanded .name {');
  assert.notEqual(idx, -1);
  const block = src.slice(idx, src.indexOf('}', idx));
  assert.match(block, /color:\s*#000/);
  assert.match(block, /-webkit-text-stroke:\s*0/);
});

test('an open drawer hides no face button: settings and the society panel leave every icon where it was', () => {
  const css = readSrc('renderer', 'widget.css');
  assert.doesNotMatch(css, /\.settings-open[^{]*\{\s*display:\s*none/);
  assert.doesNotMatch(css, /\.widget\.settings-open \.buttonbar/);
});

test('the society list works like settings: only its own button closes it, and the button shows it is open', () => {
  const src = readSrc('renderer', 'widget.js');
  assert.doesNotMatch(src, /document\.addEventListener\('mousedown', \(e\) => \{\n  if \(!childrenMenuOpen\) return;[\s\S]{0,200}closeChildrenMenu/, 'a click elsewhere never closes the list');
  assert.match(extractFunctionBody(src, 'async function showChildrenMenu()'), /childrenEl\.classList\.add\('active'\)/);
  assert.match(extractFunctionBody(src, 'function closeChildrenMenu()'), /childrenEl\.classList\.remove\('active'\)/);
  assert.doesNotMatch(src, /widgetEl\.addEventListener\('mouseleave'[\s\S]{0,800}closeChildrenMenu/, 'leaving the widget never closes it');
});

test('closing a drawer always brings the window back to the face height, even when main lost track of the expand', () => {
  const main = readSrc('main.js');
  const fn = extractFunction(main, 'function collapseDrawer(win, compactHeight = null)');
  const run = (tracked, compact, height = 900) => {
    const set = [];
    const expandedWindows = new Set(tracked ? ['w'] : []);
    const win = { agentName: 'A', getBounds: () => ({ x: 1, y: 2, width: 300, height }), setBounds: (b) => set.push(b) };
    const collapseDrawer = new Function('expandedWindows', 'collapsedBounds', 'iconSafe', 'log', `${fn}; return collapseDrawer;`)(
      { delete: (w) => expandedWindows.delete(w === win ? 'w' : w) }, { get: () => ({ height: 250 }) }, (_w, b) => b, { info() {} });
    collapseDrawer(win, compact);
    return set;
  };
  assert.deepEqual(run(true, 260), [{ x: 1, y: 2, width: 300, height: 260 }]);
  assert.deepEqual(run(false, 260), [{ x: 1, y: 2, width: 300, height: 260 }], 'untracked: the renderer\'s face height still lands (the old early return left it tall, and it grew on every reopen)');
  assert.deepEqual(run(true, null), [{ x: 1, y: 2, width: 300, height: 250 }], 'no height given: the bounds from before the expand');
  assert.deepEqual(run(false, null), [], 'nothing known: nothing touched');
});

test('restore-after-visible delay is a single named constant, easy to retune to whatever value is currently set', () => {
  const src = readSrc('renderer', 'widget.js');
  assert.match(src, /const RESTORE_DELAY_MS = \d+;/, 'RESTORE_DELAY_MS must stay a bare numeric literal, not an expression, so it stays a one-line, easy-to-retune knob');
  const body = extractFunctionBody(src, "document.addEventListener('visibilitychange', () => {");
  assert.match(body, /hidden \? 400 : RESTORE_DELAY_MS/, 'hide path keeps its short flicker-guard debounce; the show path uses the configurable restore delay');
});

// ── inactive agents must NOT come back on a bulk/auto open ──────────────────
// `las start`'s plain launch (no args) hits the "open everything" branch;
// only a deliberate single-agent open (explicit --agent=/cwd .las-agent.json, or
// `las widget NAME`/wake-via-vortexia — neither goes through this branch)
// should ever open an inactive widget.

test('the bulk "open everything" startup branch skips agents marked inactive', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, 'app.whenReady().then(async () => {');
  const bulkBranch = body.slice(body.indexOf('} else {'));
  assert.match(bulkBranch, /if \(!agents\[name\]\.inactive\) openWidget\(name\);/);
});

test('visible and active are correlated: openWidget/reopenWidget both clear the inactive flag remotely on every deliberate single-agent open', () => {
  const src = readSrc('main.js');
  assert.match(
    readSrc('main.js'),
    /function clearInactiveRemote\(name\) \{[\s\S]*?method: 'DELETE'/,
    'clearInactiveRemote must DELETE the inactive flag'
  );
  const openBody = extractFunctionBody(src, 'function openWidget(name) {');
  const reopenBody = extractFunctionBody(src, 'function reopenWidget(name) {');
  assert.match(openBody, /clearInactiveRemote\(name\)/);
  assert.match(reopenBody, /clearInactiveRemote\(name\)/);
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

test('preload.js exposes the Kokoro voice pool and synthesis bridge on window.las', () => {
  const src = readSrc('preload.js');
  assert.match(src, /ttsVoices:\s*KOKORO_VOICES/);
  assert.match(src, /synthesizeSpeech:\s*\(text, voiceId, lang, speech, speed\) => ipcRenderer\.invoke\('tts:synthesize', text, voiceId, lang, speech \|\| null, speed \|\| 1\)/);
});

test('main.js exposes a tts:synthesize IPC handler that calls the backend, not in-process ONNX', () => {
  const src = readSrc('main.js');
  assert.match(src, /ipcMain\.handle\('tts:synthesize'/);
  const body = extractFunctionBody(src, 'async function synthesizeSpeech(text, voiceId, lang, speed = 1) {');
  assert.match(body, /\$\{REGISTRY_URL\}\/tts\/synthesize/, 'synthesis must go through the backend, not kokoro-js/onnxruntime-node in this process');
  assert.doesNotMatch(stripComments(readSrc('main.js')), /kokoro-js/, 'kokoro-js must not be loaded in the Electron process (packaging conflict with onnxruntime-node — see backend/main.py instead)');
});

test("widget.js's speak() no longer uses window.speechSynthesis (replaced by local Kokoro synthesis)", () => {
  const src = stripComments(readSrc('renderer', 'widget.js'));
  assert.doesNotMatch(src, /speechSynthesis/);
  assert.doesNotMatch(src, /SpeechSynthesisUtterance/);
});

test("widget.js's speak() synthesizes via window.las.synthesizeSpeech and plays back the returned WAV", () => {
  const src = readSrc('renderer', 'widget.js');
  const body = extractFunctionBody(src, 'async function speak(text, envelope) {');
  assert.match(body, /window\.las\.pickVoice\(agentName, locale, window\.las\.ttsHashPool \|\| window\.las\.ttsVoices\)/);
  assert.match(body, /window\.las\.synthesizeSpeech\(text, voice\.name, voice\.kokoroLang, speech, ttsSpeed\)/);
  assert.match(body, /new Audio\(url\)/);
});

test("widget.js's speak() honours a Kokoro voice pinned via tts_voice before falling back to the name hash", () => {
  const src = readSrc('renderer', 'widget.js');
  assert.match(src, /let ttsVoice = null;/);
  const initBody = extractFunctionBody(src, 'async function init() {');
  assert.match(initBody, /if \(info && info\.ttsVoice\) ttsVoice = info\.ttsVoice;/);
  assert.match(initBody, /if \(info && info\.ttsSpeed\) ttsSpeed = info\.ttsSpeed;/);
  const body = extractFunctionBody(src, 'async function speak(text, envelope) {');
  assert.match(body, /window\.las\.ttsVoices\.find\(\(v\) => v && v\.name === ttsVoice\)/);
  assert.match(body, /pinned \? \{ voice: pinned, warning: null \} : window\.las\.pickVoice\(agentName, locale, window\.las\.ttsHashPool \|\| window\.las\.ttsVoices\)/);
  assert.match(body, /synthesizeSpeech\(text, voice\.name, voice\.kokoroLang, speech, ttsSpeed\)/);
  // An unknown id must not silently mute the agent — it warns and hashes as before.
  assert.match(body, /is not in the Kokoro pool/);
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

test("widget.js's speak() still respects the mute pref before doing any synthesis work", () => {
  const src = readSrc('renderer', 'widget.js');
  const body = extractFunctionBody(src, 'async function speak(text, envelope) {');
  const muteCheck = body.indexOf('if (prefs.mute) {');
  const synthCall = body.indexOf('window.las.synthesizeSpeech');
  assert.notEqual(muteCheck, -1);
  assert.ok(muteCheck < synthCall, 'mute must be checked before synthesis is attempted');
});

// ── children: which connected session hears the mic (docs/adr/0005) ────────
// The target is the AGENT's choice, in its .las-agent.json, applied by the
// backend — never a window pref, never decided in this app.

test('the mic target is not a window pref: DEFAULT_PREFS has no micTarget and the renderer never persists one', () => {
  const body = extractFunctionBody(readSrc('main.js'), 'const DEFAULT_PREFS = {');
  assert.doesNotMatch(body, /micTarget/);
  assert.doesNotMatch(stripComments(readSrc('renderer', 'widget.js')), /prefs\.micTarget|persist\(\{\s*micTarget/);
});

test('a dictation and the self-test are sent with NO target — the backend applies the agent\'s sessions.target', () => {
  const src = readSrc('renderer', 'widget.js');
  assert.match(extractFunctionBody(src, 'async function sendDictation(destination, text)'), /window\.las\.sendToSelf\(agentName,\s*text[,)]/, 'typed text with no destination names no session');
  assert.match(src, /window\.las\.sendToSelf\(agentName,\s*MIC_SELFTEST_PING\)/);
  assert.match(extractFunctionBody(src, 'async function sendAudio(destination, audio)'), /destination && destination\.session \? \{ session: destination\.session \} : null/, 'the face mic names no session');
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

test('agent:sessions reports an UNKNOWN policy (target: null) on failure and the renderer keeps its last known choice', () => {
  const body = extractFunctionBody(readSrc('main.js'), "ipcMain.handle('agent:sessions', async (_event, name) => {");
  assert.doesNotMatch(body, /target: 'default'/);
  assert.match(body, /target: null/);
  const refresh = extractFunctionBody(readSrc('renderer', 'widget.js'), 'async function refreshSessions()');
  assert.match(refresh, /typeof view\.target === 'string'/);
});

test('the children button: click opens the map window; hold or right-click lists the sessions; a row writes sessions.target to .las-agent.json via the backend; no cc toggle in the menu (settings only)', () => {
  const src = readSrc('renderer', 'widget.js');
  const down = extractFunctionBody(src, "childrenEl.addEventListener('mousedown', (e) => {");
  assert.match(down, /showChildrenMenu\(\)/);
  assert.match(down, /OPEN_LONG_PRESS_MS/);
  assert.match(src, /childrenEl\.addEventListener\('contextmenu'/);
  const click = extractFunctionBody(src, "childrenEl.addEventListener('click', () => {");
  assert.match(click, /window\.las\.openMap\(agentName\)/, 'click = the map window (docs/adr/0007)');
  assert.doesNotMatch(click, /showChildrenMenu\(\)/);
  assert.match(readSrc('main.js'), /ipcMain\.handle\('map:open', \(_event, name\) => openMapWindow\(name\)\)/);
  assert.match(extractFunctionBody(src, 'function renderChildrenMenu()'), /renderSessionRows\(body\)/);
  const render = extractFunctionBody(src, 'function renderSessionRows(body)');
  assert.match(render, /setSessionsConfig\(\{\s*target:\s*row\.value,\s*mic_to:\s*''\s*\}\)/, 'choosing a session brings the mic home from a friend');
  assert.match(render, /targetRows\(\)/);
  const rows = extractFunctionBody(src, 'function targetRows()');
  assert.match(rows, /value: 'default'/);
  assert.match(rows, /value: 'all'/);
  assert.match(rows, /value: runtime/, 'a row per connected RUNTIME — the same vocabulary `las agent target shell` writes, stable across a terminal being reopened');
  assert.match(rows, /sessions\.length === 1/, 'a runtime row only when that runtime has a single session');
  assert.match(rows, /value: s\.sid/, 'several sessions of one runtime: one row each, by id');
  assert.doesNotMatch(rows, /\(\$\{sessions\.length\}\)/, 'no "codex (2)" group row — it read as one more session');
  assert.match(rows, /alias: i === 0 \? runtime/, 'a runtime target still lights up the session it resolves to');
  assert.match(extractFunctionBody(src, 'function syncMicTargetSelect()'), /targetRows\(\)/, 'the settings select shows the same rows');
  assert.doesNotMatch(render, /cc_default|Copy last-used/, 'the cc choice lives in settings, not in the children menu');
  const save = extractFunctionBody(src, 'async function setSessionsConfig(patch)');
  assert.match(save, /window\.las\.setSessionsConfig\(agentName,\s*patch\)/);
  const patch = extractFunctionBody(readSrc('main.js'), "ipcMain.handle('agent:config-sessions', async (_event, name, patch) => {");
  assert.match(patch, /method: 'PATCH'/);
  assert.match(patch, /\/config`/);
  assert.match(patch, /sessions: patch/);
});

test('the settings panel offers the same choice (Dictation goes to + Copy last-used session), bound to the same backend write', () => {
  const html = readSrc('renderer', 'index.html');
  assert.match(html, /id="micTarget"/);
  assert.match(html, /id="ccDefault"/);
  assert.match(html, /id="childrenMenu"/);
  assert.doesNotMatch(html, /id="micMenu"/);
  const src = readSrc('renderer', 'widget.js');
  assert.match(src, /micTargetEl\.addEventListener\('change',\s*\(\)\s*=>\s*setSessionsConfig\(\{\s*target:\s*micTargetEl\.value,\s*mic_to:\s*''\s*\}\)\)/);
  assert.match(src, /ccDefaultEl\.addEventListener\('change',\s*\(\)\s*=>\s*setSessionsConfig\(\{\s*cc_default:\s*ccDefaultEl\.checked\s*\}\)\)/);
});

test('the mic button itself has no press-and-hold menu any more — click toggles recording, double-click self-tests, nothing else', () => {
  const src = stripComments(readSrc('renderer', 'widget.js'));
  assert.doesNotMatch(src, /micEl\.addEventListener\('(mousedown|contextmenu|mouseup|mouseleave)'/);
  assert.match(src, /micEl\.addEventListener\('click'/);
  assert.match(src, /micEl\.addEventListener\('dblclick'/);
});

test('session-targeted messages show in the log (viewer subscription to the session inboxes) and cc copies do not', () => {
  const main = extractFunctionBody(readSrc('main.js'), 'async function connectVortexia(name, win) {');
  assert.match(main, /client\.mqttClient\.subscribe\(`las\/agent\/\$\{name\}\/sessions\/\+\/inbox`/);
  const handler = extractFunctionBody(readSrc('renderer', 'widget.js'), 'window.las.onVortexiaMessage((envelope) => {');
  assert.match(handler, /envelope\.kind === 'cc'/);
  const ccBranch = handler.slice(handler.indexOf("envelope.kind === 'cc'"));
  assert.ok(ccBranch.indexOf('return;') < ccBranch.indexOf('appendLogEntry('), 'a cc copy returns before any appendLogEntry');
});

// ── speak-queue handshake: never two agents talking at once ────────────────
// The backend drainer (backend/main.py's _drain_one) publishes ONE speak
// envelope and blocks until the widget that plays it acks 'done'/'skipped'.
// Playback lives in this app, so the ack has to come from here — if any of
// these regress, the queue silently degrades back to publish-as-fast-as-
// you-can and overlapping voices (heard live 2026-09-28).

test('preload.js exposes ackSpeak for the speak-queue handshake', () => {
  const src = readSrc('preload.js');
  assert.match(src, /ackSpeak:\s*\(id,\s*phase,\s*reason,\s*durationMs\)\s*=>\s*ipcRenderer\.invoke\('queue:ack',\s*id,\s*phase,\s*reason,\s*durationMs\)/);
});

test('renderer asks the speaker lock before playing and drops a refused clip (2026-10-14: four voices at once)', () => {
  const src = readSrc('renderer/widget.js');
  const body = extractFunctionBody(src, 'async function speak(');
  const gate = body.indexOf('mayPlay(envelope');
  assert.ok(gate > 0, 'speak() must ask mayPlay before playing');
  assert.ok(gate < body.indexOf('audioEl.play()'), 'the lock is asked BEFORE the audio starts');
  const mayPlay = extractFunctionBody(src, 'async function mayPlay(');
  assert.match(mayPlay, /'playing'/);
  assert.match(mayPlay, /known === false/, 'a refusal (known:false) means: do not play');
});

test('renderer plays a redelivered speak envelope (same id) only once', () => {
  const src = readSrc('renderer/widget.js');
  assert.match(src, /if \(!firstTimeSeen\(envelope\)\) return;/);
});

test('main.js forwards queue:ack to the backend as POST /queue/ack', () => {
  const src = readSrc('main.js');
  const body = extractFunctionBody(src, "ipcMain.handle('queue:ack'");
  assert.match(body, /\/queue\/ack/);
  assert.match(body, /method:\s*'POST'/);
  assert.match(body, /JSON\.stringify\(\{\s*id,\s*phase,\s*reason/);
});

test('widget.js claims a speak envelope on receipt (started) and plays it through the local chain', () => {
  const src = readSrc('renderer', 'widget.js');
  const body = extractFunctionBody(src, 'window.las.onVortexiaMessage((envelope) => {');
  const speakBranch = body.slice(body.indexOf("envelope.kind === 'speak'"));
  assert.match(speakBranch, /ackSpeak\(envelope,\s*'started'\)/,
    "'started' must go back on receipt — the drainer only waits a short grace for someone to claim a clip");
  assert.match(speakBranch, /enqueueSpeak\(envelope\.text \|\| '',\s*envelope\)/);
  assert.doesNotMatch(speakBranch, /[^a-zA-Z]speak\(envelope\.text/,
    'must go through enqueueSpeak (the per-widget chain), not straight to speak()');
});

test('widget.js speak() acks done after playback ends and skipped on every path that never plays', () => {
  const src = readSrc('renderer', 'widget.js');
  const body = extractFunctionBody(src, 'async function speak(text, envelope)');
  // Playback paths go through finish(phase, reason), which does the one ack.
  assert.match(body, /const finish = \(phase, reason\) => \{[\s\S]*?ackSpeak\(envelope, phase, reason\);/);
  assert.match(body, /addEventListener\('ended', \(\) => finish\('done'\)\)/);
  for (const reason of ['muted', 'no-voice', 'synthesis-ipc-failed', 'synthesis-failed']) {
    assert.match(body, new RegExp(`ackSpeak\\(envelope,\\s*'skipped',\\s*'${reason}'\\)`), `missing skipped ack for ${reason}`);
  }
  for (const reason of ['muted', 'playback-error', 'play-rejected']) {
    assert.match(body, new RegExp(`finish\\('skipped',\\s*'${reason}'\\)`), `missing skipped finish for ${reason}`);
  }
  assert.match(body, /await new Promise/, 'speak() must resolve only once the clip is over, so the local chain serializes');
});

test('widget.js plays speak envelopes through a promise chain — one clip at a time per widget', () => {
  const src = readSrc('renderer', 'widget.js');
  const body = extractFunctionBody(src, 'function enqueueSpeak(text, envelope)');
  assert.match(body, /speakChain\s*=\s*speakChain\.then\(\(\)\s*=>\s*speak\(text,\s*envelope\)\)/);
});

test('ackSpeak tolerates envelopes without an id (a pre-handshake publisher still gets played)', () => {
  const src = readSrc('renderer', 'widget.js');
  const body = extractFunctionBody(src, 'function ackSpeak(envelope, phase, reason)');
  assert.match(body, /if \(!envelope \|\| !envelope\.id\) return;/);
  assert.match(body, /window\.las\.ackSpeak\(envelope\.id,\s*phase,\s*reason\)/);
});

test('children rows carry each session\'s title; the menu\'s refresh asks the intelligent sessions for one through the backend', () => {
  const src = readSrc('renderer', 'widget.js');
  assert.match(extractFunctionBody(src, 'function sessionLabel(s)'), /s\.title/);
  assert.match(extractFunctionBody(src, 'function targetRows()'), /sessionLabel\(/, 'every session row is labeled by sessionLabel (runtime · title)');
  const render = extractFunctionBody(src, 'function renderSessionRows(body)');
  assert.match(render, /Refresh descriptions/);
  assert.match(render, /intelligent !== false/, 'no refresh when only a shell is connected: a shell cannot describe itself');
  const ask = extractFunctionBody(src, 'async function requestSessionTitles(btn)');
  assert.match(ask, /window\.las\.requestSessionTitles\(agentName\)/);
  assert.match(ask, /reloadChildrenMenu\(\)/, 'titles arrive asynchronously: re-read the list');
  assert.match(extractFunctionBody(src, 'async function reloadChildrenMenu()'), /refreshSociety\(\)/);
  assert.match(extractFunctionBody(src, 'async function refreshSociety()'), /refreshSessions\(\)/);
  assert.match(readSrc('preload.js'), /requestSessionTitles: \(name\) => ipcRenderer\.invoke\('agent:request-session-titles', name\)/);
  const ipc = extractFunctionBody(readSrc('main.js'), "ipcMain.handle('agent:request-session-titles', async (_event, name) => {");
  assert.match(ipc, /\/sessions\/titles\/request`/);
  assert.match(ipc, /postBackend\(/);
  assert.match(extractFunctionBody(readSrc('main.js'), 'async function postBackend(urlPath, what, body)'), /method: 'POST'/);
  assert.match(src, /envelope\.kind === 'title-request'/, 'the request itself never shows in the log');
});

// ── mute: cuts the clip in flight, not only the next one ───────────────────

test('muting stops the clip that is playing right now', () => {
  const src = readSrc('renderer', 'widget.js');
  const persistBody = extractFunctionBody(src, 'async function persist(patch) {');
  assert.match(persistBody, /if \(prefs\.mute\) stopCurrentSpeech\(\);/);
  const stopBody = extractFunctionBody(src, 'function stopCurrentSpeech() {');
  assert.match(stopBody, /currentSpeech\.stop\(\)/);
  const speakBody = extractFunctionBody(src, 'async function speak(text, envelope) {');
  assert.match(speakBody, /audioEl\.pause\(\);\s*finish\('skipped', 'muted'\);/);
});

test('muting during synthesis skips playback once the audio is ready', () => {
  const src = readSrc('renderer', 'widget.js');
  const speakBody = extractFunctionBody(src, 'async function speak(text, envelope) {');
  const synth = speakBody.indexOf('synthesizeSpeech(');
  const play = speakBody.indexOf('new Audio(');
  const between = speakBody.slice(synth, play);
  assert.match(between, /if \(prefs\.mute\) \{\s*ackSpeak\(envelope, 'skipped', 'muted'\);\s*return;/);
});

test('a stopped clip acks exactly once (ended after pause must not ack again)', () => {
  const src = readSrc('renderer', 'widget.js');
  const speakBody = extractFunctionBody(src, 'async function speak(text, envelope) {');
  assert.match(speakBody, /if \(settled\) return;\s*settled = true;/);
});

// ── mic gate: nothing speaks while any widget records ────────────────────────
//
// 2026-10-20: LAS voices played over the user's dictation and the agent
// misheard it; a long dictation may be impossible to repeat. While ANY
// window records, every clip pauses or waits — app-wide, and the backend's
// queue is held too. Nothing is dropped.

test('recording a dictation raises the app-wide mic gate, stopping lowers it', () => {
  const src = readSrc('renderer/widget.js');
  const setState = extractFunctionBody(src, 'function setMicState(next)');
  assert.match(setState, /window\.las\.setMicRecording\(agentName, next === 'listening'\)/);
  assert.match(setState, /\(next === 'listening'\) !== \(micState === 'listening'\)/, 'only on a listening transition, not on every state change');
  const main = readSrc('main.js');
  const gate = extractFunctionBody(main, 'function setMicRecording(name, recording)');
  assert.match(gate, /webContents\.send\('mic:held', micGateHeld\(\)\)/, 'every window hears it, not just the recording one');
  assert.match(gate, /postBackend\('\/queue\/hold'/, 'the backend queue is held too');
  assert.match(gate, /setInterval\(/, 'the hold is renewed — the backend lets an unrenewed one lapse');
  const closed = main.slice(main.indexOf("win.on('closed', () => {"));
  assert.match(closed.slice(0, 300), /setMicRecording\(name, false\)/, 'a window closed mid-dictation releases the gate');
});

test('a clip never starts while the mic is held, and the one playing pauses and resumes', () => {
  const src = readSrc('renderer/widget.js');
  const speakBody = extractFunctionBody(src, 'async function speak(text, envelope)');
  assert.ok(speakBody.indexOf('await micReleased()') !== -1 && speakBody.indexOf('await micReleased()') < speakBody.indexOf('mayPlay('),
    'wait for the mic BEFORE asking the queue for the speaker');
  assert.match(speakBody, /if \(!micHeld\) currentSpeech\.resume\(\)/);
  const onHeld = src.slice(src.indexOf('window.las.onMicHeld('));
  assert.match(onHeld.slice(0, 500), /currentSpeech\.audioEl\.pause\(\)/, 'paused, not stopped: it must not be dropped');
  assert.match(onHeld.slice(0, 500), /currentSpeech\.resume\(\)/);
  assert.match(readSrc('preload.js'), /onMicHeld: \(cb\) =>/);
});

test('update notice: main polls the backend and pushes the status to every widget', () => {
  const mainSrc = readSrc('main.js');
  assert.match(mainSrc, /\/update\/status/);
  assert.match(mainSrc, /setInterval\(pollUpdate, UPDATE_POLL_MS\)/);
  assert.match(mainSrc, /webContents\.send\('update:status'/);
  for (const ch of ['update:get', 'update:check', 'update:copy-command']) {
    assert.ok(mainSrc.includes(`ipcMain.handle('${ch}'`), ch);
  }
  const preload = readSrc('preload.js');
  for (const fn of ['getUpdateStatus', 'checkUpdate', 'copyUpdateCommand', 'onUpdateStatus']) assert.ok(preload.includes(fn), fn);
});

test('update notice: the gear gets a dot and the panel a row only while an update is available', () => {
  const html = readSrc('renderer/index.html');
  assert.match(html, /id="updateRow" class="settings-row update-row hidden"/);
  assert.match(readSrc('renderer/global.html'), /id="updateCheck"/, 'Check now lives in the global panel');
  const js = readSrc('renderer/widget.js');
  assert.match(js, /gearEl\.classList\.toggle\('has-update', available\)/);
  assert.match(js, /updateRowEl\.classList\.toggle\('hidden', !available\)/);
  assert.match(readSrc('renderer/widget.css'), /#gear\.has-update::after/);
});


test('no vocabulary fix: there is no transcript to repair', () => {
  assert.doesNotMatch(stripComments(readSrc('main.js')), /fixDictation|\/dictation\/fix/);
});


// ── drawer splitter: the line between the log and the open drawer moves ─────

test('drawer: opening never resizes what is on screen — only the drawer, capped by the screen room', () => {
  const src = fs.readFileSync(path.join(ROOT, 'renderer', 'widget.js'), 'utf8');
  const fn = extractFunction(src, 'function fitSplit(');
  const fit = new Function('DRAWER_MIN_PX', `${fn}; return fitSplit;`)(48);
  assert.deepEqual(fit(380, 2000), { drawer: 380 }, 'room enough: as wanted');
  assert.deepEqual(fit(380, 200), { drawer: 200 }, 'short screen: the drawer is capped (it scrolls), the window never moves');
  assert.deepEqual(fit(10, 2000), { drawer: 48 }, 'never below its minimum');
  const apply = extractFunctionBody(src, 'function applyDrawerSplit(name) {');
  assert.match(apply, /compactHeight = naturalCompactHeight;/, 'the log keeps its size: the buttons just pressed stay put');
  assert.doesNotMatch(apply, /split\.log/);
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.match(main, /height: Math\.min\(height \|\| EXPANDED_HEIGHT, area\.y \+ area\.height - b\.y\)/, 'grows down to the screen edge, never moved up');
  const collapse = extractFunctionBody(main, 'function collapseDrawer(win, compactHeight = null) {');
  assert.match(collapse, /\{ x: b\.x, y: b\.y, width: b\.width, height: h \}/, 'closing keeps where the widget is now');
});

test('popup: placed once — below its anchor (grows down) or above (grows up, bar at the bottom); never re-placed', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const place = extractFunctionBody(main, 'function placePopup(p, height = p.getBounds().height) {');
  assert.match(place, /y: grow === 'down' \? top : bottom - h/, 'only the far edge moves');
  assert.doesNotMatch(place, /getBounds\(\)/, 'never recomputes from the anchor');
  assert.match(main, /grow: place\.grow/, 'the page knows which way it grows');
  const widget = fs.readFileSync(path.join(ROOT, 'renderer', 'widget.js'), 'utf8');
  assert.match(widget, /widgetEl\.classList\.toggle\('grow-up', popupGrowsUp\)/);
  assert.match(fs.readFileSync(path.join(ROOT, 'renderer', 'widget.css'), 'utf8'), /\.widget\.role-popup\.grow-up \{\s*flex-direction: column-reverse;/);
  assert.match(widget, /cover: true \};\n      window\.LasSocietyViews\.closeTilePopup\(\);/, 'a tile ⚙: the friend\'s popup takes the place of the tile bar');
  assert.match(widget, /setTimeout\(fitNameToBox, 50\)/, 'back from icon size the name is measured again');
});

test('drawer splitter: drag trades height inside the window, persists per drawer, double-click forgets', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');
  assert.match(html, /id="drawerSplitter" class="drawer-splitter hidden"/);
  const src = fs.readFileSync(path.join(ROOT, 'renderer', 'widget.js'), 'utf8');
  const open = extractFunctionBody(src, 'function openDrawer(');
  assert.match(open, /drawerSplitterEl\.classList\.remove\('hidden'\)/);
  assert.match(open, /applyDrawerSplit\(name\)/);
  assert.match(open, /chromeHeight = naturalCompactHeight - logEl\.clientHeight/, 'the chrome is measured once, with no drawer open');
  assert.match(extractFunctionBody(src, 'function closeDrawer('), /drawerSplitterEl\.classList\.add\('hidden'\)/);
  assert.match(extractFunctionBody(src, 'function fitWindowToDrawer('), /drawerSplitterEl\.offsetHeight/, 'the splitter counts in the expanded height');
  const drag = src.slice(src.indexOf("drawerSplitterEl.addEventListener('pointerdown'"), src.indexOf("drawerSplitterEl.addEventListener('dblclick'"));
  assert.match(drag, /compactHeight = total - px - DRAWER_EXTRAS_PX/, 'the window keeps its height: the log gives what the drawer takes');
  assert.doesNotMatch(drag, /setExpanded|resizeBy/, 'a splitter drag never resizes the window');
  assert.match(drag, /persist\(\{ drawerSplit:/);
  const css = fs.readFileSync(path.join(ROOT, 'renderer', 'widget.css'), 'utf8');
  assert.match(css, /\.drawer-splitter \{[^}]*height: 8px/, 'CSS height matches DRAWER_SPLITTER_PX');
  assert.match(src, /const DRAWER_SPLITTER_PX = 8;/);
});

// ── a friend's color: its own tone, from its .las-agent.json ───────────────

test('a friend tile is painted with the color its agent file carries, not the green default', () => {
  const src = readSrc('renderer', 'widget.js');
  const fn = extractFunction(src, 'function friendColor(f)');
  const make = () => {
    const cache = new Map();
    const asked = [];
    const friendColor = new Function('agentColorCache', 'getAgentColor', `${fn}; return friendColor;`)(cache, (n) => (asked.push(n), '#90c060'));
    return { friendColor, cache, asked };
  };
  const a = make();
  assert.equal(a.friendColor({ name: 'coach@uy-mac', color: '#aa5500' }), '#aa5500');
  assert.equal(a.cache.get('coach@uy-mac'), '#aa5500', 'societyItems reads colors from the cache');
  assert.deepEqual(a.asked, [], 'a carried color never falls back to the local store');
  const b = make();
  b.friendColor({ name: 'Teli', color: null });
  b.friendColor({ name: 'Bad', color: 'red' });
  assert.deepEqual(b.asked, ['Teli', 'Bad'], 'no (or a malformed) color: this Mac\'s widget store, as before');
  assert.match(extractFunctionBody(src, 'async function refreshSociety()'), /friendColor\(f\)/);
});

test('the widget keeps a copy of its color in the agent\'s .las-agent.json, so other Macs can see it', () => {
  const main = readSrc('main.js');
  assert.match(extractFunctionBody(main, 'function setPrefs(name, patch)'), /mirrorColorToConfig\(name, patch\.color\)/);
  assert.match(main.slice(main.indexOf('function createWidgetWindow('), main.indexOf('function createWidgetWindow(') + 1500), /const prefs = getPrefs\(name\);\s*mirrorColorToConfig\(name, prefs\.color\)/, 'backfills agents whose color predates this');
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
  const src = readSrc('renderer/widget.js');
  assert.match(src, /pickVoice\(agentName, locale, window\.las\.ttsHashPool \|\| window\.las\.ttsVoices\)/);
  assert.match(readSrc('preload.js'), /ttsHashPool: KOKORO_HASH_POOL/);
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

test('a speak routed to a phone is synthesized and handed over, but not played on the Mac', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'widget.js'), 'utf8');
  const body = src.slice(src.indexOf('async function speak(text, envelope)'), src.indexOf('async function speak(text, envelope)') + 4000);
  const synth = body.indexOf('window.las.synthesizeSpeech(');
  const skip = body.indexOf("ackSpeak(envelope, 'skipped', 'routed-to-device')");
  const play = body.indexOf('new Audio(url)');
  assert.ok(synth > 0 && skip > synth && play > skip, 'synthesize (and share) first, then skip before any playback');
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /via: `device:\$\{clip\.from\}`/, "a phone's dictation is marked as coming from it");
});

test("settings: 'On the main screen' reads and writes main_screen in .las-agent.json", () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'widget.js'), 'utf8');
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(html, /<input id="mainScreen" type="checkbox" \/>/);
  assert.match(js, /mainScreenEl\.checked = view\.main_screen !== false/);
  assert.match(main, /body: JSON\.stringify\(\{ main_screen: !!shown \}\)/);
});


test('main.js archives a whole agent from its ⤓, and ↩ from the map brings it back with its widget', () => {
  const src = readSrc('main.js');
  const archive = src.slice(src.indexOf("ipcMain.handle('agent:archive-agent'"), src.indexOf("ipcMain.handle('agent:archived-agents'"));
  assert.match(archive, /\/agents\/\$\{encodeURIComponent\(name\)\}\/archived`, \{ method: 'POST' \}/);
  assert.match(archive, /win\.destroy\(\)/, 'its widget closes');
  const back = src.slice(src.indexOf("ipcMain.handle('agent:unarchive-agent'"), src.indexOf("ipcMain.handle('agent:unarchive-agent'") + 600);
  assert.match(back, /method: 'DELETE'/);
  assert.match(back, /openWidget\(name\)/, 'and the widget opens again');
  const pre = readSrc('preload.js');
  for (const k of ['archiveAgent', 'getArchivedAgents', 'unarchiveAgent']) assert.match(pre, new RegExp(`${k}:`));
  // A map window that asked (the global panel) is never the window destroyed.
  assert.match(archive, /!sender\.isPopup && !sender\.isMap/);
  // The society's archive lives in the global panel; the map's Archive is the agent's own.
  const map = readSrc('renderer', 'map.js');
  assert.doesNotMatch(map, /getArchivedAgents/, "the map's Archive lists only this agent's own archive");
  const global = readSrc('renderer', 'global.js');
  assert.match(global, /tree && tree\.archived/);
  assert.match(global, /window\.las\.unarchiveAgent\(a\.name\)/);
  assert.match(global, /window\.las\.deleteAgent\(a\.name\)/);
  assert.doesNotMatch(readSrc('renderer', 'index.html'), /id="archivedAgents"/);
});

test('las map global opens the global panel from any folder; each widget only links to it', () => {
  const src = readSrc('main.js');
  const route = src.slice(src.indexOf("if (action === 'global')"), src.indexOf('if (!name) return;'));
  assert.match(route, /openGlobalMapWindow\(\)/, 'routed before the agent name is required');
  assert.match(src, /win\.loadFile\(path\.join\(WIDGET_SOURCES\.rendererDir, 'global\.html'\)\)/);
  const cli = fs.readFileSync(path.join(__dirname, '..', '..', 'cli', 'commands', 'map.py'), 'utf8');
  assert.match(cli, /localagentsociety:\/\/society\?action=global/);
  const html = readSrc('renderer', 'index.html');
  assert.match(html, /id="globalPanelOpen"/);
  for (const id of ['tileShrinkMs', 'tileTickMs', 'updateCheck', 'pairingOpen']) {
    assert.doesNotMatch(html, new RegExp(`id="${id}"`), `${id} is not edited from a widget`);
    assert.match(readSrc('renderer', 'global.html'), new RegExp(`id="${id}"`));
  }
  assert.match(readSrc('renderer', 'widget.js'), /window\.las\.openGlobalMap\(\)/);
  const pre = readSrc('preload.js');
  for (const k of ['openGlobalMap', 'getSocietyTree', 'deleteAgent']) assert.match(pre, new RegExp(`${k}:`));
});

test('a friend\'s ✕ asks what to do — in the map and in the widget panel alike', () => {
  assert.match(readSrc('renderer', 'map.js'), /V\.closeAgentTile\(item, agentName\)/);
  assert.match(readSrc('renderer', 'widget.js'), /closeAgentTile\(item, agentName\)/);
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
  // The widget's own mic and keyboard follow mic_to.
  const widget = readSrc('renderer', 'widget.js');
  const dest = extractFunctionBody(widget, 'async function defaultDestination()');
  assert.match(dest, /await refreshSessions\(\)/, 're-read, so a drop in the map window counts at once');
  assert.match(dest, /sessionsPolicy\.mic_to/);
  assert.match(extractFunctionBody(widget, 'async function sendDictation(destination, text)'), /await defaultDestination\(\)/);
  assert.match(extractFunctionBody(widget, 'async function sendAudio(destination, audio)'), /await defaultDestination\(\)/);
});

test('settings: Voice output (reply_output) — Auto names where it goes now, Mac or a phone pin it', () => {
  assert.match(readSrc('renderer', 'index.html'), /<select id="replyOutput"><\/select>/);
  const w = readSrc('renderer', 'widget.js');
  assert.match(w, /Auto — last used \(now: \$\{outputName\(view\.learned\)\}\)/);
  assert.match(w, /window\.las\.setReplyOutput\(agentName, replyOutputEl\.value\)/);
  assert.match(w, /loadReplyOutput\(\);/);
  const m = readSrc('main.js');
  assert.match(m, /JSON\.stringify\(\{ reply_output: String\(mode \|\| 'auto'\) \}\)/);
  assert.match(readSrc('preload.js'), /getReplyOutput:[\s\S]*setReplyOutput:/);
});

test('🔇 on a speech bubble stops that agent\'s current message, without muting it', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'bubble.html'), 'utf8');
  assert.match(html, /id="hush"/);
  assert.match(html, /act\('hush'\)/);
  // UX: 🔊 while it speaks; pressed, it shows 🔇 with a red ring (state, not the action).
  assert.match(html, /id="hush"[^>]*>🔊</);
  assert.match(html, /act\('hush'\);\s*hush\.textContent = '🔇';\s*hush\.classList\.add\('hushed'\)/);
  assert.match(html, /\.circle\.hushed[^{]*\{[^}]*#d33/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'bubbles.js'), 'utf8'), /case 'hush':/);
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /kind === 'hush'[\s\S]{0,300}webContents\.send\('speech:stop'\)/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8'), /onSpeechStop/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'widget.js'), 'utf8'), /onSpeechStop\(\(\) => stopCurrentSpeech\(\)\)/);
});

test('mic: a recording pings before the mic opens and when it closes, and logs who started it', () => {
  const r = readSrc('renderer/widget.js');
  const start = extractFunctionBody(r, "async function startRecording(destination = null, source = 'unknown') {");
  assert.ok(start.indexOf('micPing(true)') >= 0 && start.indexOf('micPing(true)') < start.indexOf('startCapture()'), 'the ping plays before the mic opens (not recorded)');
  assert.match(start, /if \(micStarting \|\| recording\) return/, 'no second mic while the first is starting');
  assert.match(start, /recording started \(by \$\{source\}/);
  const stop = extractFunctionBody(r, 'async function stopRecordingAndSend() {');
  assert.match(stop, /micPing\(false\)/);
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

test('volume: holding 🔊 (widget and bubble) opens one LAS-wide volume slider; a click still mutes/hushes', () => {
  const V = require('../renderer/volume-slider.js');
  assert.equal(V.volumeFromX(50, 0, 100), 0.5);
  assert.equal(V.volumeFromX(-10, 0, 100), 0);
  assert.equal(V.volumeFromX(500, 0, 100), 1);
  const slider = readSrc('renderer/volume-slider.js');
  assert.match(slider, /e\.stopImmediatePropagation\(\)/, 'the click that ends a hold is swallowed');
  const widget = readSrc('renderer/widget.js');
  assert.match(widget, /attachVolumeHold\(speakerEl,/);
  assert.match(widget, /audioEl\.volume = appVolume/);
  assert.match(widget, /currentSpeech\.audioEl\.volume = v/, 'the clip playing follows the slider');
  const bubble = readSrc('renderer/bubble.html');
  assert.match(bubble, /<script src="volume-slider\.js"><\/script>/);
  assert.match(bubble, /attachVolumeHold\(hush,/);
  assert.match(readSrc('renderer/index.html'), /<script src="volume-slider\.js"><\/script>\s*<script src="widget\.js">/);
  const main = readSrc('main.js');
  assert.match(main, /store\.set\('appVolume', clean\)/);
  assert.match(main, /bubbles\.broadcast\('app-volume', clean\)/);
});

test('the face mic records and sends the audio; the ⌨ box is only for typing', () => {
  const src = fs.readFileSync(path.join(ROOT, 'renderer', 'widget.js'), 'utf8');
  assert.match(src, /startRecording\(null, 'mic button click'\)/);
  assert.match(src, /startRecording\(null, 'speech bubble 🎤'\)/);
  assert.doesNotMatch(src, /dictationDraft|beginDictationDraft|keyboardAudio/);
});

test('volume slider hides by itself once a value is chosen, hover does not pin it', () => {
  const src = fs.readFileSync(path.join(ROOT, 'renderer', 'volume-slider.js'), 'utf8');
  assert.match(src, /const commit = async \(v\) => \{\s*show\(v\);\s*scheduleHide\(CHOSEN_MS\);/);
  assert.doesNotMatch(src, /pointerenter', \(\) => clearTimeout\(hideTimer\)/);
  assert.match(src, /window\.addEventListener\('blur'/);
});
