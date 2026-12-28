// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Binamra Bhusal
// The pocket machine: a loop of 1, 2 or 4 bars, in the time signature you pick, for four
// drums and four sounds you caught. A step is always a sixteenth note.
// Pure logic, no DOM and no Web Audio: the loop's shape, its timing, a small drum
// kit made from maths (no sample files), and a mixdown to plain samples so a loop
// can be saved as a WAV that repeats without a gap.
//
// The loop starts empty. Surilo never writes a beat for you: every hit in it is one
// you tapped or played.

import { rng } from './found.js';

/**
 * The time signatures you can pick. To add one, add a line here: everything else follows.
 *   groups: how the bar is felt, in sixteenths (they add up to the bar, an even number, so
 *           swing keeps leaning the same steps in every bar)
 *   count:  sixteenths per counted beat: 4 when the beat is a quarter (x/4), 2 for an eighth (x/8)
 *   row:    squares in a row on a phone, so a row ends where a group does
 */
export const SIGS = {
  '4/4': { groups: [4, 4, 4, 4], count: 4, row: 8 },
  '3/4': { groups: [4, 4, 4], count: 4, row: 8 },
  '5/4': { groups: [4, 4, 4, 4, 4], count: 4, row: 8 },
  '6/8': { groups: [6, 6], count: 2, row: 6 },
  '7/8': { groups: [4, 4, 6], count: 2, row: 8 },
};
export const DEFAULT_SIG = '4/4';
const sum = (a) => a.reduce((x, y) => x + y, 0);
const sigOf = (m) => (Object.hasOwn(SIGS, m.sig) ? m.sig : DEFAULT_SIG);
/** Steps (sixteenths) in one bar of a time signature. */
export const sigSteps = (sig) => sum(SIGS[sig].groups);
/** Steps in one bar of this machine's loop. */
export const barSteps = (m) => sigSteps(sigOf(m));

export const BAR = sigSteps('4/4');      // one bar of 4/4, in sixteenths
export const BARS = [1, 2, 4];           // loop lengths you can pick
export const DEFAULT_BARS = 4;           // a 4-bar phrase, like most songs
const MAX_BARS = Math.max(...BARS);
const MAX_BAR = Math.max(...Object.keys(SIGS).map(sigSteps));
export const STEPS = MAX_BAR * MAX_BARS; // room for the longest loop in the longest bar
export const SLOTS = 4;                  // sounds you can catch into the machine
export const DRUMS = ['kick', 'snare', 'hat', 'clap'];
export const DRUM_NAMES = { kick: 'Kick', snare: 'Snare', hat: 'Hat', clap: 'Clap' };
export const MIN_BPM = 60, MAX_BPM = 180, DEFAULT_BPM = 100;
export const SWING = 0.33;               // how far the off-beat sixteenths lean late, as a share of a step
export const MONO_FADE = 0.012;          // s: a one-note-at-a-time row fades a note out this fast when the next starts

export const clampBpm = (bpm) => Math.max(MIN_BPM, Math.min(MAX_BPM, Math.round(Number(bpm) || DEFAULT_BPM)));
export const stepSeconds = (bpm) => 60 / clampBpm(bpm) / 4;
export const loopSeconds = (bpm, steps = BAR) => stepSeconds(bpm) * steps;
/** How many bars the loop has. */
export const loopBars = (m) => (BARS.includes(m.bars) ? m.bars : DEFAULT_BARS);
/** How many steps the loop plays: its bars × the steps in a bar. */
export const loopSteps = (m) => loopBars(m) * barSteps(m);

/**
 * Step `k` (0-based) of a bar, for drawing: `start` = it opens a group (a strong beat),
 * `beat` = which counted beat it's in, `sub` = where in that beat (both from 1).
 */
export function stepInfo(sig, k) {
  const { groups, count } = SIGS[sig];
  let at = 0;
  const start = groups.some((g) => { const here = at === k; at += g; return here; });
  return { start, beat: Math.floor(k / count) + 1, sub: (k % count) + 1 };
}
export const isDrum = (track) => track.kind === 'drum';

