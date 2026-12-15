// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Binamra Bhusal
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  trimSound, soundPitch, padNotes, rateFor, applyRecipe, randomRecipe, pickStep, MUTATIONS,
  describeRecipe, autoTags, parseTags, groupByDay, defaultSoundName, MAX_SECONDS,
} from '../src/core/found.js';

const SR = 48000;
/** A struck, decaying tone (a spoon on a glass), with silence around it. */
function ting(hz, { seconds = 1, pad = 0.4, partials = [1, 2.76, 5.4] } = {}) {
  const n = Math.round((seconds + 2 * pad) * SR);
  const x = new Float32Array(n);
  const start = Math.round(pad * SR);
  for (let i = 0; i < seconds * SR; i++) {
    const t = i / SR;
    let v = 0;
    partials.forEach((p, k) => { v += Math.sin(2 * Math.PI * hz * p * t) / (k + 1) ** 1.5; });
    x[start + i] = 0.3 * v * Math.exp(-t * 3);
  }
  return x;
}
/** A noise burst (a sneeze, a clap). */
function burst(seconds = 0.5, seed = 3) {
  let s = seed;
  const r = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff - 0.5; };
  const x = new Float32Array(Math.round((seconds + 0.6) * SR));
  for (let i = 0; i < seconds * SR; i++) x[Math.round(0.3 * SR) + i] = r() * Math.exp(-i / SR * 6);
  return x;
}

test('found: trimming cuts the silence around a sound and levels it', () => {
  const x = ting(440);
  const y = trimSound(x, SR);
  assert.ok(y.length < x.length * 0.8, 'shorter than the take');
  assert.ok(y.length > 0.5 * SR, 'keeps the ring');
  let peak = 0; for (const v of y) peak = Math.max(peak, Math.abs(v));
  assert.ok(peak > 0.8 && peak <= 0.91);
  assert.equal(y[0], 0, 'faded in');
  assert.equal(trimSound(new Float32Array(SR), SR).length, 0, 'silence gives nothing');
  assert.ok(trimSound(ting(300, { seconds: 9 }), SR).length <= MAX_SECONDS * SR + 1);
});

test('found: a pitched sound gets its note, a noise gets one from its brightness', () => {
  for (const [hz, midi] of [[440, 69], [261.63, 60], [196, 55], [659.26, 76]]) {
    const p = soundPitch(trimSound(ting(hz), SR), SR);
    assert.equal(p.pitched, true, `${hz} Hz is pitched`);
    assert.equal(p.root, midi, `${hz} Hz reads as ${midi}, got ${p.midi.toFixed(2)}`);
  }
  const n = soundPitch(trimSound(burst(), SR), SR);
  assert.equal(n.pitched, false);
  assert.ok(n.root >= 36 && n.root <= 84);
});

test('found: pads are notes of the key, near the sound', () => {
  const pads = padNotes({ tonic: 1, mode: 'major' }, 62); // D♭ major, sound near D
  assert.equal(pads.length, 8);
  const scale = [0, 2, 4, 5, 7, 9, 11];
  for (const m of pads) assert.ok(scale.includes((m - 1 + 120) % 12), `${m} in D♭ major`);
  assert.equal((pads[0] - 1) % 12, 0, 'pad 1 is the key note');
  assert.ok(Math.abs(pads[0] - 62) <= 7);
  const minor = padNotes({ tonic: 9, mode: 'minor' }, 57);
  assert.deepEqual(minor.slice(0, 3), [57, 59, 60]);
  assert.ok(Math.abs(rateFor(60, 72) - 2) < 1e-9);
  assert.deepEqual(padNotes(null, 60).slice(0, 3), [60, 62, 64], 'no key: C major');
});

test('found: every mutation works, and a recipe made again gives the same sound', () => {
  const x = trimSound(ting(330), SR);
  for (const op of Object.keys(MUTATIONS)) {
    const y = applyRecipe(x, SR, [pickStep(op, 42)]);
    assert.ok(y.length > 100, `${op} returns sound`);
    assert.ok(y.every(Number.isFinite), `${op} has no NaN`);
    let peak = 0; for (const v of y) peak = Math.max(peak, Math.abs(v));
    assert.ok(peak <= 0.91, `${op} stays below clipping`);
    assert.ok(y.length <= MAX_SECONDS * 2 * SR + 1, `${op} stays short`);
  }
  const r = randomRecipe(7);
  assert.ok(r.length >= 1 && r.length <= 2);
  assert.deepEqual(randomRecipe(7), r, 'same seed, same recipe');
  const a = applyRecipe(x, SR, r), b = applyRecipe(x, SR, r);
  assert.deepEqual(a, b, 'same recipe, same sound');
  assert.notDeepEqual(randomRecipe(8), r);
  assert.equal(applyRecipe(x, SR, [{ op: 'reverse' }])[0], 0);
  assert.match(describeRecipe([{ op: 'reverse' }, { op: 'stretch', factor: 2.4 }]), /^Reversed, then stretched ×2.4$/);
  assert.equal(describeRecipe([]), 'As caught');
});

