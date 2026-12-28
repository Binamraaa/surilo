// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Binamra Bhusal
// Found sounds: any everyday sound (a spoon on a glass, a door, a sneeze) caught on
// the mic, cut to the sound itself, given a home note, and played as an instrument
// in the key of your hum. Mutations bend it into something stranger.
//
// Pure logic, like the rest of core/: Float32Array samples in, Float32Array out, no
// DOM and no Web Audio, so it runs (and is tested) in Node. Every mutation is a
// recipe ({op, ...params}) made from a seed, so a sound in the diary can be stored
// as the original plus its recipe and made again exactly.
//
// Nothing here writes music: it only changes the sound you caught. Which notes are
// played is up to you (the pads) or is your own hummed tune.

import { analyseBuffer, midiToHz, hzToMidi } from './pitch.js';

export const MAX_SECONDS = 4;           // up to here a caught sound can be a one-shot, tuned to its note
export const TAKE_SECONDS = 30;         // the longest catch: a hummed phrase is kept whole
const MAJOR = [0, 2, 4, 5, 7, 9, 11];
const MINOR = [0, 2, 3, 5, 7, 8, 10];   // natural minor

/** A small seeded random generator (mulberry32): the same seed gives the same mutation. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const peakOf = (x) => { let p = 0; for (let i = 0; i < x.length; i++) p = Math.max(p, Math.abs(x[i])); return p; };

/** Bring the loudest point to `to` (a quiet phone recording becomes playable). */
export function normalise(samples, to = 0.9) {
  const p = peakOf(samples);
  if (!p) return new Float32Array(samples);
  const g = to / p;
  return samples.map((v) => v * g);
}

/** Short fades at both ends, so a cut sound never clicks. */
/**
 * Bring a sound to an even loudness, so a soft tap and a long hum sit at about the
 * same level in a loop: its loud part (above a tenth of its peak) is set to `target`
 * RMS, without letting the peak go over `peak`.
 */
export function levelSound(samples, { target = 0.16, peak = 0.85 } = {}) {
  let top = 0;
  for (const v of samples) top = Math.max(top, Math.abs(v));
  if (!top) return samples.slice();
  let sum = 0, n = 0;
  for (const v of samples) if (Math.abs(v) > top * 0.1) { sum += v * v; n++; }
  const rms = Math.sqrt(sum / Math.max(1, n));
  const k = Math.min(target / Math.max(rms, 1e-6), peak / top);
  return samples.map((v) => v * k);
}

export function fade(samples, sampleRate, { inMs = 3, outMs = 25 } = {}) {
  const out = new Float32Array(samples);
  const a = Math.min(out.length, Math.round((inMs / 1000) * sampleRate));
  const b = Math.min(out.length, Math.round((outMs / 1000) * sampleRate));
  for (let i = 0; i < a; i++) out[i] *= i / a;
  for (let i = 0; i < b; i++) out[out.length - 1 - i] *= i / b;
  return out;
}

/**
 * Cut a recording down to the sound itself: from just before it gets loud to just after
 * it dies away (a level −30 dB below its peak), at most MAX_SECONDS, faded and brought
 * up to full level. Returns an empty array if there was nothing but silence.
 */
export function trimSound(samples, sampleRate, { floorDb = -30, maxSeconds = MAX_SECONDS } = {}) {
  const win = Math.max(1, Math.round(0.01 * sampleRate));
  const levels = [];
  for (let i = 0; i < samples.length; i += win) {
    let s = 0;
    const end = Math.min(samples.length, i + win);
    for (let j = i; j < end; j++) s += samples[j] * samples[j];
    levels.push(Math.sqrt(s / (end - i)));
  }
  const top = levels.reduce((a, b) => (b > a ? b : a), 0); // not Math.max(...levels): a long file passes Safari's argument limit
  if (top < 1e-4) return new Float32Array(0);
  const floor = top * 10 ** (floorDb / 20);
  const first = levels.findIndex((l) => l >= floor);
  let last = levels.length - 1;
  while (last > first && levels[last] < floor) last--;
  const from = Math.max(0, (first - 1) * win);                  // 10 ms of lead-in
  const to = Math.min(samples.length, (last + 6) * win,         // 50 ms of tail
    from + Math.round(maxSeconds * sampleRate));
  return fade(normalise(samples.slice(from, to)), sampleRate);
}