const emptySteps = () => Array(STEPS).fill(null);
// Hits put away when the bar got shorter: one list per bar, holding what lies past its end.
const emptyTail = () => Array.from({ length: MAX_BARS }, () => []);
/** Starting volumes, set so a beat sits under your sounds rather than over them. */
export const DRUM_GAIN = { kick: 0.8, snare: 0.6, hat: 0.35, clap: 0.5 };
export const SOUND_GAIN = 0.6;
export const clampGain = (g) => Math.max(0, Math.min(1, Number.isFinite(Number(g)) ? Number(g) : SOUND_GAIN));

/** A fresh, empty machine: four drum rows, then four sound rows. */
export function newMachine() {
  return {
    bpm: DEFAULT_BPM,
    sig: DEFAULT_SIG,
    swing: false,
    bars: DEFAULT_BARS,
    tracks: [
      ...DRUMS.map((d) => ({ kind: 'drum', drum: d, name: DRUM_NAMES[d], steps: emptySteps(), tail: emptyTail(), mute: false, gain: DRUM_GAIN[d] })),
      ...Array.from({ length: SLOTS }, (_, i) => ({ kind: 'sound', slot: i, name: `Sound ${i + 1}`, steps: emptySteps(), tail: emptyTail(), mute: false, gain: SOUND_GAIN })),
    ],
  };
}

/**
 * Put a hit at `step` of track `ti`, or take it away. A drum hit is 0; a sound hit is
 * the note (midi) it plays at. Returns the machine.
 */
export function setStep(m, ti, step, value) {
  const t = m.tracks[ti];
  if (!t || step < 0 || step >= barSteps(m) * MAX_BARS) return m;
  t.steps[step] = value == null ? null : isDrum(t) ? 0 : Math.round(value);
  return m;
}

/** Tap a square: on if it was off (at `value`), off if it was on. */
export function toggleStep(m, ti, step, value = 0) {
  const t = m.tracks[ti];
  if (!t) return m;
  return setStep(m, ti, step, t.steps[step] == null ? value : null);
}

export function clearTrack(m, ti) { if (m.tracks[ti]) setTrack(m, ti, emptySteps()); return m; }

/** Give a row a whole new set of steps. Anything put away on it goes too. */
export function setTrack(m, ti, steps) { Object.assign(m.tracks[ti], { steps, tail: emptyTail() }); return m; }

/** Copy bar `from` (0-based) over every other bar of the loop, for one row or (ti = null) all. */
export function copyBar(m, from, ti = null) {
  const bars = loopBars(m), bar = barSteps(m);
  for (const t of ti == null ? m.tracks : [m.tracks[ti]].filter(Boolean)) {
    const src = t.steps.slice(from * bar, from * bar + bar);
    for (let b = 0; b < bars; b++) {
      if (b === from) continue;
      for (let i = 0; i < bar; i++) t.steps[b * bar + i] = src[i];
      t.tail[b] = [...t.tail[from]];
    }
  }
  return m;
}

/**
 * Change the loop's length. Going longer repeats what's there, so the loop sounds the same.
 * `rounds[ti]`: how many rounds of the old loop row ti takes to come round (trackRounds), so a
 * long take is repeated only as often as it was heard.
 */
export function setBars(m, bars, rounds = []) {
  if (!BARS.includes(bars)) return m;
  const was = loopSteps(m), wasBars = loopBars(m);
  m.bars = bars;
  const now = loopSteps(m);
  m.tracks.forEach((t, ti) => {
    const every = rounds[ti] || 1;
    const heard = (k) => k % every === 0 && k + every <= bars / wasBars;   // k: which repeat of the old loop
    for (let i = was; i < now; i++) t.steps[i] = heard(Math.floor(i / was)) ? t.steps[i % was] : null;
    for (let b = wasBars; b < bars; b++) t.tail[b] = heard(Math.floor(b / wasBars)) ? [...t.tail[b % wasBars]] : [];
  });
  return m;
}

