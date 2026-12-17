'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { boundsFor, freeSpot, panelBounds, cleanPrefs, gestureBounds, nextSize, underCursor, SIZES, MIN_SIZE } = require('../surfaces');

const area = { x: 0, y: 33, width: 1728, height: 1005 };
const page = fs.readFileSync(path.join(__dirname, '..', '..', 'cli', 'surface.js'), 'utf8');

test('each size of the menu is the layout of the same name on the page', () => {
  const sizeOf = new Function(`return ${page.match(/const lasSize = (.*);/)[1]}`)();
  for (const s of SIZES) assert.equal(sizeOf(s.width, s.height), s.id);
  assert.equal(sizeOf(1728, 1005), 'page');
  assert.equal(sizeOf(844, 390), 'page', 'a phone on its side keeps the page');
});

test('see-through only in between: solid when tiny and from half the screen on', () => {
  const code = page.match(/const lasSize = .*;/)[0] + page.match(/const lasSeeThrough = .*;/)[0];
  const see = new Function(`${code} return lasSeeThrough`)();
  const on = (w, h) => see(w, h, 1728, 1005);
  assert.deepEqual([[72, 72], [300, 84], [340, 190], [360, 420], [440, 680], [864, 1005], [1728, 1005]].map(([w, h]) => on(w, h)),
    [false, false, true, true, true, false, false]);
});

test('double-click goes round every size, the whole screen, and back to the icon', () => {
  const seen = [];
  let at = 'icon';
  do { seen.push(at); at = nextSize(at); } while (at !== 'icon');
  assert.deepEqual(seen, ['icon', 'title', 'notice', 'glance', 'page', 'full']);
});

test('a size keeps the top-left corner, moves in only when it would not fit, and halves meet', () => {
  assert.deepEqual(boundsFor('title', { x: 200, y: 300 }, area), { x: 200, y: 300, width: 300, height: 84 });
  const b = boundsFor('page', { x: 1700, y: 1000 }, area);
  assert.equal(b.x + b.width, 1728);
  assert.equal(b.y + b.height, 33 + 1005);
  const [l, r] = [boundsFor('left', {}, area), boundsFor('right', {}, area)];
  assert.equal(l.x + l.width, r.x);
  assert.equal(l.width + r.width, area.width);
  assert.equal(boundsFor('nope', {}, area), null);
});

test('the window stays under the cursor when it changes size', () => {
  const inside = (b, c) => c.x > b.x && c.x < b.x + b.width && c.y > b.y && c.y < b.y + b.height;
  const cursor = { x: 900, y: 70 };
  const icon = underCursor(boundsFor('icon', { x: 0, y: 33 }, area), cursor, area);
  assert.ok(inside(icon, cursor));
  const still = boundsFor('title', { x: 880, y: 50 }, area);
  assert.deepEqual(underCursor(still, cursor, area), still, 'already under it: not moved');
});

test('the corner never shrinks the window to nothing, and a move keeps its size', () => {
  const start = { x: 10, y: 10, width: 300, height: 84 };
  assert.deepEqual(gestureBounds('resize', start, -900, -900), { ...start, width: MIN_SIZE, height: MIN_SIZE });
  assert.deepEqual(gestureBounds('move', start, 5.4, -3), { x: 15, y: 7, width: 300, height: 84 });
});

test('a second page opens beside the first, not over it', () => {
  const first = { x: 1240, y: 81, width: 440, height: 680 };
  const second = freeSpot(first, [first], area);
  assert.ok(second.x + second.width <= first.x && second.x >= area.x);
  assert.deepEqual(freeSpot(first, [area], area), first, 'no room: where it would have gone');
});

test('a panel grows from the corner the wheel is in, never off the screen, never smaller than the window was', () => {
  const icon = { x: 1500, y: 60, width: 72, height: 72 };
  const b = panelBounds('config', icon, area);
  assert.equal(b.x + b.width, icon.x + icon.width);
  assert.equal(b.y, icon.y);
  assert.ok(b.width >= 500 && b.height >= 480, 'the page layout, so the dock is whole');
  const low = panelBounds('write', { x: 0, y: 1000, width: 300, height: 84 }, area);
  assert.ok(low.x >= area.x && low.y + low.height <= area.y + area.height);
  assert.deepEqual(panelBounds('config', area, area), area, 'a whole screen stays whole');
});

test('a page changes only known settings, with sane values', () => {
  assert.deepEqual(cleanPrefs({ mute: true, opacity: 9, color: '#ABCDEF', expandWhenHidden: 'yes', wander: 1 }), { mute: true, opacity: 1, color: '#abcdef' });
  assert.deepEqual(cleanPrefs(null), {});
});

test('the page window ships in the app', () => {
  const files = require('../package.json').build.files;
  for (const f of ['surfaces.js', 'surface-preload.js']) assert.ok(files.includes(f), f);
});

