'use strict';

/**
 * LAS's voice: one hidden window that speaks for every agent of this machine (docs/adr/0010).
 *
 * The backend's speech queue publishes ONE `kind: "speak"` envelope at a time and waits for it to be over
 * (backend/main.py, _drain_one). Main hands each one here; this window synthesizes it with the agent's own Kokoro
 * voice (the backend's /tts/synthesize), plays it and reports each phase back (`started`, `playing` — the speaker
 * lock —, `done` or `skipped`). Nothing ever plays over the mic: while anyone records, the clip pauses where it is
 * and the next one waits. Before speaking it listens to the room (vad.js) and waits while someone is talking.
 *
 * It also records a voice answer asked for outside any page — a speech bubble's 🎤, a map tile's — and sends it as
 * an audio message, raw, never transcribed (docs/adr/0009). A page records with its own mic.
 *
 * It used to live in every agent's classic widget, one copy per window; the classic widget is gone.
 */

const voice = window.lasVoice;
const log = (level, message) => voice.log(level, 'voice', message);

let volume = 1;
voice.volume().then((v) => { volume = v; }).catch(() => {});
voice.onVolume((v) => {
  volume = v;
  if (current) current.audio.volume = v * (current.audio.own ?? 1);
});

// ── the speaker ─────────────────────────────────────────────────────────────

const ack = (env, phase, reason) => { if (env && env.id) voice.ack(env.id, phase, reason).catch(() => {}); };

/** The speaker lock: right before playing, is this clip's turn still current? An unreachable backend plays. */
async function mayPlay(env, durationMs) {
  if (!env || !env.id) return true;
  try {
    const res = await voice.ack(env.id, 'playing', null, durationMs);
    return !(res && res.ok && res.known === false);
  } catch {
    return true;
  }
}

// las/speak is QoS 1: a reconnect may hand the same envelope again.
const seen = new Set();
function firstTime(env) {
  if (!env.id) return true;
  if (seen.has(env.id)) return false;
  seen.add(env.id);
  if (seen.size > 500) seen.delete(seen.values().next().value);
  return true;
}

let current = null;            // the clip playing: {name, audio, stop, resume}
let held = false;              // the mic gate
let heldWaiters = [];
const released = () => (held ? new Promise((resolve) => heldWaiters.push(resolve)) : Promise.resolve());

voice.onHeld((h) => {
  held = Boolean(h);
  if (held) {
    if (current) current.audio.pause();
    return;
  }
  if (current) current.resume();
  const waiting = heldWaiters;
  heldWaiters = [];
  waiting.forEach((go) => go());
});

voice.onStop((name) => { if (current && (!name || current.name === name)) current.stop(); });

// Listen before speaking: while the room's mic hears someone talk, the clip waits (and the whole queue, through the
// same gate a recording uses). After QUIET_ROOM_MAX_MS it speaks anyway: a TV, a meeting next door.
const QUIET_ROOM_MAX_MS = 120000;
async function quietRoom(name, prefs) {
  if (!window.LasVad || prefs.listen_before_speaking === false) return;
  if (!(await window.LasVad.listen())) return;
  const gate = `${name}:listening`;
  log('info', 'someone is talking — holding the voice until the room is quiet');
  await voice.setRecording(gate, true);
  const deadline = Date.now() + QUIET_ROOM_MAX_MS;
  try {
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
      if (!(await window.LasVad.listen())) return;
    }
    log('warn', 'still hearing voices after 2 min — speaking anyway');
  } finally {
    await voice.setRecording(gate, false);
  }
}

function durationOf(audio) {
  return new Promise((resolve) => {
    const done = () => resolve(Number.isFinite(audio.duration) ? Math.round(audio.duration * 1000) : null);
    if (audio.readyState >= 1) return done();
    audio.addEventListener('loadedmetadata', done, { once: true });
    audio.addEventListener('error', () => resolve(null), { once: true });
    setTimeout(() => resolve(null), 2000);
  });
}

// Spanish or English, from the words themselves: accents and the commonest words of each. Null when there is
// nothing to go on (a name, a number, "OK").
const ES_WORDS = new Set(('el la los las de del que y en un una es está están con para por no se su sus al lo como más pero le ya o '
  + 'este esta esto sí porque muy sin sobre también hasta hay donde quien desde todo todos nos ni ese eso ante ellos mi tiene '
  + 'fue era son ser hacer puede ahora cuando bien').split(' '));
const EN_WORDS = new Set(('the and is are of to in that it with for on as was at by this be from or an have not but they which you we '
  + 'their has will can all were there been if more when one so what about out up its into than them then some would could '
  + 'now just here done').split(' '));
