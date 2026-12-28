// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Binamra Bhusal
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STEPS, SLOTS, DRUMS, newMachine, setStep, toggleStep, clearTrack, hasHits, stepTimes, stepSeconds,
  loopSeconds, nearestStep, clampBpm, saveMachine, restoreMachine, drumKit, renderLoop, SWING,
  BAR, loopSteps, setBars, copyBar, clampGain, SIGS, barSteps, sigSteps, setSig, awayHits, moveStep, stepInfo, tuneSteps,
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

test('your hummed tune goes onto a sound row note for note, in the shortest loop that holds it', async () => {
  const { tuneSteps } = await import('../src/core/machine.js');
  // Starts as written on the Notes tab, in sixteenths (bar 1 beat 1 = 0).
  const one = tuneSteps([{ midi: 60, e: 0 }, { midi: 62, e: 4 }, { midi: 64.2, e: 8 }, { midi: 65, e: 14 }]);
  assert.equal(one.bars, 1);
  assert.equal(one.dropped, 0);
  assert.deepEqual([0, 4, 8, 14].map((i) => one.steps[i]), [60, 62, 64, 65]);
  assert.equal(one.steps.filter((v) => v != null).length, 4, 'nothing added');
  // A pickup before bar 1 (negative e): the loop starts at the pickup's bar, so beats stay beats.
  const pickup = tuneSteps([{ midi: 67, e: -4 }, { midi: 69, e: 0 }, { midi: 71, e: 16 }]);
  assert.deepEqual([12, 16, 32].map((i) => pickup.steps[i]), [67, 69, 71]);
  assert.equal(pickup.bars, 4);
  // Longer than 4 bars: the notes that don't fit are counted, not squeezed in.
  const long = tuneSteps(Array.from({ length: 24 }, (_, i) => ({ midi: 60 + (i % 5), e: i * 4 })));
  assert.equal(long.bars, 4);
  assert.equal(long.dropped, 8);
  assert.equal(long.steps.length, STEPS);
  // 3/4: positions count from the hum's own bar, sixteenth for sixteenth.
  const waltz = tuneSteps([{ midi: 60, e: 12 }, { midi: 64, e: 20 }, { midi: 67, e: 24 }], { barLen: 12 });
  assert.deepEqual([0, 8, 12].map((i) => waltz.steps[i]), [60, 64, 67]);
  assert.equal(waltz.bars, 2);                // two bars of 3/4: it loops as a waltz, with no gap
  assert.deepEqual(tuneSteps([]).steps.filter((v) => v != null), []);
});

test('a voice row plays one note at a time, in the saved loop as in playback', () => {
  const m = newMachine();
  setBars(m, 1);
  const long = { samples: new Float32Array(SR).fill(0.5), sampleRate: SR, home: 60 }; // 1 s: longer than a step
  setStep(m, 4, 0, 60); setStep(m, 4, 2, 60);
  const at = (x, step) => x[Math.round((step * stepSeconds(m.bpm) + 0.002) * SR)];
  const poly = renderLoop(m, [null, null, null, null, long], { sampleRate: SR, loops: 1 });
  const mono = renderLoop(m, [null, null, null, null, { ...long, mono: true }], { sampleRate: SR, loops: 1 });
  const g = m.tracks[4].gain;
  assert.ok(Math.abs(at(poly, 3) - 2 * 0.5 * g) < 1e-4, 'overlapping hits add up');
  assert.ok(Math.abs(at(mono, 3) - 0.5 * g) < 1e-4, 'mono: the first note stopped where the second began');
  assert.ok(Math.abs(at(mono, 1) - 0.5 * g) < 1e-4, 'and sounded until then');
  // At the seam: a note near the end would wrap round onto the first one; mono stops it there.
  setStep(m, 4, 14, 60);
  const polySeam = renderLoop(m, [null, null, null, null, long], { sampleRate: SR, loops: 1 });
  const monoSeam = renderLoop(m, [null, null, null, null, { ...long, mono: true }], { sampleRate: SR, loops: 1 });
  assert.ok(Math.abs(at(polySeam, 0) - 2 * 0.5 * g) < 1e-4, 'the step-14 note wraps onto step 0');
  assert.ok(Math.abs(at(monoSeam, 0) - 0.5 * g) < 1e-4, 'mono: only the first note at the top of the loop');
  assert.ok(Math.abs(at(monoSeam, 15) - 0.5 * g) < 1e-4, 'the last note sounds up to the seam');
});

