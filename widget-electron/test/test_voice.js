'use strict';

// LAS's voice (renderer/voice.html + voice.js + voice-preload.js, and main.js's
// createVoiceWindow/connectVoice): one hidden window that speaks for every agent
// and records a voice answer asked from a speech bubble or a map tile. voice.js
// runs here for real against a fake window.lasVoice, Audio and microphone.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { KOKORO_VOICES, KOKORO_HASH_POOL } = require('../lib/kokoroVoices');
const { pickVoice } = require('../lib/voiceHash');

const ROOT = path.resolve(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

function extractFunctionBody(src, needle) {
  const start = src.indexOf(needle);
  assert.notEqual(start, -1, `could not find "${needle}"`);
  let depth = 0;
  let bodyStart = -1;
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') { if (depth === 0) bodyStart = i; depth++; }
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(bodyStart, i + 1); }
  }
  throw new Error(`unbalanced braces after "${needle}"`);
}

/** Let every pending promise and short timer run. */
async function settle(rounds = 30) {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 0));
}

/**
 * voice.js with everything it touches faked. `prefs(name, call)` and
 * `ackPlaying(id)` can be functions to script a run.
 */
function loadVoice({ prefs = {}, info = {}, synth = null, ackPlaying = null } = {}) {
  const on = {};
  const acks = [];
  const calls = { synth: [], recording: [], micStatus: [], sendAudio: [], audioEnd: [], constraints: null, prefsCalls: 0 };
  const audios = [];
  class FakeAudio {
    constructor(url) {
      this.url = url;
      this.volume = 1;
      this.paused = true;
      this.plays = 0;
      this.readyState = 1;
      this.duration = 1.5;
      this.listeners = {};
      audios.push(this);
    }
    addEventListener(e, cb) { (this.listeners[e] = this.listeners[e] || []).push(cb); }
    fire(e) { for (const cb of this.listeners[e] || []) cb(); }
    play() { this.paused = false; this.plays += 1; return Promise.resolve(); }
    pause() { this.paused = true; }
  }
  const node = () => ({ connect: () => {}, disconnect: () => {} });
  class FakeAudioContext {
    constructor() { this.sampleRate = 48000; this.currentTime = 0; this.destination = {}; }
    createOscillator() { return { ...node(), frequency: {}, start: () => {}, stop: () => {} }; }
    createGain() { return { ...node(), gain: { value: 1, setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} } }; }
    createMediaStreamSource() { return node(); }
    createScriptProcessor() { return node(); }
    close() {}
  }
  const stream = {
    getAudioTracks: () => [{ getSettings: () => ({ sampleRate: 48000, channelCount: 1 }) }],
    getTracks: () => [{ stop: () => {} }],
  };
  const lasVoice = {
    pickVoice: (name, locale, voices) => pickVoice(name, locale, voices),
    voices: KOKORO_VOICES,
    hashPool: KOKORO_HASH_POOL,
    synthesize: async (...args) => { calls.synth.push(args); return synth ? synth(...args) : { ok: true, wav: new ArrayBuffer(8) }; },
    ack: async (id, phase, reason) => {
      acks.push([id, phase, reason || null]);
      if (phase === 'playing' && ackPlaying) return ackPlaying(id);
      return { ok: true, known: true };
    },
    prefs: async (name) => { calls.prefsCalls += 1; return { ...(typeof prefs === 'function' ? prefs(name, calls.prefsCalls) : prefs) }; },
    agentInfo: async () => info,
    volume: async () => 1,
    log: () => {},
    setRecording: async (name, recording) => { calls.recording.push([name, recording]); return recording; },
    micStatus: (name, state, detail) => calls.micStatus.push([name, state, detail || null]),
    audioBegin: async () => 'take-1',
    audioChunk: () => {},
    audioEnd: async (id, keep, lang) => { calls.audioEnd.push([id, keep, lang]); return keep ? { path: '/tmp/take.wav', duration_ms: 3000 } : null; },
    sendAudio: async (...args) => { calls.sendAudio.push(args); return { ok: true }; },
    onSpeak: (cb) => { on.speak = cb; },
    onStop: (cb) => { on.stop = cb; },
    onHeld: (cb) => { on.held = cb; },
    onVolume: (cb) => { on.volume = cb; },
    onMic: (cb) => { on.mic = cb; },
  };
  const window = { lasVoice };
  const navigator = { mediaDevices: { getUserMedia: async (c) => { calls.constraints = c; return stream; } } };
  const URL = { createObjectURL: () => `blob:${audios.length}`, revokeObjectURL: () => {} };
  // Short timers run (the pre-mic pause, the ping); long ones (the 90-min safety net) are only recorded.
  const longTimers = [];
  const fakeSetTimeout = (cb, ms) => {
    if (ms > 500) { longTimers.push(ms); return 0; }
    return setTimeout(cb, 0);
  };
  new Function('window', 'navigator', 'Audio', 'URL', 'Blob', 'AudioContext', 'setTimeout', 'clearTimeout', read('renderer', 'voice.js'))(
    window, navigator, FakeAudio, URL, class { constructor(parts, opts) { this.parts = parts; this.opts = opts; } }, FakeAudioContext,
    fakeSetTimeout, () => {});
  const phases = (id) => acks.filter((a) => a[0] === id).map((a) => (a[2] ? `${a[1]}:${a[2]}` : a[1]));
  return { on, acks, calls, audios, phases, longTimers, guess: window.lasGuessLang };
}