/** In-place radix-2 FFT on (re, im); length must be a power of two. */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        [cr, ci] = [cr * wr - ci * wi, cr * wi + ci * wr];
      }
    }
  }
}

/**
 * The strongest low partial of a sound, read from its spectrum just after the attack
 * (where a struck glass or a bottle rings). Everyday objects are rarely harmonic, so the
 * hum tracker's period finding misreads them; the lowest strong peak is what the ear
 * hears as "the note". `prominence` (peak over the typical level) says whether there is
 * a note at all: noise has no peak that stands out.
 */
export function spectralPitch(samples, sampleRate, { lowHz = 60, highHz = 2000 } = {}) {
  const n = Math.min(16384, 1 << Math.floor(Math.log2(Math.max(256, samples.length))));
  // Start where it's loudest, a little after the attack.
  const hop = Math.round(sampleRate * 0.005);
  let best = 0, at = 0;
  for (let i = 0; i + hop <= samples.length; i += hop) {
    let s = 0; for (let j = i; j < i + hop; j++) s += samples[j] * samples[j];
    if (s > best) { best = s; at = i; }
  }
  const from = Math.max(0, Math.min(samples.length - n, at + Math.round(sampleRate * 0.02)));
  const re = new Float64Array(n), im = new Float64Array(n);
  for (let i = 0; i < n; i++) re[i] = (samples[from + i] || 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n));
  fft(re, im);
  const bin = sampleRate / n;
  const mag = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) mag[i] = Math.hypot(re[i], im[i]);
  const lo = Math.max(2, Math.floor(lowHz / bin)), hi = Math.min(n / 2 - 2, Math.ceil(highHz / bin));
  let top = 0;
  for (let i = lo; i <= hi; i++) top = Math.max(top, mag[i]);
  if (!top) return { hz: null, prominence: 0, levelAt: () => 0 };
  /** How strong the spectrum is near `hz` (±3%), as a share of the strongest peak. */
  const levelAt = (hz) => {
    let m = 0;
    for (let i = Math.max(1, Math.floor((hz * 0.97) / bin)); i <= Math.min(n / 2 - 1, Math.ceil((hz * 1.03) / bin)); i++) m = Math.max(m, mag[i]);
    return m / top;
  };
  const typical = [...mag.slice(lo, Math.min(n / 2 - 2, Math.ceil(4000 / bin)))].sort((a, b) => a - b);
  const median = typical[Math.floor(typical.length / 2)] || 1e-12;
  for (let i = lo; i <= hi; i++) {
    if (mag[i] >= 0.35 * top && mag[i] >= mag[i - 1] && mag[i] >= mag[i + 1]) {
      // Parabolic interpolation on log magnitudes for a finer frequency.
      const [a, b, c] = [mag[i - 1], mag[i], mag[i + 1]].map((v) => Math.log(v + 1e-12));
      const d = a - 2 * b + c;
      const shift = d ? (0.5 * (a - c)) / d : 0;
      return { hz: (i + shift) * bin, prominence: mag[i] / median, levelAt };
    }
  }
  return { hz: null, prominence: 0, levelAt };
}

/**
 * The note a sound sits on. Pitched sounds (a glass, a bottle, a hummed note) get the
 * note of their lowest strong partial; when the sound is voice-like (steady and
 * harmonic), Surilo's own hum tracker has the last word, since it reads voices best.
 * Unpitched sounds (a sneeze, a clap, a door) get a note from their brightness instead,
 * so they still play higher and lower on the pads. `pitched` says which it was.
 * @returns {{midi:number, root:number, cents:number, pitched:boolean, clarity:number}}
 */
