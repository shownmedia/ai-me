import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { explainingChars, deniedTools, toMrkdwn, splitBlocks, flatLinks } from '../src/format.js';

test('explainingChars skips code blocks, quotes and link urls', () => {
  assert.equal(explainingChars('done: sent <https://a.b/c|the message>'), 'done: sent the message'.length);
  assert.equal(explainingChars('here it is\n```\n' + 'x'.repeat(900) + '\n```\n> ' + 'y'.repeat(900)), 'here it is'.length);
  assert.ok(explainingChars('• ' + 'word '.repeat(200)) > 800);
  assert.equal(explainingChars('by pod\n| pod | launches |\n| --- | --- |\n| 1 | ' + 'z'.repeat(900) + ' |'), 'by pod'.length);
});

test('denied tools are named once for the log and never added to the reply', () => {
  assert.equal(deniedTools([{ tool_name: 'Bash' }, { tool_name: 'Write' }, { tool_name: 'Bash' }, {}]), 'Bash, Write');
  assert.equal(deniedTools(), '');
  const src = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.ok(!/text \+= .*(denials|permission)/i.test(src));
  assert.ok(!/blocked by permission/i.test(src));
});

test('a voice file is added to the end of the system prompt', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { loadSystemPrompt } = await import('../src/prompt.js');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'voice-')), 'v.md');
  fs.writeFileSync(f, 'talk like {{OWNER_NAME}}');
  const base = { root: path.resolve(import.meta.dirname, '..'), botName: 'B', ownerName: 'Sam', workdir: '/w' };
  assert.ok(loadSystemPrompt({ ...base, voiceFile: f }).trimEnd().endsWith('talk like Sam'));
  assert.ok(!loadSystemPrompt({ ...base, voiceFile: '/nope/v.md' }).includes('talk like'));
});

test('a markdown link whose url carries a Slack label still becomes a link', async () => {
  const { toMrkdwn } = await import('../src/format.js');
  assert.equal(toMrkdwn("pick [reevo's pod](https://a.io/deals/1|Reevo deal) today"), "pick <https://a.io/deals/1|reevo's pod> today");
  assert.equal(toMrkdwn('[x](https://a.io/y)'), '<https://a.io/y|x>');
});

test('a solid block is broken between sentences, words and links untouched', () => {
  const block = "sperid is already set up and watching, no change needed. the launch post is tracked, e.g. followers at 1.7%, since 10:35 am et. it's on both <https://x.com/a.b|sperid. labs> and the founder (see v2. or v3. there), so nothing changes. i read the setup post and its saved state.";
  const out = toMrkdwn(block);
  assert.ok(out.includes('\n\n'));
  assert.equal(out.replace(/\s+/g, ' '), block);
  assert.ok(out.includes('<https://x.com/a.b|sperid. labs>'));
  assert.ok(out.includes('(see v2. or v3. there)'));
  assert.ok(!/e\.g\.\n/.test(out));
  assert.ok(out.split('\n\n').every((p) => explainingChars(p) <= 180));
  assert.equal(toMrkdwn(out), out); // a second pass (a retry) changes nothing
});

test('short replies, bullets, quotes and code are left as written', () => {
  const long = 'one sentence here that goes on for a bit. '.repeat(8).trim();
  for (const t of ['yep. done', `• ${long}`, `> ${long}`, `1. ${long}`]) assert.equal(splitBlocks(t), t);
  assert.ok(toMrkdwn(`| a | b |\n|---|---|\n| x | ${long} |`).includes(long)); // a table row is never cut
  assert.equal(toMrkdwn('```\n' + long + '\n```'), '```\n' + long + '\n```');
});

test('a tag inside link words is flattened in any post; good links are untouched', () => {
  assert.equal(flatLinks('set up on <https://a.co/x|Dec 28 in <#C1|8-sleep>>.'), 'set up on <https://a.co/x|Dec 28 in 8-sleep>.');
  assert.equal(flatLinks('on <https://a.co/x|Dec 28 in <#C1>> <#C2> <@U1>'), 'on <https://a.co/x|Dec 28> <#C2> <@U1>');
  assert.equal(flatLinks('<https://a.co/x|the plan> <https://b.co>'), '<https://a.co/x|the plan> <https://b.co>');
});
