// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Binamra Bhusal
// The Sounds section: a pocket machine. Catch everyday sounds, put them on a step
// loop (1, 2 or 4 bars, in the time signature you pick) with a small drum kit, play them live on
// pads, mutate them into something strange, and keep them in a sound diary. Your hum is optional here: its key can
// set the pads, and you can play your tune with a sound, but nothing needs it.
//
// Self-contained on purpose: it draws its own panels inside #view-sounds, keeps its
// own state, plays through its own players and stores into its own database. The
// rest of the app only tells it the key and the tune (getTune), and never depends
// on it, so hum-to-notes works exactly as before.

import {
  trimSound, levelSound, soundPitch, padNotes, applyRecipe, randomRecipe, pickStep, MUTATIONS,
  describeRecipe, autoTags, parseTags, groupByDay, defaultSoundName, TAKE_SECONDS, isTake, takePitch, voiceFromHum,
} from '../core/found.js';
import {
  BARS, SIGS, SLOTS, DRUMS, MIN_BPM, MAX_BPM, clampBpm, clampGain, isDrum, toggleStep, setStep, setTrack, clearTrack,
  copyBar, setBars, setSig, awayHits, sigSteps, barSteps, loopBars, loopSteps, stepInfo, hasHits, drumKit, renderLoop, saveMachine, restoreMachine, tuneSteps, stepSeconds, shiftTrack, trackRounds, fileLoops,
} from '../core/machine.js';
import { splitTake, renderBlocks, blockSound, blockStart, blockEnd, blockMidi, retune, moveBlock, trimBlock, removeBlock, cleanBlocks, MAX_SEMIS } from '../core/blocks.js';
import { quantize, steadyTempo } from '../core/rhythm.js';
import { midiToName } from '../core/notes.js';
import { keyName, keyUsesFlats } from '../core/theory.js';
import { encodeWav, decodeWav } from '../core/wav.js';
import { startMic, decodeFile } from '../audio/mic.js';
import { createSampler } from '../audio/sampler.js';
import { createRoll } from './roll.js';
import { createMachinePlayer } from '../audio/machine-player.js';
import { listSounds, addSound, getSound, deleteSound, soundsAvailable, updateSound } from './sound-store.js';

export const SOUND_FORMAT = 'surilo-sound';
const STORE = 'surilo-machine';
const KIT_RATE = 44100;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `s${Date.now()}${Math.random().toString(36).slice(2)}`);
const KEYS = [...Array(12).keys()].flatMap((tonic) => [{ tonic, mode: 'major' }, { tonic, mode: 'minor' }]);
const sameKey = (a, b) => a && b && a.tonic === b.tonic && a.mode === b.mode;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
/** A time signature in words: how many squares to a beat, and how the beats fall together. */
function sigHint(sig) {
  const { groups, count } = SIGS[sig];
  const beats = groups.reduce((a, b) => a + b, 0) / count;
  const felt = count === 2 ? `, felt as ${groups.map((g) => g / count).join(' + ')}` : '';
  return `Each bar of ${sig} has ${beats} beats of ${count} squares${felt}.${count === 2 ? ' BPM still counts quarter notes: 4 squares.' : ''}`;
}
const slugOf = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'sound';

function dayLabel(day) {
  const d = new Date(`${day}T12:00:00`);
  const today = new Date();
  const y = new Date(today); y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}

/**
 * @param {object} o
 * @param {HTMLElement} o.root                 the #view-sounds section
 * @param {() => AudioContext} o.getCtx        the app's shared context
 * @param {() => {key:object|null, notes:Array, progression:Array|null}} o.getTune  your hum, if any
 * @param {() => void} o.stopOthers            stop the app's own playback
 * @param {(msg:string, warn?:boolean) => void} o.say
 * @param {(file: File) => Promise} o.share    share sheet or download
 */
