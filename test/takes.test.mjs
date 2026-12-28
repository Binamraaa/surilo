// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Binamra Bhusal
// A hummed phrase caught in the pocket machine is a take: kept whole, played as it was hummed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { trimSound, levelSound, soundPitch, isTake, takePitch, applyRecipe, TAKE_SECONDS, MAX_SECONDS } from '../src/core/found.js';
import {
  newMachine, setStep, setBars, shiftTrack, renderLoop, fileLoops, trackRounds, loopSeconds, loopSteps, stepSeconds, BAR,
} from '../src/core/machine.js';
import { createMachinePlayer } from '../src/audio/machine-player.js';
import { synthHum } from '../src/core/demo.js';

const ROW = 4;                                     // the first sound row
const catchIt = (x, sr) => levelSound(trimSound(x, sr, { maxSeconds: TAKE_SECONDS }));
const hum = (beats) => synthHum(Array.from({ length: beats }, (_, i) => [[60.4, 62.4, 64.4, 67.4][i % 4], 1]), { bpm: 100 });
const only = (src) => Array.from({ length: 8 }, (_, i) => (i === ROW ? src : null));
const takeOf = (samples, sampleRate) => ({ samples, sampleRate, home: takePitch(samples, sampleRate).midi, take: true });
/** A take of `seconds` at a steady level, so where it sounds is easy to see. */
const flat = (seconds, sr = 8000) => ({ samples: new Float32Array(Math.round(seconds * sr)).fill(0.5), sampleRate: sr, home: 60, take: true });

test('take: a 12-second hum is kept whole, not cut at 4 seconds', () => {
  const h = hum(20);
  const cut = catchIt(h.samples, h.sampleRate);
  assert.ok(cut.length / h.sampleRate > 11.5, `kept ${(cut.length / h.sampleRate).toFixed(1)} s`);
  assert.equal(isTake(cut, h.sampleRate), true);
  const long = catchIt(new Float32Array(40 * 8000).map((_, i) => Math.sin(i / 6)), 8000);
  assert.equal(long.length, TAKE_SECONDS * 8000);
});

test('take: a phrase is a take, a struck glass, a noise and one held note stay one-shots', () => {
  const sr = 44100;
  const phrase = synthHum([[60, 1], [62, 1], [64, 1], [62, 1]], { bpm: 100 });
  assert.ok(phrase.samples.length / phrase.sampleRate < MAX_SECONDS + 1);
  assert.equal(isTake(catchIt(phrase.samples, phrase.sampleRate), phrase.sampleRate), true);
  const held = synthHum([[60.3, 4]], { bpm: 100 });
  assert.equal(isTake(catchIt(held.samples, held.sampleRate), held.sampleRate), false, 'one held note');
  const ting = new Float32Array(2 * sr).map((_, i) => Math.sin((2 * Math.PI * 880 * i) / sr) * Math.exp(-i / sr * 3) * 0.4);
  assert.equal(isTake(catchIt(ting, sr), sr), false, 'a glass');
  let s = 5;
  const noise = new Float32Array(1.5 * sr).map((_, i) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s / 0x7fffffff - 0.5) * Math.exp(-i / sr * 2); });
  assert.equal(isTake(catchIt(noise, sr), sr), false, 'a noise');
});

test('take: in the loop it comes out sample for sample as caught, whatever the tempo', () => {
  const h = hum(14), sr = h.sampleRate;             // hummed 40 cents off the notes, as people do
  const src = takeOf(catchIt(h.samples, sr), sr);
  assert.equal(src.home, Math.round(src.home));
  assert.ok(Math.abs(soundPitch(src.samples.subarray(0, 4 * sr), sr).midi - src.home) > 0.05, 'not on a note itself');
  for (const bpm of [83, 100]) {
    const m = newMachine();
    m.bpm = bpm;
    setStep(m, ROW, 0, src.home);
    const out = renderLoop(m, only(src), { sampleRate: sr, loops: fileLoops(m, only(src)) });
    let worst = 0;
    for (let i = 0; i < src.samples.length - 1; i++) worst = Math.max(worst, Math.abs(out[i] - src.samples[i] * m.tracks[ROW].gain));
    assert.ok(worst < 1e-6, `at ${bpm} BPM: off by ${worst}`);
  }
});