// ── createSurfaces against a fake Electron ─────────────────────────────────

function fakeSurfaces({ store: initial = {}, classic = {}, fetchImpl } = {}) {
  const { createSurfaces, HOME } = require('../surfaces');
  const data = { ...initial };
  const store = { get: (k) => data[k], set: (k, v) => { data[k] = v; } };
  const opened = [];
  class BrowserWindow {
    constructor(opts) {
      this.opts = opts;
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
      this.handlers = {};
      this.destroyed = false;
      this.loads = [];
      const wcHandlers = {};
      this.webContents = {
        handlers: wcHandlers,
        on: (e, cb) => { wcHandlers[e] = cb; },
        send: () => {},
        setWindowOpenHandler: () => {},
      };
      opened.push(this);
    }
    on(e, cb) { this.handlers[e] = cb; }
    once(e, cb) { this.handlers[e] = cb; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
    getBounds() { return { ...this.bounds }; }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setOpacity() {}
    showInactive() {}
    loadURL(url) { this.loads.push(url); return Promise.resolve(); }
  }
  const electron = {
    BrowserWindow,
    Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
    app: { on: () => {} },
    ipcMain: { on: () => {}, handle: () => {} },
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 33, width: 1728, height: 1005 } }) },
    shell: { openExternal: () => {} },
  };
  const surfaces = new Map();
  const log = { info: () => {}, warn: () => {}, error: () => {} };
  const api = createSurfaces({
    electron, surfaces, store, spaces: { getSpaceForWindow: () => null, moveWindowToSpace: () => {} }, log,
    preloadPath: '/x/surface-preload.js', registryUrl: 'http://localhost:8700',
    getPrefs: () => ({}), setPrefs: () => {}, muteAll: {}, volume: {}, openPhones: () => {}, removeAgent: () => {},
    isGrown: () => false, boundsOnScreen: () => true, classicPlace: (name) => classic[name] || null,
  });
  return { api, surfaces, opened, data, HOME };
}

test('restoreAll: pages left open come back; an active agent with no page yet opens where its classic widget was; inactive ones stay put', () => {
  const at = { x: 500, y: 200, width: 300, height: 190 };
  const f = fakeSurfaces({
    store: { surfaces: { Open: { open: true, bounds: { x: 10, y: 40, width: 440, height: 680 } }, Closed: { open: false } } },
    classic: { Fresh: { bounds: at, space: 7n } },
  });
  f.api.restoreAll({ Open: {}, Closed: {}, Fresh: {}, Plain: {}, Asleep: { inactive: true } });
  assert.deepEqual([...f.surfaces.keys()].sort(), ['Fresh', 'Open', 'Plain'], 'a page closed on purpose stays closed; an inactive agent never opens');
  const fresh = f.surfaces.get('Fresh');
  assert.deepEqual(fresh.getBounds(), at, 'right where the classic widget was');
  assert.equal(fresh.opts.show, false, 'placed on its own desktop: never shown passing through this one');
  assert.equal(f.data.surfaces.Fresh.space, '7', 'and its desktop remembered');
  assert.equal(f.surfaces.get('Plain').opts.show, true, 'no classic place: an ordinary page beside the others');
  assert.equal(f.data.surfaces.Plain.open, true);
});

test('restoreAll: an inactive agent left open is not restored', () => {
  const f = fakeSurfaces({ store: { surfaces: { Asleep: { open: true } } } });
  f.api.restoreAll({ Asleep: { inactive: true } });
  assert.equal(f.surfaces.size, 0);
});

test('a page that answers 404 asks the backend to make it, once, then loads it again', async () => {
  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => { calls.push([url, opts && opts.method]); return { ok: true }; };
  try {
    const f = fakeSurfaces();
    const win = f.api.open('New Agent');
    assert.equal(win.loads.length, 1);
    win.webContents.handlers['did-navigate'](null, win.loads[0], 404);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls, [['http://localhost:8700/agents/New%20Agent/page', 'POST']]);
    assert.equal(win.loads.length, 2, 'loaded again once made');
    win.webContents.handlers['did-navigate'](null, win.loads[1], 404);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, 1, 'never a second POST: a page that still is not there closes');
    assert.ok(win.isDestroyed());
  } finally {
    global.fetch = realFetch;
  }
});

test('a page the backend cannot make closes instead of looping', async () => {
  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: false });
  try {
    const f = fakeSurfaces();
    const win = f.api.open('Ghost');
    win.webContents.handlers['did-navigate'](null, win.loads[0], 404);
    await new Promise((r) => setImmediate(r));
    assert.ok(win.isDestroyed());
    assert.equal(win.loads.length, 1);
  } finally {
    global.fetch = realFetch;
  }
});
