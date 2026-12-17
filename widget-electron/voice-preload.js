'use strict';

// The bridge of LAS's voice (renderer/voice.js): one hidden window that speaks for every agent of this machine and
// records a voice answer asked from a speech bubble or a map tile. It replaced the classic widget, which used to do
// both inside each agent's own window (docs/adr/0010).
const { contextBridge, ipcRenderer } = require('electron');
const { pickVoice } = require('./lib/voiceHash');
const { KOKORO_VOICES, KOKORO_HASH_POOL } = require('./lib/kokoroVoices');

const on = (channel) => (cb) => ipcRenderer.on(channel, (_event, ...args) => cb(...args));

contextBridge.exposeInMainWorld('lasVoice', {
  pickVoice: (name, locale, voices) => pickVoice(name, locale, voices),
  voices: KOKORO_VOICES,
  hashPool: KOKORO_HASH_POOL,
  synthesize: (text, voiceId, lang, speech, speed) => ipcRenderer.invoke('tts:synthesize', text, voiceId, lang, speech || null, speed || 1),
  ack: (id, phase, reason, durationMs) => ipcRenderer.invoke('queue:ack', id, phase, reason, durationMs),
  prefs: (name) => ipcRenderer.invoke('prefs:get', name),
  agentInfo: (name) => ipcRenderer.invoke('agent:info', name),
  volume: () => ipcRenderer.invoke('app-volume:get'),
  log: (level, component, message) => ipcRenderer.send('log:write', level, component, message),
  // the mic: the app-wide gate, the raw take written by main, the audio message
  setRecording: (name, recording) => ipcRenderer.invoke('mic:recording', name, recording),
  micStatus: (name, state, detail) => ipcRenderer.send('mic:status', name, state, detail || null),
  audioBegin: (name, rate, channels) => ipcRenderer.invoke('audio:begin', name, rate, channels),
  audioChunk: (id, buffer) => ipcRenderer.send('audio:chunk', id, buffer),
  audioEnd: (id, keep, lang) => ipcRenderer.invoke('audio:end', id, keep, lang),
  sendAudio: (from, to, audio, session) => ipcRenderer.invoke('voice:send-audio', from, to, audio, session || null),
  // pushed by main
  onSpeak: on('voice:speak'),          // (envelope) a `kind: "speak"` envelope of las/speak
  onStop: on('voice:stop'),            // (name | null) stop the clip playing: that agent's, or any
  onHeld: on('voice:held'),            // (held) the mic gate: pause now, go on when released
  onVolume: on('voice:volume'),        // (0..1) LAS's own volume
  onMic: on('voice:mic'),              // (command, name, destination) start | stop | cancel a voice answer
});