export function createFoundSounds({ root, getCtx, getTune, stopOthers, say, share }) {
  const sampler = createSampler(getCtx);              // "hear it" and "play my tune with it"
  let saved = { machine: null, slots: [] };
  try { saved = restoreMachine(localStorage.getItem(STORE)); } catch { saved = restoreMachine(null); }
  const m = saved.machine;
  /** The four sound slots: {original, sound, sampleRate, recipe, undo, pitch, id, name, tags, kept, take, blocks} or null.
   *  A take split into notes also has blocks (core/blocks.js), whole (the blocks as first found) and note (the chosen one's id). */
  const slots = Array(SLOTS).fill(null);
  let sel = 0;              // selected row of the machine (0–3 drums, 4–7 sounds)
  let soundSel = 0;         // the sound slot the pads and the "Your sound" panel work on
  let key = null;           // chosen key, or null = your hum's key (or C major with no hum)
  let recording = false, playhead = null;
  let page = 0;             // which bar the step editor shows
  let mic = null, micTimer = 0, micClock = 0;
  let diary = [], filter = null, openItem = null, usable = true;
  let withChords = true;
  let kit = null;
  let hearing = false;      // “Hear it” is playing the sound

  const kitSource = (d) => { kit ||= drumKit(KIT_RATE); return { samples: kit[d], sampleRate: KIT_RATE, home: 0 }; };
  const sourceFor = (ti) => {
    const t = m.tracks[ti];
    if (!t) return null;
    if (isDrum(t)) return kitSource(t.drum);
    const s = slots[t.slot];
    return s ? { samples: s.sound, sampleRate: s.sampleRate, home: s.pitch.midi, mono: !!s.mono, take: !!s.take, base: s.original } : null;
  };
  const secondsOf = (s) => s.sound.length / s.sampleRate;
  const roundsNow = () => m.tracks.map((_, ti) => trackRounds(m, ti, sourceFor(ti)));
  const player = createMachinePlayer(getCtx, { getMachine: () => m, sourceFor, onStep: showPlayhead });
  const trackOfSlot = (i) => m.tracks.findIndex((t) => !isDrum(t) && t.slot === i);
  const cur = () => slots[soundSel];

  let saveTimer = 0;
  const remember = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { try { localStorage.setItem(STORE, saveMachine(m, slots)); } catch { /* private mode */ } }, 300);
  };

  root.innerHTML = `
    <section class="panel" id="pm" aria-labelledby="pm-h">
      <div class="panel-head">
        <h2 id="pm-h">Pocket machine</h2>
        <span class="hint" id="pm-count"></span>
      </div>
      <p class="hint">Make a loop from drums and sounds you catch. Pick a row, then tap squares to put hits on the beat. <span id="pm-sig-hint"></span></p>
      <div class="pm-transport">
        <button type="button" class="primary" id="pm-play">▶ Play</button>
        <button type="button" class="pm-rec" id="pm-rec" aria-pressed="false"><span class="dot"></span>Record taps</button>
        <div class="pm-tempo" role="group" aria-label="Tempo">
          <button type="button" id="pm-slower" aria-label="Slower">−</button>
          <label><input type="number" id="pm-bpm" min="${MIN_BPM}" max="${MAX_BPM}" step="1" inputmode="numeric" aria-label="Beats per minute"> BPM</label>
          <button type="button" id="pm-faster" aria-label="Faster">+</button>
          <input type="range" id="pm-bpm-slider" min="${MIN_BPM}" max="${MAX_BPM}" step="1" aria-label="Tempo in beats per minute">
        </div>
        <label class="fs-check"><input type="checkbox" id="pm-swing"> Swing</label>
      </div>
      <div class="pm-bars" role="group" aria-label="Loop length">
        <span class="hint">Loop</span>
        ${BARS.map((b) => `<button type="button" class="pm-bar-len" data-bars="${b}">${b} bar${b === 1 ? '' : 's'}</button>`).join('')}
      </div>
      <div class="pm-bars" role="group" aria-label="Time signature">
        <span class="hint">Time</span>
        ${Object.keys(SIGS).map((s) => `<button type="button" class="pm-sig" data-sig="${s}">${s}</button>`).join('')}
      </div>
      <div class="pm-rows" id="pm-rows" role="group" aria-label="Rows"></div>
      <div class="pm-pages">
        <div class="pm-page-btns" id="pm-pages" role="group" aria-label="Which bar to edit"></div>
        <button type="button" id="pm-copy-bar"></button>
      </div>
      <div class="pm-steps" id="pm-steps" role="group" aria-label="Steps of the chosen row"></div>
      <div class="fs-acts pm-row-acts">
        <button type="button" id="pm-mute"></button>
        <button type="button" id="pm-clear-row">Clear this row</button>
        <label class="pm-vol">Volume <input type="range" id="pm-vol" min="0" max="100" step="1"></label>
        <span class="hint" id="pm-row-hint"></span>
      </div>
      <div class="pm-grid" id="pm-grid" aria-label="The whole loop"></div>
      <div class="fs-acts">
        <button type="button" id="pm-save-loop">Save loop as file</button>
        <button type="button" id="pm-clear-all">Clear all</button>
      </div>
    </section>

    <section class="panel" id="hl" aria-labelledby="hl-h">
      <div class="panel-head">
        <h2 id="hl-h">Your hum in the loop</h2>
      </div>
      <p class="hint" id="hl-hint"></p>
      <div class="fs-acts hl-acts">
        <label class="fs-key">Play it with <select id="hl-with"></select></label>
        <button type="button" class="primary" id="hl-add">Put my tune in the loop</button>
      </div>
    </section>

    <section class="panel" id="pm-live" aria-labelledby="pm-live-h">
      <div class="panel-head">
        <h2 id="pm-live-h">Play live</h2>
        <span class="hint" id="pm-live-hint"></span>
      </div>
      <div class="pm-drum-pads" id="pm-drum-pads" role="group" aria-label="Drums"></div>
      <div id="pm-sound-pads-wrap">
        <div class="panel-head fs-key-row">
          <label class="fs-key">Key <select id="fs-key"></select></label>
          <span class="hint" id="pm-pads-for"></span>
        </div>
        <div class="fs-pads" id="fs-pads" role="group" aria-label="Play the sound"></div>
      </div>
    </section>

    <section class="panel" id="fs-sound" aria-labelledby="fs-sound-h">
      <div class="panel-head">
        <h2 id="fs-sound-h">Your sound</h2>
        <button type="button" id="fs-hear" hidden>▶ Hear it</button>
      </div>
      <p class="hint" id="fs-intro">Catch any sound around you, like a spoon on a glass, a door or a sneeze, or hum a phrase. A short sound gets a note you can play on pads; a hummed phrase plays in the loop just as you hummed it.</p>
      <div class="fs-catch">
        <button type="button" class="rec big" id="fs-rec"><span class="dot"></span><span id="fs-rec-label">Catch a sound</span></button>
        <label class="btn" id="fs-open">Open a sound file<input type="file" id="fs-file" accept="audio/*,.wav,.m4a,.mp3,.ogg,.webm"></label>
      </div>
      <div class="fs-meter" id="fs-meter" hidden><span></span></div>
      <p class="hint fs-tip">Hold the phone close, make the sound or hum your phrase, then tap Stop. It keeps the whole take, up to ${TAKE_SECONDS} seconds.</p>
      <div id="fs-loaded" hidden>
        <canvas class="fs-wave" id="fs-wave" height="80" aria-hidden="true"></canvas>
        <p class="fs-note" id="fs-note"></p>
        <div id="nb" hidden>
          <h3 class="fs-sub">Notes in your hum</h3>
          <button type="button" class="primary" id="nb-split">Split into notes</button>
          <p class="hint" id="nb-hint"></p>
          <div id="nb-edit" hidden>
            <div id="nb-roll"></div>
            <div class="nb-bar" role="group" aria-label="Change the chosen note">
              <button type="button" id="nb-up">▲ Higher</button>
              <button type="button" id="nb-down">▼ Lower</button>
              <button type="button" id="nb-left">◀ Earlier</button>
              <button type="button" id="nb-right">Later ▶</button>
              <button type="button" id="nb-delete" class="danger">Delete note</button>
            </div>
            <div class="fs-acts nb-more">
              <button type="button" id="nb-undo">↶ Undo</button>
              <button type="button" id="nb-back">Put all notes back</button>
              <label class="fs-check"><input type="checkbox" id="nb-snap" checked> Snap to squares</label>
              <div class="zoom" role="group" aria-label="Zoom">
                <button type="button" class="tool" id="nb-zoom-out" aria-label="Zoom out">−</button>
                <button type="button" class="tool" id="nb-zoom-in" aria-label="Zoom in">+</button>
              </div>
            </div>
          </div>
        </div>
        <h3 class="fs-sub">Mutate it</h3>
        <div class="fs-acts">
          <button type="button" class="primary" id="fs-dice">🎲 Surprise me</button>
          <button type="button" id="fs-undo">↶ Undo</button>
          <button type="button" id="fs-reset">Back to as caught</button>
        </div>
        <div class="fs-muts" id="fs-muts"></div>
        <p class="fs-recipe" id="fs-recipe"></p>
        <h3 class="fs-sub">Keep it in your diary</h3>
        <label class="fs-field">Name <input type="text" id="fs-name" maxlength="60"></label>
        <label class="fs-field">Tags <input type="text" id="fs-tags" placeholder="spoon, kitchen, morning" maxlength="120"></label>
        <div class="fs-acts">
          <button type="button" class="primary" id="fs-save">Keep it</button>
          <button type="button" id="fs-file-save">Save as file</button>
          <button type="button" id="fs-remove">Take out of the machine</button>
        </div>
        <details class="fs-hum" id="fs-hum">
          <summary>With your hum (optional)</summary>
          <div class="fs-tune">
            <button type="button" id="fs-tune">▶ Play my tune with it</button>
            <label class="fs-check"><input type="checkbox" id="fs-chords" checked> with my chords</label>
          </div>
          <p class="hint" id="fs-tune-hint"></p>
        </details>
      </div>
    </section>

    <section class="panel" id="fs-diary" aria-labelledby="fs-diary-h">
      <div class="panel-head">
        <h2 id="fs-diary-h">Sound diary</h2>
        <span class="hint" id="fs-count"></span>
      </div>
      <div class="fs-filter" id="fs-filter"></div>
      <div id="fs-list"></div>
      <p class="hint" id="fs-empty">Sounds you keep show up here, day by day, with their tags. They stay on this device.</p>
    </section>`;

  const $ = (id) => root.querySelector(`#${id}`);

  // ---------- Names and notes ----------

  const activeKey = () => key || getTune()?.key || null;
  const noteName = (n) => String(midiToName(Math.round(n), { flats: activeKey() ? keyUsesFlats(activeKey()) : false })).replace('#', '♯').replace('b', '♭');
  const rowName = (t) => (isDrum(t) ? t.name : slots[t.slot]?.name || `Sound ${t.slot + 1}`);
  const shortName = (t) => { const n = rowName(t); return n.length > 12 ? `${n.slice(0, 11)}…` : n; };
  /** A sound row's default hit: the sound at its own note. */
  const homeNote = (t) => Math.round(slots[t.slot]?.pitch.midi ?? 60);

  // ---------- The machine ----------

  function drawMachine() {
    drawTempo();
    $('pm-swing').checked = m.swing;
    const bars = loopBars(m), bar = barSteps(m);
    $('pm').style.setProperty('--pm-bar', bar);
    $('pm').style.setProperty('--pm-row', SIGS[m.sig].row);
    $('pm-sig-hint').textContent = sigHint(m.sig);
    for (const b of root.querySelectorAll('.pm-sig')) { const on = b.dataset.sig === m.sig; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }
    if (page >= bars) page = bars - 1;
    for (const b of root.querySelectorAll('.pm-bar-len')) { const on = Number(b.dataset.bars) === bars; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }
    $('pm-pages').innerHTML = bars > 1 ? Array.from({ length: bars }, (_, b) => `<button type="button" class="pm-page${b === page ? ' on' : ''}${playhead != null && Math.floor(playhead / bar) === b ? ' now' : ''}" data-page="${b}" aria-pressed="${b === page}">Bar ${b + 1}</button>`).join('') : '';
    $('pm-copy-bar').hidden = bars === 1;
    $('pm-copy-bar').textContent = `Copy bar ${page + 1} to the other bars`;
    $('pm-play').textContent = player.playing ? '■ Stop' : '▶ Play';
    $('pm-rec').classList.toggle('on', recording);
    $('pm-rec').setAttribute('aria-pressed', String(recording));
    const hits = m.tracks.reduce((n, t) => n + t.steps.slice(0, loopSteps(m)).filter((s) => s != null).length, 0);
    const away = awayHits(m);
    $('pm-count').textContent = [hits && plural(hits, 'hit'), away && `${away} put away`].filter(Boolean).join(' · ');
    $('pm-rows').innerHTML = m.tracks.map((t, ti) => {
      const empty = !isDrum(t) && !slots[t.slot];
      return `<button type="button" class="pm-row${ti === sel ? ' on' : ''}${t.mute ? ' muted' : ''}${empty ? ' empty' : ''}${isDrum(t) ? ' drum' : ''}" data-ti="${ti}" aria-pressed="${ti === sel}">${empty ? '+ ' : ''}${esc(shortName(t))}</button>`;
    }).join('');
    drawSteps(); drawGrid();
    const t = m.tracks[sel];
    $('pm-mute').textContent = t.mute ? 'Unmute' : 'Mute';
    $('pm-clear-row').disabled = !t.steps.slice(0, loopSteps(m)).some((s) => s != null) && !awayHits(m, sel);
    if (document.activeElement !== $('pm-vol')) $('pm-vol').value = Math.round(t.gain * 100);
    drawRowHint();
    if (cur()?.blocks) drawNotes();                // its squares count from the take's place in the loop
    $('pm-save-loop').disabled = !hasHits(m);
    $('pm-clear-all').disabled = !hasHits(m) && !away;
  }

  /** What the chosen row needs, or how its take fits the loop. */
  function drawRowHint() {
    const t = m.tracks[sel], s = isDrum(t) ? null : slots[t.slot];
    const hits = t.steps.slice(0, loopSteps(m)).filter((v) => v != null).length;
    let hint = '';
    if (!isDrum(t) && !s) hint = 'Catch a sound below to fill this row.';
    else if (s?.take) {
      const long = `${secondsOf(s).toFixed(1)} s`, rounds = trackRounds(m, sel, sourceFor(sel));
      hint = !hits ? `This is a whole take (${long}). Tap the one square where it should start.`
        : hits > 1 ? 'Each hit starts this take again from its beginning. For the whole take, leave one hit.'
          : rounds > 1 ? `The take (${long}) is longer than the loop, so it plays to its end and starts again every ${rounds} rounds.`
            : `The whole take (${long}) plays each time round.`;
    }
    $('pm-row-hint').textContent = hint;
  }

  /** A hit in words: a note, or for a take whether it plays as caught (♪) or that many semitones away. */
  function hitLabel(t, v) {
    if (v == null || isDrum(t)) return '';
    if (!slots[t.slot]?.take) return noteName(v);
    const d = Math.round(v) - homeNote(t);
    return d ? `${d > 0 ? '+' : '−'}${Math.abs(d)}` : '♪';
  }

  /** Just the tempo controls. The number box is left alone while you're typing in it. */
  function drawTempo() {
    if (document.activeElement !== $('pm-bpm')) $('pm-bpm').value = m.bpm;
    $('pm-bpm-slider').value = m.bpm;
    $('pm-slower').disabled = m.bpm <= MIN_BPM;
    $('pm-faster').disabled = m.bpm >= MAX_BPM;
  }

  function drawSteps() {
    const t = m.tracks[sel], bar = barSteps(m), from = page * bar;
    $('pm-steps').innerHTML = t.steps.slice(from, from + bar).map((v, k) => {
      const i = from + k;
      const label = hitLabel(t, v);
      const { start, beat, sub } = stepInfo(m.sig, k);
      return `<button type="button" class="pm-step${v != null ? ' on' : ''}${start ? ' beat' : ''}${i === playhead ? ' now' : ''}" data-step="${i}" aria-pressed="${v != null}" aria-label="Bar ${page + 1}, beat ${beat}.${sub}${v != null ? `, on${label ? ` at ${label}` : ''}` : ''}">${label ? `<b>${esc(label)}</b>` : ''}<span>${sub === 1 ? beat : '·'}</span></button>`;
    }).join('');
  }

  function drawGrid() {
    const bar = barSteps(m);
    $('pm-grid').innerHTML = m.tracks.map((t, ti) => `
      <div class="pm-grid-row${ti === sel ? ' on' : ''}${t.mute ? ' muted' : ''}" data-ti="${ti}">
        <span class="pm-grid-name">${esc(shortName(t))}</span>
        ${t.steps.slice(page * bar, page * bar + bar).map((v, k) => { const i = page * bar + k; return `<button type="button" class="pm-cell${v != null ? ' on' : ''}${stepInfo(m.sig, k).start ? ' beat' : ''}${i === playhead ? ' now' : ''}" data-step="${i}" tabindex="-1" aria-label="${esc(rowName(t))}, bar ${page + 1}, step ${k + 1}"></button>`; }).join('')}
      </div>`).join('');
  }

  function showPlayhead(step) {
    if (step === playhead) return;
    playhead = step;
    for (const b of root.querySelectorAll('.pm-step.now, .pm-cell.now, .pm-page.now')) b.classList.remove('now');
    if (step == null) return;
    root.querySelector(`#pm-pages .pm-page[data-page="${Math.floor(step / barSteps(m))}"]`)?.classList.add('now');
    root.querySelector(`#pm-steps .pm-step[data-step="${step}"]`)?.classList.add('now');
    for (const b of root.querySelectorAll(`#pm-grid .pm-cell[data-step="${step}"]`)) b.classList.add('now');
  }

  function select(ti) {
    sel = ti;
    const t = m.tracks[ti];
    if (!isDrum(t)) { soundSel = t.slot; drawSound(); drawPads(); }
    drawMachine();
  }

  function tapStep(ti, step) {
    const t = m.tracks[ti];
    if (!isDrum(t) && !slots[t.slot]) { say('This row has no sound yet. Catch one in “Your sound” below.', true); return; }
    toggleStep(m, ti, step, isDrum(t) ? 0 : homeNote(t));
    if (hearing) sampler.stop();   // or a take still playing after you caught it would sound twice
    if (!player.playing) { if (t.steps[step] != null) player.tap(ti, t.steps[step]); else player.hush(); }
    remember(); drawMachine();
  }

  function togglePlay() {
    if (player.playing) { player.stop(); recording = false; }
    else {
      if (mic) stopCatch();
      stopOthers(); sampler.stop(); player.hush();
      player.start();
    }
    drawMachine();
  }

  /** A pad was hit: play it now, and if recording, write it into the nearest step. */
  function padHit(ti, value) {
    if (hearing) sampler.stop();
    const step = player.tap(ti, value);
    if (recording && step != null) { setStep(m, ti, step, value); remember(); drawMachine(); }
  }

  /** Change the time signature. Returns what happened to hits that no longer fit, or that fit again. */
  function changeSig(sig) {
    const before = awayHits(m);
    setSig(m, sig);
    const now = awayHits(m), away = now - before;
    if (away > 0) return `${plural(away, 'hit')} past the end of the shorter bar ${away === 1 ? 'is' : 'are'} put away, and come${away === 1 ? 's' : ''} back if you pick a longer bar.`;
    if (away < 0) return `${plural(-away, 'hit')} that didn’t fit before ${away === -1 ? 'is' : 'are'} back.`;
    return '';
  }

  async function saveLoop() {
    say('Making the loop file…');
    const sr = 44100;
    // The file is 4 whole bars, so it lines up anywhere, or 8, 12… when a take is longer than that.
    const sources = m.tracks.map((_, ti) => sourceFor(ti));
    const loops = fileLoops(m, sources), bars = loops * loopBars(m);
    const samples = renderLoop(m, sources, { sampleRate: sr, loops });
    const names = slots.filter(Boolean).map((s) => s.name).join(', ');
    const bytes = encodeWav(samples, sr, { format: 'surilo-loop', version: 2, bpm: m.bpm, bars, sig: m.sig, sounds: names });
    await share(new File([bytes], `surilo-loop-${bars}-bars-${m.sig === '4/4' ? '' : `${m.sig.replace('/', '-')}-`}${m.bpm}bpm.wav`, { type: 'audio/wav' }));
    say(`Your loop as exactly ${bars} bars of ${m.sig} at ${m.bpm} BPM${bars > 4 ? ', so your whole take fits' : ''}. It repeats without a gap.`);
  }

  // ---------- Live pads ----------

  function drawPads() {
    $('pm-drum-pads').innerHTML = DRUMS.map((d) => {
      const ti = m.tracks.findIndex((t) => t.drum === d);
      return `<button type="button" class="fs-pad pm-drum" data-ti="${ti}"><b>${esc(m.tracks[ti].name)}</b><span>${['Q', 'W', 'E', 'R'][DRUMS.indexOf(d)]}</span></button>`;
    }).join('');
    const s = cur();
    $('pm-sound-pads-wrap').hidden = !s;
    $('pm-live-hint').textContent = recording ? 'Recording: what you tap lands in the loop.' : 'Turn on Record taps while it plays, and what you tap lands in the loop.';
    if (!s) return;
    drawKey();
    $('pm-pads-for').textContent = `Pads play ${s.name}`;
    // A take's first pad plays it as you hummed it; the others play all of it higher or lower.
    const notes = padNotes(activeKey(), s.pitch.root);
    const pads = s.take ? [s.pitch.root, ...notes.filter((n) => n !== s.pitch.root)].slice(0, 8) : notes;
    const ti = trackOfSlot(soundSel);
    $('fs-pads').innerHTML = pads.map((n, i) => `<button type="button" class="fs-pad" data-ti="${ti}" data-midi="${n}"><b>${esc(s.take ? (i ? hitLabel(m.tracks[ti], n) : 'As hummed') : noteName(n))}</b><span>${i + 1}</span></button>`).join('');
  }

  function drawKey() {
    const hum = getTune()?.key || null;
    const sel2 = $('fs-key');
    sel2.innerHTML = `<option value="hum">${hum ? `Your hum's key: ${esc(keyName(hum))}` : 'C major'}</option>`
      + KEYS.map((k, i) => `<option value="${i}"${sameKey(k, key) ? ' selected' : ''}>${esc(keyName(k))}</option>`).join('');
    if (!key) sel2.value = 'hum';
  }

  function flash(b) { b.classList.add('hit'); setTimeout(() => b.classList.remove('hit'), 140); }

  // ---------- Your hum in the loop ----------
  // Your own tune onto one sound row, note for note as written on the Notes tab, played by
  // your humming voice (one note of the recording, re-pitched) or a sound you caught.

  /** The loop's tempo in quarter-note BPM for the hum's beat (6/8 counts dotted quarters). */
  const humBpm = (tempo) => clampBpm(tempo.sig === '6/8' ? tempo.bpm * 1.5 : tempo.bpm);
  let hlSure = false, hlTimer = 0;

  function drawHumLoop() {
    const h = getTune()?.hum;
    const has = !!h?.notes?.length;
    const box = $('hl-with'), was = box.value;
    const opts = [];
    if (has && h.recording?.samples?.length) opts.push(['voice', 'My humming voice']);
    slots.forEach((s, i) => { if (s && !s.fromHum) opts.push([String(i), `Sound ${i + 1}: ${s.name}`]); });
    box.innerHTML = opts.map(([v, label]) => `<option value="${v}">${esc(label)}</option>`).join('');
    if (opts.some(([v]) => v === was)) box.value = was;
    box.disabled = !has || !opts.length;
    $('hl-add').disabled = !has || !opts.length;
    if (!hlSure) $('hl-add').textContent = 'Put my tune in the loop';
    const n = has ? h.notes.length : 0;
    $('hl-hint').textContent = !has
      ? 'Hum a tune on the Hum tab first. Then it can go into the loop here, played by your own humming voice or by a sound you caught.'
      : !opts.length
        ? 'Catch a sound below to play your tune with (this hum has no recording to take your voice from).'
        : `Your ${n} note${n === 1 ? '' : 's'} go onto one sound row, each on the sixteenth it starts on, as written on the Notes tab${
          h.rhythm && h.tempo ? `, at your hum's tempo (${humBpm(h.tempo)} BPM).`
            : `. Your hum has no beat, so they're placed at the loop's tempo (${m.bpm} BPM). For a tidier rhythm, use Set tempo… on the Notes tab first.`}`;
  }

  function putTune() {
    const h = getTune()?.hum;
    if (!h?.notes?.length) return;
    const choice = $('hl-with').value;
    // The notes as written: with a beat, exactly as the Notes tab writes them; without one,
    // snapped the same way at the loop's tempo. Only the note starts go in (a loop row holds hits).
    let written, sig = m.sig, bpm = null;
    if (h.rhythm && h.tempo) {
      written = h.rhythm.notes.map((q, i) => ({ midi: h.notes[i].midi + (h.shift || 0), e: q.e }));
      // Your hum's own time signature comes with it, so its bars stay bars.
      if (Object.hasOwn(SIGS, h.tempo.sig)) sig = h.tempo.sig;
      bpm = humBpm(h.tempo);
    } else {
      const r = quantize(h.notes, steadyTempo({ bpm: m.bpm, origin: h.notes[0].start }));
      written = r.notes.map((q, i) => ({ midi: h.notes[i].midi + (h.shift || 0), e: q.e }));
    }
    const tune = tuneSteps(written, { barLen: sigSteps(sig) });

    // Which row: the voice gets a slot of its own (the one it had before, or a free one).
    let slot;
    if (choice === 'voice') {
      slot = slots.findIndex((s) => s?.fromHum);
      if (slot < 0) slot = slots.findIndex((s) => !s);
      if (slot < 0) { say('All four sound rows are full. Take a sound out of the machine first (in Your sound, below).', true); return; }
    } else slot = Number(choice);
    const ti = trackOfSlot(slot), t = m.tracks[ti];
    if (!t || (choice !== 'voice' && !slots[slot])) return;

    // Hits already on that row are yours too: ask once before writing over them.
    if (t.steps.some((v) => v != null) && !hlSure) {
      hlSure = true;
      $('hl-add').textContent = `Replace the hits on ${rowName(t)}?`;
      clearTimeout(hlTimer);
      hlTimer = setTimeout(() => { hlSure = false; $('hl-add').textContent = 'Put my tune in the loop'; }, 4000);
      return;
    }
    hlSure = false; clearTimeout(hlTimer);

    if (choice === 'voice') {
      const v = voiceFromHum(h.recording.samples, h.recording.sampleRate, h.notes);
      if (!v) { say('Couldn’t find a clear, steady note in your hum to make a voice from. Try a sound you caught instead.', true); return; }
      const root = Math.round(v.home);
      slots[slot] = {
        original: v.samples, sound: v.samples, sampleRate: h.recording.sampleRate, recipe: [], undo: [],
        pitch: { midi: v.home, root, cents: Math.round((v.home - root) * 100), pitched: true, clarity: 1 },
        id: null, name: 'My hum', tags: ['hum'], kept: false, mono: true, fromHum: true,
      };
    }
    // A loop at least as long as the tune; a shorter tune repeats to fill it, like any loop.
    if (bpm) m.bpm = bpm;
    clearTrack(m, ti);
    const sigChanged = sig !== m.sig;
    const change = changeSig(sig);
    const bars = Math.max(loopBars(m), tune.bars), bar = barSteps(m);
    setBars(m, bars, roundsNow());
    setTrack(m, ti, tune.steps.map((v, i) => (i < bars * bar ? tune.steps[i % (tune.bars * bar)] : null)));
    soundSel = slot; sel = ti; page = 0;
    remember();
    drawAll();
    if (!player.playing) togglePlay();
    const notesIn = written.length - tune.dropped;
    say(`Your tune is on row ${rowName(t)}: ${notesIn} note${notesIn === 1 ? '' : 's'} over ${plural(tune.bars, 'bar')} of ${sig}${
      bpm ? ` at ${m.bpm} BPM` : ''}.${tune.dropped ? ` The last ${tune.dropped} didn’t fit in 4 bars.` : ''}${
      sigChanged && change ? ` ${change}` : ''}${
      choice === 'voice' ? ' Keep it in your diary (Your sound, below) to have your voice here next time.' : ''}`);
  }

  // ---------- Catching ----------

  async function startCatch() {
    if (player.playing) { player.stop(); recording = false; drawMachine(); }
    stopOthers(); sampler.stop(); player.hush();
    try {
      mic = await startMic((f) => showLevel(f.input), { ctx: getCtx() });
    } catch (e) {
      mic = null;
      say(e?.name === 'NotAllowedError' ? 'Surilo needs the microphone to catch a sound. Allow it in your browser settings.' : 'Couldn’t open the microphone.', true);
      return;
    }
    $('fs-rec').classList.add('on');
    $('fs-rec-label').textContent = 'Stop';
    $('fs-meter').hidden = false;
    const began = performance.now();
    micClock = setInterval(() => { $('fs-rec-label').textContent = `Stop · ${Math.floor((performance.now() - began) / 1000)} s`; }, 250);
    micTimer = setTimeout(stopCatch, (TAKE_SECONDS + 0.6) * 1000);
  }

  function stopCatch() {
    if (!mic) return;
    clearTimeout(micTimer); clearInterval(micClock);
    const rec = mic.stop();
    mic = null;
    $('fs-rec').classList.remove('on');
    $('fs-rec-label').textContent = 'Catch a sound';
    $('fs-meter').hidden = true;
    useNew(rec.samples, rec.sampleRate, { name: defaultSoundName() });
  }

  function showLevel(level) {
    $('fs-meter').firstElementChild.style.width = `${Math.min(100, Math.round(Math.sqrt(level || 0) * 220))}%`;
  }

  async function openFile(file) {
    if (!file) return;
    say('Reading the sound…');
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      try { const w = decodeWav(bytes); if (w.meta?.format === SOUND_FORMAT) { loadSaved(w.samples, w.sampleRate, w.meta); return; } } catch { /* not our WAV */ }
      const { samples, sampleRate } = await decodeFile(file);
      useNew(samples, sampleRate, { name: file.name.replace(/\.[^.]+$/, '').slice(0, 60) });
    } catch {
      say('Couldn’t read that file. Try a .wav, .m4a or .mp3.', true);
    }
  }

  /** Put a sound into the chosen slot (the first empty one if a drum row is chosen). */
  function place(slot) {
    if (isDrum(m.tracks[sel]) && slots[soundSel]) { const free = slots.findIndex((s) => !s); if (free >= 0) soundSel = free; }
    const old = slots[soundSel];
    slots[soundSel] = slot;
    sel = trackOfSlot(soundSel);
    // Hits keep the note they were tapped at. For a take that would be a speed-up or slow-down
    // left over from the sound before it, so the row moves to the new sound's own note.
    if (old && (old.take || slot.take)) shiftTrack(m, sel, Math.round(slot.pitch.midi) - Math.round(old.pitch.midi));
    remember();
    drawAll();
  }

  function useNew(samples, sampleRate, { name }) {
    const whole = trimSound(samples, sampleRate, { maxSeconds: Infinity });
    const cut = levelSound(trimSound(samples, sampleRate, { maxSeconds: TAKE_SECONDS }));
    const over = whole.length > cut.length + sampleRate * 0.1 ? ` It’s the first ${TAKE_SECONDS} seconds: that’s the longest take a row holds.` : '';
    if (cut.length < sampleRate * 0.03) { say('That was too quiet to catch. Hold the phone closer and try again.', true); return; }
    const take = isTake(cut, sampleRate);
    place({ original: cut, sound: cut, sampleRate, recipe: [], undo: [], pitch: take ? takePitch(cut, sampleRate) : soundPitch(cut, sampleRate), id: null, name, tags: [], kept: false, take });
    const p = cur().pitch, row = m.tracks[sel];
    if (take) say(`Got your whole take, ${secondsOf(cur()).toFixed(1)} seconds.${over} ${row.steps.slice(0, loopSteps(m)).some((v) => v != null) ? `It plays from the hits already on row ${rowName(row)}.` : `Tap a square on row ${rowName(row)} to start it there.`}`);
    else say(p.pitched ? `Caught it. It sounds like ${noteName(p.root)}, and it's on row ${rowName(m.tracks[sel])}.` : `Caught it. It has no clear note, so its brightness sets its pitch. It's on row ${rowName(m.tracks[sel])}.`);
    hear();
  }

  /** A slot's sound: the recording, with its notes as they were changed, then the mutations. */
  function build({ original, sampleRate, recipe, take, blocks }) {
    const base = blocks ? renderBlocks(original, sampleRate, blocks) : original;
    if (recipe.length) return applyRecipe(base, sampleRate, recipe, { take });
    return take ? base : levelSound(base);
  }

  function slotFrom(original, sampleRate, meta) {
    const recipe = meta.recipe || [];
    const take = !!meta.take;                          // sounds kept before takes existed stay one-shots
    const seconds = original.length / sampleRate;
    const blocks = take ? cleanBlocks(meta.blocks, seconds) : null;
    const whole = blocks && (cleanBlocks(meta.whole, seconds) || blocks);
    const sound = build({ original, sampleRate, recipe, take, blocks });
    // A take's home is the one it was kept with: read again, it could land on the note next door.
    const pitch = !take ? soundPitch(sound, sampleRate)
      : Number.isFinite(meta.root) ? { midi: meta.root, root: meta.root, cents: 0, pitched: !!meta.pitched, clarity: 1 } : takePitch(original, sampleRate);
    return { original, sound, sampleRate, recipe, undo: [], pitch, take, blocks, whole, id: meta.id || null, name: meta.name || defaultSoundName(), tags: meta.tags || [], kept: !!meta.id, mono: !!meta.mono };
  }

  function loadSaved(original, sampleRate, meta) {
    place(slotFrom(original, sampleRate, meta));
    say(`Opened ${meta.name || 'the sound'}.`);
  }

  function setSound(samples) {
    const s = cur();
    s.sound = samples;
    if (!s.take) s.pitch = soundPitch(samples, s.sampleRate);
    remember();
    drawAll();
    if (!s.take || !player.playing) hear();       // a take in the loop carries on with the change
  }

  // ---------- Your sound ----------

  function drawSound() {
    const s = cur();
    $('fs-sound-h').textContent = s ? `Sound ${soundSel + 1}: ${s.name}` : `Sound ${soundSel + 1}`;
    $('fs-loaded').hidden = !s;
    $('fs-hear').hidden = !s;
    if (!hearing) $('fs-hear').textContent = '▶ Hear it';
    $('fs-intro').hidden = !!s;
    $('fs-rec-label').textContent = mic ? 'Stop' : s ? 'Catch a new one' : 'Catch a sound';
    if (!s) return;
    drawWave();
    const p = s.pitch, secs = secondsOf(s);
    $('fs-note').innerHTML = s.take
      ? `Your whole take${s.recipe.length || changedNotes(s) ? '' : ', as you made it'} · ${secs.toFixed(1)} s`
      : p.pitched
      ? `Sounds like <b>${esc(noteName(p.root))}</b>${Math.abs(p.cents) >= 10 ? ` <span class="hint">(${p.cents > 0 ? '+' : ''}${p.cents}¢)</span>` : ''} · ${secs.toFixed(1)} s`
      : `No clear note: its brightness sets its pitch · ${secs.toFixed(1)} s`;
    $('fs-muts').innerHTML = Object.entries(MUTATIONS).map(([op, mu]) => `<button type="button" class="fs-mut" data-op="${op}">${esc(mu.label)}</button>`).join('');
    $('fs-recipe').textContent = changedNotes(s) ? (s.recipe.length ? `Notes changed. ${describeRecipe(s.recipe)}` : 'Notes changed') : describeRecipe(s.recipe);
    $('fs-undo').disabled = !s.undo.length;
    $('fs-reset').disabled = !s.recipe.length && !changedNotes(s);
    drawNotes();
    if (document.activeElement !== $('fs-name')) $('fs-name').value = s.name;
    if (document.activeElement !== $('fs-tags')) $('fs-tags').value = s.tags.join(', ');
    $('fs-save').textContent = s.kept ? 'Kept ✓' : 'Keep it';
    $('fs-save').disabled = s.kept;
    const t = getTune();
    const has = !!t?.notes?.length;
    $('fs-tune').disabled = !has;
    $('fs-chords').disabled = !has || !t.progression?.length;
    $('fs-tune-hint').textContent = has ? 'Your hummed tune and its chords, played with this sound.' : 'Hum a tune on the Hum tab first, then play it with this sound.';
  }

  // ---------- Notes in your hum ----------
  // A take split into note blocks on the same piano roll as the Notes tab. Every edit rebuilds
  // the take's sound from the recording, so the loop, the pads and the saved file just play it.

  const changedNotes = (s) => !!s.blocks && s.blocks !== s.whole && JSON.stringify(s.blocks) !== JSON.stringify(s.whole);
  /** The chosen note (each sound remembers its own, by id). */
  const chosen = () => { const s = cur(); return s?.blocks?.find((b) => b.id === s.note) || null; };
  const inOrder = (s) => [...s.blocks].sort((a, b) => blockStart(a) - blockStart(b));

  const roll = createRoll($('nb-roll'), {
    onSelect: (i) => { const s = cur(); if (s?.blocks) { s.note = i == null ? null : inOrder(s)[i]?.id ?? null; drawNotes(); } },
    onEdit: noteEdit,
    // Dragging up and down plays the note itself, bent to where it would land.
    onPreview: (midi) => { const s = cur(), b = heardBlock || chosen(); if (s && b) hear(blockSound(s.original, s.sampleRate, b, midi - b.midi)); },
  });
  let heardBlock = null;                // the note under the finger, for onPreview
  $('nb-roll').addEventListener('pointerdown', (e) => {
    const bar = e.target.closest?.('.note'), s = cur();
    if (bar && s?.blocks) heardBlock = inOrder(s)[Number(bar.dataset.i)] || null;
  }, true);
  $('nb-roll').addEventListener('keydown', () => { heardBlock = null; }, true);

  function split() {
    const s = cur();
    if (!s?.take || s.blocks) return;
    say('Finding the notes in your hum…');
    $('nb-split').disabled = true;
    setTimeout(() => {                   // let the message show first: a long hum takes a moment
      $('nb-split').disabled = false;
      const blocks = splitTake(s.original, s.sampleRate);
      if (cur() !== s) return;
      if (!blocks.length) { say('Couldn’t find separate notes in this take. Humming on “doo” or “mmm”, one note at a time, works best.', true); return; }
      s.blocks = s.whole = blocks; s.note = null;
      remember(); drawSound();
      say(`Found ${plural(blocks.length, 'note')}. Tap one to hear it, then drag it, or use the buttons.`);
    }, 30);
  }

  /** The sound after its notes changed. The loop carries on with it; nothing starts over. */
  function editedNotes(s) {
    if (hearing) sampler.stop();
    s.sound = build(s);
    remember();
    drawMachine(); drawSound();
  }

  function editNotes(blocks) {
    const s = cur();
    remind(s);
    s.blocks = blocks;
    s.kept = false; s.renameOnly = false;
    editedNotes(s);
  }

  /** An edit from the roll (`i` = which note, in time order) or from the buttons (the chosen note). */
  function noteEdit({ type, i = null, semis = 0, dStart = 0, dEnd = 0 }) {
    const s = cur();
    if (!s?.blocks) return;
    if (type === 'undo') { undo(); return; }
    if (type === 'add') { say('Only notes you hummed can go here. To add one, catch a new hum.'); return; }
    const b = i == null ? chosen() : inOrder(s)[i];
    if (!b) return;
    s.note = b.id;
    let next;
    if (type === 'transpose') next = retune(s.blocks, b.id, semis);
    else if (type === 'delete') next = removeBlock(s.blocks, b.id);
    else if (type === 'reshape' && dStart && dStart === dEnd) next = moveBlock(s.blocks, b.id, dStart);
    else if (type === 'reshape') next = trimBlock(s.blocks, b.id, { dStart, dEnd }, s.whole);
    else return;
    const now = next.find((x) => x.id === b.id);
    if (next === s.blocks) { say('That’s the only note left. Take the sound out of the machine instead.', true); return; }
    if (now && ['at', 'from', 'to', 'on', 'off', 'semis'].every((k) => now[k] === b[k])) {
      if (type === 'transpose') say(`That’s as far as a note bends: ${MAX_SEMIS} semitones.`);
      else if (type === 'reshape' && dStart !== dEnd) say('A note can’t get longer than you hummed it.');
      drawNotes();
      return;
    }
    if (type === 'delete') s.note = null;
    editNotes(next);
    if (type === 'transpose' && !player.playing) hear(blockSound(s.original, s.sampleRate, now));
  }

  // The squares of the loop, counted from where the take starts in it.
  const square = () => stepSeconds(m.bpm);
  const toSquare = (t) => Math.max(0, Math.round(t / square()) * square());

  /** Earlier / Later: to the next square that way, or by a hundredth of a second with Snap off. */
  function nudge(dir) {
    const b = chosen();
    if (!b) return;
    const at = blockStart(b), d = square();
    const to = $('nb-snap').checked ? (dir > 0 ? Math.floor(at / d + 1.001) : Math.ceil(at / d - 1.001)) * d : at + dir * 0.01;
    const dt = Math.max(0, to) - at;
    if (dt) noteEdit({ type: 'reshape', dStart: dt, dEnd: dt });
  }

  function squareLines(seconds) {
    const t = m.tracks[trackOfSlot(soundSel)], bar = barSteps(m), d = square();
    const first = Math.max(0, t.steps.slice(0, loopSteps(m)).findIndex((v) => v != null));
    return Array.from({ length: Math.ceil(seconds / d) + 1 }, (_, i) => {
      const k = (first + i) % loopSteps(m), { sub } = stepInfo(m.sig, k % bar);
      return { t: i * d, kind: k % bar === 0 ? 'bar' : sub === 1 ? 'beat' : 'step', label: k % bar === 0 ? String(k / bar + 1) : '' };
    });
  }

  function drawNotes() {
    const s = cur();
    $('nb').hidden = !s?.take;
    if (!s?.take) return;
    $('nb-split').hidden = !!s.blocks;
    $('nb-edit').hidden = !s.blocks;
    if (!s.blocks) { $('nb-hint').textContent = 'See each note you hummed as a block. Move it, change its pitch or delete it, still in your own voice.'; return; }
    const list = inOrder(s), b = chosen();
    const notes = list.map((x) => ({ id: x.id, midi: blockMidi(x), start: blockStart(x), end: blockEnd(x), edited: x.semis !== 0 }));
    const end = Math.max(...notes.map((n) => n.end));
    // Its own frames would show the hum as sung, not as edited: only their length and range are used.
    s.rollFrames ||= s.whole.flatMap((x) => [{ t: x.on, midi: x.midi }, { t: x.off, midi: null }]);
    roll.render({
      notes, frames: s.rollFrames, selected: b ? list.indexOf(b) : null, flats: activeKey() ? keyUsesFlats(activeKey()) : false,
      beatLines: squareLines(end + 1), snap: $('nb-snap').checked ? toSquare : null,
    });
    $('nb-hint').textContent = b
      ? `${noteName(blockMidi(b))}${b.semis ? `, you hummed ${noteName(b.midi)}` : ', as you hummed it'}.`
      : 'Tap a note to hear it. Drag it up or down for pitch, sideways to move it.';
    for (const id of ['nb-up', 'nb-down', 'nb-left', 'nb-right']) $(id).disabled = !b;
    $('nb-delete').disabled = !b || s.blocks.length < 2;
    $('nb-undo').disabled = !s.undo.length;
    $('nb-back').disabled = !changedNotes(s);
  }

  /** Play the chosen sound as it is now, or `one` note of it. */
  function hear(one = null) {
    const s = cur();
    if (!s) return;
    if (!one || !player.playing) player.hush();   // one note can be heard over the loop
    sampler.load(one || s.sound, s.sampleRate, s.pitch.midi);
    hearing = true;
    $('fs-hear').textContent = '■ Stop';
    sampler.playRaw({ onEnd: () => { hearing = false; $('fs-hear').textContent = '▶ Hear it'; } });
  }

  function drawWave() {
    const s = cur();
    if (!s) return;
    const cv = $('fs-wave');
    const w = cv.clientWidth || 320;
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(w * dpr); cv.height = Math.round(80 * dpr);
    const g = cv.getContext('2d');
    g.scale(dpr, dpr);
    g.clearRect(0, 0, w, 80);
    g.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
    const x = s.sound, step = Math.max(1, Math.floor(x.length / w));
    for (let i = 0; i < w; i++) {
      let lo = 0, hi = 0;
      for (let j = i * step; j < Math.min(x.length, (i + 1) * step); j++) { lo = Math.min(lo, x[j]); hi = Math.max(hi, x[j]); }
      g.fillRect(i, 40 - hi * 38, 1, Math.max(1, (hi - lo) * 38));
    }
  }

  function drawAll() { drawMachine(); drawHumLoop(); drawPads(); drawSound(); drawDiary(); }

  function mutate(recipe) {
    const s = cur();
    if (!s) return;
    // Made from the original with the whole recipe, as Undo and the diary rebuild it, so the
    // sound you keep is exactly the one you heard (not one levelled and faded between steps).
    const next = build({ ...s, recipe: [...s.recipe, ...recipe] });
    if (next.length < s.sampleRate * 0.02) { say('That mutation left almost nothing. Try another.', true); return; }
    remind(s);
    s.recipe = [...s.recipe, ...recipe];
    s.kept = false; s.renameOnly = false;
    setSound(next);
  }

  /** Undo steps hold the mutations and the notes, whichever of them changed. */
  const remind = (s) => s.undo.push({ recipe: s.recipe, blocks: s.blocks });

  function setTo({ recipe, blocks }) {
    const s = cur();
    const notesOnly = recipe === s.recipe;
    s.recipe = recipe; s.blocks = blocks;
    s.kept = false; s.renameOnly = false;
    if (notesOnly) editedNotes(s); else setSound(build(s));
  }

  const seed = () => (Math.random() * 2 ** 32) >>> 0;

  // ---------- Diary ----------

  async function keep() {
    const s = cur();
    if (!s) return;
    const name = $('fs-name').value.trim() || defaultSoundName();
    const tags = [...new Set([...parseTags($('fs-tags').value), ...autoTags({ pitched: s.pitch.pitched, seconds: s.sound.length / s.sampleRate, root: s.pitch.root })])];
    if (s.id && s.renameOnly) {
      try {
        if (await updateSound(s.id, { name, tags })) {
          Object.assign(s, { name, tags, kept: true, renameOnly: false });
          say(`Saved the new name and tags for ${name}.`);
          await refreshDiary();
          drawAll();
          return;
        }
      } catch { /* gone from the diary: keep it as a new one below */ }
    }
    const record = {
      id: uid(), name, createdAt: new Date().toISOString(), tags, root: s.pitch.root, pitched: s.pitch.pitched,
      recipe: s.recipe, seconds: Math.round((s.sound.length / s.sampleRate) * 100) / 100, sampleRate: s.sampleRate,
      mono: !!s.mono, // your humming voice plays one note at a time
      take: !!s.take, // a hummed phrase plays whole, as it was hummed
      ...(s.blocks ? { blocks: s.blocks, whole: s.whole } : {}), // its notes, as they are now and as first found
    };
    try {
      const original = encodeWav(s.original, s.sampleRate);
      // Unmutated, both are the same recording: stored once (a 30 s take is about 3 MB).
      await addSound(record, original, s.sound !== s.original ? encodeWav(s.sound, s.sampleRate) : original);
      Object.assign(s, { id: record.id, name, tags, kept: true, renameOnly: false });
      say(`Kept ${name} in your sound diary. It comes back in the machine next time.`);
      remember();
      await refreshDiary();
      drawAll();
    } catch {
      say('Couldn’t keep it on this device (a private window may not allow it). Save it as a file instead.', true);
    }
  }

  function saveFile() {
    const s = cur();
    if (!s) return;
    const name = $('fs-name').value.trim() || s.name || defaultSoundName();
    const meta = { format: SOUND_FORMAT, version: 1, name, tags: parseTags($('fs-tags').value), recipe: s.recipe, root: s.pitch.root, pitched: s.pitch.pitched, take: !!s.take };
    // The file plays anywhere as the sound you hear; opening it in Surilo brings it back.
    const bytes = s.recipe.length || changedNotes(s) ? encodeWav(s.sound, s.sampleRate, { ...meta, recipe: [] }) : encodeWav(s.original, s.sampleRate, meta);
    share(new File([bytes], `${slugOf(name)}.surilo-sound.wav`, { type: 'audio/wav' }));
  }

  function removeFromMachine() {
    const ti = trackOfSlot(soundSel);
    slots[soundSel] = null;
    clearTrack(m, ti);
    sampler.stop(); player.hush();
    remember();
    drawAll();
  }

  async function refreshDiary() {
    try { diary = await listSounds(); usable = true; } catch { diary = []; usable = false; }
    drawDiary();
  }

  function drawDiary() {
    const tags = [...new Set(diary.flatMap((d) => d.tags || []))].sort();
    $('fs-filter').innerHTML = tags.length > 1 ? [`<button type="button" class="fs-tag${filter ? '' : ' on'}" data-tag="">All</button>`,
      ...tags.map((t) => `<button type="button" class="fs-tag${filter === t ? ' on' : ''}" data-tag="${esc(t)}">#${esc(t)}</button>`)].join('') : '';
    const shown = filter ? diary.filter((d) => (d.tags || []).includes(filter)) : diary;
    $('fs-count').textContent = diary.length ? `${diary.length} sound${diary.length === 1 ? '' : 's'}` : '';
    $('fs-empty').hidden = !!diary.length;
    if (!usable) { $('fs-empty').hidden = false; $('fs-empty').textContent = 'This browser won’t keep sounds (a private window?). Use Save as file instead.'; }
    const inMachine = new Set(slots.filter(Boolean).map((s) => s.id));
    $('fs-list').innerHTML = groupByDay(shown).map(({ day, items }) => `
      <h3 class="fs-day">${esc(dayLabel(day))}</h3>
      <ul class="fs-items">${items.map((d) => `
        <li class="fs-item${inMachine.has(d.id) ? ' on' : ''}" data-id="${esc(d.id)}">
          <button type="button" class="fs-item-main" data-act="use">
            <b>${esc(d.name)}</b>
            <span>${esc(d.pitched ? `${noteName(d.root)} · ` : '')}${esc(String(d.seconds))} s${d.recipe?.length ? ` · ${esc(describeRecipe(d.recipe))}` : ''}</span>
            <span class="fs-item-tags">${(d.tags || []).map((t) => `#${esc(t)}`).join(' ')}</span>
          </button>
          <button type="button" data-act="more" aria-label="More for ${esc(d.name)}">⋯</button>
          ${openItem === d.id ? `<div class="fs-item-more"><button type="button" data-act="file">Save as file</button><button type="button" data-act="delete" class="danger">Delete</button></div>` : ''}
        </li>`).join('')}</ul>`).join('');
  }

  /** Read a diary sound into a slot record (without placing it). */
  async function fromDiary(id, recipe = null, { blocks = null, whole = null } = {}) {
    const rec = await getSound(id);
    if (!rec) return null;
    const w = decodeWav(rec.original);
    const slot = slotFrom(w.samples, w.sampleRate, { ...rec, recipe: recipe ?? rec.recipe, ...(recipe ? { blocks, whole } : {}) });
    if (recipe && JSON.stringify([recipe, slot.blocks]) !== JSON.stringify([rec.recipe || [], rec.blocks || null])) slot.kept = false;
    return slot;
  }

  async function useFromDiary(id) {
    try {
      const slot = await fromDiary(id);
      if (!slot) { say('That sound is gone.', true); await refreshDiary(); return; }
      place(slot);
      say(`${slot.name} is on row ${rowName(m.tracks[sel])}.`);
      hear();
      $('pm').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch { say('Couldn’t open that sound.', true); }
  }

  // ---------- Events ----------

  $('pm-play').addEventListener('click', togglePlay);
  $('pm-rec').addEventListener('click', () => {
    recording = !recording;
    if (recording && !player.playing) togglePlay();
    drawMachine(); drawPads();
  });
  const setTempo = (bpm) => { m.bpm = clampBpm(bpm); remember(); drawTempo(); drawRowHint(); drawHumLoop(); drawNotes(); };
  // − / + move by 1; hold to keep going, faster the longer you hold (as on the Hum tab).
  function holdToRepeat(btn, delta) {
    let timer = 0, held = 0;
    const end = () => { clearTimeout(timer); timer = 0; };
    const tick = () => {
      setTempo(m.bpm + delta);
      if (btn.disabled) { end(); return; }
      timer = setTimeout(tick, held++ < 8 ? 110 : 45);
    };
    btn.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      e.preventDefault();          // no text selection or long-press menu
      $('pm-bpm').blur();          // a number being typed counts first
      end(); held = 0;
      setTempo(m.bpm + delta);
      timer = setTimeout(tick, 400);
    });
    for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) btn.addEventListener(ev, end);
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
    // Keyboard (Enter / Space) arrives as a click with no pointer.
    btn.addEventListener('click', (e) => { if (e.detail === 0) setTempo(m.bpm + delta); });
  }
  holdToRepeat($('pm-slower'), -1);
  holdToRepeat($('pm-faster'), 1);
  $('pm-bpm-slider').addEventListener('input', (e) => setTempo(e.target.value));
  $('pm-bpm').addEventListener('change', (e) => {
    if (e.target.value !== '') setTempo(e.target.value);
    e.target.value = m.bpm;        // what it became, if you typed past the ends
  });
  $('pm-bpm').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
  $('pm-swing').addEventListener('change', (e) => { m.swing = e.target.checked; remember(); });
  root.querySelector('.pm-bars').addEventListener('click', (e) => {
    const b = e.target.closest('.pm-bar-len');
    if (!b) return;
    setBars(m, Number(b.dataset.bars), roundsNow());
    remember(); drawMachine();
  });
  $('pm').addEventListener('click', (e) => {
    const b = e.target.closest('.pm-sig');
    if (!b || b.dataset.sig === m.sig) return;
    const change = changeSig(b.dataset.sig);
    remember(); drawMachine();
    if (change) say(change);
  });
  $('pm-pages').addEventListener('click', (e) => { const b = e.target.closest('.pm-page'); if (b) { page = Number(b.dataset.page); drawMachine(); } });
  $('pm-copy-bar').addEventListener('click', () => {
    copyBar(m, page);
    remember(); drawMachine();
    say(`Bar ${page + 1} is now in every bar. Change any bar to make it different.`);
  });
  $('pm-vol').addEventListener('input', (e) => { m.tracks[sel].gain = clampGain(Number(e.target.value) / 100); remember(); });
  $('pm-vol').addEventListener('change', () => { const t = m.tracks[sel]; if (!player.playing && !slots[t.slot]?.take) player.tap(sel, isDrum(t) ? 0 : homeNote(t)); });
  $('pm-rows').addEventListener('click', (e) => { const b = e.target.closest('.pm-row'); if (b) select(Number(b.dataset.ti)); });
  $('pm-steps').addEventListener('click', (e) => { const b = e.target.closest('.pm-step'); if (b) tapStep(sel, Number(b.dataset.step)); });
  $('pm-grid').addEventListener('click', (e) => {
    const row = e.target.closest('.pm-grid-row');
    if (!row) return;
    const ti = Number(row.dataset.ti);
    const b = e.target.closest('.pm-cell');
    if (ti !== sel) select(ti);
    if (b) tapStep(ti, Number(b.dataset.step));
  });
  $('pm-mute').addEventListener('click', () => { m.tracks[sel].mute = !m.tracks[sel].mute; remember(); drawMachine(); });
  $('pm-clear-row').addEventListener('click', () => { clearTrack(m, sel); if (!player.playing) player.hush(); remember(); drawMachine(); });
  $('pm-clear-all').addEventListener('click', (e) => {
    const b = e.currentTarget;
    if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'Clear every row?'; setTimeout(() => { b.dataset.sure = ''; b.textContent = 'Clear all'; }, 3000); return; }
    b.dataset.sure = ''; b.textContent = 'Clear all';
    m.tracks.forEach((_, ti) => clearTrack(m, ti));
    if (!player.playing) player.hush();
    remember(); drawMachine();
  });
  $('pm-save-loop').addEventListener('click', saveLoop);
  $('hl-add').addEventListener('click', putTune);

  // Pads sound on pointerdown (no tap delay on phones); several can ring at once.
  const padDown = (e) => {
    const b = e.target.closest('.fs-pad');
    if (!b) return;
    e.preventDefault();
    stopOthers();
    const ti = Number(b.dataset.ti);
    padHit(ti, isDrum(m.tracks[ti]) ? 0 : Number(b.dataset.midi));
    flash(b);
  };
  $('pm-drum-pads').addEventListener('pointerdown', padDown);
  $('fs-pads').addEventListener('pointerdown', padDown);
  $('fs-key').addEventListener('change', (e) => { key = e.target.value === 'hum' ? null : KEYS[Number(e.target.value)]; drawPads(); drawSteps(); });

  $('fs-rec').addEventListener('click', () => (mic ? stopCatch() : startCatch()));
  $('fs-file').addEventListener('change', (e) => { openFile(e.target.files[0]); e.target.value = ''; });
  $('fs-hear').addEventListener('click', () => {
    if (hearing) { sampler.stop(); return; }           // a take can be long: tap again to stop
    stopOthers();
    hear();
  });
  $('fs-chords').addEventListener('change', (e) => { withChords = e.target.checked; });
  // Whether the tune is playing: not sampler.playing, which is also true while a tapped pad rings.
  let tuneOn = false;
  const tuneOff = () => { tuneOn = false; $('fs-tune').textContent = '▶ Play my tune with it'; };
  $('fs-tune').addEventListener('click', () => {
    if (tuneOn) { sampler.stop(); tuneOff(); return; }
    const t = getTune(), s = cur();
    if (!t?.notes?.length || !s) return;
    stopOthers();
    if (player.playing) togglePlay();
    sampler.load(s.sound, s.sampleRate, s.pitch.midi);
    tuneOn = true;
    $('fs-tune').textContent = '■ Stop';
    sampler.playTune(t.notes, { progression: withChords ? t.progression : null, onEnd: tuneOff });
  });
  $('fs-dice').addEventListener('click', () => mutate(randomRecipe(seed())));
  $('fs-muts').addEventListener('click', (e) => { const b = e.target.closest('.fs-mut'); if (b) mutate([pickStep(b.dataset.op, seed())]); });
  const undo = () => { const s = cur(); if (s?.undo.length) setTo(s.undo.pop()); };
  $('fs-undo').addEventListener('click', undo);
  $('fs-reset').addEventListener('click', () => { const s = cur(); if (s) { remind(s); setTo({ recipe: [], blocks: s.blocks && s.whole }); } });
  $('nb-split').addEventListener('click', split);
  $('nb-undo').addEventListener('click', undo);
  $('nb-back').addEventListener('click', () => { const s = cur(); if (s?.blocks) editNotes(s.whole); });
  $('nb-snap').addEventListener('change', () => drawNotes());
  $('nb-up').addEventListener('click', () => noteEdit({ type: 'transpose', semis: 1 }));
  $('nb-down').addEventListener('click', () => noteEdit({ type: 'transpose', semis: -1 }));
  $('nb-left').addEventListener('click', () => nudge(-1));
  $('nb-right').addEventListener('click', () => nudge(1));
  $('nb-delete').addEventListener('click', () => noteEdit({ type: 'delete' }));
  $('nb-zoom-in').addEventListener('click', () => roll.zoom(1.4));
  $('nb-zoom-out').addEventListener('click', () => roll.zoom(1 / 1.4));
  $('fs-save').addEventListener('click', keep);
  $('fs-file-save').addEventListener('click', saveFile);
  $('fs-remove').addEventListener('click', removeFromMachine);
  const edited = (field) => () => {
    const s = cur();
    if (!s) return;
    if (field === 'name') { s.name = $('fs-name').value.trim() || s.name; drawMachine(); }
    // Only the name or tags changed: keeping it again updates its diary entry, not a second copy.
    if (s.kept) { s.kept = false; if (s.id) s.renameOnly = true; $('fs-save').textContent = 'Keep it'; $('fs-save').disabled = false; }
  };
  $('fs-name').addEventListener('input', edited('name'));
  $('fs-tags').addEventListener('input', edited('tags'));
  $('fs-filter').addEventListener('click', (e) => { const b = e.target.closest('.fs-tag'); if (b) { filter = b.dataset.tag || null; drawDiary(); } });
  $('fs-list').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    const li = e.target.closest('.fs-item');
    if (!b || !li) return;
    const id = li.dataset.id;
    if (b.dataset.act === 'use') { openItem = null; useFromDiary(id); }
    if (b.dataset.act === 'more') { openItem = openItem === id ? null : id; drawDiary(); }
    if (b.dataset.act === 'file') {
      const rec = await getSound(id);
      if (!rec) return;
      const meta = { format: SOUND_FORMAT, version: 1, name: rec.name, tags: rec.tags, recipe: rec.recipe, root: rec.root, pitched: rec.pitched, take: !!rec.take };
      const changed = rec.recipe?.length || rec.blocks;
      const w = decodeWav(changed ? rec.sound : rec.original);
      share(new File([encodeWav(w.samples, w.sampleRate, changed ? { ...meta, recipe: [] } : meta)], `${slugOf(rec.name)}.surilo-sound.wav`, { type: 'audio/wav' }));
    }
    if (b.dataset.act === 'delete') {
      if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'Delete for good?'; return; }
      await deleteSound(id);
      // A sound in the machine stays there for now; it just isn't in the diary any more.
      for (const s of slots) if (s?.id === id) { s.id = null; s.kept = false; }
      openItem = null;
      remember();
      await refreshDiary();
      drawAll();
    }
  });

  // Desktop: space plays/stops, Q W E R hit the drums, 1–8 play the sound pads.
  document.addEventListener('keydown', (e) => {
    if (root.hidden || e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.target.closest('input, select, textarea, summary')) return;
    if (e.key === ' ') { e.preventDefault(); togglePlay(); return; }
    const d = 'qwer'.indexOf(e.key.toLowerCase());
    const b = d >= 0 ? $('pm-drum-pads').children[d] : /^[1-8]$/.test(e.key) ? $('fs-pads').children[Number(e.key) - 1] : null;
    if (!b || b.closest('[hidden]')) return;
    const ti = Number(b.dataset.ti);
    padHit(ti, isDrum(m.tracks[ti]) ? 0 : Number(b.dataset.midi));
    flash(b);
  });

  // Bring back the diary sounds that were in the machine last time.
  async function restoreSlots() {
    let changed = false;
    await Promise.all(saved.slots.map(async (x, i) => {
      if (!x) return;
      // Only into a row that's still empty: a sound caught or opened while the diary was
      // loading is newer than the one remembered there.
      try { const s = await fromDiary(x.id, x.recipe, x); if (s && !slots[i]) { slots[i] = s; changed = true; } } catch { /* gone or unreadable */ }
    }));
    // A sound that didn't come back (never kept, or deleted from the diary) leaves its row
    // empty: its hits go too, or they'd count in the loop and play whatever is caught next.
    let orphaned = false;
    slots.forEach((s, i) => {
      const ti = trackOfSlot(i);
      if (!s && m.tracks[ti].steps.some((v) => v != null)) { clearTrack(m, ti); orphaned = true; }
    });
    if (orphaned) remember();
    if (changed || orphaned) drawAll();
  }

  drawAll();
  refreshDiary().then(restoreSlots);
  soundsAvailable().then((ok) => { if (!ok) { usable = false; drawDiary(); } });

  return {
    /** The section was opened: the hum's key or tune may have changed since. */
    show() { drawHumLoop(); drawPads(); drawSound(); drawSteps(); },
    /** The section was left: stop catching and playing. */
    hide() { if (mic) stopCatch(); sampler.stop(); player.hush(); if (player.playing) { player.stop(); recording = false; drawMachine(); } },
    get busy() { return !!mic; },
  };
}