const env = (id, to = 'Arca', extra = {}) => ({ kind: 'speak', id, to, text: `hello from ${to}`, ts: 1, ...extra });

// ── the window ─────────────────────────────────────────────────────────────

test('voice.html loads vad.js before voice.js, and nothing else: no inline script, a strict CSP', () => {
  const html = read('renderer', 'voice.html');
  const vad = html.indexOf('<script src="vad.js">');
  const voice = html.indexOf('<script src="voice.js">');
  assert.ok(vad > 0 && voice > vad, 'the listen-before-speaking detector is there before voice.js uses it');
  assert.equal((html.match(/<script/g) || []).length, 2, 'no inline script');
  const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
  assert.ok(csp, 'a CSP');
  assert.match(csp[1], /default-src 'none'/);
  assert.match(csp[1], /script-src 'self'(;|$)/);
  assert.match(csp[1], /connect-src 'none'/, 'it reaches the backend only through main');
  assert.match(csp[1], /media-src blob:/, 'it plays the synthesized WAV from a blob');
  assert.doesNotMatch(csp[1], /unsafe-inline|unsafe-eval|\*/);
});

test('voice-preload.js bridges exactly what voice.js uses, to the channels main handles', () => {
  const preload = read('voice-preload.js');
  const voice = read('renderer', 'voice.js');
  const exposed = [...preload.matchAll(/^ {2}([a-zA-Z]+):/gm)].map((m) => m[1]);
  const used = [...new Set([...voice.matchAll(/\bvoice\.([a-zA-Z]+)\b/g)].map((m) => m[1]))];
  for (const k of used) assert.ok(exposed.includes(k), `voice.js uses voice.${k}, the preload must expose it`);
  for (const k of exposed) assert.ok(used.includes(k), `voice-preload exposes ${k}, nothing uses it`);
  const main = read('main.js');
  for (const m of preload.matchAll(/ipcRenderer\.(invoke|send)\('([^']+)'/g)) {
    assert.ok(main.includes(`ipcMain.handle('${m[2]}'`) || main.includes(`ipcMain.on('${m[2]}'`), `main handles ${m[2]}`);
  }
  for (const ch of ['voice:speak', 'voice:stop', 'voice:held', 'voice:volume', 'voice:mic']) {
    assert.ok(preload.includes(`on('${ch}')`), `listens to ${ch}`);
    assert.ok(main.includes(`toVoice('${ch}'`), `main sends ${ch}`);
  }
  assert.match(preload, /voices: KOKORO_VOICES/);
  assert.match(preload, /hashPool: KOKORO_HASH_POOL/);
  assert.match(preload, /synthesize: \(text, voiceId, lang, speech, speed\) => ipcRenderer\.invoke\('tts:synthesize', text, voiceId, lang, speech \|\| null, speed \|\| 1\)/);
  assert.match(preload, /ack: \(id, phase, reason, durationMs\) => ipcRenderer\.invoke\('queue:ack', id, phase, reason, durationMs\)/);
  assert.match(preload, /sendAudio: \(from, to, audio, session\) => ipcRenderer\.invoke\('voice:send-audio'/);
  const code = (preload + voice).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /transcrib|webkitSpeechRecognition|SpeechRecognition|speechSynthesis|MediaRecorder/, 'LAS never transcribes, and speaks with Kokoro');
});

