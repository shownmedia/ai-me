#!/usr/bin/env node
// DMs the owner from the bot, so scheduled routines post as the bot instead of as the owner.
// Usage: npm run dm -- [--once-today "<prefix>"] < message.txt
// --once-today sends nothing if a bot DM starting with <prefix> already went out today (New York time).
import fs from 'node:fs';
import { webApi } from '@slack/bolt';

const args = process.argv.slice(2);
const i = args.indexOf('--once-today');
const prefix = i >= 0 ? args[i + 1] : null;
if (i >= 0 && !prefix) {
  console.error('usage: npm run dm -- [--once-today "<prefix>"] < message.txt');
  process.exit(1);
}
const text = fs.readFileSync(0, 'utf8').trim();
if (!text) {
  console.error('no message on stdin');
  process.exit(1);
}
const { SLACK_BOT_TOKEN: token, OWNER_SLACK_ID: owner } = process.env;
if (!token || !owner) {
  console.error('SLACK_BOT_TOKEN and OWNER_SLACK_ID must be set (run with --env-file=.env)');
  process.exit(1);
}

const client = new webApi.WebClient(token);
const { channel } = await client.conversations.open({ users: owner });
if (prefix) {
  const nyDay = (d) => d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const today = nyDay(new Date());
  const { messages = [] } = await client.conversations.history({ channel: channel.id, limit: 100, oldest: String(Date.now() / 1000 - 36 * 3600) });
  const strip = (s) => s.replace(/^[*_~\s]+/, '');
  if (messages.some((m) => m.bot_id && nyDay(new Date(m.ts * 1000)) === today && strip(m.text || '').startsWith(prefix))) {
    console.log(`skipped: "${prefix}" already sent today`);
    process.exit(0);
  }
}
const res = await client.chat.postMessage({ channel: channel.id, text, unfurl_links: false, unfurl_media: false });
const { permalink } = await client.chat.getPermalink({ channel: channel.id, message_ts: res.ts });
console.log(`sent ${permalink}`);
