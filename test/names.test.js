import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseNameFixes, fixNames, namesPrompt } from '../src/names.js';
import { loadSystemPrompt } from '../src/prompt.js';

const fixes = parseNameFixes('Kite:Kyte, Jon Smith:John Smith');

test('parseNameFixes reads Wrong:Right pairs and drops empty or no-op ones', () => {
  assert.deepEqual(fixes, [['Kite', 'Kyte'], ['Jon Smith', 'John Smith']]);
  assert.deepEqual(parseNameFixes('Kite:, :Kyte, Kyte:Kyte,,'), []);
  assert.deepEqual(parseNameFixes(undefined), []);
});

test('fixNames fixes the wrong spelling as a whole word, exact case only', () => {
  assert.equal(fixNames("recap for Kite: Kite's launch hit 2M. *Kite* next week, says Jon Smith", fixes), "recap for Kyte: Kyte's launch hit 2M. *Kyte* next week, says John Smith");
  assert.equal(fixNames('fly a kite, KITE, Kites and Kiteman stay', fixes), 'fly a kite, KITE, Kites and Kiteman stay');
  assert.equal(fixNames('Kyte is already right', fixes), 'Kyte is already right');
});

test('fixNames leaves links, mentions and inline code alone, and fixes drafts in code blocks', () => {
  assert.equal(fixNames('<https://x.com/Kite/status/1|Kite launch post> and https://lumen.app/Kite', fixes), '<https://x.com/Kite/status/1|Kyte launch post> and https://lumen.app/Kite');
  assert.equal(fixNames('[Kite doc](https://docs.google.com/Kite)', fixes), '[Kyte doc](https://docs.google.com/Kite)');
  assert.equal(fixNames('<#C123|Kite> <@U1|Kite> run `cd Kite`', fixes), '<#C123|Kite> <@U1|Kite> run `cd Kite`');
  assert.equal(fixNames('draft:\n```\nHi Kite team\n```', fixes), 'draft:\n```\nHi Kyte team\n```');
});

test('fixNames passes everything through with no fixes or no text', () => {
  assert.equal(fixNames('Kite', []), 'Kite');
  assert.equal(fixNames(undefined, fixes), undefined);
  assert.equal(fixNames('a.b', parseNameFixes('a.b:x')), 'x');
  assert.equal(fixNames('aXb', parseNameFixes('a.b:x')), 'aXb');
  assert.equal(fixNames('Kite', parseNameFixes('Kite:$&$1')), '$&$1');
});

test('namesPrompt tells a run the right spelling, and is empty with no fixes', () => {
  assert.equal(namesPrompt([]), '');
  assert.match(namesPrompt(fixes), /"Kyte" \(never "Kite"\), "John Smith" \(never "Jon Smith"\)/);
});

test('the system prompt carries the name spellings before the voice file', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'names-')), 'v.md');
  fs.writeFileSync(f, 'talk like Sam');
  const base = { root: path.resolve(import.meta.dirname, '..'), botName: 'B', ownerName: 'Sam', workdir: '/w', voiceFile: f };
  const withNames = loadSystemPrompt({ ...base, nameFixes: fixes });
  assert.ok(withNames.includes('"Kyte" (never "Kite")'));
  assert.ok(withNames.trimEnd().endsWith('talk like Sam'));
  assert.ok(!loadSystemPrompt(base).includes('Spelling:'));
});
