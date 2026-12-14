// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Binamra Bhusal
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STEPS, SLOTS, DRUMS, newMachine, setStep, toggleStep, clearTrack, hasHits, stepTimes, stepSeconds,
  loopSeconds, nearestStep, clampBpm, saveMachine, restoreMachine, drumKit, renderLoop, SWING,
} from '../src/core/machine.js';

const SR = 44100;
const peak = (x) => x.reduce((p, v) => Math.max(p, Math.abs(v)), 0);

test('a new machine is empty: four drum rows, four sound rows, nothing written for you', () => {
  const m = newMachine();
  assert.equal(m.tracks.length, DRUMS.length + SLOTS);
  assert.ok(m.tracks.every((t) => t.steps.length === STEPS && t.steps.every((s) => s === null)));
  assert.equal(hasHits(m), false);
});

test('tapping a square turns it on and off; drum hits are 0, sound hits keep their note', () => {
  const m = newMachine();
  toggleStep(m, 0, 4);
  assert.equal(m.tracks[0].steps[4], 0);
  toggleStep(m, 0, 4);
  assert.equal(m.tracks[0].steps[4], null);
  setStep(m, 0, 2, 67);                       // a drum ignores the note
  assert.equal(m.tracks[0].steps[2], 0);
  setStep(m, 5, 3, 64.4);                     // a sound row keeps a whole note
  assert.equal(m.tracks[5].steps[3], 64);
  setStep(m, 5, 99, 60);                      // out of range: nothing
  assert.equal(hasHits(m), true);
  clearTrack(m, 5); clearTrack(m, 0);
  assert.equal(hasHits(m), false);
});

test('timing: sixteenths at the tempo, swing leans the off-beats late, taps land on the nearest step', () => {
  assert.equal(clampBpm(10), 60); assert.equal(clampBpm(400), 180); assert.equal(clampBpm('x'), 100);
  assert.ok(Math.abs(stepSeconds(120) - 0.125) < 1e-9);
  assert.ok(Math.abs(loopSeconds(120) - 2) < 1e-9);
  const straight = stepTimes(120, false), swung = stepTimes(120, true);
  assert.equal(straight[4], 0.5);
  assert.equal(swung[4], 0.5);                // on-beats don't move
  assert.ok(Math.abs(swung[5] - (0.625 + SWING * 0.125)) < 1e-9);
  assert.equal(nearestStep(0.51, 120), 4);
  assert.equal(nearestStep(1.97, 120), 0);    // just before the top wraps to step 1
});

test('the loop is remembered and read back; bad data gives an empty machine', () => {
  const m = newMachine();
  m.bpm = 132; m.swing = true; m.tracks[1].mute = true;
  setStep(m, 1, 8, 0); setStep(m, 4, 0, 62);
  const back = restoreMachine(saveMachine(m, [{ id: 'abc', recipe: [{ op: 'reverse' }] }, null]));
  assert.equal(back.machine.bpm, 132);
  assert.equal(back.machine.swing, true);
  assert.equal(back.machine.tracks[1].mute, true);
  assert.equal(back.machine.tracks[1].steps[8], 0);
  assert.equal(back.machine.tracks[4].steps[0], 62);
  assert.deepEqual(back.slots[0], { id: 'abc', recipe: [{ op: 'reverse' }] });
  assert.equal(back.slots[1], null);
  for (const bad of [null, '', '{', '{"v":9}', '{"v":1,"tracks":"no","slots":[{"id":3}]}']) {
    const r = restoreMachine(bad);
    assert.equal(hasHits(r.machine), false);
    assert.equal(r.slots.length, SLOTS);
    assert.ok(r.slots.every((s) => s === null));
  }
});

test('the drum kit is the same every time, finite and below clipping', () => {
  const a = drumKit(SR), b = drumKit(SR);
  for (const d of DRUMS) {
    assert.ok(a[d].length > SR * 0.05, d);
    assert.ok(a[d].every(Number.isFinite), d);
    assert.ok(peak(a[d]) <= 0.91 && peak(a[d]) > 0.5, d);
    assert.deepEqual(a[d], b[d]);
  }
});

test('the mixdown puts hits where they belong, pitches sounds, and loops without a gap', () => {
  const kit = drumKit(SR);
  const m = newMachine();
  m.bpm = 120;
  setStep(m, 0, 0, 0);                        // kick on 1
  setStep(m, 0, 8, 0);                        // kick on 3
  const tone = new Float32Array(SR).map((_, i) => Math.sin((2 * Math.PI * 440 * i) / SR) * 0.5);
  setStep(m, 4, 4, 81);                       // the tone an octave up (A5), on step 5
  const sources = m.tracks.map((t) => (t.kind === 'drum' ? { samples: kit[t.drum], sampleRate: SR, home: 0 } : t.slot === 0 ? { samples: tone, sampleRate: SR, home: 69 } : null));
  const out = renderLoop(m, sources, { sampleRate: SR, loops: 2 });
  assert.equal(out.length, Math.round(4 * SR));
  assert.ok(out.every(Number.isFinite));
  assert.ok(peak(out) <= 0.95 + 1e-6);
  const energy = (from, len) => { let e = 0; for (let i = from; i < from + len; i++) e += out[i] ** 2; return e; };
  assert.ok(energy(Math.round(1.0 * SR), 2000) > 1);     // the kick on 3 (1 s in)
  // The tone starts at step 5 (0.5 s) and at double speed lasts 0.5 s: count its zero crossings.
  let zc = 0;
  for (let i = Math.round(0.52 * SR); i < Math.round(0.62 * SR); i++) if ((out[i - 1] < 0) !== (out[i] < 0)) zc++;
  assert.ok(Math.abs(zc / 0.1 / 2 - 880) < 60, `heard ${zc / 0.2} Hz`);
  // Muted rows are left out.
  m.tracks.forEach((t) => { t.mute = true; });
  assert.equal(peak(renderLoop(m, sources, { sampleRate: SR, loops: 1 })), 0);
});
