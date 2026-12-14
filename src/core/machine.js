// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Binamra Bhusal
// The pocket machine: a 16-step loop of four drums and four sounds you caught.
// Pure logic, no DOM and no Web Audio: the loop's shape, its timing, a small drum
// kit made from maths (no sample files), and a mixdown to plain samples so a loop
// can be saved as a WAV that repeats without a gap.
//
// The loop starts empty. Surilo never writes a beat for you: every hit in it is one
// you tapped or played.

import { rng } from './found.js';

export const STEPS = 16;                 // one bar of sixteenths
export const SLOTS = 4;                  // sounds you can catch into the machine
export const DRUMS = ['kick', 'snare', 'hat', 'clap'];
export const DRUM_NAMES = { kick: 'Kick', snare: 'Snare', hat: 'Hat', clap: 'Clap' };
export const MIN_BPM = 60, MAX_BPM = 180, DEFAULT_BPM = 100;
export const SWING = 0.33;               // how far the off-beat sixteenths lean late, as a share of a step

export const clampBpm = (bpm) => Math.max(MIN_BPM, Math.min(MAX_BPM, Math.round(Number(bpm) || DEFAULT_BPM)));
export const stepSeconds = (bpm) => 60 / clampBpm(bpm) / 4;
export const loopSeconds = (bpm, steps = STEPS) => stepSeconds(bpm) * steps;
export const isDrum = (track) => track.kind === 'drum';

const emptySteps = () => Array(STEPS).fill(null);

/** A fresh, empty machine: four drum rows, then four sound rows. */
export function newMachine() {
  return {
    bpm: DEFAULT_BPM,
    swing: false,
    tracks: [
      ...DRUMS.map((d) => ({ kind: 'drum', drum: d, name: DRUM_NAMES[d], steps: emptySteps(), mute: false, gain: d === 'hat' ? 0.55 : 0.85 })),
      ...Array.from({ length: SLOTS }, (_, i) => ({ kind: 'sound', slot: i, name: `Sound ${i + 1}`, steps: emptySteps(), mute: false, gain: 0.8 })),
    ],
  };
}

/**
 * Put a hit at `step` of track `ti`, or take it away. A drum hit is 0; a sound hit is
 * the note (midi) it plays at. Returns the machine.
 */
export function setStep(m, ti, step, value) {
  const t = m.tracks[ti];
  if (!t || step < 0 || step >= STEPS) return m;
  t.steps[step] = value == null ? null : isDrum(t) ? 0 : Math.round(value);
  return m;
}

/** Tap a square: on if it was off (at `value`), off if it was on. */
export function toggleStep(m, ti, step, value = 0) {
  const t = m.tracks[ti];
  if (!t) return m;
  return setStep(m, ti, step, t.steps[step] == null ? value : null);
}

export function clearTrack(m, ti) { if (m.tracks[ti]) m.tracks[ti].steps = emptySteps(); return m; }
export const hasHits = (m) => m.tracks.some((t) => t.steps.some((s) => s != null));

/** When each step starts, in seconds from the top of the loop. Swing leans the off-beats late. */
export function stepTimes(bpm, swing = false, steps = STEPS) {
  const d = stepSeconds(bpm);
  return Array.from({ length: steps }, (_, i) => i * d + (swing && i % 2 ? SWING * d : 0));
}

/** The step nearest to `elapsed` seconds into the loop (for writing a live tap into it). */
export function nearestStep(elapsed, bpm, steps = STEPS) {
  const n = Math.round(elapsed / stepSeconds(bpm));
  return ((n % steps) + steps) % steps;
}

/** What to keep on the device: the loop itself, and which diary sound sits in each slot. */
export function saveMachine(m, slots = []) {
  return JSON.stringify({
    v: 1, bpm: m.bpm, swing: m.swing,
    tracks: m.tracks.map((t) => ({ steps: t.steps, mute: t.mute })),
    slots: slots.map((s) => (s?.id ? { id: s.id, recipe: s.recipe || [] } : null)),
  });
}

/** Read back what saveMachine kept. Anything missing or odd falls back to an empty machine. */
export function restoreMachine(text) {
  const m = newMachine();
  let slots = Array(SLOTS).fill(null);
  try {
    const s = JSON.parse(text || 'null');
    if (!s || s.v !== 1) return { machine: m, slots };
    m.bpm = clampBpm(s.bpm);
    m.swing = !!s.swing;
    (s.tracks || []).slice(0, m.tracks.length).forEach((t, i) => {
      const steps = Array.isArray(t?.steps) ? t.steps.slice(0, STEPS) : [];
      m.tracks[i].steps = emptySteps().map((_, k) => (Number.isFinite(steps[k]) ? (isDrum(m.tracks[i]) ? 0 : Math.round(steps[k])) : null));
      m.tracks[i].mute = !!t?.mute;
    });
    slots = Array.from({ length: SLOTS }, (_, i) => {
      const x = s.slots?.[i];
      return x && typeof x.id === 'string' ? { id: x.id, recipe: Array.isArray(x.recipe) ? x.recipe : [] } : null;
    });
  } catch { /* keep the empty machine */ }
  return { machine: m, slots };
}