test('a saved sound step far out of range comes back as a playable note, not an endless speed-up', () => {
  const m = newMachine();
  const saved = JSON.parse(saveMachine(m));
  saved.tracks[4].steps[0] = 1e6; saved.tracks[4].steps[1] = -50; saved.tracks[4].steps[2] = 64.4;
  const back = restoreMachine(JSON.stringify(saved)).machine;
  assert.deepEqual(back.tracks[4].steps.slice(0, 3), [127, 0, 64]);
});

const kitSources = (m) => { const kit = drumKit(SR); return m.tracks.map((t) => (t.kind === 'drum' ? { samples: kit[t.drum], sampleRate: SR, home: 0 } : null)); };

test('time signatures: bar lengths, strong beats and counting', () => {
  assert.deepEqual(Object.fromEntries(Object.keys(SIGS).map((s) => [s, sigSteps(s)])), { '4/4': 16, '3/4': 12, '5/4': 20, '6/8': 12, '7/8': 14 });
  const strong = (sig) => Array.from({ length: sigSteps(sig) }, (_, k) => k).filter((k) => stepInfo(sig, k).start);
  assert.deepEqual(strong('4/4'), [0, 4, 8, 12]);
  assert.deepEqual(strong('3/4'), [0, 4, 8]);
  assert.deepEqual(strong('6/8'), [0, 6]);           // two groups of three eighths, not three quarters
  assert.deepEqual(strong('7/8'), [0, 4, 8]);        // 2 + 2 + 3
  assert.deepEqual(stepInfo('4/4', 6), { start: false, beat: 2, sub: 3 });
  assert.deepEqual(stepInfo('7/8', 13), { start: false, beat: 7, sub: 2 });
  for (const [sig, { groups, count, row }] of Object.entries(SIGS)) {
    assert.equal(sigSteps(sig) % 2, 0, `${sig}: an even bar, so swing leans the same steps in every bar`);
    assert.equal(sigSteps(sig) / count, Number(sig.split('/')[0]), `${sig}: as many beats as its top number`);
    assert.ok(sigSteps(sig) * 4 <= STEPS, sig);
    // A phone row never cuts a group in half.
    let at = 0; const ends = groups.map((g) => (at += g));
    for (let c = row; c < sigSteps(sig); c += row) assert.ok(ends.includes(c), `${sig}: row ends inside a group`);
  }
});

test('changing the time signature keeps every hit in its bar and place; nothing is lost in a shorter bar', () => {
  for (const sig of Object.keys(SIGS)) {
    const m = newMachine(), n = sigSteps(sig);
    for (let b = 0; b < 4; b++) for (const k of [0, 5, 11, 12, 15]) setStep(m, 4, b * BAR + k, 60 + b + k);
    const before = JSON.stringify(m.tracks);
    setSig(m, sig);
    assert.equal(barSteps(m), n);
    assert.equal(loopSteps(m), 4 * n);
    for (let b = 0; b < 4; b++) for (const k of [0, 5, 11, 12, 15]) if (k < n) assert.equal(m.tracks[4].steps[b * n + k], 60 + b + k, `${sig} bar ${b + 1} step ${k}`);
    const fits = [0, 5, 11, 12, 15].filter((k) => k < n).length;
    assert.equal(m.tracks[4].steps.filter((v) => v != null).length, 4 * fits);
    assert.equal(awayHits(m), 4 * (5 - fits));
    assert.equal(awayHits(m, 0), 0);
    setSig(m, '4/4');
    assert.equal(awayHits(m), 0);
    assert.deepEqual(JSON.parse(JSON.stringify(m.tracks)).map((t) => t.steps), JSON.parse(before).map((t) => t.steps), `${sig} and back`);
  }
  const m = newMachine();
  setSig(m, '9/8'); setSig(m, 'toString');            // not choices
  assert.equal(m.sig, '4/4');
});

test('hits put away follow the bars: copied, repeated and cleared with them', () => {
  const m = newMachine();
  setBars(m, 1);
  setStep(m, 0, 0, 0); setStep(m, 0, 14, 0);
  setSig(m, '3/4');
  assert.equal(awayHits(m), 1);
  setBars(m, 2);
  assert.equal(awayHits(m), 2);
  setStep(m, 0, 12, null);
  copyBar(m, 1);
  setSig(m, '4/4');
  assert.deepEqual(m.tracks[0].steps.slice(0, 32).flatMap((v, i) => (v == null ? [] : [i])), [14, 30]);
  setSig(m, '3/4');
  clearTrack(m, 0);
  assert.equal(awayHits(m), 0);
  setSig(m, '4/4');
  assert.equal(hasHits(m), false);
});