export function soundPitch(samples, sampleRate) {
  const fallback = () => {
    const midi = Math.min(84, Math.max(36, hzToMidi(brightness(samples, sampleRate))));
    return { midi, root: Math.round(midi), cents: 0, pitched: false, clarity: 0 };
  };
  if (samples.length < sampleRate * 0.05) return fallback();
  const spec = spectralPitch(samples, sampleRate);
  let midi = spec.hz ? hzToMidi(spec.hz) : null;
  let clarity = Math.min(1, spec.prominence / 200);

  // A voice-like sound: the hum tracker, if it is sure of most of the sound.
  const frames = analyseBuffer(samples, sampleRate);
  const top = Math.max(0, ...frames.map((f) => f.level || 0));
  const loud = frames.filter((f) => (f.level || 0) > top * 0.1);
  const voiced = loud.filter((f) => f.midi != null);
  if (voiced.length >= 5 && voiced.length / loud.length >= 0.6) {
    const ms = voiced.map((f) => f.midi).sort((a, b) => a - b);
    const hum = ms[Math.floor(ms.length / 2)];
    const spread = ms[Math.floor(ms.length * 0.8)] - ms[Math.floor(ms.length * 0.2)];
    // Steady (under a semitone of wobble) and agreeing with a partial of the spectrum.
    // An octave apart, the tracker wins only if the spectrum really has energy at its note
    // (a voice with a weak fundamental); a lone sine it reads an octave low doesn't.
    const agrees = midi == null || Math.abs(hum - midi) < 0.5
      || (Math.abs(wrapSemis(hum - midi)) < 0.5 && spec.levelAt(midiToHz(hum)) > 0.08);
    if (spread < 1 && agrees) { midi = hum; clarity = Math.max(clarity, voiced.length / loud.length); }
  }
  if (midi == null || spec.prominence < 25) return fallback();
  const root = Math.round(midi);
  return { midi, root, cents: Math.round((midi - root) * 100), pitched: true, clarity: Math.round(clarity * 100) / 100 };
}

/**
 * Is this catch a take (a hummed phrase, or anything long) rather than a one-shot (a tap, a
 * glass, one held note)? A take plays in the loop exactly as it was caught: at its own speed,
 * to its end. A one-shot is retuned to the nearest note, which would shift a hum by up to half
 * a semitone and change its speed. A take is anything over MAX_SECONDS, or a voice of a second
 * or more that moves between notes.
 */
export function isTake(samples, sampleRate) {
  const seconds = samples.length / sampleRate;
  if (seconds > MAX_SECONDS) return true;
  if (seconds < 1) return false;
  const frames = analyseBuffer(samples, sampleRate);
  const top = frames.reduce((a, f) => Math.max(a, f.level || 0), 0);
  const loud = frames.filter((f) => (f.level || 0) > top * 0.1);
  const sung = loud.filter((f) => f.midi != null).map((f) => f.midi).sort((a, b) => a - b);
  if (sung.length < 5 || sung.length / loud.length < 0.6) return false;
  return sung[Math.floor(sung.length * 0.9)] - sung[Math.floor(sung.length * 0.1)] >= 1.5;
}

/**
 * A take's home: the whole note its hits are written at, which plays it at its own speed (other
 * notes play the whole take higher or lower). Read from its first seconds, once: it stays the
 * same however the take is mutated, so a hit at home is always the take as it sounds.
 */
export function takePitch(samples, sampleRate) {
  const p = soundPitch(samples.subarray(0, Math.round(MAX_SECONDS * sampleRate)), sampleRate);
  return { ...p, midi: p.root, cents: 0 };
}

/** Distance between two notes ignoring octaves, −6…+6 semitones. */
const wrapSemis = (d) => ((((d + 6) % 12) + 12) % 12) - 6;

/** Rough brightness in Hz: how often the wave crosses zero (half a crossing per cycle). */
export function brightness(samples, sampleRate) {
  let n = 0;
  for (let i = 1; i < samples.length; i++) if ((samples[i - 1] < 0) !== (samples[i] < 0)) n++;
  const hz = (n / 2) * (sampleRate / Math.max(1, samples.length));
  // Noise crosses zero very often; fold it into a playable middle range.
  return Math.min(1000, Math.max(65, hz / 8));
}

/**
 * Your humming voice as an instrument: one note cut from the hum's recording, whose home
 * is the pitch you actually sang (so played back at a written note it comes out in tune).
 * The note chosen is the most settled one: long enough to hold a tone (0.25 s or more, and
 * up to VOICE_SECONDS of it is used), sung close to the note it was read as, preferring the
 * longest. `notes`: [{midi, pitch, start, end}] in the recording's seconds (pitch = the raw
 * sung pitch, as `transcribe` gives it). Returns null if no note is usable.
 * @returns {{samples: Float32Array, home: number, note: object} | null}
 */