test('take: longer than the loop it plays to its end, and the saved file grows to hold it', () => {
  const m = newMachine();
  m.bpm = 120;                                      // 4 bars = 8 s, a beat = 0.5 s
  setStep(m, ROW, 0, 60);
  for (const [seconds, rounds] of [[3, 1], [8, 1], [8.4, 1], [8.6, 2], [16.2, 2], [30, 4]]) {
    const src = flat(seconds);
    assert.equal(trackRounds(m, ROW, src), rounds, `${seconds} s`);
    assert.equal(fileLoops(m, only(src)), rounds);
  }
  const src = flat(12), out = renderLoop(m, only(src), { sampleRate: 8000, loops: 2 });
  const at = (t) => out[Math.round(t * 8000)];
  const level = 0.5 * m.tracks[ROW].gain;
  assert.equal(out.length, 16 * 8000);
  for (const t of [0.1, 7.9, 8.1, 11.9]) assert.ok(Math.abs(at(t) - level) < 1e-6, `one clean take at ${t} s`);
  assert.equal(at(12.1), 0);
  // One or two bars: the file is still whole 4-bar phrases.
  setBars(m, 1);
  assert.equal(trackRounds(m, ROW, src), 6);        // 12 s over 2 s bars
  assert.equal(fileLoops(m, only(src)) % 4, 0);
  // Takes of awkward lengths don't make an endless file, and each still fits whole.
  const srcs = only(flat(29)); srcs[5] = flat(23); setStep(m, 5, 0, 60);
  const n = fileLoops(m, srcs);
  assert.ok(n * loopSeconds(120, BAR) <= 120 && n >= 15, `${n} rounds`);
});

test('take: started late in the loop its end wraps round, and a second hit starts it again', () => {
  const m = newMachine();
  m.bpm = 120;
  setStep(m, ROW, 48, 60);                          // bar 4: 6 s in
  const src = flat(5), g = 0.5 * m.tracks[ROW].gain;
  let out = renderLoop(m, only(src), { sampleRate: 8000, loops: 1 });
  assert.ok(Math.abs(out[1 * 8000] - g) < 1e-6, 'its last seconds sound at the top of the loop');
  assert.equal(out[4 * 8000], 0);
  setStep(m, ROW, 56, 60);                          // 1 s later
  out = renderLoop(m, only(src), { sampleRate: 8000, loops: 1 });
  assert.ok(Math.abs(out[Math.round(7.5 * 8000)] - g) < 1e-6, 'one at a time, not two on top of each other');
});

test('take: a longer loop doesn’t chop it, one-shots still repeat', () => {
  const m = newMachine();
  m.bpm = 120;
  setBars(m, 1);
  setStep(m, ROW, 0, 60); setStep(m, 0, 0, 0);
  const rounds = m.tracks.map((_, ti) => trackRounds(m, ti, only(flat(7))[ti]));
  setBars(m, 4, rounds);
  assert.deepEqual(m.tracks[ROW].steps.flatMap((v, i) => (v == null ? [] : [i])), [0]);
  assert.deepEqual(m.tracks[0].steps.flatMap((v, i) => (v == null ? [] : [i])), [0, 16, 32, 48]);
});

test('take: caught over an older sound, the row’s hits move to its own note', () => {
  const m = newMachine();
  setStep(m, ROW, 0, 72); setStep(m, ROW, 8, 74);
  shiftTrack(m, ROW, 55 - 72);
  assert.deepEqual([m.tracks[ROW].steps[0], m.tracks[ROW].steps[8]], [55, 57]);
});

test('take: a mutation keeps its whole length; one-shots keep their limit', () => {
  const x = flat(12).samples;
  const step = { op: 'stretch', factor: 1.5, seed: 1 };
  assert.equal(applyRecipe(x, 8000, [step], { take: true }).length, 18 * 8000);
  assert.equal(applyRecipe(x, 8000, [step]).length, MAX_SECONDS * 2 * 8000);
  assert.equal(applyRecipe(x, 8000, [{ op: 'echo', ms: 100, repeats: 3 }], { take: true }).length, Math.round(12.3 * 8000));
});

// ---------- Live playback, on a clock we move by hand ----------