/**
 * Change the time signature. Every hit keeps its bar and its place in the bar, counted from
 * beat 1. In a shorter bar, the hits past its end are put away rather than deleted: they don't
 * sound, and come back in place when a longer bar has room for them again.
 */
export function setSig(m, sig) {
  if (!Object.hasOwn(SIGS, sig) || sig === m.sig) return m;
  const was = barSteps(m);
  m.sig = sig;
  const now = barSteps(m);
  for (const t of m.tracks) {
    const steps = emptySteps();
    for (let b = 0; b < MAX_BARS; b++) {
      const whole = [...t.steps.slice(b * was, (b + 1) * was), ...t.tail[b]];
      for (let k = 0; k < now; k++) steps[b * now + k] = whole[k] ?? null;
      t.tail[b] = whole.slice(now);
    }
    t.steps = steps;
  }
  return m;
}

/** How many hits of the loop are put away past the end of a shorter bar, on one row or (ti = null) all. */
export function awayHits(m, ti = null) {
  const tracks = ti == null ? m.tracks : [m.tracks[ti]];
  return sum(tracks.map((t) => t.tail.slice(0, loopBars(m)).flat().filter((v) => v != null).length));
}

/**
 * The step to play next after the bar's length changed from `was` steps: the same place in the
 * same bar, or the next bar's first beat if the bar now ends before it.
 */
export function moveStep(step, was, m) {
  const now = barSteps(m), k = step % was;
  return (k < now ? Math.floor(step / was) * now + k : (Math.floor(step / was) + 1) * now) % loopSteps(m);
}
export const hasHits = (m) => m.tracks.some((t) => t.steps.slice(0, loopSteps(m)).some((s) => s != null));

/**
 * Your hummed tune as the hits of one sound row: each note on the sixteenth it starts on,
 * at its own note. Nothing is added or moved: it is the tune as written on the Notes tab.
 * `notes`: [{midi, e}], e = start in sixteenths (any origin, as `quantize` gives them);
 * `barLen`: sixteenths per bar (16 in 4/4, 12 in 3/4 and 6/8), the same for the hum and the loop.
 * The loop starts at the bar of the first note and takes the shortest length (1, 2 or 4 bars)
 * that holds the tune; notes that start past 4 bars don't fit and are counted in `dropped`.
 * @returns {{steps: Array<number|null>, bars: number, dropped: number}}
 */
export function tuneSteps(notes, { barLen = BAR } = {}) {
  const steps = emptySteps();
  if (!notes.length) return { steps, bars: 1, dropped: 0 };
  const from = Math.floor(Math.min(...notes.map((n) => n.e)) / barLen) * barLen;
  let last = 0, dropped = 0;
  for (const n of notes) {
    const at = Math.round(n.e - from);
    if (at >= barLen * MAX_BARS) { dropped++; continue; }
    steps[at] = Math.round(n.midi);
    last = Math.max(last, at);
  }
  const bars = BARS.find((b) => last < b * barLen) ?? DEFAULT_BARS;
  return { steps, bars, dropped };
}

/** When each step starts, in seconds from the top of the loop. Swing leans the off-beats late. */
export function stepTimes(bpm, swing = false, steps = BAR) {
  const d = stepSeconds(bpm);
  return Array.from({ length: steps }, (_, i) => i * d + (swing && i % 2 ? SWING * d : 0));
}

/** Move every hit of a row by `semis`, the put-away ones too. */
export function shiftTrack(m, ti, semis) {
  const t = m.tracks[ti];
  const move = (v) => (v == null ? null : Math.min(127, Math.max(0, Math.round(v + semis))));
  t.steps = t.steps.map(move);
  t.tail = t.tail.map((bar) => bar.map(move));
  return m;
}