test('a loop comes back in its time signature, with the hits put away; 4/4 loops open unchanged', () => {
  const m = newMachine();
  for (const k of [0, 6, 13, 15]) { setStep(m, 0, BAR + k, 0); setStep(m, 5, BAR + k, 70); }
  setSig(m, '7/8');
  const back = restoreMachine(saveMachine(m)).machine;
  assert.equal(back.sig, '7/8');
  assert.deepEqual(back.tracks.map((t) => t.steps), m.tracks.map((t) => t.steps));
  assert.equal(awayHits(back), 2);
  assert.equal(setSig(back, '4/4').tracks[5].steps[BAR + 15], 70);
  // As the app before time signatures wrote it: 64 steps a row, no `sig`.
  const steps = Array(64).fill(null); steps[0] = 0; steps[63] = 0;
  const old = restoreMachine(JSON.stringify({ v: 2, bpm: 95, swing: true, bars: 4, tracks: [{ steps, mute: false, gain: 0.7 }], slots: [] })).machine;
  assert.equal(old.sig, '4/4');
  assert.equal(old.bpm, 95);
  assert.deepEqual(old.tracks[0].steps.slice(0, 64), steps);
  assert.equal(loopSteps(old), 64);
  // A 4/4 loop is still written in a way that older app reads (version 2).
  assert.equal(JSON.parse(saveMachine(old)).v, 2);
  // Odd data doesn't break it.
  for (const bad of [{ sig: '9/8' }, { sig: 7 }, { sig: '__proto__' }]) assert.equal(restoreMachine(JSON.stringify({ v: 3, ...bad, tracks: [{ tail: 'x' }] })).machine.sig, '4/4');
});

test('the saved loop is exactly 4 bars long in every time signature, at any whole tempo', () => {
  for (const sig of Object.keys(SIGS)) for (const bpm of [83, 97, 101]) {
    const m = newMachine();
    setSig(m, sig); m.bpm = bpm;
    const n = sigSteps(sig);
    for (let b = 0; b < 4; b++) setStep(m, 0, b * n, 0);   // a kick on every beat 1
    const out = renderLoop(m, kitSources(m), { sampleRate: SR, loops: 1 });
    const quarters = { '4/4': 4, '3/4': 3, '5/4': 5, '6/8': 3, '7/8': 3.5 }[sig];
    assert.equal(out.length, Math.round(4 * quarters * (60 / bpm) * SR), `${sig} at ${bpm}`);
    for (let b = 0; b < 4; b++) {
      const at = Math.round(b * quarters * (60 / bpm) * SR);
      const energy = (from) => { let e = 0; for (let i = 0; i < 1500; i++) e += out[(from + i + out.length) % out.length] ** 2; return e; };
      assert.ok(energy(at) > 50 * (energy(at - 1500) + 1e-6), `${sig} at ${bpm}: kick on bar ${b + 1}`);
    }
  }
});

test('changing the time signature while it plays carries on from the same place in the bar', () => {
  const m = newMachine();
  setSig(m, '3/4');
  assert.equal(moveStep(BAR + 5, BAR, m), 12 + 5);     // bar 2, step 6 stays bar 2, step 6
  assert.equal(moveStep(BAR + 13, BAR, m), 24);        // past the shorter bar's end: bar 3, beat 1
  assert.equal(moveStep(3 * BAR + 13, BAR, m), 0);     // in the last bar: round to the top
  setSig(m, '5/4');
  assert.equal(moveStep(2 * 12 + 11, 12, m), 2 * 20 + 11);
});

test('a tune hummed in 6/8 or 3/4 fills whole bars of its own time signature', () => {
  const jig = tuneSteps([0, 6, 12, 18, 24, 30].map((e, i) => ({ midi: 60 + i, e })), { barLen: 12 });
  assert.equal(jig.bars, 4);                            // 3 bars of notes: the next loop length that holds them
  const long = tuneSteps([0, 47, 48].map((e) => ({ midi: 60, e })), { barLen: 12 });
  assert.equal(long.dropped, 1);                       // 4 bars of 6/8 end at step 48
});
