// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Binamra Bhusal
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STEPS, SLOTS, DRUMS, newMachine, setStep, toggleStep, clearTrack, hasHits, stepTimes, stepSeconds,
  loopSeconds, nearestStep, clampBpm, saveMachine, restoreMachine, drumKit, renderLoop, SWING,
  BAR, loopSteps, setBars, copyBar, clampGain,
} from '../src/core/machine.js';
import { levelSound } from '../src/core/found.js';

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
  m.bpm = 120; m.bars = 1;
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

test('the loop is 4 bars of 4/4 by default, and 1 or 2 bars when you pick them', () => {
  const m = newMachine();
  assert.equal(m.bars, 4);
  assert.equal(loopSteps(m), 4 * BAR);
  assert.ok(Math.abs(loopSeconds(120, loopSteps(m)) - 8) < 1e-9);   // 4 bars at 120 BPM is 8 s
  setStep(m, 0, 0, 0); setStep(m, 0, 6, 0);
  setBars(m, 1);
  assert.equal(loopSteps(m), BAR);
  setStep(m, 0, 20, 0);                        // stored, but outside a 1-bar loop
  setBars(m, 3);                               // not a choice: nothing changes
  assert.equal(m.bars, 1);
  setBars(m, 4);                               // going longer repeats bar 1
  for (const b of [0, 1, 2, 3]) {
    assert.equal(m.tracks[0].steps[b * BAR], 0);
    assert.equal(m.tracks[0].steps[b * BAR + 6], 0);
    assert.equal(m.tracks[0].steps[b * BAR + 4], null);
  }
});

test('copying a bar fills the other bars of the loop, for one row or all', () => {
  const m = newMachine();
  setStep(m, 1, BAR + 4, 0);                   // snare on beat 2 of bar 2
  setStep(m, 0, 0, 0);
  copyBar(m, 1, 1);
  for (const b of [0, 2, 3]) assert.equal(m.tracks[1].steps[b * BAR + 4], 0);
  assert.equal(m.tracks[0].steps[BAR], null);  // other rows untouched
  copyBar(m, 0);
  assert.equal(m.tracks[0].steps[3 * BAR], 0);
  assert.equal(m.tracks[1].steps[3 * BAR + 4], 0);  // bar 1 got the snare from the first copy
});

test('an old one-bar loop comes back repeated to 4 bars; volumes are kept and kept in range', () => {
  const old = JSON.stringify({ v: 1, bpm: 90, swing: false, tracks: [{ steps: [0, null, null, null, 0], mute: false }], slots: [] });
  const { machine } = restoreMachine(old);
  assert.equal(machine.bars, 4);
  for (const b of [0, 1, 2, 3]) assert.equal(machine.tracks[0].steps[b * BAR + 4], 0);
  const m = newMachine();
  m.bars = 2; m.tracks[2].gain = 0.2;
  const back = restoreMachine(saveMachine(m)).machine;
  assert.equal(back.bars, 2);
  assert.equal(back.tracks[2].gain, 0.2);
  assert.equal(clampGain(5), 1); assert.equal(clampGain(-1), 0);
  const fresh = newMachine();
  assert.ok(fresh.tracks.find((t) => t.drum === 'hat').gain < fresh.tracks.find((t) => t.drum === 'kick').gain);
});

test('a 4-bar mixdown is exactly 4 bars long and a crowded loop stays under clipping', () => {
  const kit = drumKit(SR);
  const m = newMachine();
  m.bpm = 100;
  for (let i = 0; i < loopSteps(m); i++) m.tracks.forEach((t, ti) => { if (t.kind === 'drum') setStep(m, ti, i, 0); });
  m.tracks.forEach((t) => { t.gain = 1; });
  const sources = m.tracks.map((t) => (t.kind === 'drum' ? { samples: kit[t.drum], sampleRate: SR, home: 0 } : null));
  const out = renderLoop(m, sources, { sampleRate: SR, loops: 1 });
  assert.equal(out.length, Math.round(loopSeconds(100, 4 * BAR) * SR));
  assert.ok(out.every(Number.isFinite));
  assert.ok(peak(out) <= 0.95 + 1e-6);
});

test('caught sounds are brought to the same loudness: loud ones down, quiet ones up', () => {
  const tone = (amp) => new Float32Array(SR / 2).map((_, i) => Math.sin((2 * Math.PI * 300 * i) / SR) * amp);
  const rms = (x) => Math.sqrt(x.reduce((e, v) => e + v * v, 0) / x.length);
  const loud = levelSound(tone(1)), quiet = levelSound(tone(0.02));
  assert.ok(Math.abs(rms(loud) - rms(quiet)) < 0.01);
  assert.ok(rms(loud) < 0.2 && rms(loud) > 0.12);
  // A sharp click with a long quiet tail is capped by its peak instead.
  const click = new Float32Array(SR / 2); click[100] = 1; click[101] = -1;
  assert.ok(peak(levelSound(click)) <= 0.85 + 1e-6);
  assert.ok(levelSound(new Float32Array(100)).every((v) => v === 0));   // silence stays silence
});