/**
 * A take (a hummed phrase) with one hit in the loop is never cut: if it is longer than the loop
 * it plays to its end, and starts again on the first round after that. A take may ring over the
 * row's next hit by up to a beat, so a hum a touch longer than the loop still repeats every round.
 * This is how many rounds of the loop one play of a take of `seconds` needs.
 */
export const takeOverlap = (bpm) => stepSeconds(bpm) * 4;
export const takeRounds = (seconds, bpm, steps) => Math.max(1, Math.ceil((seconds - takeOverlap(bpm)) / loopSeconds(bpm, steps) - 1e-6));

/** The steps of the loop that have a hit on track `t`. */
const hitSteps = (m, t) => t.steps.slice(0, loopSteps(m)).flatMap((v, si) => (v == null ? [] : [si]));
/** How many rounds track `ti` takes to come round again: 1, unless it holds one hit of a long take. */
export function trackRounds(m, ti, src) {
  const t = m.tracks[ti], hits = hitSteps(m, t);
  if (!src?.take || !src.samples?.length || hits.length !== 1) return 1;
  const rate = 2 ** ((t.steps[hits[0]] - src.home) / 12);
  return takeRounds(src.samples.length / src.sampleRate / rate, m.bpm, loopSteps(m));
}

/**
 * How many times round the loop a saved file goes: whole 4-bar phrases, and enough of them that
 * every take plays whole and the file still repeats without a gap.
 */
export function fileLoops(m, sources, { maxSeconds = 120 } = {}) {
  const base = Math.max(...BARS) / loopBars(m);
  const rounds = m.tracks.map((t, ti) => (t.mute ? 1 : trackRounds(m, ti, sources[ti])));
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  const n = rounds.reduce((a, b) => (a * b) / gcd(a, b), base);
  if (n * loopSeconds(m.bpm, loopSteps(m)) <= maxSeconds) return n;
  return Math.ceil(Math.max(...rounds) / base) * base;   // takes of awkward lengths: the longest one decides
}

/** The step nearest to `elapsed` seconds into the loop (for writing a live tap into it). */
export function nearestStep(elapsed, bpm, steps = BAR) {
  const n = Math.round(elapsed / stepSeconds(bpm));
  return ((n % steps) + steps) % steps;
}

/** What to keep on the device: the loop itself, and which diary sound sits in each slot. */
export function saveMachine(m, slots = []) {
  return JSON.stringify({
    // Version 3 = a bar that isn't 4/4. A 4/4 loop is still written as version 2, which older
    // copies of the app read too.
    v: sigOf(m) === DEFAULT_SIG ? 2 : 3, sig: sigOf(m), bpm: m.bpm, swing: m.swing, bars: m.bars,
    tracks: m.tracks.map((t) => ({ steps: t.steps, mute: t.mute, gain: t.gain, ...(t.tail.flat().some((v) => v != null) ? { tail: t.tail } : {}) })),
    slots: slots.map((s) => (s?.id ? { id: s.id, recipe: s.recipe || [], ...(s.blocks ? { blocks: s.blocks, ...(s.whole !== s.blocks ? { whole: s.whole } : {}) } : {}) } : null)),
  });
}

