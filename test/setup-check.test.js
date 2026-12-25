import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromeInstalled, missingConnectors, findMissing, checkDue, createSetupCheck, CHROME_EXTENSION_ID } from '../src/setup-check.js';

const OK = (n) => `${n}: https://x/mcp - ✔ Connected`;
const ALL = ['claude.ai Slack', 'claude.ai Google Drive', 'claude.ai Gmail', 'claude.ai Google Calendar', 'claude.ai Fathom – Your Meeting Intelligence Layer', 'claude.ai Melius'].map(OK).concat('shownroom: https://room-mcp.shownmedia.com/mcp (HTTP) - ✔ Connected').join('\n');

test('chrome: found in any profile, missing otherwise', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chr-'));
  const root = path.join(home, 'Library', 'Application Support', 'Google', 'Chrome');
  fs.mkdirSync(path.join(root, 'Profile 2'), { recursive: true });
  assert.equal(chromeInstalled({ home, platform: 'darwin' }), false);
  fs.mkdirSync(path.join(root, 'Profile 2', 'Extensions', CHROME_EXTENSION_ID), { recursive: true });
  assert.equal(chromeInstalled({ home, platform: 'darwin' }), true);
  assert.equal(chromeInstalled({ home: '/nope', platform: 'darwin' }), false);
});

test('connectors: absent or needing auth is missing; unreadable list is not', () => {
  assert.deepEqual(missingConnectors(ALL), []);
  const m = missingConnectors(ALL.replace('shownroom: https://room-mcp.shownmedia.com/mcp (HTTP) - ✔ Connected', 'shownroom: https://room-mcp.shownmedia.com/mcp (HTTP) - ! Needs authentication').replace(/.*Melius.*\n/, ''));
  assert.deepEqual(m.map((c) => c.key), ['melius', 'shownroom']);
  assert.deepEqual(missingConnectors(''), []);
});

test('checkDue: a changed set any time, the same set only Monday from 10am once', () => {
  const mon = (h) => new Date(`2026-12-28T${h}:00:00-05:00`);
  assert.equal(checkDue({ state: {}, missingKeys: ['chrome'], now: mon('08') }), '2026-12-28');
  assert.equal(checkDue({ state: { notified: ['chrome'] }, missingKeys: ['chrome'], now: mon('08') }), null);
  assert.equal(checkDue({ state: { notified: ['chrome'] }, missingKeys: ['chrome'], now: mon('10') }), '2026-12-28');
  assert.equal(checkDue({ state: { notified: ['chrome'], mondayDate: '2026-12-28' }, missingKeys: ['chrome'], now: mon('15') }), null);
  assert.equal(checkDue({ state: { notified: ['chrome'] }, missingKeys: ['chrome'], now: new Date('2026-12-29T15:00:00-05:00') }), null);
});

test('DMs once for a missing set, again on Monday, never when nothing is missing or on a holiday', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-'));
  const posts = [];
  const client = { conversations: { open: async () => ({ channel: { id: 'D1' } }) }, chat: { postMessage: async (m) => posts.push(m) } };
  const config = { dataDir, ownerId: 'U1', ownerName: 'Sam', claudeBin: 'claude' };
  let t = Date.parse('2026-12-23T15:00:00-05:00'); // Wednesday
  let chrome = false;
  let hol = false;
  const job = createSetupCheck({ config, client, now: () => t, list: () => ALL, chrome: () => chrome, plugin: () => true, holiday: () => hol });
  hol = true; await job.tick(); assert.equal(posts.length, 0); hol = false;
  await job.tick();
  assert.equal(posts.length, 1);
  assert.match(posts[0].text, /Claude in Chrome: install it from https:\/\/claude\.ai\/chrome/);
  t += 2 * 3600_000; await job.tick(); assert.equal(posts.length, 1); // same set, not Monday
  t = Date.parse('2026-12-28T10:30:00-05:00'); await job.tick(); assert.equal(posts.length, 2); // Monday
  t += 3600_000 * 2; await job.tick(); assert.equal(posts.length, 2);
  chrome = true; t += 3600_000 * 2; await job.tick(); assert.equal(posts.length, 2); // fixed: silent
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'setup-check.json'), 'utf8')).notified, []);
});