function guessLang(text) {
  const t = String(text || '').toLowerCase();
  let es = (t.match(/[áéíóúñü¿¡]/g) || []).length * 3, en = 0;
  for (const w of t.split(/[^a-záéíóúñü']+/)) {
    if (ES_WORDS.has(w)) es += 1;
    else if (EN_WORDS.has(w)) en += 1;
  }
  return es === en ? null : es > en ? 'es' : 'en';
}
window.lasGuessLang = guessLang;

/** The voice a clip is spoken with: the agent's own, or the one it has in the language the words are in — an
 *  answer in Spanish in a Spanish voice, one in English in an English voice (the pairs come from the backend:
 *  cli/language_switch.pairs; `las lang` keeps them per agent). */
function voiceFor(name, info, text) {
  const own = { ttsVoice: info.ttsVoice, locale: info.locale || 'en-US' };
  const said = guessLang(text);
  if (!said || said === String(own.locale).split('-')[0].toLowerCase()) return own;
  const pair = info.voices && info.voices[said];
  return pair && pair.tts_voice ? { ttsVoice: pair.tts_voice, locale: pair.locale || own.locale, said } : own;
}

/** One clip, start to end. Resolves when it is over, played or not. */
async function speak(env) {
  const name = env.to;
  const prefs = await voice.prefs(name).catch(() => ({}));
  if (prefs.mute) return ack(env, 'skipped', 'muted');
  // Read every time: `las lang` changes every agent's language and voice at once.
  const info = await voice.agentInfo(name).catch(() => null) || {};
  const want = voiceFor(name, info, env.text);
  if (want.said) log('info', `${name}: the words are in ${want.said} — spoken with ${want.ttsVoice}`);
  const pinned = want.ttsVoice ? voice.voices.find((v) => v && v.name === want.ttsVoice) : null;
  if (want.ttsVoice && !pinned) log('warn', `${name}: tts_voice "${want.ttsVoice}" is not a Kokoro voice — using the one its name hashes into`);
  const { voice: chosen } = pinned ? { voice: pinned } : voice.pickVoice(name, want.locale, voice.hashPool || voice.voices);
  if (!chosen) return ack(env, 'skipped', 'no-voice');
  const route = typeof env.route === 'string' && env.route ? env.route : 'mac';
  let result;
  try {
    result = await voice.synthesize(env.text || '', chosen.name, chosen.kokoroLang, env.id ? { id: String(env.id), agent: name, ts: env.ts || Date.now(), route } : null, info.ttsSpeed);
  } catch {
    return ack(env, 'skipped', 'synthesis-ipc-failed');
  }
  if (!result || !result.ok) return ack(env, 'skipped', 'synthesis-failed');
  // Answer where the human spoke last: a phone plays it there (main handed it the clip), not this Mac.
  if (route !== 'mac') return ack(env, 'skipped', 'routed-to-device');
  if ((await voice.prefs(name).catch(() => ({}))).mute) return ack(env, 'skipped', 'muted');
  const url = URL.createObjectURL(new Blob([result.wav], { type: 'audio/wav' }));
  const audio = new Audio(url);
  // All of LAS's volume, times this agent's own (its wheel: Volume).
  audio.own = Number.isFinite(prefs.volume) ? Math.max(0, Math.min(1, prefs.volume)) : 1;
  audio.volume = volume * audio.own;
  await released();          // never over a recording
  await quietRoom(name, prefs);   // nor over someone talking in the room
  if (!(await mayPlay(env, await durationOf(audio)))) {
    URL.revokeObjectURL(url);
    log('warn', `${name}: clip refused by the queue (its turn ended) — not played over the next voice`);
    return undefined;
  }
  return new Promise((resolve) => {
    let over = false;
    const finish = (phase, reason) => {
      if (over) return;
      over = true;
      if (current && current.audio === audio) current = null;
      URL.revokeObjectURL(url);
      ack(env, phase, reason);
      resolve();
    };
    current = {
      name,
      audio,
      stop: () => { audio.pause(); finish('skipped', 'muted'); },
      resume: () => audio.play().catch(() => finish('skipped', 'play-rejected')),
    };
    audio.addEventListener('ended', () => finish('done'));
    audio.addEventListener('error', () => finish('skipped', 'playback-error'));
    if (!held) current.resume();
  });
}

// One clip after another, never two at once, whoever they belong to.
let chain = Promise.resolve();
voice.onSpeak((env) => {
  if (!env || env.kind !== 'speak' || !env.to || !firstTime(env)) return;
  ack(env, 'started');   // claimed at once: the queue only waits a moment for someone to pick a clip up
  chain = chain.then(() => speak(env)).catch((err) => log('warn', `speak failed: ${err && err.message ? err.message : err}`));
});

// ── a voice answer, outside any page ────────────────────────────────────────

const MAX_TAKE_MS = 90 * 60 * 1000;
let take = null;   // {name, destination, stop(keep), timer}

let beepCtx = null;
function beep(freq, ms) {
  try {
    beepCtx = beepCtx || new AudioContext();
    const osc = beepCtx.createOscillator();
    const gain = beepCtx.createGain();
    osc.frequency.value = freq;
    osc.connect(gain);
    gain.connect(beepCtx.destination);
    const now = beepCtx.currentTime;
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, 0.25 * volume), now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + ms / 1000);
    osc.start(now);
    osc.stop(now + ms / 1000 + 0.02);
  } catch { /* no sound card: the bubble still shows the phases */ }
}
// A recording is never silent to start or to end: rising before the mic opens, falling when it closes.
const ping = (rising) => { beep(rising ? 880 : 1320, 90); setTimeout(() => beep(rising ? 1320 : 880, 90), 110); };

