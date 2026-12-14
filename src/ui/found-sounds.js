// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Binamra Bhusal
// The Sounds section: catch an everyday sound, play it as an instrument in the key
// of your hum, mutate it into something strange, and keep it in a sound diary.
//
// Self-contained on purpose: it draws its own panels inside #view-sounds, keeps its
// own state, plays through its own sampler and stores into its own database. The
// rest of the app only tells it the key and the tune (getTune), and never depends
// on it, so hum-to-notes works exactly as before.

import {
  trimSound, soundPitch, padNotes, applyRecipe, randomRecipe, pickStep, MUTATIONS,
  describeRecipe, autoTags, parseTags, groupByDay, defaultSoundName, MAX_SECONDS,
} from '../core/found.js';
import { midiToName } from '../core/notes.js';
import { keyName, keyUsesFlats } from '../core/theory.js';
import { encodeWav, decodeWav } from '../core/wav.js';
import { startMic, decodeFile } from '../audio/mic.js';
import { createSampler } from '../audio/sampler.js';
import { listSounds, addSound, getSound, deleteSound, updateSound, soundsAvailable } from './sound-store.js';

export const SOUND_FORMAT = 'surilo-sound';
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `s${Date.now()}${Math.random().toString(36).slice(2)}`);
const KEYS = [...Array(12).keys()].flatMap((tonic) => [{ tonic, mode: 'major' }, { tonic, mode: 'minor' }]);
const sameKey = (a, b) => a && b && a.tonic === b.tonic && a.mode === b.mode;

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
 * @param {() => {key:object|null, notes:Array, progression:Array|null}} o.getTune  your hum, ready to play
 * @param {() => void} o.stopOthers            stop the app's own playback
 * @param {(msg:string, warn?:boolean) => void} o.say
 * @param {(file: File) => Promise} o.share    share sheet or download
 */