export const VOICE_SECONDS = 1.2;
export function voiceFromHum(samples, sampleRate, notes) {
  const usable = notes.filter((n) => Number.isFinite(n.pitch) && n.end - n.start >= 0.25
    && Math.abs(n.pitch - n.midi) < 0.5 && n.start >= 0 && n.end * sampleRate <= samples.length + 1);
  if (!usable.length) return null;
  // Longest first, but a note sung dead on its pitch beats a slightly longer wobbly one.
  const score = (n) => Math.min(n.end - n.start, VOICE_SECONDS) - Math.abs(n.pitch - n.midi) * 0.5;
  const note = usable.reduce((a, b) => (score(b) > score(a) ? b : a));
  const from = Math.max(0, Math.round((note.start - 0.01) * sampleRate));
  const to = Math.min(samples.length, Math.round(Math.min(note.end + 0.03, note.start + VOICE_SECONDS) * sampleRate));
  const cut = samples.slice(from, to);
  if (cut.length < sampleRate * 0.1) return null;
  return { samples: fade(levelSound(cut), sampleRate, { inMs: 5, outMs: 60 }), home: note.pitch, note };
}

/** How fast to play the sound so its home note `root` comes out as `midi`. */
export const rateFor = (root, midi) => 2 ** ((midi - root) / 12);

/**
 * The pads: `count` notes of the key, starting at the key note nearest at or below the
 * sound's own note, so the sound plays near where it was caught (less stretched).
 * `key` is {tonic: pitch class 0–11, mode: 'major'|'minor'}.
 */
export function padNotes(key, root, count = 8) {
  const steps = key?.mode === 'minor' ? MINOR : MAJOR;
  const tonic = key ? ((key.tonic % 12) + 12) % 12 : 0;
  const inKey = (m) => steps.includes((((m - tonic) % 12) + 12) % 12);
  let m = Math.round(root);
  while (!inKey(m)) m--;
  // Start on the key note itself if it's close (within a fifth below), so pad 1 is home.
  for (let k = 0; k <= 7; k++) if ((((m - k - tonic) % 12) + 12) % 12 === 0) { m -= k; break; }
  const out = [];
  for (let x = m; out.length < count; x++) if (inKey(x)) out.push(x);
  return out;
}

// ---------- Mutations ----------
// Each takes (samples, sampleRate, params) and returns new samples, at most `limit` seconds
// (applyRecipe sets it: 8 s for a one-shot, twice its own length for a take).
const LIMIT = MAX_SECONDS * 2;

function reverse(x) { return x.slice().reverse(); }

/** Granular stretch: overlapping grains, read slower (or faster) than they're written. */
function stretch(x, sr, { factor = 2, grainMs = 80, jitter = 0.3, seed = 1, limit = LIMIT }) {
  const r = rng(seed);
  const g = Math.max(32, Math.round((grainMs / 1000) * sr));
  const hop = Math.floor(g / 2);
  const n = Math.min(Math.round(x.length * factor), Math.round(limit * sr));
  const out = new Float32Array(n + g);
  const win = Float32Array.from({ length: g }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / g));
  for (let w = 0; w < n; w += hop) {
    let read = Math.round((w / factor) + (r() - 0.5) * jitter * g);
    read = Math.max(0, Math.min(x.length - g, read));
    if (read < 0) break;
    for (let i = 0; i < g; i++) out[w + i] += (x[read + i] || 0) * win[i];
  }
  return out.subarray(0, n);
}

/** Pitch bend: the sound slides by `semis` over its length (read faster or slower as it goes). */
function bend(x, sr, { semis = -12, curve = 1, limit = LIMIT }) {
  const out = [];
  let pos = 0;
  const len = x.length;
  while (pos < len - 1 && out.length < limit * sr) {
    const p = pos / len;
    const rate = 2 ** ((semis * p ** curve) / 12);
    const i = Math.floor(pos), f = pos - i;
    out.push(x[i] * (1 - f) + x[i + 1] * f);
    pos += rate;
  }
  return Float32Array.from(out);
}