/** Read back what saveMachine kept. Anything missing or odd falls back to an empty machine. */
export function restoreMachine(text) {
  const m = newMachine();
  let slots = Array(SLOTS).fill(null);
  try {
    const s = JSON.parse(text || 'null');
    if (!s || ![1, 2, 3].includes(s.v)) return { machine: m, slots };
    m.bpm = clampBpm(s.bpm);
    m.swing = !!s.swing;
    // Loops from before there was a choice have no `sig`: they are in 4/4.
    if (typeof s.sig === 'string' && Object.hasOwn(SIGS, s.sig)) m.sig = s.sig;
    const bar = barSteps(m);
    // Version 1 loops were one bar: they come back as one bar, then repeat to the default length.
    m.bars = s.v === 1 ? 1 : BARS.includes(s.bars) ? s.bars : DEFAULT_BARS;
    (s.tracks || []).slice(0, m.tracks.length).forEach((t, i) => {
      const hit = (v) => (Number.isFinite(v) ? (isDrum(m.tracks[i]) ? 0 : Math.min(127, Math.max(0, Math.round(v)))) : null);
      const steps = Array.isArray(t?.steps) ? t.steps.slice(0, bar * MAX_BARS) : [];
      m.tracks[i].steps = emptySteps().map((_, k) => hit(steps[k]));
      m.tracks[i].tail = emptyTail().map((_, b) => (Array.isArray(t?.tail?.[b]) ? t.tail[b].slice(0, MAX_BAR - bar).map(hit) : []));
      m.tracks[i].mute = !!t?.mute;
      if (t && 'gain' in t) m.tracks[i].gain = clampGain(t.gain);
    });
    if (s.v === 1) setBars(m, DEFAULT_BARS);
    slots = Array.from({ length: SLOTS }, (_, i) => {
      const x = s.slots?.[i];
      return x && typeof x.id === 'string' ? { id: x.id, recipe: Array.isArray(x.recipe) ? x.recipe : [], ...(Array.isArray(x.blocks) ? { blocks: x.blocks, ...(Array.isArray(x.whole) ? { whole: x.whole } : {}) } : {}) } : null;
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
 * the start, so the file repeats seamlessly. A source with `mono: true` (a voice playing a
 * tune) sounds one note at a time: each hit stops, with a short fade, where its row's next
 * hit starts, as in playback. A source with `take: true` (a hummed phrase) does too, except that
 * on its own in the row it plays to its end, over more than one round if it has to (trackRounds),
 * and less than a beat of it is never cut off.
 */
export function renderLoop(m, sources, { sampleRate = 48000, loops = 2 } = {}) {
  const steps = loopSteps(m);
  const times = stepTimes(m.bpm, m.swing, steps);
  const loopLen = loopSeconds(m.bpm, steps);
  const n = Math.round(loopLen * loops * sampleRate);
  const out = new Float32Array(n);
  const fadeLen = Math.round(MONO_FADE * sampleRate);
  m.tracks.forEach((t, ti) => {
    const src = sources[ti];
    if (t.mute || !src?.samples?.length) return;
    const hits = hitSteps(m, t);
    const rounds = trackRounds(m, ti, src), whole = src.take && hits.length === 1;
    for (let loop = 0; loop < loops; loop += rounds) {
      if (loop && loop + rounds > loops) break;            // no room for it whole before the file ends
      hits.forEach((si, h) => {
        const v = t.steps[si];
        const start = Math.round((loop * loopLen + times[si]) * sampleRate);
        const rate = (src.sampleRate / sampleRate) * (isDrum(t) ? 1 : 2 ** ((v - src.home) / 12));
        const x = src.samples;
        let len = Math.floor((x.length - 1) / rate);
        let cut = false;
        if ((src.mono || src.take) && !whole) {
          // Until the row's next hit (round the loop for the last one).
          const next = h + 1 < hits.length ? times[hits[h + 1]] : loopLen + times[hits[0]];
          const room = Math.round((next - times[si]) * sampleRate);
          const over = src.take ? takeOverlap(m.bpm) * sampleRate : 0;   // a take's last beat may ring over
          if (room + over < len) { len = room; cut = true; }
        }
        for (let k = 0; k < len; k++) {
          const p = k * rate, i = Math.floor(p), f = p - i;
          const fade = cut && k >= len - fadeLen ? (len - k) / fadeLen : 1;
          out[(start + k) % n] += (x[i] + (x[i + 1] - x[i]) * f) * t.gain * fade;
        }
      });
    }
  });
  // A soft limiter: quiet parts pass as they are, loud peaks are rounded off below 1.
  for (let i = 0; i < n; i++) { const v = out[i], a = Math.abs(v); if (a > 0.6) out[i] = Math.sign(v) * (0.6 + 0.35 * Math.tanh((a - 0.6) / 0.35)); }
  return out;
}