function live(m, src, run) {
  const real = { setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval, raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
  let tick = null;
  const started = [];
  const param = (value) => ({ value, setValueAtTime() {}, linearRampToValueAtTime() {}, setTargetAtTime() {} });
  const node = (extra) => ({ connect() {}, gain: param(1), ...extra });
  const ctx = {
    currentTime: 0, state: 'running', destination: {},
    createDynamicsCompressor: () => node({ context: ctx, threshold: {}, knee: {}, ratio: {}, attack: {}, release: {} }),
    createGain: () => node(),
    createBuffer: (_, length, sampleRate) => ({ length, sampleRate, copyToChannel() {} }),
    createBufferSource: () => { const s = node({ playbackRate: param(1), start(t, into = 0) { s.at = t; s.into = into; started.push(s); }, stop(t = 0) { s.stopAt = Math.min(s.stopAt ?? Infinity, t); } }); return s; },
  };
  globalThis.setInterval = (f) => { tick = f; return 1; };
  globalThis.clearInterval = () => { tick = null; };
  globalThis.requestAnimationFrame = () => 0; globalThis.cancelAnimationFrame = () => {};
  try {
    const player = createMachinePlayer(() => ctx, { getMachine: () => m, sourceFor: (ti) => (ti === ROW ? src : null) });
    const to = (t) => { while (ctx.currentTime < t) { ctx.currentTime += 0.025; tick?.(); } };
    run({ player, started, to });
  } finally {
    Object.assign(globalThis, { setInterval: real.setInterval, clearInterval: real.clearInterval, requestAnimationFrame: real.raf, cancelAnimationFrame: real.caf });
  }
}

test('take, live: it starts again exactly as often as in the saved file, at its own speed, never cut', () => {
  for (const seconds of [3, 8.3, 12, 20]) {
    const m = newMachine();
    m.bpm = 120;
    setStep(m, ROW, 0, 60);
    const src = flat(seconds), every = trackRounds(m, ROW, src) * loopSeconds(120, loopSteps(m));
    live(m, src, ({ player, started, to }) => {
      player.start(); to(50);
      const from = started[0].at;
      assert.equal(started.length, Math.ceil((50 + 0.12 - from) / every), `${seconds} s`);
      started.forEach((s, i) => {
        assert.ok(Math.abs(s.at - from - i * every) < 1e-6);
        assert.equal(s.playbackRate.value, 1);
        assert.equal(s.stopAt, undefined, 'not cut');
      });
    });
  }
});

test('take, live: muting, taking its hit away or stopping silences it at once', () => {
  const setup = () => { const m = newMachine(); m.bpm = 120; setStep(m, ROW, 0, 60); return m; };
  for (const act of [(m) => { m.tracks[ROW].mute = true; }, (m) => setStep(m, ROW, 0, null), (m, p) => p.stop()]) {
    const m = setup();
    live(m, flat(20), ({ player, started, to }) => {
      player.start(); to(5); act(m, player); to(5.1);
      assert.ok(started[0].stopAt < 5.2, `stopped at ${started[0].stopAt}`);
    });
  }
  // Tapped with the loop stopped: hush ends it.
  live(setup(), flat(20), ({ player, started }) => { player.tap(ROW, 60); player.hush(); assert.ok(started[0].stopAt < 0.1); });
});

test('take, live: played in from a pad and recorded, it isn’t started over when its step comes round', () => {
  const m = newMachine();
  m.bpm = 120; setBars(m, 1);                       // a 2 s loop
  live(m, flat(5), ({ player, started, to }) => {
    player.start(); to(1);
    setStep(m, ROW, player.tap(ROW, 60), 60);
    to(5.9);
    assert.equal(started.length, 1, 'still the one you played');
    to(8);
    assert.equal(started.length, 2);
  });
});

test('take, live: edited while it plays, it carries on from the same moment', () => {
  const m = newMachine();
  m.bpm = 120;
  setStep(m, ROW, 0, 60);
  const src = { ...flat(12), base: {} };
  live(m, src, ({ player, started, to }) => {
    player.start(); to(5);
    src.samples = flat(10).samples;                 // the same take, one note shorter
    to(5.1);
    assert.equal(started.length, 2);
    const [was, now] = started;
    assert.ok(was.stopAt < 5.2, 'the old version stops');
    assert.ok(Math.abs(now.into - (now.at - was.at)) < 1e-6, 'the new one is at the same place');
    to(15);
    assert.equal(started.length, 2, 'and is let finish');
    to(17);
    assert.equal(started.length, 3, 'then starts again with the loop');
    src.base = {}; src.samples = flat(3).samples;   // another sound in the row
    to(17.2);
    assert.equal(started.length, 3, 'waits for its next hit');
  });
});

test('one-shots, live: overlap freely, as before', () => {
  const m = newMachine();
  m.bpm = 120;
  setStep(m, ROW, 0, 60); setStep(m, ROW, 1, 60);
  live(m, { ...flat(3), take: false }, ({ player, started, to }) => {
    player.start(); to(1);
    assert.equal(started.length, 2);
    assert.ok(Math.abs(started[1].at - started[0].at - stepSeconds(120)) < 1e-9);
    assert.ok(started.every((s) => s.stopAt === undefined));
  });
});
