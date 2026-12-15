import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backupMemory, auditTidy, tidyMemory, tidyPrompt, KEEP_BACKUPS, INDEX_BUDGET } from '../src/memory-tidy.js';

test('backup copies only .md files and keeps the last 14 nights', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tidy-'));
  const mem = path.join(tmp, 'memory'); const root = path.join(tmp, 'backups');
  fs.mkdirSync(mem); fs.mkdirSync(path.join(mem, '.obsidian'));
  fs.writeFileSync(path.join(mem, 'MEMORY.md'), 'index'); fs.writeFileSync(path.join(mem, 'feedback_x.md'), 'rule');
  fs.mkdirSync(root);
  for (let i = 1; i <= 20; i++) fs.mkdirSync(path.join(root, `2026-10-${String(i).padStart(2, '0')}`));
  const dest = backupMemory(mem, root, '2026-11-26');
  assert.deepEqual(fs.readdirSync(dest).sort(), ['MEMORY.md', 'feedback_x.md']);
  const left = fs.readdirSync(root).sort();
  assert.equal(left.length, KEEP_BACKUPS);
  assert.equal(left.at(-1), '2026-11-26');
});

test('prompt names the folder, the budget and the never-lose-a-rule guard', () => {
  const p = tidyPrompt('/m', 'Mitchell');
  assert.match(p, /\/m/);
  assert.match(p, new RegExp(String(INDEX_BUDGET)));
  assert.match(p, /lose a rule/);
});

test('audit keeps every deleted feedback memory for good and logs deleted and changed ones in full', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tidy-'));
  const mem = path.join(tmp, 'memory'); const backup = path.join(tmp, 'backups', '2026-12-02'); const retired = path.join(tmp, 'memory-retired');
  fs.mkdirSync(mem); fs.mkdirSync(backup, { recursive: true });
  const rule = `---\nname: fo\n---\nClient name is "Fo", never "Foe".\n${'Why: he corrected it. '.repeat(60)}`;
  for (const [f, text] of [['MEMORY.md', 'index'], ['feedback_fo.md', rule], ['feedback_soft.md', 'Never tag Karo.'], ['feedback_same.md', 'same'], ['project_gone.md', 'old project']]) {
    fs.writeFileSync(path.join(backup, f), text);
  }
  fs.writeFileSync(path.join(mem, 'MEMORY.md'), 'shorter');
  fs.writeFileSync(path.join(mem, 'feedback_soft.md'), 'Try not to tag Karo.');
  fs.writeFileSync(path.join(mem, 'feedback_same.md'), 'same');
  const lines = [];
  const audit = auditTidy(backup, mem, retired, (l) => lines.push(l));
  assert.deepEqual(audit, { deleted: ['feedback_fo.md'], changed: ['feedback_soft.md'] });
  assert.deepEqual(fs.readdirSync(retired), ['2026-12-02_feedback_fo.md']);
  assert.equal(fs.readFileSync(path.join(retired, '2026-12-02_feedback_fo.md'), 'utf8'), rule);
  assert.equal(lines.length, 2);
  assert.ok(lines[0].includes(rule), 'the deleted rule is logged whole, past 600 characters');
  assert.ok(lines[1].includes('Never tag Karo.') && lines[1].includes('Try not to tag Karo.'));
  // A second deletion of the same name on the same night never overwrites the first copy.
  fs.writeFileSync(path.join(backup, 'feedback_fo.md'), 'a different rule');
  auditTidy(backup, mem, retired);
  assert.equal(fs.readdirSync(retired).length, 2);
  assert.equal(fs.readFileSync(path.join(retired, '2026-12-02_feedback_fo.md'), 'utf8'), rule);
});

test('a tidy run that deletes a correction leaves it in data/memory-retired', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tidy-'));
  const workdir = path.join(tmp, 'work'); const home = path.join(tmp, 'home'); const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(workdir);
  // os.homedir() reads HOME on Mac/Linux and USERPROFILE on Windows: point both at tmp so the test never writes in the real ~/.claude.
  const prev = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home; process.env.USERPROFILE = home;
  try {
    const { memoryIndexPath } = await import('../src/lessons.js');
    const dir = path.dirname(memoryIndexPath(workdir));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'MEMORY.md'), '- [Fo](feedback_fo.md)\n- [Keep](feedback_keep.md)\n');
    fs.writeFileSync(path.join(dir, 'feedback_fo.md'), 'Client name is "Fo".');
    fs.writeFileSync(path.join(dir, 'feedback_keep.md'), 'keep');
    // A node script, not a #!/bin/sh one: Windows can't run a shell script as a program.
    const script = path.join(tmp, 'claude.cjs');
    fs.writeFileSync(script, `require('fs').rmSync(${JSON.stringify(path.join(dir, 'feedback_fo.md'))});\nconsole.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'retired fo' }));\n`);
    const bin = [process.execPath, script];
    const lines = [];
    const res = await tidyMemory({ config: { workdir, dataDir, ownerName: 'Mitchell', claudeBin: bin }, log: (l) => lines.push(l) });
    assert.deepEqual(res.audit, { deleted: ['feedback_fo.md'], changed: [] });
    const kept = fs.readdirSync(path.join(dataDir, 'memory-retired'));
    assert.equal(kept.length, 1);
    assert.equal(fs.readFileSync(path.join(dataDir, 'memory-retired', kept[0]), 'utf8'), 'Client name is "Fo".');
    assert.ok(lines.some((l) => l.includes('1 deleted, 0 changed')));
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
