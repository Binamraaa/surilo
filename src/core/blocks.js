// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Binamra Bhusal
// Note blocks: a hummed take cut into its notes, so each one can be moved, retuned, made
// shorter or taken out, and still be your own recorded voice.
//
// The recording itself is never changed. A block says which stretch of it to play, where, and
// how many semitones away from how it was sung; `renderBlocks` plays the blocks into a new
// sound. Blocks you haven't touched are copied sample for sample, so splitting alone changes
// nothing. Nothing is added: every block is a stretch of what you hummed.
//
// Pure logic: Float32Array in, Float32Array out, no DOM and no Web Audio.

import { analyseBuffer, midiToHz } from './pitch.js';
import { transcribe } from './intent.js';
import { TAKE_SECONDS } from './found.js';

export const MAX_SEMIS = 12;        // further than an octave a voice stops sounding like one
export const MIN_BLOCK = 0.06;      // s: the shortest a note can be made
const JOIN = 0.006;                 // s: half the crossfade where the recording is cut
const CONTEXT = 0.05;               // s of recording either side of a note, so its pitch reads well
const tidy = (t) => Math.round(t * 1e5) / 1e5;

/**
 * Cut a take into note blocks with the app's own note finder. Together the blocks cover the
 * whole recording, breaths and glides included, cut at the quietest point between two notes.
 * @returns {Array<{id:number, from:number, to:number, at:number, on:number, off:number,
 *   midi:number, pitch:number, tune:number, semis:number}>}
 *   from, to: the stretch of the recording (s); at: where it plays; on, off: where the note
 *   itself sounds in the recording; midi: the note it was read as; pitch: what was really sung;
 *   tune: the singer's own tuning there, so a retuned note stays in tune with the others.
 */
export function splitTake(samples, sampleRate) {
  const { notes } = transcribe(analyseBuffer(samples, sampleRate));
  const seconds = samples.length / sampleRate;
  const cuts = [0];
  for (let i = 1; i < notes.length; i++) cuts.push(quietest(samples, sampleRate, notes[i - 1], notes[i]));
  cuts.push(seconds);
  return notes.map((n, i) => ({
    id: i + 1, from: tidy(cuts[i]), to: tidy(cuts[i + 1]), at: tidy(cuts[i]),
    on: tidy(Math.max(cuts[i], n.start)), off: tidy(Math.min(cuts[i + 1], n.end)),
    midi: n.midi, pitch: n.pitch, tune: tidy(n.pitch - n.midi - (n.cents || 0) / 100), semis: 0,
  }));
}

/** The quietest moment between note `a` and note `b` (just around b's start if they touch). */
function quietest(x, sr, a, b) {
  const mid = (n) => (n.start + n.end) / 2;
  const lo = Math.max(mid(a), Math.min(a.end, b.start) - 0.015), hi = Math.min(mid(b), Math.max(a.end, b.start) + 0.015);
  const w = Math.round(0.01 * sr), step = Math.max(1, w >> 2);
  let best = Infinity, at = b.start;
  for (let i = Math.max(0, Math.round(lo * sr) - (w >> 1)); i + w <= Math.min(x.length, hi * sr + w / 2); i += step) {
    let e = 0;
    for (let k = i; k < i + w; k++) e += x[k] * x[k];
    if (e < best) { best = e; at = (i + w / 2) / sr; }
  }
  return at;
}

/** Where a block's note starts and ends in the sound as it plays now. */
export const blockStart = (b) => b.at + (b.on - b.from);
export const blockEnd = (b) => b.at + (Math.min(b.off, b.to) - b.from);
/** The note a block plays now. */
export const blockMidi = (b) => b.midi + b.semis;

/** Semitones to bend the recording for this block: none as sung, else onto the note it's set to. */
const bendOf = (b) => (b.semis ? b.midi + b.semis + b.tune - b.pitch : 0);

const change = (blocks, id, fn) => blocks.map((b) => (b.id === id ? { ...b, ...fn(b) } : b));

export const retune = (blocks, id, semis) => change(blocks, id, (b) => ({ semis: Math.max(-MAX_SEMIS, Math.min(MAX_SEMIS, b.semis + Math.round(semis))) }));

/** Move a block by `dt` seconds. Its note stays inside the take: from 0 to TAKE_SECONDS. */
export const moveBlock = (blocks, id, dt) => change(blocks, id, (b) => ({
  at: tidy(Math.max(b.from - b.on, Math.min(TAKE_SECONDS - (b.to - b.from), b.at + dt))),
}));

