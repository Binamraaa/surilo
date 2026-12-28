// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Binamra Bhusal
// Note blocks: a hummed take split into notes that can be moved, retuned, trimmed or taken out.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  splitTake, renderBlocks, blockSound, retune, moveBlock, trimBlock, removeBlock, cleanBlocks, blockStart, blockEnd, blockMidi, MAX_SEMIS,
} from '../src/core/blocks.js';
import { trimSound, levelSound, TAKE_SECONDS } from '../src/core/found.js';
import { newMachine, saveMachine, restoreMachine } from '../src/core/machine.js';
import { analyseBuffer } from '../src/core/pitch.js';
import { synthHum } from '../src/core/demo.js';

// Hummed 35 cents flat all the way, as people do: E D C G, the G long.
const h = synthHum([[64, 1], [62, 1], [60, 1], [67, 2]], { bpm: 100, detuneCents: -35 });
const sr = h.sampleRate;
const take = levelSound(trimSound(h.samples, sr, { maxSeconds: TAKE_SECONDS }));
const blocks = splitTake(take, sr);
const s = (t) => Math.round(t * sr);
/** The note heard between two moments (midi, median). */
const heard = (x, from, to) => {
  const f = analyseBuffer(x, sr).filter((v) => v.midi != null && v.t > from + 0.08 && v.t < to - 0.05).map((v) => v.midi).sort((a, b) => a - b);
  return f[f.length >> 1];
};
const loud = (x, from, to) => { let e = 0; for (let i = s(from); i < s(to); i++) e += (x[i] || 0) ** 2; return Math.sqrt(e / (s(to) - s(from))); };

test('blocks: a take splits into its notes, and splitting changes nothing', () => {
  assert.deepEqual(blocks.map((b) => b.midi), [52, 50, 48, 55]);
  assert.equal(blocks[0].from, 0);
  assert.ok(Math.abs(blocks.at(-1).to - take.length / sr) < 1e-4);
  for (let i = 1; i < blocks.length; i++) assert.equal(blocks[i].from, blocks[i - 1].to, 'no gap and no overlap');
  assert.equal(renderBlocks(take, sr, blocks), take, 'the recording itself');
});

test('blocks: a retuned note lands on its new note, in the singer’s tuning, at the same time and loudness', () => {
  const b = blocks[3];
  for (const semis of [-7, -3, 1, 5]) {
    const y = renderBlocks(take, sr, retune(blocks, b.id, semis));
    assert.equal(y.length, take.length, 'as long as before');
    const want = b.midi + semis - 0.35;                 // 35 cents flat, like the rest
    assert.ok(Math.abs(heard(y, b.on, b.off) - want) < 0.12, `${semis}: ${heard(y, b.on, b.off)} for ${want}`);
    const ratio = loud(y, b.on + 0.05, b.off - 0.05) / loud(take, b.on + 0.05, b.off - 0.05);
    assert.ok(ratio > 0.8 && ratio < 1.25, `loudness ×${ratio.toFixed(2)}`);
    // The notes before it are the recording, sample for sample.
    for (let i = 0; i < s(b.from - 0.01); i += 7) assert.ok(y[i] === take[i]);
  }
  assert.equal(renderBlocks(take, sr, retune(retune(blocks, 2, 3), 2, -3)), take, 'there and back is as sung');
  assert.equal(retune(blocks, 2, 40)[1].semis, MAX_SEMIS);
});

test('blocks: a moved note sounds at its new time and leaves silence behind', () => {
  const b = blocks[1], dt = 3.2;
  const y = renderBlocks(take, sr, moveBlock(blocks, b.id, dt));
  assert.ok(Math.abs(heard(y, b.on + dt, b.off + dt) - (b.midi - 0.35)) < 0.12);
  assert.ok(loud(y, b.on + 0.02, b.off - 0.02) < 0.001, 'nothing left where it was');
  assert.ok(Math.abs(heard(y, blocks[2].on, blocks[2].off) - (blocks[2].midi - 0.35)) < 0.12, 'the next note stays');
  const m = moveBlock(blocks, 1, -99)[0];
  assert.ok(Math.abs(blockStart(m)) < 1e-4, 'not before the start');
  assert.ok(moveBlock(blocks, 4, 99)[3].at + blocks[3].to - blocks[3].from <= TAKE_SECONDS + 1e-4, 'not past the longest take');
});

