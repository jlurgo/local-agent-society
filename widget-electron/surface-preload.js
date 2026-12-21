'use strict';

// The bridge of an agent's page running as a desktop widget (surfaces.js).
// Small on purpose: an agent writes its own page, so the page gets only what
// its own window and its own settings need, never the widget's API. Only the
// LAS page may name another agent (surfaces.js checks it).
const { contextBridge, ipcRenderer } = require('electron');

const listen = (channel) => (cb) => { ipcRenderer.on(channel, (_event, value) => cb(value)); };

contextBridge.exposeInMainWorld('lasShell', {
  state: () => ipcRenderer.invoke('surface:state'),
  onDoor: listen('window:occlusion-state'),
  onPrefs: listen('prefs:changed'),
  gesture: (phase, kind, dx, dy) => ipcRenderer.send('surface:gesture', phase, kind, dx, dy),
  menu: (es) => ipcRenderer.send('surface:menu', !!es),
  next: (size, cx, cy) => ipcRenderer.send('surface:next', String(size), Number(cx), Number(cy)),
  // The size dial: start answers where the window is on it (0 an icon … 1 the whole screen); then live values; then let go.
  dialStart: (cx, cy) => ipcRenderer.invoke('surface:dial-start', Number(cx), Number(cy)),
  dialAt: (cx, cy) => ipcRenderer.send('surface:dial-at', Number(cx), Number(cy)),
  dial: (s) => ipcRenderer.send('surface:dial', Number(s)),
  dialEnd: (s) => ipcRenderer.send('surface:dial-end', Number(s)),
  mute: (on) => ipcRenderer.send('surface:mute', !!on),
  // The panel (cli/panel.js): the window grows for it ('config' | 'write') and, with null, goes back to the bounds
  // it had, or to one of its shapes. Resolves when it is there.
  panel: (kind, glide, shape) => ipcRenderer.invoke('surface:panel', kind, !!glide, shape || null),
  prefs: (name) => ipcRenderer.invoke('surface:prefs', name || null),
  set: (name, patch) => ipcRenderer.send('surface:set', name || null, patch),
  phones: () => ipcRenderer.send('surface:phones'),
  terminal: () => ipcRenderer.invoke('surface:terminal'),
  remove: (name) => ipcRenderer.invoke('surface:remove', name),
  close: () => ipcRenderer.send('surface:close'),
  toBrowser: () => ipcRenderer.send('surface:to-browser'),
});
