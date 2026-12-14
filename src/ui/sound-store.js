// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Binamra Bhusal
// The sound diary: found sounds kept on this device (IndexedDB), like My hums.
// Its own database ('surilo-sounds'), so it can never disturb your saved hums.
//
// `sounds` holds the small part (name, day, tags, note, recipe) so the diary opens
// quickly; `audio` holds the sound as caught and as mutated, as 16-bit WAVs.

const DB_NAME = 'surilo-sounds';
const DB_VERSION = 1;
let dbPromise = null;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') { reject(new Error('no-indexeddb')); return; }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('sounds')) db.createObjectStore('sounds', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('audio')) db.createObjectStore('audio', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('blocked'));
    });
    dbPromise.catch(() => { dbPromise = null; });
  }
  return dbPromise;
}

async function run(names, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(names, mode);
    const stores = Object.fromEntries(names.map((n) => [n, tx.objectStore(n)]));
    let result;
    Promise.resolve(fn(stores)).then((r) => { result = r; }, reject);
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('aborted'));
  });
}
const ask = (req) => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });

export async function soundsAvailable() {
  try { await open(); return true; } catch { return false; }
}

/** Every kept sound (without its audio), newest first. */
export async function listSounds() {
  const all = await run(['sounds'], 'readonly', (s) => ask(s.sounds.getAll()));
  return all.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** Keep a sound. `record`: {id, name, createdAt, tags, root, pitched, recipe, seconds, sampleRate}; `original`/`sound`: WAV bytes. */
export async function addSound(record, original, sound) {
  await run(['sounds', 'audio'], 'readwrite', (s) => {
    s.sounds.put(record);
    s.audio.put({ id: record.id, original, sound });
  });
  navigator.storage?.persist?.().catch(() => {});
}

export async function updateSound(id, patch) {
  return run(['sounds'], 'readwrite', async (s) => {
    const rec = await ask(s.sounds.get(id));
    if (!rec) return false;
    s.sounds.put({ ...rec, ...patch });
    return true;
  });
}

/** A kept sound with its audio ({original, sound} as bytes), or null. */
export async function getSound(id) {
  return run(['sounds', 'audio'], 'readonly', async (s) => {
    const [rec, audio] = await Promise.all([ask(s.sounds.get(id)), ask(s.audio.get(id))]);
    return rec && audio ? { ...rec, original: new Uint8Array(audio.original), sound: new Uint8Array(audio.sound) } : null;
  });
}

export async function deleteSound(id) {
  await run(['sounds', 'audio'], 'readwrite', (s) => { s.sounds.delete(id); s.audio.delete(id); });
}
