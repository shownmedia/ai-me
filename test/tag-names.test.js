import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDirectory, tagNames, createTagger } from '../src/tag-names.js';

const dir = buildDirectory([
  { id: 'U1', name: 'Lochan Patel' }, { id: 'U2', name: 'Tom Reed' }, { id: 'U3', name: 'Tom Ford' },
  { id: 'U4', name: 'Will Smith' }, { id: 'U5', name: 'Nejla Kovac' }, { id: 'U6', name: 'Benjamin Cho' },
], ['Nejla']);

test('plain first and full names become tags', () => {
  assert.equal(tagNames('Lochan can you send the cut?', dir), '<@U1> can you send the cut?');
  assert.equal(tagNames('ask Tom Reed and Benjamin', dir), 'ask <@U2> and <@U6>');
  assert.equal(tagNames("Lochan's script is late", dir), "<@U1>'s script is late");
});

test('shared first names and word names need the full name', () => {
  assert.equal(tagNames('Tom is out', dir), 'Tom is out');
  assert.equal(tagNames('Will do, and Will Smith owns it', dir), 'Will do, and <@U4> owns it');
  assert.equal(tagNames('ok. Will is out, so ask Will', dir), 'ok. Will is out, so ask <@U4>');
  assert.equal(tagNames('the cut will ship', dir), 'the cut will ship');
});

test('skip list, lowercase words, code, links and existing tags are left alone', () => {
  assert.equal(tagNames('cc Nejla Kovac', dir), 'cc Nejla Kovac');
  assert.equal(tagNames('benjamin franklin', dir), 'benjamin franklin');
  assert.equal(tagNames('`Lochan` <https://x.com/Lochan|Lochan> <@U9> lochan@shown.com', dir), '`Lochan` <https://x.com/Lochan|Lochan> <@U9> lochan@shown.com');
});

test('someone else with the same first name is not tagged, a weekday after is fine', () => {
  assert.equal(tagNames('like Benjamin Franklin said', dir), 'like Benjamin Franklin said');
  assert.equal(tagNames('Benjamin Monday works', dir), '<@U6> Monday works');
});

test('a name right after its own tag collapses into one tag', () => {
  assert.equal(tagNames('<@U1> Lochan, any update?', dir), '<@U1>, any update?');
});

test('full names only when asked (shared channels)', () => {
  assert.equal(tagNames('Lochan and Lochan Patel', dir, { firstNames: false }), 'Lochan and <@U1>');
});

test('tagger reads the workspace once, skips guests and other orgs, fails open', async () => {
  let lists = 0;
  const client = {
    auth: { test: async () => ({ team_id: 'T1' }) },
    users: { list: async () => (lists++, { members: [
      { id: 'U1', team_id: 'T1', real_name: 'Lochan Patel' },
      { id: 'U7', team_id: 'T2', real_name: 'Ravi Client' },
      { id: 'U8', team_id: 'T1', real_name: 'Gus Guest', is_restricted: true },
    ] }) },
    conversations: { info: async ({ channel }) => ({ channel: { is_ext_shared: channel === 'CEXT' } }) },
  };
  const tag = createTagger(client);
  assert.equal(await tag('Lochan, Ravi, Gus', 'C1'), '<@U1>, Ravi, Gus');
  assert.equal(await tag('Lochan here', 'CEXT'), 'Lochan here');
  assert.equal(lists, 1);
  const broken = createTagger({ auth: { test: async () => { throw new Error('nope'); } } });
  assert.equal(await broken('Lochan', 'C1'), 'Lochan');
});
