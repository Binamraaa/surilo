// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Binamra Bhusal
// Plays the pocket machine's loop. A small look-ahead scheduler: every 25 ms it books
// the steps due in the next 120 ms on the audio clock, so timing stays tight even when
// the page is busy. Tempo, swing, mutes and hits are read live, so changes are heard
// on the next step. Shares the app's AudioContext but has its own output and stop.

import { stepSeconds, SWING, barSteps, loopSteps, moveStep, isDrum, MONO_FADE, takeOverlap } from '../core/machine.js';

const AHEAD = 0.12, TICK = 25;

/**
 * @param {() => AudioContext} getCtx
 * @param {object} o
 * @param {() => object} o.getMachine                      the machine (core/machine.js)
 * @param {(ti:number) => ({samples, sampleRate, home}|null)} o.sourceFor  what each track plays
 *   (a take also has `base`, its recording: the same base with new samples is the same take, edited)
 * @param {(step:number|null) => void} o.onStep            the step being heard now (null when stopped)
 */
export function createMachinePlayer(getCtx, { getMachine, sourceFor, onStep = () => {} }) {
  let out = null, timer = 0, raf = 0, playing = false;
  let nextStep = 0, nextTime = 0, bar = 0;   // bar: steps in a bar, as last seen
  const booked = [];                    // {step, time}, for the playhead and for live taps
  const voices = new Set();
  const buffers = new WeakMap();        // samples → AudioBuffer
  const lastOf = new Map();             // track → its latest hit {s, g, …}, for rows that play one at a time (a voice, a take)

  const output = (c) => {
    if (out?.context === c) return out;
    const comp = c.createDynamicsCompressor();
    // A limiter more than a compressor: everyday sounds jump in level, the loop shouldn't.
    comp.threshold.value = -14; comp.knee.value = 6; comp.ratio.value = 12; comp.attack.value = 0.002; comp.release.value = 0.12;
    const g = c.createGain(); g.gain.value = 0.8;
    comp.connect(g); g.connect(c.destination);
    out = comp;
    return out;
  };

  function bufferFor(c, src) {
    let b = buffers.get(src.samples);
    if (!b || b.sampleRate !== src.sampleRate) {
      b = c.createBuffer(1, src.samples.length, src.sampleRate);
      b.copyToChannel(src.samples, 0);
      buffers.set(src.samples, b);
    }
    return b;
  }

  /** Fade out the hit `e` of a one-at-a-time row at audio time `at`. */
  function cut(e, at) {
    try {
      e.g.gain.setValueAtTime(e.gain, at);
      e.g.gain.linearRampToValueAtTime(0, at + MONO_FADE);
      e.s.stop(at + MONO_FADE + 0.01);
    } catch { /* already finished */ }
  }

  /** One hit of track `ti` at `value`, at audio time `when`; `step` = where it is in the loop (null from a pad). */
  function hit(ti, value, when, step = null) {
    const m = getMachine(), t = m.tracks[ti], src = sourceFor(ti);
    if (!t || !src?.samples?.length) return;
    const c = getCtx();
    const at = Math.max(when, c.currentTime);
    const rate = isDrum(t) ? 1 : 2 ** ((value - src.home) / 12);
    const prev = src.mono || src.take ? lastOf.get(ti) : null;
    // The same hit of a take coming round again: let the take finish, and start again on the
    // first round after that. Close to its end (a beat), its tail rings on over the new start.
    const again = !!prev && src.take && step != null && prev.step === step && prev.value === value && prev.samples === src.samples;
    const ringsOn = !!prev && src.take && step != null && prev.samples === src.samples && prev.end - at <= takeOverlap(m.bpm);
    if (again && !ringsOn) return;
    const s = c.createBufferSource();
    s.buffer = bufferFor(c, src);
    s.playbackRate.value = rate;
    const g = c.createGain();
    g.gain.value = t.gain;
    s.connect(g); g.connect(output(c));
    // A voice playing a tune (mono) sounds one note at a time: the note before fades out
    // as this one starts, as in the saved loop file (renderLoop).
    if (src.mono || src.take) {
      if (prev && !ringsOn) cut(prev, at);
      lastOf.set(ti, { s, g, step, value, gain: t.gain, samples: src.samples, base: src.base, take: !!src.take, looped: step != null, start: at, rate, end: at + src.samples.length / src.sampleRate / rate });
    }
    s.start(at);
    voices.add(s);
    s.onended = () => { voices.delete(s); if (lastOf.get(ti)?.s === s) lastOf.delete(ti); };
  }

  /** The time signature changed while playing: carry on from the same place in the bar. */
  function followBar(m) {
    const now = barSteps(m);
    if (bar && now !== bar) {
      nextStep = moveStep(nextStep, bar, m);
      for (const b of booked) b.step = moveStep(b.step, bar, m);
      for (const e of lastOf.values()) if (e.step != null) e.step = moveStep(e.step, bar, m);
    }
    bar = now;
  }

  /** The take `e` was edited while it plays: carry on from the same moment in the new version. */
  function swap(c, ti, e, src) {
    const at = Math.max(c.currentTime + 0.005, e.start), length = src.samples.length / src.sampleRate;
    const into = (at - e.start) * e.rate;            // seconds into the take
    cut(e, at);
    if (into >= length) { lastOf.delete(ti); return; }
    const s = c.createBufferSource(), g = c.createGain();
    s.buffer = bufferFor(c, src);
    s.playbackRate.value = e.rate;
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(e.gain, at + MONO_FADE);
    s.connect(g); g.connect(output(c));
    s.start(at, into);
    voices.add(s);
    s.onended = () => { voices.delete(s); if (lastOf.get(ti)?.s === s) lastOf.delete(ti); };
    lastOf.set(ti, { ...e, s, g, samples: src.samples, end: e.start + length / e.rate });
  }

  /** A take can ring for many seconds: follow what happens to its row meanwhile. */
  function followTakes(c, m) {
    for (const [ti, e] of lastOf) {
      if (!e.take) continue;
      const t = m.tracks[ti];
      // Muted, its hit taken away, or another sound in the row: it stops now.
      const src = sourceFor(ti), gone = e.looped && (t.mute || t.steps[e.step] == null);
      if (!gone && src?.take && src.base && src.base === e.base && src.samples !== e.samples) { swap(c, ti, e, src); continue; }
      if (gone || src?.samples !== e.samples) { cut(e, c.currentTime); lastOf.delete(ti); continue; }
      if (t.gain !== e.gain) { e.gain = t.gain; e.g.gain.setTargetAtTime(t.gain, c.currentTime, 0.02); }
    }
  }

  function book() {
    const c = getCtx(), m = getMachine();
    followBar(m);
    followTakes(c, m);
    // The timer stalled (screen locked, tab in the background): skip the steps that went by,
    // as the metronome does, instead of playing them all at once when it wakes.
    const late = c.currentTime - nextTime;
    if (late > AHEAD) {
      const d = stepSeconds(m.bpm), n = Math.ceil(late / d);
      nextStep = (nextStep + n) % loopSteps(m);
      nextTime += n * d;
    }
    while (nextTime < c.currentTime + AHEAD) {
      if (nextStep >= loopSteps(m)) nextStep = 0;   // the loop was made shorter while playing
      const d = stepSeconds(m.bpm);
      const at = nextTime + (m.swing && nextStep % 2 ? SWING * d : 0);
      m.tracks.forEach((t, ti) => { const v = t.steps[nextStep]; if (v != null && !t.mute) hit(ti, v, at, nextStep); });
      booked.push({ step: nextStep, time: at });
      if (booked.length > 16) booked.shift();   // enough to look back past the output delay
      nextStep = (nextStep + 1) % loopSteps(m);
      nextTime += d;
    }
  }

  /** How long after its time a hit is heard: the output's own delay (large on Bluetooth). */
  const heardAfter = (c) => Math.max(0, Math.min(0.5, c.outputLatency || c.baseLatency || 0));

  function draw() {
    const c = getCtx(), now = c.currentTime - heardAfter(c);
    followBar(getMachine());
    let cur = null;
    for (const b of booked) if (b.time <= now) cur = b.step;
    onStep(cur);
    raf = requestAnimationFrame(draw);
  }

  return {
    get playing() { return playing; },
    start() {
      if (playing) return;
      const c = getCtx();
      if (c.state === 'suspended') c.resume();
      playing = true;
      nextStep = 0; bar = 0; nextTime = c.currentTime + 0.06; booked.length = 0;
      book();
      timer = setInterval(book, TICK);
      raf = requestAnimationFrame(draw);
    },
    stop() {
      if (!playing) return;
      playing = false;
      clearInterval(timer); cancelAnimationFrame(raf);
      const now = getCtx().currentTime;
      // Hits already sounding ring out; hits booked for later are cancelled.
      for (const v of voices) { try { v.stop(now + 0.05); } catch { /* already done */ } }
      booked.length = 0;
      lastOf.clear();
      onStep(null);
    },
    /** Silence every take still ringing (one tapped while the loop was stopped). */
    hush() {
      const now = getCtx().currentTime;
      for (const [ti, e] of lastOf) if (e.take) { cut(e, now); lastOf.delete(ti); }
    },
    /** Play a hit now, as from a pad. Returns the loop step it lands nearest, if playing. */
    tap(ti, value) {
      const c = getCtx();
      if (c.state === 'suspended') c.resume();
      const now = c.currentTime;
      hit(ti, value, now + 0.005);
      if (!playing || !booked.length) return null;
      followBar(getMachine());
      // You tap with what you hear, and each step is heard a little after its time.
      const heard = now - heardAfter(c);
      let best = null;
      for (const b of booked) if (!best || Math.abs(b.time - heard) < Math.abs(best.time - heard)) best = b;
      // A take you play in is the hit that comes round at that step: it isn't started over there.
      const e = lastOf.get(ti);
      if (e?.take) e.step = best.step;
      return best.step;
    },
  };
}