test('blocks: a note taken out is silent, the others stay in time; the last one can’t go', () => {
  const b = blocks[2];
  const y = renderBlocks(take, sr, removeBlock(blocks, b.id));
  assert.ok(loud(y, b.on + 0.02, b.off - 0.02) < 0.001);
  for (let i = s(blocks[3].from + 0.01); i < take.length; i += 7) assert.ok(y[i] === take[i]);
  const one = [blocks[0]];
  assert.equal(removeBlock(one, 1), one);
});

test('blocks: a note gets shorter from either end, and never longer than it was hummed', () => {
  const short = trimBlock(blocks, 4, { dEnd: -0.5 }, blocks);
  assert.ok(Math.abs(blockEnd(short[3]) - (blockEnd(blocks[3]) - 0.5)) < 1e-4);
  assert.ok(loud(renderBlocks(take, sr, short), blocks[3].off - 0.4, blocks[3].off - 0.1) < 0.001);
  assert.deepEqual(trimBlock(short, 4, { dEnd: 5 }, blocks), blocks, 'all of it back');
  const late = trimBlock(blocks, 4, { dStart: 0.3 }, blocks);
  assert.ok(Math.abs(blockStart(late[3]) - blockStart(blocks[3]) - 0.3) < 1e-4);
  assert.ok(Math.abs(blockEnd(late[3]) - blockEnd(blocks[3])) < 1e-4, 'its end stays');
  assert.deepEqual(trimBlock(late, 4, { dStart: -5 }, blocks), blocks);
  assert.ok(blockEnd(trimBlock(blocks, 1, { dEnd: -9 }, blocks)[0]) - blockStart(blocks[0]) > 0.05);
});

test('blocks: cuts don’t click, and notes on top of each other don’t clip', () => {
  const jump = (x) => { let m = 0; for (let i = 1; i < x.length; i++) m = Math.max(m, Math.abs(x[i] - x[i - 1])); return m; };
  const was = jump(take);
  for (const edit of [retune(blocks, 2, 4), removeBlock(blocks, 2), moveBlock(blocks, 3, 0.21), trimBlock(blocks, 4, { dEnd: -0.6 }, blocks)]) {
    assert.ok(jump(renderBlocks(take, sr, edit)) < was * 2);   // two notes at once add up
  }
  const pile = blocks.reduce((all, b) => moveBlock(all, b.id, -blockStart(b)), blocks);
  assert.ok(renderBlocks(take, sr, pile).reduce((m, v) => Math.max(m, Math.abs(v)), 0) <= 0.9 + 1e-6);
});

test('blocks: one note can be heard alone; saved blocks are read back, odd ones refused', () => {
  const b = blocks[3], y = blockSound(take, sr, b, 2);
  assert.ok(Math.abs(y.length / sr - (b.to - b.from)) < 0.02);
  assert.equal(blockMidi({ ...b, semis: 2 }), 57);
  const seconds = take.length / sr, edited = moveBlock(retune(blocks, 2, 3), 1, 0.4);
  assert.deepEqual(cleanBlocks(JSON.parse(JSON.stringify(edited)), seconds), edited);
  for (const bad of [null, [], 'x', [{}], [{ ...b, to: seconds + 5 }], [{ ...b, semis: NaN }], [{ ...b, semis: 99 }], [null]]) assert.equal(cleanBlocks(bad, seconds), null);
  // The machine remembers them with the sound they belong to; sounds without blocks are saved as before.
  const back = restoreMachine(saveMachine(newMachine(), [{ id: 'a', recipe: [], blocks: edited, whole: blocks }, { id: 'b', recipe: [] }]));
  assert.deepEqual(back.slots[0], { id: 'a', recipe: [], blocks: edited, whole: blocks });
  assert.deepEqual(back.slots[1], { id: 'b', recipe: [] });
});
