'use strict';

// The society drawer's shared model (renderer/society-model.js): sessions
// (terminals, commands) and las-friends as ONE list of items, the same two
// actions on every item, and the 2D panel layout. Both views (List, Panel)
// draw from this; map.js and global.js only decide what an action does.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const M = require('../renderer/society-model.js');

const ROOT = path.resolve(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

const colors = { Me: '#112233', Vortexia: '#f0e0a0' };
const colorOf = (n) => colors[n];

test('buildItems: sessions first (terminal vs detached command), then friends in file order, each with its agent color', () => {
  const items = M.buildItems({
    agentName: 'Me',
    sessions: [
      { sid: 'claude-ab12', runtime: 'claude', title: 'Las-friends', default: true },
      { sid: 'echo-cd34', runtime: 'echo', intelligent: false, detached: { log: '/tmp/x.log' } },
    ],
    friends: [
      { name: 'Vortexia', registered: true, sessions: 1, mutual: true },
      { name: 'Ghost', registered: false },
    ],
    colorOf,
  });
  assert.deepEqual(items.map((i) => [i.kind, i.key]), [
    ['terminal', 'session:claude-ab12'],
    ['command', 'session:echo-cd34'],
    ['friend', 'friend:Vortexia'],
    ['friend', 'friend:Ghost'],
  ]);
  assert.equal(items[0].color, '#112233', 'own sessions wear the own color');
  assert.equal(items[0].detail, 'Las-friends');
  assert.equal(items[1].detail, 'cd34', 'no title -> the short sid');
  assert.equal(items[2].color, '#f0e0a0');
  assert.equal(items[2].detail, '1 session · mutual');
  assert.equal(items[3].color, M.DEFAULT_COLOR, 'unknown color -> default');
  assert.equal(items[3].detail, 'not registered');
});

test('every item offers its actions; describeAction says what they mean and when they cannot run', () => {
  assert.deepEqual(M.ACTIONS, ['exit', 'keyboard', 'mic']);
  const [term, , friend, ghost] = M.buildItems({
    agentName: 'Me',
    sessions: [{ sid: 'claude-1', runtime: 'claude' }, { sid: 'p-2', runtime: 'p', detached: {} }],
    friends: [{ name: 'Vortexia', inactive: true }, { name: 'Ghost', registered: false }],
  });
  assert.equal(M.describeAction(term, 'exit').confirm, true, 'closing a terminal takes a second click');
  assert.match(M.describeAction(term, 'mic').title, /claude session/);
  assert.equal(M.describeAction(friend, 'mic').enabled, true);
  assert.equal(M.describeAction(friend, 'exit').enabled, true, 'the ✕ always offers its popup');
  assert.ok(!M.closeChoices(friend, 'Me', null).some((c) => c.id === 'close'), 'its widget is already closed: no "close" choice');
  assert.equal(M.describeAction(ghost, 'mic').enabled, false, 'an unregistered friend cannot be dictated to');
});

test('chipColors picks readable text from the luminance of the agent color', () => {
  assert.equal(M.chipColors('#ffffff').color, '#141414');
  assert.equal(M.chipColors('#101010').color, '#f4f4f4');
  assert.match(M.chipColors('#ff0000', 0.5).background, /rgba\(255, 0, 0, 0\.5\)/);
});

test('layout: saved spots win (clamped inside), new items take free grid slots that never overlap', () => {
  const items = ['a', 'b', 'c', 'd'].map((k) => ({ key: k }));
  const pos = M.layout(items, { a: { x: 0, y: 0 }, c: { x: 9999, y: -50 }, gone: { x: 1, y: 1 } }, 300, 136);
  assert.deepEqual(pos.a, { x: 0, y: 0 });
  assert.deepEqual(pos.c, { x: 300 - M.TILE, y: 0 });
  assert.equal(pos.gone, undefined, 'positions of removed items are dropped');
  const all = Object.values(pos);
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      assert.ok(Math.abs(all[i].x - all[j].x) >= M.TILE || Math.abs(all[i].y - all[j].y) >= M.TILE, `tiles ${i} and ${j} overlap`);
    }
  }
});

test('panelHeight grows to fit the lowest tile', () => {
  assert.equal(M.panelHeight({}, 100), 100);
  assert.equal(M.panelHeight({ a: { x: 0, y: 200 } }, 100), 200 + M.TILE);
});