// ---------- The drum kit ----------
// Four short hits made from sine waves and noise, so the repo carries no sample files.

function finish(x, peak = 0.9) {
  let top = 0;
  for (const v of x) top = Math.max(top, Math.abs(v));
  if (top > 0) for (let i = 0; i < x.length; i++) x[i] *= peak / top;
  return x;
}

/** A one-pole high-pass, enough to take the thud out of noise. */
function highpass(x, sr, hz) {
  const a = 1 / (1 + (2 * Math.PI * hz) / sr);
  let py = 0, px = 0;
  for (let i = 0; i < x.length; i++) { const y = a * (py + x[i] - px); px = x[i]; x[i] = py = y; }
  return x;
}

function kick(sr) {
  const n = Math.round(0.42 * sr), x = new Float32Array(n), r = rng(7);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const hz = 45 + 110 * Math.exp(-t / 0.035);
    phase += (2 * Math.PI * hz) / sr;
    x[i] = Math.sin(phase) * Math.exp(-t / 0.13) + (t < 0.003 ? (r() * 2 - 1) * 0.5 : 0);
  }
  return finish(x);
}

function snare(sr) {
  const n = Math.round(0.24 * sr), noise = new Float32Array(n), r = rng(11);
  for (let i = 0; i < n; i++) noise[i] = (r() * 2 - 1) * Math.exp(-(i / sr) / 0.055);
  highpass(noise, sr, 1200);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    x[i] = noise[i] + 0.55 * Math.sin(2 * Math.PI * 185 * t) * Math.exp(-t / 0.035);
  }
  return finish(x, 0.8);
}

function hat(sr) {
  const n = Math.round(0.07 * sr), x = new Float32Array(n), r = rng(13);
  for (let i = 0; i < n; i++) x[i] = (r() * 2 - 1) * Math.exp(-(i / sr) / 0.014);
  highpass(x, sr, 7000);
  return finish(x, 0.6);
}

function clap(sr) {
  const n = Math.round(0.22 * sr), x = new Float32Array(n), r = rng(17);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    let env = 0.6 * Math.exp(-Math.max(0, t - 0.024) / 0.06) * (t >= 0.024 ? 1 : 0);
    for (const b of [0, 0.011, 0.022]) if (t >= b) env = Math.max(env, Math.exp(-(t - b) / 0.005));
    x[i] = (r() * 2 - 1) * env;
  }
  highpass(x, sr, 900);
  return finish(x, 0.8);
}

/** The four drums at `sampleRate`: {kick, snare, hat, clap} as Float32Arrays. Always the same. */
export function drumKit(sampleRate) {
  return { kick: kick(sampleRate), snare: snare(sampleRate), hat: hat(sampleRate), clap: clap(sampleRate) };
}

// ---------- Mixdown ----------

/**
 * The loop as plain samples, `loops` times over. `sources[ti]` is {samples, sampleRate,
 * home} for each track (null if the slot is empty); a sound hit at note `n` is played
 * at 2^((n − home)/12) speed, a drum as is. Hits that ring past the end wrap round to
 * the start, so the file repeats seamlessly.
 */
export function renderLoop(m, sources, { sampleRate = 48000, loops = 2 } = {}) {
  const times = stepTimes(m.bpm, m.swing);
  const loopLen = loopSeconds(m.bpm);
  const n = Math.round(loopLen * loops * sampleRate);
  const out = new Float32Array(n);
  m.tracks.forEach((t, ti) => {
    const src = sources[ti];
    if (t.mute || !src?.samples?.length) return;
    for (let loop = 0; loop < loops; loop++) {
      t.steps.forEach((v, si) => {
        if (v == null) return;
        const start = Math.round((loop * loopLen + times[si]) * sampleRate);
        const rate = (src.sampleRate / sampleRate) * (isDrum(t) ? 1 : 2 ** ((v - src.home) / 12));
        const x = src.samples, len = Math.floor((x.length - 1) / rate);
        for (let k = 0; k < len; k++) {
          const p = k * rate, i = Math.floor(p), f = p - i;
          out[(start + k) % n] += (x[i] + (x[i + 1] - x[i]) * f) * t.gain;
        }
      });
    }
  });
  let top = 0;
  for (const v of out) top = Math.max(top, Math.abs(v));
  if (top > 0.95) for (let i = 0; i < n; i++) out[i] *= 0.95 / top;
  return out;
}
