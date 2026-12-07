import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { heldElsewhere, take, release } from '../src/thread-lock.js';

const K = 'C0CMXB0V3A8:1796170686.410939'; // the Delphi thread two programs answered at once (2026-12-01)

test('off without a folder', () => {
  assert.equal(heldElsewhere('', K), false);
  take('', K);
  release('', K);
});

test('a live cron run holding the thread makes the bot wait; a dead one does not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'locks-'));
  assert.equal(heldElsewhere(dir, K), false);
  fs.writeFileSync(path.join(dir, 'C0CMXB0V3A8_1796170686.410939.cron'), String(process.ppid));
  assert.equal(heldElsewhere(dir, K), true);
  fs.writeFileSync(path.join(dir, 'C0CMXB0V3A8_1796170686.410939.cron'), '999999999');
  assert.equal(heldElsewhere(dir, K), false);
});

test("the bot's own lock never blocks it, and is gone after release", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'locks-'));
  take(dir, K);
  assert.equal(fs.readFileSync(path.join(dir, 'C0CMXB0V3A8_1796170686.410939.engine'), 'utf8'), String(process.pid));
  assert.equal(heldElsewhere(dir, K), false);
  release(dir, K);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a lock on a thread whose ts starts the same way is another thread', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'locks-'));
  fs.writeFileSync(path.join(dir, 'C0CMXB0V3A8_1796170686.410939.cron'), String(process.ppid));
  assert.equal(heldElsewhere(dir, 'C0CMXB0V3A8:1796170686.4109'), false);
});

test('an ask the other program took and already answered is not answered again', async () => {
  const { takenElsewhere, repliedAfter } = await import('../src/thread-lock.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'locks-'));
  const BOT = 'U0CLGRJNJH4';
  const CH = 'C0CH66MNX5G';
  // The Darkroom thread (2026-12-07): untagged ask 15:43:51 taken by the call-setter, which replied 15:44:09; tag edited in.
  const ask = '1796676231.246379';
  const thread = [{ user: 'U0BQHKXKC4E', ts: ask }, { user: BOT, bot_id: 'B0CL3DE0WKZ', ts: '1796676249.340219' }];
  assert.equal(takenElsewhere(dir, CH, [ask]), false); // tagged from the start: never the other program's
  fs.mkdirSync(path.join(dir, 'taken'));
  fs.writeFileSync(path.join(dir, 'taken', `${CH}_${ask}`), '');
  assert.equal(takenElsewhere(dir, CH, [ask]), true);
  assert.equal(takenElsewhere(dir, CH, [ask, '1796676260.000000']), false); // a second ask it never had
  assert.equal(takenElsewhere('', CH, [ask]), false);
  assert.equal(repliedAfter(thread, BOT, [ask]), true);
  assert.equal(repliedAfter(thread, BOT, ['1796676260.000000']), false); // nothing from the bot since
  assert.equal(repliedAfter([thread[0], { user: 'UF8TUKZHT', ts: '1796676249.340219' }], BOT, [ask]), false);
  assert.equal(repliedAfter(undefined, BOT, [ask]), false);
  assert.equal(repliedAfter(thread, '', [ask]), false);
  // The lock files and the taken folder live side by side: the folder never reads as a holder.
  assert.equal(heldElsewhere(dir, `${CH}:1796674900.886999`), false);
});