test('main.js creates the voice window once, hidden and never throttled, from the checkout, and reopens it if its renderer dies', () => {
  const main = read('main.js');
  const body = extractFunctionBody(main, 'function createVoiceWindow() {');
  assert.match(body, /if \(voiceWin && !voiceWin\.isDestroyed\(\)\) return voiceWin;/, 'one for every agent');
  assert.match(body, /show: false/);
  assert.match(body, /skipTaskbar: true/);
  assert.match(body, /backgroundThrottling: false/, 'never shown: throttled, its timers and audio would lag');
  assert.match(body, /contextIsolation: true/);
  assert.match(body, /nodeIntegration: false/);
  assert.match(body, /preload: WIDGET_SOURCES\.voicePreloadPath/);
  assert.match(body, /loadFile\(path\.join\(WIDGET_SOURCES\.rendererDir, 'voice\.html'\)\)/);
  assert.match(body, /on\('render-process-gone'[\s\S]*?setTimeout\(\(\) => \{ if \(voiceWin === win\) \{ voiceWin = null; createVoiceWindow\(\); \} \}/);
  assert.match(body, /on\('closed', \(\) => \{ if \(voiceWin === win\) voiceWin = null; \}\)/);
  const ready = main.slice(main.indexOf('app.whenReady().then(async () => {'));
  assert.match(ready, /createVoiceWindow\(\);\s*connectVoice\(\);/);
});

test('main.js: the voice window being reopened after a crash is real — the harness runs createVoiceWindow', () => {
  const main = read('main.js');
  const fn = `function createVoiceWindow() ${extractFunctionBody(main, 'function createVoiceWindow() {')}`;
  const made = [];
  const timers = [];
  class BrowserWindow {
    constructor(opts) {
      this.opts = opts;
      this.wc = {};
      this.ev = {};
      this.destroyed = false;
      this.webContents = { on: (e, cb) => { this.wc[e] = cb; } };
      made.push(this);
    }
    loadFile(f) { this.file = f; }
    on(e, cb) { this.ev[e] = cb; }
    isDestroyed() { return this.destroyed; }
  }
  const api = new Function('BrowserWindow', 'WIDGET_SOURCES', 'path', 'log', 'setTimeout', 'console',
    `let voiceWin = null, appQuitting = false; ${fn}; return { createVoiceWindow, get: () => voiceWin, quit: () => { appQuitting = true; } };`)(
    BrowserWindow, { voicePreloadPath: '/w/voice-preload.js', rendererDir: '/w/renderer' }, path, { error: () => {}, warn: () => {} }, (cb) => timers.push(cb), { log: () => {} });
  const first = api.createVoiceWindow();
  assert.equal(api.createVoiceWindow(), first, 'a second call returns the same window');
  assert.equal(first.file, '/w/renderer/voice.html');
  first.wc['render-process-gone'](null, { reason: 'crashed' });
  timers.shift()();
  assert.equal(made.length, 2, 'a new window after the crash');
  assert.equal(api.get(), made[1]);
  first.ev.closed();
  assert.equal(api.get(), made[1], 'the old window closing does not forget the new one');
  api.quit();
  made[1].wc['render-process-gone'](null, { reason: 'killed' });
  assert.equal(timers.length, 0, 'the app quitting (las stop, an update) kills it: nothing to reopen');
});

test('connectVoice is one viewer of las/speak (no presence, never a mailbox) and forwards only las/speak to the voice window', async () => {
  const main = read('main.js');
  const fn = `async function connectVoice() ${extractFunctionBody(main, 'async function connectVoice() {')}`;
  assert.match(fn, /await client\.register\('las-voice', \{ presence: false \}\)/);
  assert.doesNotMatch(fn, /mailbox: true/, 'it must never consume an agent\'s mailbox');
  const clients = [];
  class VortexiaClient {
    constructor() { this.handlers = {}; this.registered = null; clients.push(this); }
    on(e, cb) { this.handlers[e] = cb; }
    async register(name, opts) { this.registered = [name, opts]; }
  }
  const sent = [];
  const bubbled = [];
  const api = new Function('importClient', 'toVoice', 'maybeBubble', 'micGateHeld', 'log', 'setTimeout',
    `let voiceClient = null; let voiceConnecting = false; let remoteMicHeld = false;
     ${fn.replace("await import('vortexia/src/client.js')", 'await importClient()')}
     return { connectVoice, client: () => voiceClient, remote: () => remoteMicHeld };`)(
    async () => ({ VortexiaClient }), (...a) => sent.push(a), (...a) => bubbled.push(a), () => true,
    { info: () => {}, error: () => {} }, () => 0);
  await Promise.all([api.connectVoice(), api.connectVoice()]);   // racing past the import: still one client
  await api.connectVoice();
  assert.equal(clients.length, 1, 'one connection for every agent');
  assert.deepEqual(clients[0].registered, ['las-voice', { presence: false }]);
  const msg = clients[0].handlers.message;
  const speak = { kind: 'speak', id: 's1', to: 'Arca', text: 'hi' };
  msg(speak, 'las/agent/las-voice/inbox');
  msg({ kind: 'speak', id: 's2', to: 'Arca', text: 'hi' }, 'las/broadcast');
  assert.deepEqual(sent, [], 'nothing but las/speak reaches the voice');
  msg(speak, 'las/speak');
  msg({ kind: 'speak-stop' }, 'las/speak');
  msg({ kind: 'speak-hold', held: true }, 'las/speak');
  msg({ kind: 'chat', to: 'Arca' }, 'las/speak');
  assert.deepEqual(sent, [['voice:speak', speak], ['voice:stop', null], ['voice:held', true]]);
  assert.equal(api.remote(), true, 'a neighbor\'s mic holds the voice here too');
  assert.deepEqual(bubbled, [['Arca', speak]], 'the clip is offered to the speech bubbles');
});

// ── speaking ───────────────────────────────────────────────────────────────

test('a speak envelope is claimed at once (started), then plays with the speaker lock, and acks done when it ends', async () => {
  const v = loadVoice();
  v.on.speak(env('s1'));
  assert.deepEqual(v.phases('s1'), ['started'], 'started goes back synchronously, before any synthesis');
  await settle();
  assert.deepEqual(v.phases('s1'), ['started', 'playing']);
  assert.equal(v.audios.length, 1);
  assert.equal(v.audios[0].plays, 1);
  v.audios[0].fire('ended');
  await settle();
  assert.deepEqual(v.phases('s1'), ['started', 'playing', 'done']);
});

test('the words pick the voice: a Spanish answer in the agent\'s Spanish voice, an English one in its English voice', async () => {
  const voices = { en: { locale: 'en-US', tts_voice: 'af_sky' }, es: { locale: 'es-ES', tts_voice: 'ef_dora+af_sky' } };
  const v = loadVoice({ info: { locale: 'en-US', ttsVoice: 'af_sky', ttsSpeed: 1, voices } });
  v.on.speak(env('es1', 'Arca', { text: 'Reporting: el nombre ya no queda tapado por la barra, y los globos tienen su propio switch.' }));
  await settle();
  assert.equal(v.calls.synth[0][1], 'ef_dora+af_sky', 'Spanish words: the Spanish voice');
  assert.equal(v.calls.synth[0][2], 'es', 'and Spanish phonemes');
  v.audios[0].fire('ended'); await settle();
  v.on.speak(env('en1', 'Arca', { text: 'Reporting: the name is never covered by the dock, and the bubbles have a switch of their own.' }));
  await settle();
  assert.equal(v.calls.synth[1][1], 'af_sky', 'English words: its own voice');
  assert.equal(v.calls.synth[1][2], 'en-us');
  v.audios[1].fire('ended'); await settle();
  v.on.speak(env('x1', 'Arca', { text: 'OK 42' }));
  await settle();
  assert.equal(v.calls.synth[2][1], 'af_sky', 'nothing to go on: its own voice');
  // an agent in Spanish answering in English: its English voice
  const w = loadVoice({ info: { locale: 'es-ES', ttsVoice: 'ef_dora+af_sky', ttsSpeed: 1, voices } });
  w.on.speak(env('en2', 'Arca', { text: 'The build is done and the tests are green.' }));
  await settle();
  assert.equal(w.calls.synth[0][1], 'af_sky');
  // no voice kept for that language: its own, whatever the words
  const u = loadVoice({ info: { locale: 'en-US', ttsVoice: 'af_sky', ttsSpeed: 1, voices: {} } });
  u.on.speak(env('es2', 'Arca', { text: 'Ya está la rama y el PR abierto.' }));
  await settle();
  assert.equal(u.calls.synth[0][1], 'af_sky');
});

test('guessing the language of a line: accents and the commonest words; nothing to go on is null', () => {
  const v = loadVoice();
  const guess = v.guess;
  assert.equal(guess('Ya está la rama y el PR abierto.'), 'es');
  assert.equal(guess('Reporting: the name is never covered by the dock.'), 'en');
  assert.equal(guess('Reporting: el nombre ya no queda tapado por la barra.'), 'es', 'one English word does not outweigh a Spanish line');
  assert.equal(guess('OK 42'), null);
  assert.equal(guess(''), null);
});

test('the agent\'s voice: the name hash over the hash pool, or the pinned tts_voice, with its speed', async () => {
  const hashed = loadVoice({ info: { locale: 'es-ES' } });
  hashed.on.speak(env('s1', 'Arca'));
  await settle();
  const expected = pickVoice('Arca', 'es-ES', KOKORO_HASH_POOL).voice;
  assert.deepEqual(hashed.calls.synth[0].slice(0, 3), ['hello from Arca', expected.name, expected.kokoroLang]);
  assert.deepEqual(hashed.calls.synth[0][3], { id: 's1', agent: 'Arca', ts: 1, route: 'mac' }, 'the clip is handed to the backend for a paired phone too');
  const pinned = loadVoice({ info: { locale: 'en-US', ttsVoice: 'ef_dora+af_sky', ttsSpeed: 0.8 } });
  pinned.on.speak(env('s2'));
  await settle();
  assert.equal(pinned.calls.synth[0][1], 'ef_dora+af_sky', 'a pin-only voice is honored when pinned');
  assert.equal(pinned.calls.synth[0][4], 0.8);
  const unknown = loadVoice({ info: { locale: 'en-US', ttsVoice: 'nope' } });
  unknown.on.speak(env('s3', 'Arca'));
  await settle();
  assert.equal(unknown.calls.synth[0][1], pickVoice('Arca', 'en-US', KOKORO_HASH_POOL).voice.name, 'an unknown pin never mutes the agent');
});

test('a muted agent never plays: skipped (muted) before any synthesis', async () => {
  const v = loadVoice({ prefs: { mute: true } });
  v.on.speak(env('s1'));
  await settle();
  assert.deepEqual(v.phases('s1'), ['started', 'skipped:muted']);
  assert.equal(v.calls.synth.length, 0);
  assert.equal(v.audios.length, 0);
});

test('muted while synthesizing: skipped (muted) once the audio is ready, never played', async () => {
  const v = loadVoice({ prefs: (_name, call) => ({ mute: call > 1 }) });
  v.on.speak(env('s1'));
  await settle();
  assert.equal(v.calls.synth.length, 1);
  assert.deepEqual(v.phases('s1'), ['started', 'skipped:muted']);
  assert.equal(v.audios.length, 0);
});

test('a failed synthesis is skipped with its reason, and the next clip still plays', async () => {
  let n = 0;
  const v = loadVoice({ synth: () => { n += 1; if (n === 1) return { ok: false }; if (n === 2) throw new Error('ipc'); return { ok: true, wav: new ArrayBuffer(4) }; } });
  v.on.speak(env('s1'));
  v.on.speak(env('s2'));
  v.on.speak(env('s3'));
  await settle();
  assert.deepEqual(v.phases('s1'), ['started', 'skipped:synthesis-failed']);
  assert.deepEqual(v.phases('s2'), ['started', 'skipped:synthesis-ipc-failed']);
  assert.deepEqual(v.phases('s3'), ['started', 'playing']);
});

test('the speaker lock: asked right before playing; a refused clip is dropped unplayed and the queue goes on', async () => {
  const v = loadVoice({ ackPlaying: (id) => ({ ok: true, known: id !== 's1' }) });
  v.on.speak(env('s1'));
  v.on.speak(env('s2'));
  await settle();
  assert.deepEqual(v.phases('s1'), ['started', 'playing'], 'no done/skipped: the backend already ended that turn');
  assert.equal(v.audios[0].plays, 0, 'never played over the next voice');
  assert.equal(v.audios[1].plays, 1, 'the next one plays');
  const src = read('renderer', 'voice.js');
  const speak = extractFunctionBody(src, 'async function speak(env) {');
  assert.ok(speak.indexOf('mayPlay(') < speak.indexOf('current.resume()'), 'the lock is asked BEFORE the audio starts');
});

test('one clip after another, whoever they belong to: a single chain', async () => {
  const v = loadVoice();
  v.on.speak(env('a1', 'Arca'));
  v.on.speak(env('b1', 'Pulpo'));
  await settle();
  assert.equal(v.calls.synth.length, 1, 'the second is not even synthesized while the first plays');
  assert.deepEqual(v.phases('b1'), ['started'], 'but it was claimed at once');
  v.audios[0].fire('ended');
  await settle();
  assert.equal(v.calls.synth.length, 2);
  assert.equal(v.audios[1].plays, 1, 'the second plays once the first is over');
});

test('a redelivered envelope (same id) plays once; one without an id plays without any ack', async () => {
  const v = loadVoice();
  v.on.speak(env('s1'));
  v.on.speak(env('s1'));
  v.on.speak({ kind: 'speak', to: 'Arca', text: 'old publisher' });
  v.on.speak({ kind: 'chat', id: 'x', to: 'Arca', text: 'not a speak' });
  v.on.speak({ kind: 'speak', id: 'y', text: 'no recipient' });
  await settle();
  v.audios[0].fire('ended');
  await settle();
  assert.equal(v.audios.length, 2, 'the first and the id-less one');
  assert.equal(v.audios[1].plays, 1);
  assert.deepEqual(v.acks.map((a) => a[0]), ['s1', 's1', 's1'], 'only the clip with an id is acked');
});

test('the mic gate: a clip never starts while held, and the one playing pauses and resumes', async () => {
  const v = loadVoice();
  v.on.held(true);
  v.on.speak(env('s1'));
  await settle();
  assert.deepEqual(v.phases('s1'), ['started'], 'waits before asking for the speaker');
  v.on.held(false);
  await settle();
  assert.equal(v.audios[0].plays, 1);
  v.on.held(true);
  assert.equal(v.audios[0].paused, true, 'paused, not stopped');
  assert.deepEqual(v.phases('s1'), ['started', 'playing']);
  v.on.held(false);
  assert.equal(v.audios[0].plays, 2, 'goes on where it was');
  v.audios[0].fire('ended');
  await settle();
  assert.deepEqual(v.phases('s1'), ['started', 'playing', 'done']);
});

test('voice:stop with a name stops only that agent\'s clip, once; with none it stops any', async () => {
  const v = loadVoice();
  v.on.speak(env('s1', 'Arca'));
  await settle();
  v.on.stop('Pulpo');
  assert.equal(v.audios[0].paused, false, 'another agent\'s 🔇 does not touch it');
  v.on.stop('Arca');
  assert.equal(v.audios[0].paused, true);
  v.audios[0].fire('ended');   // a pause can still end
  await settle();
  assert.deepEqual(v.phases('s1'), ['started', 'playing', 'skipped:muted'], 'acked exactly once');
  v.on.speak(env('s2', 'Pulpo'));
  await settle();
  v.on.stop(null);
  await settle();
  assert.deepEqual(v.phases('s2'), ['started', 'playing', 'skipped:muted']);
});

test('a clip routed to a phone is synthesized (and handed over) but never played on the Mac', async () => {
  const v = loadVoice();
  v.on.speak(env('s1', 'Arca', { route: 'device:pixel' }));
  await settle();
  assert.equal(v.calls.synth.length, 1);
  assert.equal(v.calls.synth[0][3].route, 'device:pixel');
  assert.deepEqual(v.phases('s1'), ['started', 'skipped:routed-to-device']);
  assert.equal(v.audios.length, 0);
});

test('LAS volume: a clip starts at it and the one playing follows the slider', async () => {
  const v = loadVoice();
  await settle();   // the volume read at load
  v.on.volume(0.3);
  v.on.speak(env('s1'));
  await settle();
  assert.equal(v.audios[0].volume, 0.3);
  v.on.volume(0.8);
  assert.equal(v.audios[0].volume, 0.8);
});

// ── a voice answer ─────────────────────────────────────────────────────────

test('a voice answer records raw (no echo cancellation, noise suppression or auto gain) and holds the mic gate while it does', async () => {
  const v = loadVoice();
  v.on.mic('start', 'Arca', null);
  await settle();
  const audio = v.calls.constraints.audio;
  assert.deepEqual([audio.echoCancellation, audio.noiseSuppression, audio.autoGainControl], [false, false, false]);
  assert.deepEqual(v.calls.recording, [['Arca', true]]);
  assert.deepEqual(v.calls.micStatus.map((m) => m[1]), ['listening']);
  assert.ok(v.longTimers.includes(90 * 60 * 1000), 'a forgotten take ends by itself');
  assert.match(read('main.js'), /h\.writeUInt16LE\(24, 34\)/, 'written by main as a 24-bit WAV');
});

test('stop sends the take to the bubble\'s agent with no session of its own; the gate is lowered', async () => {
  const v = loadVoice({ prefs: { micLanguage: 'es' } });
  v.on.mic('start', 'Arca', null);
  await settle();
  v.on.mic('stop', 'Arca');
  await settle();
  assert.deepEqual(v.calls.recording, [['Arca', true], ['Arca', false]]);
  assert.deepEqual(v.calls.audioEnd, [['take-1', true, 'es']], 'the dictation language is a hint, not the TTS locale');
  assert.deepEqual(v.calls.sendAudio, [['Arca', 'Arca', { path: '/tmp/take.wav', duration_ms: 3000 }, null]], 'the backend applies the agent\'s sessions.target');
  assert.deepEqual(v.calls.micStatus.map((m) => m[1]), ['listening', 'sending', 'sent']);
});

test('a map tile\'s answer goes where it was aimed: that friend, or that session', async () => {
  const v = loadVoice({ prefs: { micLanguage: 'auto' } });
  v.on.mic('start', 'Arca', { to: 'Arca', session: 'claude-2' });
  await settle();
  v.on.mic('stop', 'Arca');
  await settle();
  assert.deepEqual(v.calls.sendAudio[0].slice(0, 2), ['Arca', 'Arca']);
  assert.equal(v.calls.sendAudio[0][3], 'claude-2');
  assert.equal(v.calls.audioEnd[0][2], null, "'auto' sends no language hint");
  const f = loadVoice();
  f.on.mic('start', 'Arca', { to: 'Pulpo' });
  await settle();
  f.on.mic('stop', 'Arca');
  await settle();
  assert.deepEqual([f.calls.sendAudio[0][0], f.calls.sendAudio[0][1], f.calls.sendAudio[0][3] || null], ['Arca', 'Pulpo', null], 'a friend: its own sessions.target decides');
});

test('a cancel sends nothing: the take is thrown away and the gate lowered', async () => {
  const v = loadVoice();
  v.on.mic('start', 'Arca', null);
  await settle();
  v.on.mic('cancel', 'Arca');
  await settle();
  assert.deepEqual(v.calls.audioEnd, [['take-1', false, null]]);
  assert.deepEqual(v.calls.sendAudio, []);
  assert.deepEqual(v.calls.recording, [['Arca', true], ['Arca', false]]);
  assert.deepEqual(v.calls.micStatus.map((m) => m[1]), ['listening', 'sending', 'cancelled']);
});

test('a stop that comes while the mic is still opening ends the take once it is open — the gate never stays held', async () => {
  const v = loadVoice();
  v.on.mic('start', 'Arca', null);
  v.on.mic('cancel', 'Arca');   // before the mic opened
  await settle();
  assert.deepEqual(v.calls.recording, [['Arca', true], ['Arca', false]], 'raised, then lowered — in that order');
  assert.deepEqual(v.calls.sendAudio, []);
  assert.equal(v.calls.micStatus.at(-1)[1], 'cancelled');
});

test('one mic: another agent\'s answer asked while one records is refused out loud, the first goes on', async () => {
  const v = loadVoice();
  v.on.mic('start', 'Arca', null);
  await settle();
  v.on.mic('start', 'Pulpo', null);
  v.on.mic('stop', 'Pulpo');   // not its take: ignored
  await settle();
  assert.deepEqual(v.calls.micStatus.find((m) => m[0] === 'Pulpo').slice(0, 2), ['Pulpo', 'failed']);
  assert.match(v.calls.micStatus.find((m) => m[0] === 'Pulpo')[2].error, /mic busy/);
  assert.deepEqual(v.calls.recording, [['Arca', true]], 'Arca still recording');
});

test('a recording pings before the mic opens and when it closes', () => {
  const src = read('renderer', 'voice.js');
  const start = extractFunctionBody(src, 'async function startTake(name, destination) {');
  assert.ok(start.indexOf('ping(true)') >= 0 && start.indexOf('ping(true)') < start.indexOf('capture(name)'), 'the ping is not recorded');
  assert.match(extractFunctionBody(src, 'async function endTake(send) {'), /ping\(false\)/);
});
