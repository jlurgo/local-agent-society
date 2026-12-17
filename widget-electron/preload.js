'use strict';

/**
 * contextBridge surface for the map window (renderer/map.html) and the global
 * panel (renderer/global.html). They run with contextIsolation, no direct
 * Node/Electron access — everything they need comes through here.
 *
 * An agent's page has its own bridge (surface-preload.js), LAS's voice window
 * its own (voice-preload.js), a speech bubble its own (bubble-preload.js).
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('las', {
  getPrefs: (name) => ipcRenderer.invoke('prefs:get', name),
  setPrefs: (name, patch) => ipcRenderer.invoke('prefs:set', name, patch),
  /** A society tile's ⚙: that agent's page, where its settings are. */
  showAgentSettings: (name, anchor) => ipcRenderer.invoke('agent:show-settings', name, anchor),

  /** Tile reconciler settings shared by every page of this app instance
   * (main.js "tile reconciler"): heartbeat and shrink delay, in ms. get()
   * also returns `limits` and `defaults`; set() returns the clamped result. */
  getTileSettings: () => ipcRenderer.invoke('tiles:get'),
  setTileSettings: (patch) => ipcRenderer.invoke('tiles:set', patch),
  /** Another window changed the tile settings. @param {(settings: object) => void} cb */
  onTileSettings: (cb) => ipcRenderer.on('tiles:changed', (_e, settings) => cb(settings)),

  /** Update notice: { available, behind, commits: [{sha, subject}], checked_at, error } or null (backend/updates.py). */
  getUpdateStatus: () => ipcRenderer.invoke('update:get'),
  /** Fetch the upstream now; resolves to the fresh status. */
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  /** The Phones window: paired devices, pair a phone (QR), accept a request. */
  openPairing: () => ipcRenderer.invoke('pairing:open'),
  /** The status changed (a new version appeared, or was installed). @param {(status: object) => void} cb */
  onUpdateStatus: (cb) => ipcRenderer.on('update:status', (_e, status) => cb(status)),

  /** Connected runtime sessions of this agent — its children — with the
   * agent's `target`/`cc_default` choice. */
  getAgentSessions: (name) => ipcRenderer.invoke('agent:sessions', name),
  /** This agent's .las-agent.json as the backend reads it. */
  getAgentConfig: (name) => ipcRenderer.invoke('agent:config', name),
  /** Patch the `sessions` section of this agent's .las-agent.json
   * ({target?, mic_to?, cc_default?}) through the backend — the same file
   * `las agent target` writes. Resolves to the backend's config view. */
  setSessionsConfig: (name, patch) => ipcRenderer.invoke('agent:config-sessions', name, patch),

  /** Ask every intelligent session of this agent to title itself. Resolves to
   * {asked, skipped} or null; the titles arrive later — re-read getAgentSessions. */
  requestSessionTitles: (name) => ipcRenderer.invoke('agent:request-session-titles', name),
  /** Make one session's terminal findable (unique title + bell) and focus it
   * where the terminal app allows (Ghostty). Resolves to {ok, focused}. */
  findSession: (name, sid) => ipcRenderer.invoke('agent:session-find', name, sid),
  /** Close one session's terminal (its tty is hung up). Resolves to the
   * backend's sessions view, or null. */
  closeSession: (name, sid) => ipcRenderer.invoke('agent:session-close', name, sid),
  /** Open a detached session's log file in the OS's default viewer. */
  openSessionLog: (logPath) => ipcRenderer.invoke('agent:session-log', logPath),

  /** This agent's las-friends with their state: {agent, friends: [{name, registered, inactive, sessions, mutual}]} or null. */
  getFriends: (name) => ipcRenderer.invoke('agent:friends', name),
  /** Open `name`'s map window — the same window `las map` opens. */
  openMap: (name) => ipcRenderer.invoke('map:open', name),
  /** The whole society (GET /society/tree): {env, agents: [nested nodes], archived: [...]}, or null. */
  getSocietyTree: () => ipcRenderer.invoke('society:tree'),
  /** ✕ → Delete: unregister `name` from LAS (its page closes; its folder and files stay). */
  deleteAgent: (name) => ipcRenderer.invoke('agent:delete', name),
  /** The elements added to `name`'s map (`las map add`, GET /agents/{name}/map): {agent, elements:[...]} or null. */
  getMap: (name) => ipcRenderer.invoke('agent:map', name),
  /** Remove one element (id `repo:<path>` / `url:<url>`) from `name`'s map — a map tile's ✕. */
  removeMapElement: (name, id) => ipcRenderer.invoke('agent:map-remove', name, id),
  /** The archive: what an agent put away (map elements, friends) — off the map, still at hand. */
  getArchive: (name) => ipcRenderer.invoke('agent:archive', name),
  archiveEntry: (name, id) => ipcRenderer.invoke('agent:archive-put', name, id),
  restoreArchiveEntry: (name, id) => ipcRenderer.invoke('agent:archive-restore', name, id),
  forgetArchiveEntry: (name, id) => ipcRenderer.invoke('agent:archive-forget', name, id),
  /** A map tile's 🎤 (LAS's voice window records the answer for that item) or ⌨ (the agent's page). */
  mapItemAction: (name, item, action) => ipcRenderer.invoke('map:item-action', name, item, action),
  /** Open an http(s) URL in the default browser — the map window's link/repo tiles. */
  openUrl: (url) => ipcRenderer.invoke('map:open-url', url),
  /** Link (`linked` true) or unlink `friend`; resolves to the new friends view, or null. */
  linkFriend: (name, friend, linked) => ipcRenderer.invoke('agent:friend-link', name, friend, linked),
  /** Close another agent's page, as `las agent deactivate` would. */
  closeAgentWidget: (name) => ipcRenderer.invoke('agent:close-widget', name),

  // Machine-wide mute (`las mute`): every agent on this Mac silent or not.
  getMuteAll: () => ipcRenderer.invoke('mute-all:get'),
  setMuteAll: (on) => ipcRenderer.invoke('mute-all:set', on),
  getSpeechSettings: () => ipcRenderer.invoke('speech-settings:get'),
  setSpeechSettings: (patch) => ipcRenderer.invoke('speech-settings:set', patch),

  /** A NEW window of the default terminal ('terminal'), or the file manager
   * ('folder'), at this agent's registered directory — main.js resolves the
   * path from the backend registry. Resolves to {ok, action, path, app?} or {ok:false, error}. */
  openAgent: (name, action) => ipcRenderer.invoke('agent:open', name, action),

  /** ⤓: the whole agent to the archive, its page closes (main.js agent:archive-agent). */
  archiveAgent: (name) => ipcRenderer.invoke('agent:archive-agent', name),
  unarchiveAgent: (name) => ipcRenderer.invoke('agent:unarchive-agent', name),
});
