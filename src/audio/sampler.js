// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Binamra Bhusal
// Plays a found sound as an instrument: the sound itself, sped up or slowed down so
// its home note comes out as the note you ask for. Shares the app's AudioContext,
// but has its own output and its own stop, so it never touches hum playback.

import { rateFor } from '../core/found.js';
import { voiceChord } from '../core/theory.js';

/**
 * @param {() => AudioContext} getCtx  the app's shared context
 * @returns {{load, playNote, playTune, playRaw, stop, playing: boolean}}
 */
export function createSampler(getCtx) {
  let buffer = null, root = 60, out = null, voices = new Set(), raf = 0, onDone = null;

  const output = (c) => {
    if (out?.context === c) return out;
    const comp = c.createDynamicsCompressor();
    comp.threshold.value = -14; comp.ratio.value = 6; comp.attack.value = 0.003; comp.release.value = 0.2;
    const g = c.createGain(); g.gain.value = 0.9;
    comp.connect(g); g.connect(c.destination);
    out = comp;
    return out;
  };

  /** One voice: the sound at `midi`, from `when`, cut off (faded) after `dur` seconds if given. */
  function voice(midi, when, { dur = null, gain = 0.8, rate = null } = {}) {
    const c = getCtx();
    const src = c.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.value = rate ?? rateFor(root, midi);
    const g = c.createGain();
    g.gain.setValueAtTime(gain, when);
    src.connect(g); g.connect(output(c));
    // start before stop: a source stopped before it was started throws (Chrome), which cut
    // "Play my tune" off at its first note whenever the sound was longer than the note.
    src.start(when);
    if (dur != null) {
      const length = buffer.duration / src.playbackRate.value;
      if (dur < length) {
        g.gain.setValueAtTime(gain, when + dur);
        g.gain.exponentialRampToValueAtTime(0.0001, when + dur + 0.08);
        src.stop(when + dur + 0.1);
      }
    }
    voices.add(src);
    src.onended = () => voices.delete(src);
    return src;
  }

  function stop() {
    for (const v of voices) { try { v.stop(); } catch { /* not started */ } }
    voices.clear();
    cancelAnimationFrame(raf);
    const done = onDone; onDone = null;
    done?.();
  }

  return {
    /** Use this sound from now on: `samples` at `sampleRate`, whose home note is `home`. */
    load(samples, sampleRate, home) {
      stop();
      const c = getCtx();
      buffer = samples.length ? c.createBuffer(1, samples.length, sampleRate) : null;
      if (buffer) buffer.copyToChannel(samples, 0);
      root = home;
    },
    get loaded() { return !!buffer; },
    get playing() { return voices.size > 0; },
    /** Tap a pad: the sound at `midi`, now. Voices overlap, like a real instrument. */
    playNote(midi) {
      if (!buffer) return;
      voice(midi, getCtx().currentTime + 0.005);
    },
    /** The sound as caught (at its own speed). */
    playRaw({ onEnd = () => {} } = {}) {
      if (!buffer) return;
      stop();
      onDone = onEnd;
      const src = voice(root, getCtx().currentTime + 0.02, { rate: 1 });
      src.onended = () => { voices.delete(src); if (!voices.size) { const d = onDone; onDone = null; d?.(); } };
    },
    /**
     * Your own tune played with the sound: `notes` ({midi, start, end}, seconds) and,
     * if given, the chords underneath (`progression` entries {chord, start, end}),
     * each chord sounded once where it starts. `onTick(i)` gives the playing note.
     */
    playTune(notes, { progression = null, onTick = () => {}, onEnd = () => {} } = {}) {
      if (!buffer || !notes.length) return;
      stop();
      const c = getCtx();
      const t0 = c.currentTime + 0.08;
      const offset = notes[0].start;
      for (const n of notes) voice(n.midi, t0 + n.start - offset, { dur: Math.max(0.12, n.end - n.start), gain: 0.75 });
      for (const [i, p] of (progression || []).entries()) {
        const end = progression[i + 1] ? progression[i + 1].start : p.end;
        const tones = voiceChord(p.chord);
        tones.forEach((m, k) => voice(m, t0 + p.start - offset + k * 0.012, { dur: Math.max(0.3, end - p.start), gain: 0.32 }));
      }
      const endAt = t0 + notes[notes.length - 1].end - offset + 0.3;
      onDone = () => { onTick(null); onEnd(); };
      const tick = () => {
        const t = c.currentTime - t0 + offset;
        if (c.currentTime > endAt) { stop(); return; }
        const i = notes.findIndex((n) => t >= n.start && t < n.end);
        onTick(i >= 0 ? i : null);
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    },
    stop,
  };
}