/** Glitch: chop into slices; repeat, reverse or drop some of them. */
function glitch(x, sr, { sliceMs = 60, seed = 1, repeat = 0.35, flip = 0.25, drop = 0.1, limit = LIMIT }) {
  const r = rng(seed);
  const s = Math.max(16, Math.round((sliceMs / 1000) * sr));
  const parts = [];
  for (let i = 0; i < x.length; i += s) {
    let slice = x.slice(i, Math.min(x.length, i + s));
    const u = r();
    if (u < drop) continue;
    if (r() < flip) slice = slice.reverse();
    parts.push(slice);
    if (u > 1 - repeat) { const times = 1 + Math.floor(r() * 3); for (let k = 0; k < times; k++) parts.push(slice); }
  }
  const total = Math.min(parts.reduce((a, p) => a + p.length, 0), Math.round(limit * sr));
  const out = new Float32Array(total);
  let o = 0;
  for (const p of parts) {
    const k = Math.min(p.length, total - o);
    if (k <= 0) break;
    // 2 ms fades on each slice: the stutter shouldn't click.
    const f = Math.min(Math.floor(k / 2), Math.round(0.002 * sr));
    // (Not `i / f || 1`: that is 1 at i = 0, leaving each slice's first and last sample at full level.)
    for (let i = 0; i < k; i++) out[o + i] = p[i] * (f ? Math.min(1, i / f, (k - 1 - i) / f) : 1);
    o += k;
  }
  return out;
}

/** Bit crush: fewer levels and a lower sample rate, for a grainy, toy-like sound. */
function crush(x, sr, { bits = 6, hold = 6 }) {
  const levels = 2 ** (bits - 1);
  const out = new Float32Array(x.length);
  let v = 0;
  for (let i = 0; i < x.length; i++) {
    if (i % hold === 0) v = Math.round(x[i] * levels) / levels;
    out[i] = v;
  }
  return out;
}

/** Metal: ring modulation, which turns most sounds into bells and robots. */
function metal(x, sr, { hz = 180, mix = 1 }) {
  const w = (2 * Math.PI * hz) / sr;
  return x.map((v, i) => v * (1 - mix + mix * Math.sin(w * i)));
}

/** Echo: a few fading repeats. */
function echo(x, sr, { ms = 140, feedback = 0.45, repeats = 4, limit = LIMIT }) {
  const d = Math.round((ms / 1000) * sr);
  const out = new Float32Array(Math.min(x.length + d * repeats, Math.round(limit * sr)));
  for (let k = 0, g = 1; k <= repeats; k++, g *= feedback) {
    for (let i = 0; i < x.length && i + k * d < out.length; i++) out[i + k * d] += x[i] * g;
  }
  return out;
}

export const MUTATIONS = {
  reverse: { label: 'Reverse', run: reverse },
  stretch: { label: 'Stretch', run: stretch },
  bend: { label: 'Bend', run: bend },
  glitch: { label: 'Glitch', run: glitch },
  crush: { label: 'Crush', run: crush },
  metal: { label: 'Metal', run: metal },
  echo: { label: 'Echo', run: echo },
};

/** Settings for one mutation, picked from a seed (the buttons and the dice use this). */
export function pickStep(op, seed) {
  const r = rng(seed);
  const pick = (a, b) => a + r() * (b - a);
  const one = (list) => list[Math.floor(r() * list.length)];
  switch (op) {
    case 'stretch': return { op, factor: Math.round(pick(1.4, 2.6) * 10) / 10, grainMs: Math.round(pick(40, 140)), jitter: Math.round(pick(0.1, 0.6) * 100) / 100, seed: (seed * 7 + 3) >>> 0 };
    case 'bend': return { op, semis: one([-12, -7, -5, 5, 7, 12]), curve: Math.round(pick(0.5, 2) * 10) / 10 };
    case 'glitch': return { op, sliceMs: Math.round(pick(25, 110)), seed: (seed * 13 + 5) >>> 0 };
    case 'crush': return { op, bits: Math.round(pick(5, 8)), hold: Math.round(pick(2, 6)) };
    case 'metal': return { op, hz: Math.round(pick(80, 400)), mix: Math.round(pick(0.4, 0.7) * 100) / 100 };
    case 'echo': return { op, ms: Math.round(pick(80, 240)), feedback: Math.round(pick(0.25, 0.45) * 100) / 100, repeats: Math.round(pick(2, 4)) };
    default: return { op };
  }
}

