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
