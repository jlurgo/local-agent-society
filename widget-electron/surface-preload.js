'use strict';

// The bridge of an agent's page running as a desktop widget (surfaces.js).
// Small on purpose: an agent writes its own page, so the page gets only what
// its own window needs (move, resize, menu, leave), never the widget's API.
const { contextBridge, ipcRenderer } = require('electron');

const listen = (channel) => (cb) => { ipcRenderer.on(channel, (_event, value) => cb(value)); };

contextBridge.exposeInMainWorld('lasShell', {
  state: () => ipcRenderer.invoke('surface:state'),
  onDoor: listen('window:occlusion-state'),
  onPrefs: listen('prefs:changed'),
  gesture: (phase, kind, dx, dy) => ipcRenderer.send('surface:gesture', phase, kind, dx, dy),
  menu: (es) => ipcRenderer.send('surface:menu', !!es),
  next: (size) => ipcRenderer.send('surface:next', String(size)),
  mute: (on) => ipcRenderer.send('surface:mute', !!on),
  toBrowser: () => ipcRenderer.send('surface:to-browser'),
});