/** The mic as it hears, no processing, written by main as a 24-bit WAV as it goes. */
async function capture(name) {
  const raw = await navigator.mediaDevices.getUserMedia({ audio: {
    echoCancellation: false, noiseSuppression: false, autoGainControl: false,
    channelCount: { ideal: 2 }, sampleRate: { ideal: 48000 }, sampleSize: { ideal: 24 },
  } });
  const settings = raw.getAudioTracks()[0].getSettings();
  let ctx;
  try { ctx = new AudioContext(settings.sampleRate ? { sampleRate: settings.sampleRate } : undefined); } catch { ctx = new AudioContext(); }
  const channels = Math.max(1, Math.min(2, settings.channelCount || 1));
  const src = ctx.createMediaStreamSource(raw);
  const proc = ctx.createScriptProcessor(16384, channels, channels);
  const mute = ctx.createGain();
  mute.gain.value = 0;   // a processor runs only when wired to the output; never echo the mic
  const id = await voice.audioBegin(name, ctx.sampleRate, channels);
  let stopped = false;
  proc.onaudioprocess = (e) => {
    if (stopped) return;
    const n = e.inputBuffer.length;
    const out = new Float32Array(n * channels);
    for (let c = 0; c < channels; c++) {
      const d = e.inputBuffer.getChannelData(c);
      for (let i = 0; i < n; i++) out[i * channels + c] = d[i];
    }
    voice.audioChunk(id, out.buffer);
  };
  src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
  return async (keep, lang) => {
    stopped = true;
    raw.getTracks().forEach((t) => t.stop());
    try { proc.disconnect(); ctx.close(); } catch { /* closed */ }
    return voice.audioEnd(id, keep, lang).catch(() => null);
  };
}

async function startTake(name, destination) {
  if (take) {
    // One mic: another agent's answer is being recorded — say so, or its bubble waits for nothing.
    if (take.name !== name) voice.micStatus(name, 'failed', { error: `mic busy — recording for ${take.name}` });
    return;
  }
  const t = { name, destination: destination || null, stop: null };
  take = t;
  ping(true);
  await new Promise((r) => setTimeout(r, 300));
  let stop;
  try {
    stop = await capture(name);
  } catch (err) {
    take = null;
    voice.micStatus(name, 'failed', { error: `could not open the mic: ${err && err.message ? err.message : err}` });
    return;
  }
  await voice.setRecording(name, true);
  voice.micStatus(name, 'listening');
  log('info', `${name}: recording a voice answer`);
  t.timer = setTimeout(() => endTake(true), MAX_TAKE_MS);
  // Only now can it end: a stop earlier would lower the gate before it was raised (and leave it held).
  t.stop = stop;
  if ('pending' in t) endTake(t.pending);
}

async function endTake(send) {
  const t = take;
  if (!t) return;
  // Stopped (or cancelled) while the mic was still opening: it ends as soon as it is open.
  if (!t.stop) { t.pending = send; return; }
  take = null;
  clearTimeout(t.timer);
  ping(false);
  await voice.setRecording(t.name, false);
  voice.micStatus(t.name, 'sending');
  const prefs = await voice.prefs(t.name).catch(() => ({}));
  const audio = await t.stop(send, prefs.micLanguage && prefs.micLanguage !== 'auto' ? prefs.micLanguage : null);
  if (!send) { voice.micStatus(t.name, 'cancelled'); return; }
  if (!audio) { voice.micStatus(t.name, 'failed', { error: 'Nothing was recorded' }); return; }
  const to = (t.destination && t.destination.to) || t.name;
  const sent = await voice.sendAudio(t.name, to, audio, t.destination && t.destination.session);
  voice.micStatus(t.name, sent && sent.ok ? 'sent' : 'failed',
    sent && sent.ok ? { audio: true, seconds: Math.round((audio.duration_ms || 0) / 1000) } : { error: `not delivered: ${sent && sent.error} — the recording is kept` });
}

voice.onMic((command, name, destination) => {
  if (command === 'start') startTake(name, destination);
  else if (take && take.name === name) endTake(command === 'stop');
});