/** Make a block's note start later or end earlier (or give back what was taken off). */
export function trimBlock(blocks, id, { dStart = 0, dEnd = 0 }, whole) {
  return change(blocks, id, (b) => {
    const o = whole?.find((w) => w.id === id) || b;
    if (dStart) {
      const on = Math.max(o.on, Math.min(Math.min(b.off, b.to) - MIN_BLOCK, b.on + dStart));
      const from = on === o.on ? o.from : on;
      return { on: tidy(on), from: tidy(from), at: tidy(b.at + (from - b.from)) };
    }
    const off = Math.min(o.off, Math.max(b.on + MIN_BLOCK, Math.min(b.off, b.to) + dEnd));
    return { off: tidy(off), to: off === o.off ? o.to : tidy(off) };
  });
}

/** Take a note out. The last one stays: an empty take would be nothing to play. */
export const removeBlock = (blocks, id) => (blocks.length > 1 ? blocks.filter((b) => b.id !== id) : blocks);

/** Read back saved blocks; null if they aren't blocks of a recording this long. */
export function cleanBlocks(list, seconds) {
  if (!Array.isArray(list) || !list.length || list.length > 1000) return null;
  const keys = ['id', 'from', 'to', 'at', 'on', 'off', 'midi', 'pitch', 'tune', 'semis'];
  const ok = list.every((b) => b && keys.every((k) => Number.isFinite(b[k])) && b.from >= 0 && b.to > b.from
    && b.to <= seconds + 0.01 && Math.abs(b.semis) <= MAX_SEMIS && b.at >= -TAKE_SECONDS && b.at <= TAKE_SECONDS);
  return ok ? list.map((b) => Object.fromEntries(keys.map((k) => [k, b[k]]))) : null;
}

/**
 * The take with its blocks as they are now. Neighbours nobody touched are one unbroken copy of
 * the recording; everywhere else the edges are crossfaded, so a cut never clicks. If no block
 * was touched, the recording itself is returned.
 */
export function renderBlocks(samples, sampleRate, blocks) {
  const sr = sampleRate, x = Math.round(JOIN * sr);
  const at = (t) => Math.min(samples.length, Math.round(t * sr));
  const runs = [];
  for (const b of [...blocks].sort((p, q) => p.from - q.from)) {
    const from = at(b.from), to = b.to * sr > samples.length - 2 ? samples.length : at(b.to);
    const shift = Math.round((b.at - b.from) * sr), bend = bendOf(b);
    const last = runs[runs.length - 1];
    if (last && !bend && !last.bend && last.to === from && last.shift === shift) last.to = to;
    else runs.push({ from, to, shift, bend, pitch: b.pitch });
  }
  if (runs.length === 1 && !runs[0].from && runs[0].to === samples.length && !runs[0].shift && !runs[0].bend) return samples;

  const out = new Float32Array(Math.max(1, ...runs.map((r) => r.to + r.shift + (r.to < samples.length ? x : 0))));
  for (const r of runs) {
    const src = r.bend ? bent(samples, sr, r) : samples;
    // The recording's own first and last moments are already faded.
    const a = r.from ? Math.max(0, r.from - x) : 0, z = r.to < samples.length ? Math.min(samples.length, r.to + x) : samples.length;
    for (let i = a; i < z; i++) {
      const o = i + r.shift;
      if (o < 0 || o >= out.length) continue;
      const g = Math.min(r.from ? (i - a + 0.5) / (r.from - a + x) : 1, r.to < samples.length ? (z - i - 0.5) / (z - r.to + x) : 1, 1);
      out[o] += (r.bend ? src.y[i - src.a] || 0 : samples[i]) * g;
    }
  }
  // Two notes moved on top of each other add up: keep them below clipping.
  let top = 0;
  for (let i = 0; i < out.length; i++) top = Math.max(top, Math.abs(out[i]));
  if (top > 0.9) for (let i = 0; i < out.length; i++) out[i] *= 0.9 / top;
  return out;
}

/** One block on its own, as it sounds now (or at `semis`), to hear while editing. */
export function blockSound(samples, sampleRate, block, semis = block.semis) {
  return renderBlocks(samples, sampleRate, [{ ...block, semis, at: 0 }]);
}

// Bending a note is the slow part, and most edits leave the other notes alone: keep the results.
const kept = new WeakMap();         // recording → Map(key → {a, y})
function bent(samples, sr, { from, to, bend, pitch }) {
  if (!kept.has(samples)) kept.set(samples, new Map());
  const memo = kept.get(samples), key = `${from} ${to} ${bend.toFixed(4)}`;
  if (!memo.has(key)) {
    if (memo.size > 60) memo.clear();
    const c = Math.round(CONTEXT * sr), a = Math.max(0, from - c), z = Math.min(samples.length, to + c);
    memo.set(key, { a, y: bendVoice(samples.subarray(a, z), sr, bend, pitch) });
  }
  return memo.get(key);
}