test('wiring: the map and the global panel load the model and views before their own script, and draw only through them', () => {
  for (const [page, own] of [['map.html', 'map.js'], ['global.html', 'global.js']]) {
    const html = read('renderer', page);
    const order = ['society-model.js', 'society-views.js', own].map((f) => html.indexOf(`src="${f}"`));
    assert.ok(order.every((i) => i > 0) && order[0] < order[1] && order[1] < order[2], `${page}: script order`);
  }
  for (const js of [read('renderer', 'map.js'), read('renderer', 'global.js')]) {
    assert.match(js, /V\.renderPanel\(/);
    assert.match(js, /V\.listRow\(/);
  }
  assert.match(read('renderer', 'global.js'), /S\.buildGlobalItems\(/);
  assert.ok(JSON.parse(read('package.json')).build.files.includes('renderer/**/*'), 'the new renderer files ship in the app');
});

test('wiring: the per-item mic sends where its recording started, not to this agent', () => {
  const voice = read('renderer', 'voice.js');
  assert.match(voice, /const to = \(t\.destination && t\.destination\.to\) \|\| t\.name;/, 'a tile\'s answer goes to that tile');
  assert.match(voice, /sendAudio\(t\.name, to, audio, t\.destination && t\.destination\.session\)/, 'and to its session');
  const main = read('main.js');
  assert.match(main, /return sendAudioMessage\(from, toName \|\| from, audio, \{ session: typeof session === 'string' \? session : null \}\)/);
  assert.match(main, /if \(opts\.session\) body\.session = opts\.session;/, 'an audio message keeps the chosen session');
  assert.match(main, /body\.session = opts\.session/, 'so does a typed message');
  for (const ch of ['agent:friends', 'agent:friend-link', 'agent:names', 'agent:close-widget']) {
    assert.ok(main.includes(`ipcMain.handle('${ch}'`), `${ch} handled in main`);
  }
});

test('a friend on another machine (Name@env) can be dictated to but its widget cannot be closed from here', () => {
  const [item] = M.buildItems({ agentName: 'RelayRobotics', friends: [{ name: 'coach@uy-mac', registered: true, remote: 'uy-mac', sessions: null, mutual: null }] });
  assert.equal(item.detail, 'on uy-mac · vortex-relay');
  assert.equal(M.describeAction(item, 'mic').enabled, true);
  const choices = M.closeChoices(item, 'RelayRobotics', null).map((c) => c.id);
  assert.deepEqual(choices, ['archive', 'unfriend'], 'its widget and its registration live over there');
});

test('the ✕ popup on a friend: close, archive here, unfriend (to the society archive when it would show nowhere), delete', () => {
  const tree = { agents: [
    { name: 'Me', friends: ['Kid', 'Pal'], children: [] },
    { name: 'Kid', main_screen: false, friends: [], children: [] },
    { name: 'Pal', main_screen: false, friends: [], children: [] },
    { name: 'Other', friends: ['Pal'], children: [] },
  ], archived: [] };
  const [kid, pal] = M.buildItems({ agentName: 'Me', friends: [{ name: 'Kid' }, { name: 'Pal' }] });
  assert.deepEqual(M.closeChoices(kid, 'Me', tree).map((c) => c.id), ['close', 'archive', 'unfriend-archive', 'delete']);
  assert.ok(M.closeChoices(kid, 'Me', tree).find((c) => c.id === 'delete').danger);
  assert.equal(M.closeChoices(pal, 'Me', tree)[2].id, 'unfriend', 'Other still links Pal: it stays visible there');
  assert.equal(M.closeChoices(kid, 'Me', null)[2].id, 'unfriend', 'no tree: never archives on a guess');
});

test('the global panel: every agent of the tree, parents first, the ones shown nowhere flagged', () => {
  const tree = { env: 'ba-mac', agents: [
    { name: 'Relay', friends: [], sessions: [{}, {}], children: [{ name: 'coach', main_screen: false, friends: [], children: [] }] },
    { name: 'Solo', short_description: 'alone', main_screen: false, friends: [], children: [] },
    { name: 'Pal', main_screen: false, friends: [], children: [] },
    { name: 'Host', friends: ['Pal'], children: [] },
  ], archived: [] };
  const items = M.buildGlobalItems(tree);
  assert.deepEqual(items.map((i) => i.agent), ['Relay', 'coach', 'Solo', 'Pal', 'Host']);
  assert.ok(items.every((i) => i.global && i.kind === 'friend'));
  assert.equal(items[0].detail, '2 sessions');
  assert.equal(items[1].parent, 'Relay');
  assert.deepEqual(items.filter((i) => i.hidden).map((i) => i.agent), ['coach', 'Solo'], 'Pal is still Host\'s friend');
  assert.deepEqual(M.actionsFor(items[0]), ['exit', 'settings', 'open', 'map', 'speaker', 'archive']);
  assert.deepEqual(M.closeChoices(items[0], null, tree).map((c) => c.id), ['close', 'archive-agent', 'delete']);
});

test('a friend tile offers that friend\'s whole button bar, minus 👥 children, in the widget\'s order', () => {
  const [term, cmd, friend] = M.buildItems({
    agentName: 'Me',
    sessions: [{ sid: 'claude-1', runtime: 'claude' }, { sid: 'p-2', runtime: 'p', detached: { log: '/tmp/p.log' } }],
    friends: [{ name: 'Vortexia', sessions: 1 }],
    mutedOf: (n) => n === 'Vortexia',
  });
  assert.deepEqual(M.actionsFor(friend), ['exit', 'settings', 'open', 'speaker', 'keyboard', 'mic', 'archive']);
  assert.ok(!M.actionsFor(friend).includes('children'), 'no friends/children button inside a friend');
  assert.deepEqual(M.actionsFor(term), ['exit', 'find', 'keyboard', 'mic']);
  assert.deepEqual(M.actionsFor(cmd), ['exit', 'log', 'keyboard', 'mic']);
  for (const a of M.actionsFor(friend)) assert.equal(M.describeAction(friend, a).enabled, true, `${a} runs on a local friend`);
  assert.equal(friend.muted, true);
  assert.equal(M.actionIcon(friend, 'speaker'), M.ACTION_ICONS.muted, 'a muted friend shows 🔇');
  assert.match(M.describeAction(friend, 'speaker').title, /Unmute Vortexia/);
  assert.equal(M.describeAction(cmd, 'log').enabled, true);
  assert.match(M.describeAction(term, 'keyboard').title, /claude session/);
});

test('a remote or unregistered friend: only words travel — its widget buttons are disabled', () => {
  const [remote, ghost] = M.buildItems({ agentName: 'Me', friends: [{ name: 'coach@uy-mac', remote: 'uy-mac' }, { name: 'Ghost', registered: false }] });
  for (const a of ['settings', 'open', 'speaker']) {
    assert.equal(M.describeAction(remote, a).enabled, false, `${a} is not reachable over vortex-relay`);
    assert.equal(M.describeAction(ghost, a).enabled, false);
  }
  assert.equal(M.describeAction(remote, 'keyboard').enabled, true);
  assert.equal(M.describeAction(ghost, 'keyboard').enabled, false);
});

test('the mini widget: an agent is only its name; a session has its icon + runtime on top, title/command below', () => {
  assert.equal(M.KIND_ICONS.friend, undefined, 'no emoji on a friend');
  assert.equal(M.KIND_ICONS.agent, undefined);
  assert.ok(M.KIND_ICONS.terminal && M.KIND_ICONS.command);
  const me = M.agentItem('Me', '#123456');
  assert.deepEqual([me.kind, me.label, me.color], ['agent', 'Me', '#123456']);
  const views = read('renderer', 'society-views.js');
  assert.match(views, /function miniWidget\(item/);
  assert.match(views, /const t = miniWidget\(item/, 'a panel tile IS a mini widget');
  assert.match(views, /'mw-head'[\s\S]{0,200}'mw-icon'[\s\S]{0,120}'mw-runtime'[\s\S]{0,200}'mw-detail'/);
  assert.match(views, /el\('div', 'mw-name', item\.label\)/);
});



test('wiring: the tile bar floats above the tile, and a tile\'s ⚙ opens that agent\'s page', () => {
  const views = read('renderer', 'society-views.js');
  assert.match(views, /el\('div', 'tile-popup'\)/);
  assert.match(views, /document\.body\.appendChild\(bar\)/, 'outside the panel square, so nothing clips it');
  assert.ok(!views.includes("'tile-menu'"), 'the old in-square menu is gone');
  const css = read('renderer', 'widget.css');
  assert.match(css, /\.tile-popup \{[^}]*position: fixed/);
  const main = read('main.js');
  const settings = main.slice(main.indexOf("ipcMain.handle('agent:show-settings'")).slice(0, 400);
  assert.match(settings, /openAgent\(name\)/, 'its settings live on its page (the wheel)');
  assert.match(main, /webContents\.send\('prefs:changed', next\)/, 'a friend\'s mute is applied live by its page');
  const preload = read('preload.js');
  assert.ok(preload.includes('showAgentSettings:'));
  for (const f of ['map.js', 'global.js']) assert.match(read('renderer', f), /window\.las\.showAgentSettings\(item\.agent, /);
});

test('wiring: a hold on a tile opens its floating bar (map window tiles)', () => {
  const views = read('renderer', 'society-views.js');
  assert.match(views, /LONG_PRESS_MS = 600/);
  assert.match(views, /hold = setTimeout\([\s\S]{0,120}openTilePopup\(t, item, handlers\)/);
});

test('every shipped script parses (a syntax error in main.js only shows up as a crash dialog at launch)', () => {
  const { execFileSync } = require('node:child_process');
  const files = [
    ...fs.readdirSync(ROOT).filter((f) => f.endsWith('.js')),
    ...['renderer', 'lib'].flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith('.js')).map((f) => `${d}/${f}`)),
  ];
  for (const f of ['main.js', 'surfaces.js', 'voice-preload.js', 'renderer/voice.js', 'renderer/map.js']) assert.ok(files.includes(f), f);
  for (const f of files) execFileSync(process.execPath, ['--check', path.join(ROOT, f)]);
});
