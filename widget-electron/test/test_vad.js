'use strict';

// Listen before speaking (renderer/vad.js): the pure classifier and noise floor.

const test = require('node:test');
const assert = require('node:assert/strict');
const V = require('../renderer/vad.js');

test('a quiet room is not talking', () => {
  assert.equal(V.classify(Array(20).fill(-90), -90), false);
});

test('a voice well above the floor in a third of the frames is talking', () => {
  const frames = [...Array(12).fill(-88), ...Array(8).fill(-60)];
  assert.equal(V.classify(frames, -88), true);
});

test('a single click is not talking', () => {
  assert.equal(V.classify([...Array(19).fill(-88), -40], -88), false);
});

test('a steady noisy room is not talking once its floor is learned', () => {
  assert.equal(V.classify(Array(20).fill(-55), -56), false);
});

test('below the absolute minimum nothing is voice, however quiet the floor', () => {
  assert.equal(V.classify(Array(20).fill(-80), -110), false);
});

test('the floor drops at once and rises slowly', () => {
  assert.equal(V.nextFloor(-60, Array(10).fill(-80)), -80);
  assert.equal(V.nextFloor(-80, Array(10).fill(-60)), -79);
  assert.equal(V.nextFloor(NaN, [-70, -71, -90, -72, -73]), -73);
});

test('band power of a flat spectrum is that level', () => {
  const freq = new Float32Array(512).fill(-50);
  assert.ok(Math.abs(V.bandDb(freq, 48000, 1024) - -50) < 1e-6);
});

test('LAS\'s voice window loads the detector before voice.js (it listens before speaking)', () => {
  const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '../renderer/voice.html'), 'utf8');
  assert.ok(html.indexOf('src="vad.js"') > -1 && html.indexOf('src="vad.js"') < html.indexOf('src="voice.js"'));
});


test('vad: never samples with a Bluetooth headset mic (AirPods flip to call mode and the volume jumps)', () => {
  const dev = (deviceId, label) => ({ kind: 'audioinput', deviceId, label });
  const airpodsDefault = [dev('default', 'Default - AirPods Pro de José'), dev('a1', 'AirPods Pro de José'), dev('b1', 'MacBook Pro Microphone')];
  assert.equal(V.pickMic(airpodsDefault), 'b1');
  assert.equal(V.pickMic([dev('default', 'Default - MacBook Pro Microphone'), dev('b1', 'MacBook Pro Microphone')]), 'default');
  assert.equal(V.pickMic([dev('default', 'Default - AirPods'), dev('a1', 'AirPods')]), null, 'only Bluetooth: skip the check');
});