/**
 * Change a voice's pitch by `semis` without changing its timing or its character (pitch-
 * synchronous overlap-add): the wave is taken apart into its own cycles, which are laid down
 * again closer together or further apart. Speeding a recording up instead would also shorten it
 * and turn a voice into a chipmunk. `pitch`: about what is sung (midi), for where the pitch
 * can't be read.
 */
export function bendVoice(x, sr, semis, pitch) {
  const ratio = 2 ** (semis / 12), n = x.length, hint = sr / midiToHz(pitch);
  const voiced = analyseBuffer(x, sr).filter((f) => f.midi != null && Math.abs(f.midi - pitch) < 5);
  let k = 0;
  const period = (i) => {            // samples per cycle around sample i
    const t = i / sr;
    if (!voiced.length) return hint;
    while (k + 1 < voiced.length && Math.abs(voiced[k + 1].t - t) <= Math.abs(voiced[k].t - t)) k++;
    while (k > 0 && Math.abs(voiced[k - 1].t - t) < Math.abs(voiced[k].t - t)) k--;
    return sr / midiToHz(voiced[k].midi);
  };

  // One mark per cycle, each at the same point of its cycle as the one before: start from the
  // highest peak near the middle, then follow the wave outwards by likeness.
  const like = (a, b, half) => {
    let s = 0, ea = 0, eb = 0;
    for (let j = -half; j <= half; j += 2) { const p = x[a + j] || 0, q = x[b + j] || 0; s += p * q; ea += p * p; eb += q * q; }
    return s / Math.sqrt(ea * eb + 1e-12);
  };
  const mid = n >> 1, T0 = period(mid);
  let first = mid;
  for (let i = Math.max(0, Math.round(mid - T0 / 2)); i < Math.min(n, mid + T0 / 2); i++) if (x[i] > x[first]) first = i;
  const follow = (dir) => {
    const list = [];
    for (let m = first; ;) {
      const T = period(m), half = Math.round(T / 2), centre = m + dir * T, reach = Math.round(T * 0.15);
      let best = -Infinity, next = Math.round(centre);
      for (let c = Math.round(centre) - reach; c <= Math.round(centre) + reach; c++) {
        const s = like(m, c, half) - 0.02 * Math.abs(c - centre) / reach;
        if (s > best) { best = s; next = c; }
      }
      if (next < 0 || next >= n) return list;
      list.push(next); m = next;
    }
  };
  const marks = [...follow(-1).reverse(), first, ...follow(1)];

  const out = new Float32Array(n);
  let j = 0;
  for (let t = marks[0]; t < n;) {
    while (j + 1 < marks.length && Math.abs(marks[j + 1] - t) <= Math.abs(marks[j] - t)) j++;
    const m = marks[j], T = period(m), L = Math.ceil(T);
    const o = Math.floor(t), f = t - o;             // lay the cycle down between samples, or its pitch would jitter
    for (let i = -L; i <= L; i++) {
      const p = o + i;
      if (p < 0 || p >= n) continue;
      const q = m + i, u = (i - f) / T;
      if (Math.abs(u) >= 1) continue;
      out[p] += ((x[q] || 0) * (1 - f) + (x[q - 1] || 0) * f) * (0.5 + 0.5 * Math.cos(Math.PI * u));
    }
    t += T / ratio;
  }
  // More cycles in the same time are louder, fewer are quieter: follow the loudness as it was sung.
  return matchLevel(out, x, Math.round(0.03 * sr));
}

/** Give `y` the loudness of `x` over time, in windows of `w` samples. */
function matchLevel(y, x, w) {
  const gains = [];
  for (let i = 0; i < x.length + w; i += w) {
    let a = 0, b = 0;
    for (let k = Math.max(0, i - w); k < Math.min(x.length, i + w); k++) { a += x[k] * x[k]; b += y[k] * y[k]; }
    gains.push(Math.min(3, Math.sqrt(a / Math.max(b, 1e-9))));
  }
  for (let i = 0; i < y.length; i++) {
    const p = i / w, k = Math.floor(p), f = p - k;
    y[i] *= gains[k] * (1 - f) + (gains[k + 1] ?? gains[k]) * f;
  }
  return y;
}