/** The dice: one or two mutations, in a random order, all from one seed (more gets too strange to play). */
export function randomRecipe(seed) {
  const r = rng(seed);
  const ops = Object.keys(MUTATIONS);
  const count = 1 + (r() < 0.6 ? 1 : 0);
  const chosen = [];
  while (chosen.length < count) {
    const op = ops[Math.floor(r() * ops.length)];
    if (!chosen.includes(op)) chosen.push(op);
  }
  return chosen.map((op, i) => pickStep(op, (seed + i * 101) >>> 0));
}

/**
 * Run a recipe on a sound; the result is faded and brought back to an even level. `take`: the
 * sound is a take, so a mutation may make it longer than a one-shot is allowed to get.
 */
export function applyRecipe(samples, sampleRate, recipe, { take = false } = {}) {
  let x = samples;
  const limit = take ? Math.max(LIMIT, (samples.length / sampleRate) * 2) : LIMIT;
  for (const step of recipe) {
    const m = MUTATIONS[step.op];
    if (!m || !x.length) continue;
    x = m.run(x, sampleRate, { ...step, limit });
  }
  return x.length ? fade(levelSound(x), sampleRate) : new Float32Array(0);
}

/** Plain words for a recipe ("Reversed, then stretched ×2.4"). */
export function describeRecipe(recipe) {
  const words = {
    reverse: () => 'reversed',
    stretch: (s) => `stretched ×${s.factor}`,
    bend: (s) => `bent ${s.semis > 0 ? 'up' : 'down'} ${Math.abs(s.semis)}`,
    glitch: () => 'glitched',
    crush: (s) => `crushed to ${s.bits} bits`,
    metal: () => 'made metallic',
    echo: () => 'echoed',
  };
  const parts = recipe.map((s) => (words[s.op] ? words[s.op](s) : s.op));
  if (!parts.length) return 'As caught';
  const text = parts.join(', then ');
  return text[0].toUpperCase() + text.slice(1);
}

/** Tags a sound gets on its own (you can add your own words too). */
export function autoTags({ pitched, seconds, root }) {
  const tags = [pitched ? 'pitched' : 'noisy'];
  tags.push(seconds < 0.4 ? 'short' : seconds > 1.5 ? 'long' : 'medium');
  if (root != null) tags.push(root < 52 ? 'low' : root > 72 ? 'high' : 'mid');
  return tags;
}

/** "Sound, 14 Dec 11:20" */
export function defaultSoundName(date = new Date()) {
  const mon = date.toLocaleString('en', { month: 'short' });
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `Sound, ${date.getDate()} ${mon} ${hh}:${mm}`;
}

/** Parse "spoon, kitchen  metal" into clean tags. */
export function parseTags(text) {
  return [...new Set(String(text || '').toLowerCase().split(/[,#\s]+/).map((t) => t.trim()).filter(Boolean))].slice(0, 12);
}

/** Group diary entries by the day they were caught, newest day first. */
export function groupByDay(entries, { tzMinutes = null } = {}) {
  // Your own calendar day, not UTC's (in Nepal a sound caught before 05:45 is still today's).
  // tzMinutes: a fixed offset from UTC, for tests; by default this device's, for that date.
  const dayOf = (iso) => {
    const t = new Date(iso);
    if (Number.isNaN(t.getTime())) return String(iso).slice(0, 10);
    const d = tzMinutes == null ? t : new Date(t.getTime() + tzMinutes * 60000);
    const [y, m, dd] = tzMinutes == null ? [d.getFullYear(), d.getMonth() + 1, d.getDate()] : [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
    return `${y}-${String(m).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  };
  const days = new Map();
  for (const e of [...entries].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))) {
    const day = dayOf(e.createdAt);
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(e);
  }
  return [...days.entries()].map(([day, items]) => ({ day, items }));
}

export { midiToHz };