export function createFoundSounds({ root, getCtx, getTune, stopOthers, say, share }) {
  const sampler = createSampler(getCtx);
  const cur = { original: null, sound: null, sampleRate: 48000, recipe: [], undo: [], pitch: null, id: null, name: '', tags: [], kept: false };
  let key = null;        // chosen key, or null = your hum's key
  let mic = null, micTimer = 0, micStart = 0;
  let diary = [], filter = null, openItem = null, usable = true;
  let withChords = true;

  root.innerHTML = `
    <section class="panel found-intro" aria-labelledby="fs-h">
      <h2 id="fs-h">Found sounds</h2>
      <p class="hint">Catch any sound around you, like a spoon on a glass, a door or a sneeze. Surilo finds its note and turns it into an instrument in the key of your hum. Then mutate it into something strange.</p>
      <div class="fs-catch">
        <button type="button" class="rec big" id="fs-rec"><span class="dot"></span><span id="fs-rec-label">Catch a sound</span></button>
        <label class="btn" id="fs-open">Open a sound file<input type="file" id="fs-file" accept="audio/*,.wav,.m4a,.mp3,.ogg,.webm"></label>
      </div>
      <div class="fs-meter" id="fs-meter" hidden><span></span></div>
      <p class="hint fs-tip">Hold the phone close and make the sound once. Catching stops by itself after ${MAX_SECONDS} seconds.</p>
    </section>

    <section class="panel" id="fs-sound" aria-labelledby="fs-sound-h" hidden>
      <div class="panel-head">
        <h2 id="fs-sound-h">Your sound</h2>
        <button type="button" id="fs-hear">▶ Hear it</button>
      </div>
      <canvas class="fs-wave" id="fs-wave" height="80" aria-hidden="true"></canvas>
      <p class="fs-note" id="fs-note"></p>
      <div class="panel-head fs-key-row">
        <label class="fs-key">Key <select id="fs-key"></select></label>
        <span class="hint" id="fs-key-hint"></span>
      </div>
      <div class="fs-pads" id="fs-pads" role="group" aria-label="Play the sound"></div>
      <div class="fs-tune">
        <button type="button" class="primary" id="fs-tune">▶ Play my tune with it</button>
        <label class="fs-check"><input type="checkbox" id="fs-chords" checked> with my chords</label>
      </div>
      <p class="hint" id="fs-tune-hint"></p>
    </section>

    <section class="panel" id="fs-mutate" aria-labelledby="fs-mut-h" hidden>
      <div class="panel-head">
        <h2 id="fs-mut-h">Mutate it</h2>
        <button type="button" class="primary" id="fs-dice">🎲 Surprise me</button>
      </div>
      <div class="fs-muts" id="fs-muts"></div>
      <p class="fs-recipe" id="fs-recipe"></p>
      <div class="fs-acts">
        <button type="button" id="fs-undo">↶ Undo</button>
        <button type="button" id="fs-reset">Back to as caught</button>
      </div>
    </section>

    <section class="panel" id="fs-keep" aria-labelledby="fs-keep-h" hidden>
      <h2 id="fs-keep-h">Keep it in your diary</h2>
      <label class="fs-field">Name <input type="text" id="fs-name" maxlength="60"></label>
      <label class="fs-field">Tags <input type="text" id="fs-tags" placeholder="spoon, kitchen, morning" maxlength="120"></label>
      <div class="fs-acts">
        <button type="button" class="primary" id="fs-save">Keep it</button>
        <button type="button" id="fs-file-save">Save as file</button>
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

  // ---------- Catching ----------

  async function startCatch() {
    stopOthers(); sampler.stop();
    try {
      mic = await startMic((f) => showLevel(f.input), { ctx: getCtx() });
    } catch (e) {
      mic = null;
      say(e?.name === 'NotAllowedError' ? 'Surilo needs the microphone to catch a sound. Allow it in your browser settings.' : 'Couldn’t open the microphone.', true);
      return;
    }
    micStart = performance.now();
    $('fs-rec').classList.add('on');
    $('fs-rec-label').textContent = 'Stop';
    $('fs-meter').hidden = false;
    micTimer = setTimeout(stopCatch, (MAX_SECONDS + 0.6) * 1000);
  }

  function stopCatch() {
    if (!mic) return;
    clearTimeout(micTimer);
    const rec = mic.stop();
    mic = null;
    $('fs-rec').classList.remove('on');
    $('fs-rec-label').textContent = 'Catch a sound';
    $('fs-meter').hidden = true;
    useNew(rec.samples, rec.sampleRate, { name: defaultSoundName() });
  }

  function showLevel(level) {
    const bar = $('fs-meter').firstElementChild;
    bar.style.width = `${Math.min(100, Math.round(Math.sqrt(level || 0) * 220))}%`;
  }

  async function openFile(file) {
    if (!file) return;
    say('Reading the sound…');
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let meta = null;
      try { const w = decodeWav(bytes); meta = w.meta; if (meta?.format === SOUND_FORMAT) { loadSaved(w.samples, w.sampleRate, meta); return; } } catch { /* not our WAV */ }
      const { samples, sampleRate } = await decodeFile(file);
      useNew(samples, sampleRate, { name: file.name.replace(/\.[^.]+$/, '').slice(0, 60) });
    } catch {
      say('Couldn’t read that file. Try a .wav, .m4a or .mp3.', true);
    }
  }

  /** A newly caught or opened sound: trim it, find its note, show it. */
  function useNew(samples, sampleRate, { name }) {
    const cut = trimSound(samples, sampleRate);
    if (cut.length < sampleRate * 0.03) {
      say('That was too quiet to catch. Hold the phone closer and try again.', true);
      return;
    }
    Object.assign(cur, { original: cut, sampleRate, recipe: [], undo: [], id: null, name, kept: false });
    cur.tags = [];
    setSound(cut);
    say(cur.pitch.pitched ? `Caught it. It sounds like ${noteName(cur.pitch.root)}.` : 'Caught it. It has no clear note, so its brightness sets its pitch.');
  }

  /** A sound from the diary or a saved file: as caught, plus its recipe. */
  function loadSaved(original, sampleRate, meta) {
    Object.assign(cur, { original, sampleRate, recipe: meta.recipe || [], undo: [], id: meta.id || null, name: meta.name || defaultSoundName(), tags: meta.tags || [], kept: !!meta.id });
    setSound(cur.recipe.length ? applyRecipe(original, sampleRate, cur.recipe) : original);
    say(`Opened ${meta.name || 'the sound'}.`);
  }

  function setSound(samples) {
    sampler.stop();
    cur.sound = samples;
    cur.pitch = soundPitch(samples, cur.sampleRate);
    sampler.load(samples, cur.sampleRate, cur.pitch.midi);
    for (const id of ['fs-sound', 'fs-mutate', 'fs-keep']) $(id).hidden = false;
    $('fs-name').value = cur.name;
    $('fs-tags').value = cur.tags.join(', ');
    drawAll();
  }

  // ---------- Showing it ----------

  const activeKey = () => key || getTune()?.key || null;
  const noteName = (m) => String(midiToName(Math.round(m), { flats: activeKey() ? keyUsesFlats(activeKey()) : false })).replace('#', '♯').replace('b', '♭');

  function drawAll() {
    drawWave();
    const p = cur.pitch, secs = cur.sound.length / cur.sampleRate;
    $('fs-note').innerHTML = p.pitched
      ? `Sounds like <b>${esc(noteName(p.root))}</b>${Math.abs(p.cents) >= 10 ? ` <span class="hint">(${p.cents > 0 ? '+' : ''}${p.cents}¢)</span>` : ''} · ${secs.toFixed(1)} s`
      : `No clear note: its brightness sets its pitch · ${secs.toFixed(1)} s`;
    drawKey(); drawPads(); drawTune(); drawMutate();
    $('fs-save').textContent = cur.kept ? 'Kept ✓' : 'Keep it';
    $('fs-save').disabled = cur.kept;
  }

  function drawWave() {
    const cv = $('fs-wave');
    const w = cv.clientWidth || 320;
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(w * dpr); cv.height = Math.round(80 * dpr);
    const g = cv.getContext('2d');
    g.scale(dpr, dpr);
    g.clearRect(0, 0, w, 80);
    g.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#2f5be0';
    const x = cur.sound, step = Math.max(1, Math.floor(x.length / w));
    for (let i = 0; i < w; i++) {
      let lo = 0, hi = 0;
      for (let j = i * step; j < Math.min(x.length, (i + 1) * step); j++) { lo = Math.min(lo, x[j]); hi = Math.max(hi, x[j]); }
      g.fillRect(i, 40 - hi * 38, 1, Math.max(1, (hi - lo) * 38));
    }
  }

  function drawKey() {
    const hum = getTune()?.key || null;
    const sel = $('fs-key');
    sel.innerHTML = `<option value="hum">${hum ? `Your hum's key: ${esc(keyName(hum))}` : 'C major (no hum yet)'}</option>`
      + KEYS.map((k, i) => `<option value="${i}"${sameKey(k, key) ? ' selected' : ''}>${esc(keyName(k))}</option>`).join('');
    if (!key) sel.value = 'hum';
    $('fs-key-hint').textContent = 'Every pad is a note of this key.';
  }

  function drawPads() {
    const pads = padNotes(activeKey(), cur.pitch.root);
    $('fs-pads').innerHTML = pads.map((m, i) => `<button type="button" class="fs-pad" data-midi="${m}"><b>${esc(noteName(m))}</b><span>${i + 1}</span></button>`).join('');
  }

  function drawTune() {
    const t = getTune();
    const has = !!t?.notes?.length;
    $('fs-tune').disabled = !has;
    $('fs-chords').disabled = !has || !t.progression?.length;
    $('fs-tune-hint').textContent = has ? 'Your hummed tune and its chords, played with this sound.' : 'Hum a tune on the Hum tab first, then play it with this sound.';
  }

  function drawMutate() {
    $('fs-muts').innerHTML = Object.entries(MUTATIONS).map(([op, m]) => `<button type="button" class="fs-mut" data-op="${op}">${esc(m.label)}</button>`).join('');
    $('fs-recipe').textContent = describeRecipe(cur.recipe);
    $('fs-undo').disabled = !cur.undo.length;
    $('fs-reset').disabled = !cur.recipe.length;
  }

  // ---------- Mutating ----------

  function mutate(recipe) {
    const next = applyRecipe(cur.sound, cur.sampleRate, recipe);
    if (next.length < cur.sampleRate * 0.02) { say('That mutation left almost nothing. Try another.', true); return; }
    cur.undo.push(cur.recipe);
    cur.recipe = [...cur.recipe, ...recipe];
    cur.kept = false;
    setSound(next);
    sampler.playRaw();
  }

  function setRecipe(recipe) {
    cur.recipe = recipe;
    cur.kept = false;
    setSound(recipe.length ? applyRecipe(cur.original, cur.sampleRate, recipe) : cur.original);
    sampler.playRaw();
  }

  const seed = () => (Math.random() * 2 ** 32) >>> 0;

  // ---------- Diary ----------

  function wavOf(samples, extra = null) { return encodeWav(samples, cur.sampleRate, extra); }

  async function keep() {
    const name = $('fs-name').value.trim() || defaultSoundName();
    const tags = [...new Set([...parseTags($('fs-tags').value), ...autoTags({ pitched: cur.pitch.pitched, seconds: cur.sound.length / cur.sampleRate, root: cur.pitch.root })])];
    const record = {
      id: uid(), name, createdAt: new Date().toISOString(), tags, root: cur.pitch.root, pitched: cur.pitch.pitched,
      recipe: cur.recipe, seconds: Math.round((cur.sound.length / cur.sampleRate) * 100) / 100, sampleRate: cur.sampleRate,
    };
    try {
      await addSound(record, wavOf(cur.original), wavOf(cur.sound));
      Object.assign(cur, { id: record.id, name, tags, kept: true });
      $('fs-tags').value = tags.join(', ');
      say(`Kept ${name} in your sound diary.`);
      drawAll();
      await refreshDiary();
    } catch {
      say('Couldn’t keep it on this device (a private window may not allow it). Save it as a file instead.', true);
    }
  }

  function saveFile() {
    const name = $('fs-name').value.trim() || cur.name || defaultSoundName();
    const meta = { format: SOUND_FORMAT, version: 1, name, tags: parseTags($('fs-tags').value), recipe: cur.recipe, root: cur.pitch.root };
    // The file plays anywhere as the sound you hear; opening it in Surilo brings back the sound as caught and its recipe.
    const bytes = encodeWav(cur.original, cur.sampleRate, meta);
    const heard = cur.recipe.length ? encodeWav(cur.sound, cur.sampleRate, { ...meta, recipe: [], name: `${name} (mutated)` }) : null;
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'sound';
    share(new File([heard || bytes], `${slug}.surilo-sound.wav`, { type: 'audio/wav' }));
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
    $('fs-list').innerHTML = groupByDay(shown).map(({ day, items }) => `
      <h3 class="fs-day">${esc(dayLabel(day))}</h3>
      <ul class="fs-items">${items.map((d) => `
        <li class="fs-item${d.id === cur.id ? ' on' : ''}" data-id="${esc(d.id)}">
          <button type="button" class="fs-item-main" data-act="use">
            <b>${esc(d.name)}</b>
            <span>${esc(d.pitched ? `${noteName(d.root)} · ` : '')}${esc(String(d.seconds))} s${d.recipe?.length ? ` · ${esc(describeRecipe(d.recipe))}` : ''}</span>
            <span class="fs-item-tags">${(d.tags || []).map((t) => `#${esc(t)}`).join(' ')}</span>
          </button>
          <button type="button" data-act="more" aria-label="More for ${esc(d.name)}">⋯</button>
          ${openItem === d.id ? `<div class="fs-item-more"><button type="button" data-act="file">Save as file</button><button type="button" data-act="delete" class="danger">Delete</button></div>` : ''}
        </li>`).join('')}</ul>`).join('');
  }

  async function useFromDiary(id) {
    try {
      const rec = await getSound(id);
      if (!rec) { say('That sound is gone.', true); await refreshDiary(); return; }
      const w = decodeWav(rec.original);
      loadSaved(w.samples, w.sampleRate, rec);
      cur.kept = true; drawAll(); drawDiary();
      $('fs-sound').scrollIntoView({ behavior: 'smooth', block: 'start' });
      sampler.playRaw();
    } catch { say('Couldn’t open that sound.', true); }
  }

  // ---------- Events ----------

  $('fs-rec').addEventListener('click', () => (mic ? stopCatch() : startCatch()));
  $('fs-file').addEventListener('change', (e) => { openFile(e.target.files[0]); e.target.value = ''; });
  $('fs-hear').addEventListener('click', () => { stopOthers(); sampler.playRaw(); });
  $('fs-key').addEventListener('change', (e) => { key = e.target.value === 'hum' ? null : KEYS[Number(e.target.value)]; drawPads(); });
  // Pads sound on pointerdown (no tap delay on phones); several can ring at once.
  $('fs-pads').addEventListener('pointerdown', (e) => {
    const b = e.target.closest('.fs-pad');
    if (!b) return;
    e.preventDefault();
    stopOthers();
    sampler.playNote(Number(b.dataset.midi));
    b.classList.add('hit'); setTimeout(() => b.classList.remove('hit'), 140);
  });
  $('fs-chords').addEventListener('change', (e) => { withChords = e.target.checked; });
  $('fs-tune').addEventListener('click', () => {
    if (sampler.playing) { sampler.stop(); return; }
    const t = getTune();
    if (!t?.notes?.length) return;
    stopOthers();
    $('fs-tune').textContent = '■ Stop';
    sampler.playTune(t.notes, { progression: withChords ? t.progression : null, onEnd: () => { $('fs-tune').textContent = '▶ Play my tune with it'; } });
  });
  $('fs-dice').addEventListener('click', () => mutate(randomRecipe(seed())));
  $('fs-muts').addEventListener('click', (e) => {
    const b = e.target.closest('.fs-mut');
    if (b) mutate([pickStep(b.dataset.op, seed())]);
  });
  $('fs-undo').addEventListener('click', () => { if (cur.undo.length) setRecipe(cur.undo.pop()); });
  $('fs-reset').addEventListener('click', () => { cur.undo.push(cur.recipe); setRecipe([]); });
  $('fs-save').addEventListener('click', keep);
  $('fs-file-save').addEventListener('click', saveFile);
  $('fs-name').addEventListener('input', () => { if (cur.kept) { cur.kept = false; $('fs-save').textContent = 'Keep it'; $('fs-save').disabled = false; } });
  $('fs-tags').addEventListener('input', () => { if (cur.kept) { cur.kept = false; $('fs-save').textContent = 'Keep it'; $('fs-save').disabled = false; } });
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
      const w = decodeWav(rec.sound);
      const slug = rec.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'sound';
      const o = decodeWav(rec.original);
      const meta = { format: SOUND_FORMAT, version: 1, name: rec.name, tags: rec.tags, recipe: rec.recipe, root: rec.root };
      share(new File([rec.recipe?.length ? encodeWav(w.samples, w.sampleRate, { ...meta, recipe: [] }) : encodeWav(o.samples, o.sampleRate, meta)], `${slug}.surilo-sound.wav`, { type: 'audio/wav' }));
    }
    if (b.dataset.act === 'delete') {
      if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'Delete for good?'; return; }
      await deleteSound(id);
      if (cur.id === id) { cur.id = null; cur.kept = false; }
      openItem = null;
      await refreshDiary();
      if (cur.sound) drawAll();
    }
  });
  // Desktop: keys 1–8 play the pads while this section is open.
  document.addEventListener('keydown', (e) => {
    if (root.hidden || !cur.sound || e.target.closest('input, select, textarea')) return;
    const n = Number(e.key);
    if (n >= 1 && n <= 8) { const b = $('fs-pads').children[n - 1]; if (b) { sampler.playNote(Number(b.dataset.midi)); b.classList.add('hit'); setTimeout(() => b.classList.remove('hit'), 140); } }
  });

  refreshDiary();
  soundsAvailable().then((ok) => { if (!ok) { usable = false; drawDiary(); } });

  return {
    /** The section was opened: the hum's key or tune may have changed since. */
    show() { if (cur.sound) { drawWave(); drawKey(); drawPads(); drawTune(); } },
    /** The section was left: stop catching and playing. */
    hide() { if (mic) stopCatch(); sampler.stop(); },
    get busy() { return !!mic; },
  };
}
