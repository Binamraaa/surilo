// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Binamra Bhusal
// Plays the pocket machine's loop. A small look-ahead scheduler: every 25 ms it books
// the steps due in the next 120 ms on the audio clock, so timing stays tight even when
// the page is busy. Tempo, swing, mutes and hits are read live, so changes are heard
// on the next step. Shares the app's AudioContext but has its own output and stop.

import { stepSeconds, SWING, barSteps, loopSteps, moveStep, isDrum, MONO_FADE } from '../core/machine.js';

const AHEAD = 0.12, TICK = 25;

/**
 * @param {() => AudioContext} getCtx
 * @param {object} o
 * @param {() => object} o.getMachine                      the machine (core/machine.js)
 * @param {(ti:number) => ({samples, sampleRate, home}|null)} o.sourceFor  what each track plays
 * @param {(step:number|null) => void} o.onStep            the step being heard now (null when stopped)
 */
export function createMachinePlayer(getCtx, { getMachine, sourceFor, onStep = () => {} }) {
  let out = null, timer = 0, raf = 0, playing = false;
  let nextStep = 0, nextTime = 0, bar = 0;   // bar: steps in a bar, as last seen
  const booked = [];                    // {step, time}, for the playhead and for live taps
  const voices = new Set();
  const buffers = new WeakMap();        // samples → AudioBuffer
  const lastOf = new Map();             // track → its latest {s, g}, for rows that play one note at a time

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

  /** One hit of track `ti` at `value`, at audio time `when`. */
  function hit(ti, value, when) {
    const m = getMachine(), t = m.tracks[ti], src = sourceFor(ti);
    if (!t || !src?.samples?.length) return;
    const c = getCtx();
    const s = c.createBufferSource();
    s.buffer = bufferFor(c, src);
    s.playbackRate.value = isDrum(t) ? 1 : 2 ** ((value - src.home) / 12);
    const g = c.createGain();
    g.gain.value = t.gain;
    s.connect(g); g.connect(output(c));
    const at = Math.max(when, c.currentTime);
    // A voice playing a tune (mono) sounds one note at a time: the note before fades out
    // as this one starts, as in the saved loop file (renderLoop).
    if (src.mono) {
      const prev = lastOf.get(ti);
      if (prev) {
        try {
          prev.g.gain.setValueAtTime(t.gain, at);
          prev.g.gain.linearRampToValueAtTime(0, at + MONO_FADE);
          prev.s.stop(at + MONO_FADE + 0.01);
        } catch { /* already finished */ }
      }
      lastOf.set(ti, { s, g });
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
    }
    bar = now;
  }

  function book() {
    const c = getCtx(), m = getMachine();
    followBar(m);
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
      m.tracks.forEach((t, ti) => { const v = t.steps[nextStep]; if (v != null && !t.mute) hit(ti, v, at); });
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
      return best.step;
    },
  };
}