test('found: diary helpers', () => {
  assert.deepEqual(parseTags('Spoon, kitchen  #metal spoon'), ['spoon', 'kitchen', 'metal']);
  assert.deepEqual(autoTags({ pitched: true, seconds: 0.3, root: 80 }), ['pitched', 'short', 'high']);
  const g = groupByDay([
    { id: 1, createdAt: '2026-12-13T10:00:00Z' }, { id: 2, createdAt: '2026-12-14T09:00:00Z' }, { id: 3, createdAt: '2026-12-14T11:00:00Z' },
  ]);
  assert.deepEqual(g.map((d) => d.day), ['2026-12-14', '2026-12-13']);
  assert.deepEqual(g[0].items.map((e) => e.id), [3, 2]);
  // Days are your own: in Nepal (UTC+5:45) 20:00 UTC on the 14th is already the 15th.
  const np = groupByDay([{ id: 1, createdAt: '2026-12-14T20:00:00Z' }, { id: 2, createdAt: '2026-12-14T18:00:00Z' }], { tzMinutes: 345 });
  assert.deepEqual(np.map((d) => [d.day, d.items.map((e) => e.id)]), [['2026-12-15', [1]], ['2026-12-14', [2]]]);
  assert.match(defaultSoundName(new Date(2026, 11, 14, 9, 5)), /^Sound, 14 Dec 09:05$/);
});

test('found: your humming voice is one settled note of the hum, with the pitch you sang as its home', async () => {
  const { voiceFromHum, VOICE_SECONDS } = await import('../src/core/found.js');
  const { synthHum } = await import('../src/core/demo.js');
  const { analyseBuffer } = await import('../src/core/pitch.js');
  const { transcribe } = await import('../src/core/intent.js');
  // Quarters around a long note: the long, steady one is the voice.
  const h = synthHum([[60, 1], [62, 1], [64, 3], [62, 1]], { bpm: 100 });
  const { notes } = transcribe(analyseBuffer(h.samples, h.sampleRate));
  const v = voiceFromHum(h.samples, h.sampleRate, notes);
  assert.ok(v, 'a voice is found');
  assert.equal(v.note.midi, notes[2].midi, 'the long note');
  assert.ok(Math.abs(v.home - notes[2].pitch) < 1e-9, 'home = the pitch actually sung');
  assert.ok(v.samples.length <= Math.round((VOICE_SECONDS + 0.05) * h.sampleRate));
  assert.ok(v.samples.length >= 0.5 * h.sampleRate);
  // It sounds the note: the hum tracker hears the same pitch in the cut.
  assert.ok(Math.abs(soundPitch(v.samples, h.sampleRate).midi - v.home) < 0.5);
  // Nothing usable: notes too short, or written far from what was sung (edited by hand), or no audio.
  assert.equal(voiceFromHum(h.samples, h.sampleRate, notes.map((n) => ({ ...n, end: n.start + 0.1 }))), null);
  assert.equal(voiceFromHum(h.samples, h.sampleRate, notes.map((n) => ({ ...n, midi: n.midi + 2 }))), null);
  assert.equal(voiceFromHum(h.samples, h.sampleRate, notes.map((n) => ({ ...n, pitch: null }))), null);
});

test('found: glitch slices fade in and out fully, so the stutter doesn’t click', () => {
  const x = new Float32Array(SR).fill(0.5);                  // a steady level: any jump is a slice edge
  const y = MUTATIONS.glitch.run(x, SR, { sliceMs: 40, seed: 3 });
  let jump = 0;
  for (let i = 1; i < y.length; i++) jump = Math.max(jump, Math.abs(y[i] - y[i - 1]));
  assert.ok(jump < 0.05, `largest step between samples ${jump.toFixed(3)}`);
  assert.equal(y[0], 0);
});
