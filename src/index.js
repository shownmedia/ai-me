// Slack -> local Claude Code -> Slack.
//
// The one promise this bot makes: every request from the owner gets exactly one
// final reply in its thread. That holds across crashes, restarts, timeouts and
// the computer sleeping, because:
//   - work is persisted before it runs (pending -> inflight -> finalPending)
//   - interrupted work is re-queued on startup and resumed in the same Claude session
//   - final replies that fail to post are retried until they land
//   - messages sent while the bot was offline are found by a periodic catch-up scan
import crypto from 'node:crypto';
import { createTagger } from './tag-names.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bolt from '@slack/bolt';
import { config } from './config.js';
import { createStore } from './store.js';
import * as threadLock from './thread-lock.js';
import { runClaude, estimateTask, requestedMinutes, activeRuns, SELF_PROTECT, RUN_ENV, READER_TOOLS, READER_DENY, readerSettings, readerMcp } from './claude.js';
import { reviewLessons, lessonsDue } from './lessons.js';
import { tidyMemory } from './memory-tidy.js';
import { outboxDir, prepareOutbox, collectOutbox, clearOutbox } from './outbox.js';
import { toMrkdwn, chunk, editedReply, newMessage, lowercase, explainingChars, deniedTools, flatLinks, parseComms, commsReply, threadsWithNewReplies, guestFor, guestThread } from './format.js';
import { loadSystemPrompt, guestPrompt, readerPrompt, ownerInGuestPrompt, buildPrompt, gatherContext } from './prompt.js';
import { createSetupCheck } from './setup-check.js';
import { loadAddons } from './extensions.js';
import { updateDue, selfUpdate } from './update.js';
import { fixNames, namesPrompt } from './names.js';
import { CLEANUP_COMMAND, DONE_REPLY, ASKS_BACK, cleanupDue, runCleanup, threadBusy } from './cleanup.js';

const { App, LogLevel, SocketModeReceiver } = bolt;
const store = createStore(path.join(config.dataDir, 'state.json'));
const { state } = store;
const systemPrompt = loadSystemPrompt(config);
const addons = await loadAddons(config); // launch recaps + game tape, when src/addons.js is present

const receiver = new SocketModeReceiver({ appToken: config.appToken, logLevel: LogLevel.WARN });
// Bolt gives no option for the reconnect retry, so it is set on the socket's own client (see connectRetry).
if (receiver.client.webClient) receiver.client.webClient.retryConfig = config.connectRetry;
else console.log('[boot] could not cap the Slack reconnect retry: @slack/socket-mode changed');
const app = new App({ token: config.botToken, receiver, logLevel: LogLevel.WARN });
const client = app.client;
// Every message the bot writes goes through voice(), so a style setting (LOWERCASE) and the known
// name spellings (NAME_FIXES) apply everywhere.
// flatLinks: a tag inside a link's words would break the link, in any message.
const voice = (raw) => {
  const text = typeof raw === 'string' ? flatLinks(fixNames(raw, config.nameFixes)) : raw;
  return config.lowercase ? lowercase(text) : text;
};
// TAG_NAMES=1: a teammate's plain name becomes a real tag in every message (src/tag-names.js).
const tagger = config.tagNames ? createTagger(client, { skip: config.tagNamesSkip, log: (...a) => console.log(new Date().toISOString(), ...a) }) : null;
for (const method of ['postMessage', 'update', 'postEphemeral']) {
  const original = client.chat[method].bind(client.chat);
  client.chat[method] = async (args) => {
    const text = fixNames(args.text, config.nameFixes); // before tagging, so a misspelled name is tagged as the right person
    return original({ ...args, text: voice(tagger && text ? await tagger(text, args.channel) : text) });
  };
}
let botUserId = '';
let teamId = '';
const lastDecline = new Map(); // user:channel -> time, so a spammer can't make the bot spam back
const running = new Map(); // thread key -> { stop } for every job in progress
let lessonsBusy = false; // the daily lessons DM is being written (it reads Slack before its Claude run starts)
let booted = false; // the startup catch-up is done; later catch-up finds count as missed live events
let missedLive = 0; // owner messages the live connection missed; cleared only by the restart it triggers

const keyOf = (channel, threadTs) => `${channel}:${threadTs}`;
// PRIVATE_REPLIES=1: outside a 1:1 DM, answers are ephemeral ("only visible to you") for whoever asked, and files
// go to the asker's DM with the bot, so nobody else in a channel or group DM sees what the bot says.
const ghost = (t) => config.privateReplies && !String(t.channel).startsWith('D');
const askerOf = (t) => ((t.guest || config.teamMode) && t.lastAsker ? t.lastAsker : config.ownerId);
const humanMinutes = (n) => {
  if (n < 60) return `${n} min`;
  const h = Math.round(n / 30) / 2;
  return `${h} hour${h === 1 ? '' : 's'}`;
};
const log = (...a) => console.log(new Date().toISOString(), ...a);

async function safe(fn, label) {
  try {
    return await fn();
  } catch (err) {
    const code = err.data?.error || err.message;
    if (!['already_reacted', 'no_reaction', 'message_not_found'].includes(code)) log(`[slack] ${label} failed: ${code}`);
    return null;
  }
}

function getThread(channel, threadTs) {
  const k = keyOf(channel, threadTs);
  state.threads[k] ??= {
    channel,
    threadTs,
    sessionId: crypto.randomUUID(),
    started: false,
    model: config.defaultModel,
    pending: [],
    inflight: null,
    finalPending: null,
    lastActivity: Date.now(),
  };
  return state.threads[k];
}

async function downloadFiles(files, ts) {
  if (!files?.length) return [];
  const dir = path.join(config.dataDir, 'files', ts.replace('.', '-'));
  fs.mkdirSync(dir, { recursive: true });
  const out = [];
  for (const f of files) {
    if (!f.url_private_download) continue;
    try {
      const res = await fetch(f.url_private_download, { headers: { Authorization: `Bearer ${config.botToken}` } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const file = path.join(dir, (f.name || f.id).replace(/[^\w.-]+/g, '_'));
      fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
      out.push(file);
    } catch (err) {
      log(`[files] could not download ${f.name}: ${err.message}`);
    }
  }
  return out;
}

// A final reply that is only one of these means "say nothing" (ShownRunner's persona uses both).
const SILENT_REPLY = /^\s*(NO_REPLY|\[SILENT\])\s*$/;

// ---- intake -----------------------------------------------------------------

// What counts as talking to the bot: anything in a DM, or a message that tags it. In channels
// the owner also talks to people in the same threads, so untagged replies are never tasks.
// That holds in threads the bot already works in too: answering every untagged reply there was too
// spammy (Mitchell 2026-11-23, reverting the 2026-11-21 follow-up rule). Tag it to follow up.
function addressedToBot({ channel, text = '' }) {
  if (channel.startsWith('D')) return true;
  return Boolean(botUserId && text.includes(`<@${botUserId}>`));
}

// Limited runs start in an empty folder outside the home folder, so no CLAUDE.md or memory index above it is loaded.
function readerDir() {
  const dir = path.join(os.tmpdir(), 'ai-slack-reader');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Guest threads: the owner can let named teammates task the bot in one specific thread, scoped to one
// project folder. Listed in guests.json at the repo root (re-read on every message, so no restart):
// [{ "channel": "C…", "thread_ts": "123.456", "users": ["U…"], "workdir": "~/project", "project": "what they may work on" }]
function loadGuests() {
  try {
    return JSON.parse(fs.readFileSync(config.guestsFile, 'utf8'));
  } catch {
    return [];
  }
}

async function incoming({ channel, ts, threadTs, user, text = '', files, caughtUp = false, defer = false }) {
  if (store.seen(ts)) return;
  store.markSeen(ts);
  // An owner message only a periodic catch-up found, minutes late, sent while sweeps were working (so the
  // Mac was awake and online): the live connection missed it. Asks sent while asleep or offline don't count.
  const sentMs = Number(ts) * 1000;
  if (caughtUp && booted && user === config.ownerId && sentMs > (state.lastCatchUpAt || Infinity) && sentMs - state.lastCatchUpAt < 2 * config.catchUpMin * 60_000) missedLive += 1;
  // Add-on threads (recaps, game tape review) have their own rules for who may ask.
  const guests = loadGuests();
  const guest = addons.scope(channel, user, threadTs) || (user !== config.ownerId ? guestFor(guests, channel, threadTs, user) : null);
  // Team mode: any teammate in the workspace may task it (Slack Connect users never get this far, see route()).
  if (user !== config.ownerId && !guest && !(config.teamMode && user)) {
    store.save();
    // Someone else asked for something: tell only them, quietly, and mark the message.
    const addressed = channel.startsWith('D') || (botUserId && text.includes(`<@${botUserId}>`));
    const throttleKey = `${user}:${channel}`;
    if (addressed && user && Date.now() - (lastDecline.get(throttleKey) || 0) > 10 * 60_000) {
      lastDecline.set(throttleKey, Date.now());
      log(`[intake] declined ${user} in ${channel}`);
      await safe(() => client.chat.postEphemeral({ channel, user, thread_ts: threadTs, text: `Sorry, only ${config.ownerName} can give me tasks. Ask ${config.ownerName} if you need this done.` }), 'ephemeral');
      await safe(() => client.reactions.add({ channel, timestamp: ts, name: config.denyEmoji }), 'react');
    }
    return;
  }
  const k = keyOf(channel, threadTs || ts);
  // Our own Claude run may post through the owner's Slack connector. Anything with the connector
  // footer that was written while a job was running in this thread is an echo, not a new ask
  // (judged by the message's own timestamp, so late arrivals after a restart are caught too).
  const ran = state.threads[k]?.lastRun;
  const sentAt = Number(ts) * 1000;
  const duringRun = running.has(k) || (ran && sentAt >= ran.start && sentAt <= (ran.end || Infinity) + 10_000);
  const isStop = /^\s*(stop|cancel)\b/i.test(text.replace(/\s*\*Sent using\*.*$/s, ''));
  if (duringRun && !isStop && /\*Sent using\* <@\w+/.test(text)) {
    log(`[intake] ignored a connector post in the running thread ${k}`);
    store.save();
    return;
  }
  const t = getThread(channel, threadTs || ts);
  t.lastActivity = Date.now();
  t.lastAsker = user;
  // A guest thread stays scoped to its project for everyone who asks in it, the owner included.
  const scope = guest || guestThread(guests, channel, threadTs || ts);
  if (scope && !scope.full) t.guest = { workdir: scope.workdir, project: scope.project, users: scope.anywhere ? [...new Set([...(t.guest?.users || []), user])] : scope.users, emails: { ...t.guest?.emails, ...scope.emails }, limited: Boolean(scope.limited || t.guest?.limited) };
  if (scope?.thread) Object.assign(t, scope.thread);
  if (scope?.opus && !t.modelPinned) t.model = config.opusModel;
  if (config.cleanUp && user === config.ownerId && !scope) (t.askTs ??= []).push(ts); // what Clean Up may delete later
  // Never sweep up older thread messages from before we were asked.
  if (Number(ts) > Number(t.lastReplySeen || 0)) t.lastReplySeen = ts;
  // Drop our own mention and the "Sent using @Claude" footer Slack adds to messages sent via its connector.
  const clean = text.replace(new RegExp(`<@${botUserId}>`, 'g'), '').replace(/\s*\*Sent using\* <@\w+(\|[^>]*)?>\s*$/, '').trim();

  if (/^(stop|cancel)[.!]*$/i.test(clean)) {
    t.pending = [];
    store.save();
    if (running.has(k)) running.get(k).stop();
    else await safe(() => client.chat.postMessage({ channel, thread_ts: t.threadTs, text: 'Nothing is running in this thread.' }), 'post');
    return;
  }
  // "clean up": fold this thread into one summary message now (src/cleanup.js), no Claude run.
  // A short "that's good" in a thread after a finished answer means the same thing.
  const doneReply = Boolean(threadTs && config.userToken && t.closable && !running.has(k) && !threadBusy(t) && DONE_REPLY.test(clean));
  if ((CLEANUP_COMMAND.test(clean) || doneReply) && !scope && !config.cleanUp) {
    // Clean Up is off (the default): nothing is ever deleted and nothing new is posted. A "that's good"
    // gets a ✅ and no run; "clean up" gets the deny emoji (CLEAN_UP=1 turns it on).
    if (threadTs) t.closable = false;
    else delete state.threads[k];
    store.save();
    await safe(() => client.reactions.add({ channel, timestamp: ts, name: doneReply ? config.finishedEmoji : config.denyEmoji }), 'react');
    return;
  }
  if ((CLEANUP_COMMAND.test(clean) || doneReply) && !scope) {
    if (!config.userToken) {
      store.save();
      await safe(() => client.chat.postMessage({ channel, thread_ts: t.threadTs, text: "I can't clean up threads yet: I need a Slack user token (SLACK_USER_TOKEN) to delete your messages." }), 'post');
      return;
    }
    if (threadTs) t.cleanupNow = true;
    else {
      // Said outside a thread: every finished conversation here gets cleaned, and the command itself just goes.
      delete state.threads[k];
      for (const x of Object.values(state.threads)) if (x.channel === channel && x.askTs?.length && x.lastOk) x.cleanupNow = true;
      await safe(() => client.chat.delete({ channel, ts, token: config.userToken }), 'delete');
    }
    store.save();
    cleanupTick();
    return;
  }
  // Only an explicit ask switches models ("use opus", "opus: …"), not any mention of the word.
  // Either one pins the thread's model, so automatic routing leaves it alone.
  if (/(^|\b(use|switch to|with|on|in)\s+)opus\b/i.test(clean)) Object.assign(t, { model: config.opusModel, modelPinned: true });
  else if (/(^|\b(use|switch to|with|on|in)\s+)sonnet\b/i.test(clean)) Object.assign(t, { model: config.defaultModel, modelPinned: true });

  const attachments = await downloadFiles(files, ts);
  t.closable = false;
  t.pending.push({ ts, text: clean, attachments, caughtUp, queuedAt: Date.now(), askedAt: Date.now(), from: user });
  store.save();
  log(`[intake] ${k}${caughtUp ? ' (caught up)' : ''}: ${clean.slice(0, 80)}`);
  // Reactions only ever go on the message that started the task, never on every follow-up.
  t.reactTs ??= ts;
  const firstAsk = ts === t.reactTs;
  if (firstAsk) await safe(() => client.reactions.add({ channel, timestamp: ts, name: config.workingEmoji }), 'react');

  // Queued behind other work: a quiet hourglass instead of a message.
  if (firstAsk && (running.has(k) || running.size >= config.maxParallel)) await safe(() => client.reactions.add({ channel, timestamp: ts, name: 'hourglass_flowing_sand' }), 'react');
  if (!defer) pump(); // the recap watch queues a whole batch first, then pumps once
}

const isJoin = (text = '') => /^\s*(<@\w+(\|[^>]*)?>\s*)?!join\b/i.test(text);
const isCommand = (text = '') => Boolean(parseComms(text, botUserId)) || isJoin(text);

// Slack sends a tagged message twice (app_mention + message): answer each command once.
const answered = new Set();
function firstTime(ts) {
  if (answered.has(ts)) return false;
  answered.add(ts);
  if (answered.size > 500) answered.delete(answered.values().next().value);
  return true;
}

// A static, no-Claude reply anyone can trigger: instant, no cost, no owner gate.
function handleComms(ev) {
  if (!config.comms.enabled) return false;
  const cmd = parseComms(ev.text, botUserId);
  if (!cmd) return false;
  if (!firstTime(ev.ts)) return true;
  const text = commsReply({ ...cmd, channel: ev.channel, channelType: ev.channel_type }, config.comms);
  safe(() => client.chat.postMessage({ channel: ev.channel, thread_ts: ev.thread_ts || ev.ts, text, unfurl_links: false }), 'comms');
  return true;
}

// Slack has no API to add a bot to a group DM that already exists (conversations.invite only
// works on channels), so the closest thing to "join my group chat" is opening a fresh
// conversation with the same people plus the bot. If that exact group (same members, bot
// included) already exists, Slack resumes it instead of making a duplicate.
async function joinGroup(ev) {
  const reply = (text) => safe(() => client.chat.postMessage({ channel: ev.channel, thread_ts: ev.thread_ts || ev.ts, text }), 'join-reply');
  const users = [...new Set((ev.text.match(/<@(\w+)>/g) || []).map((m) => m.slice(2, -1)))];
  if (!users.length) {
    await reply('Tag who you want in the chat with me, e.g. `!join @andy @alejandro`.');
    return;
  }
  const opened = await safe(() => client.conversations.open({ users: [config.ownerId, ...users].join(',') }), 'join-open');
  if (!opened?.channel?.id) {
    await reply("Couldn't open that chat, check the names and try again.");
    return;
  }
  await safe(() => client.chat.postMessage({ channel: opened.channel.id, text: 'hey, added myself here so i can help in this chat too.' }), 'join-hello');
  await reply(`Done, I'm in <#${opened.channel.id}>. Slack can't add me to a group chat that already exists, so this is a new conversation with the same people; earlier messages there won't be visible to me.`);
}

function handleJoinGroup(ev) {
  if (ev.user !== config.ownerId || !isJoin(ev.text)) return false;
  if (!firstTime(ev.ts)) return true;
  joinGroup(ev).catch((err) => log('[join] failed:', err.message));
  return true;
}

// WATCH_CMD: every channel message (not DMs) the bot does not answer itself, plus every Slack Connect guest message, is handed
// to this command as one JSON argument, fire and forget. A team bot (ShownRunner) uses it to react to chatter it isn't
// tagged in, like a client asking for a call. Tagged messages never go to it: the bot already answers those, and both
// answering made four replies to one ask (2026-11-30). No shell, never awaited, never a task.
function watch(ev) {
  if (!config.watchCmd.length || ev.channel?.startsWith('D')) return;
  try {
    const [cmd, ...args] = config.watchCmd;
    spawn(cmd, [...args, JSON.stringify({ channel: ev.channel, ts: ev.ts, thread_ts: ev.thread_ts, user: ev.user, user_team: ev.user_team, text: ev.text || '' })], { detached: true, stdio: 'ignore' }).on('error', (err) => log('[watch] failed:', err.message)).unref();
  } catch (err) {
    log('[watch] failed:', err.message);
  }
}

// CASUAL_STATUS wording, from the minutes left on the estimate, so the number counts down.
function casualStatus(left, offline = false) {
  const say = left <= 0 ? 'still going, give me a few more min' : left <= 2 ? 'give me one min' : left <= 3 ? 'give me a few min' : `give me about ${left} min`;
  return offline ? `sorry, i was offline. ${say}` : say;
}

function route(ev) {
  // Just added to a channel: sweep it now, so the tag that invited the bot (never delivered live) is answered.
  if (ev?.subtype === 'channel_join' && botUserId && ev.user === botUserId) {
    if (booted) setTimeout(sweep, 3_000);
    return;
  }
  if (!ev || ev.bot_id || (ev.subtype && ev.subtype !== 'file_share')) return;
  const outsider = Boolean(ev.user_team && teamId && ev.user_team !== teamId);
  if (outsider || !addressedToBot({ channel: ev.channel, text: ev.text })) watch(ev);
  if (outsider) return; // people from other orgs (Slack Connect) never reach the bot
  if (handleComms(ev)) return;
  if (handleJoinGroup(ev)) return;
  if (addons.intercept?.(ev)) { // an add-on answered it without a Claude run
    store.markSeen(ev.ts); // so catch-up never replays it as a task (or as a missed live event)
    return;
  }
  addons.observe(ev); // add-ons that act on channel chatter (src/assist.js); never tasks
  const busyHere = running.has(keyOf(ev.channel, ev.thread_ts)) && /^\s*(stop|cancel)\b/i.test(ev.text || '');
  if (!busyHere && !addressedToBot({ channel: ev.channel, threadTs: ev.thread_ts, user: ev.user, text: ev.text })) return;
  incoming({ channel: ev.channel, ts: ev.ts, threadTs: ev.thread_ts, user: ev.user, text: ev.text, files: ev.files }).catch((err) =>
    log('[intake] failed:', err.message),
  );
}

app.event('app_mention', async ({ event }) => route(event));
app.message(async ({ message }) => route(message));

// ---- worker -----------------------------------------------------------------

async function runJob(k, t) {
  const msgs = t.pending.splice(0);
  t.inflight = msgs;
  t.lastRun = { start: Date.now() - 5_000, end: null };
  store.save();

  // Another program shares this bot's Slack user and its threads (THREAD_LOCK_DIR). If it took these asks before a tag
  // was edited in and has replied since, add the finished reaction and post nothing instead of answering twice.
  const asksTs = msgs.map((m) => m.ts);
  if (threadLock.takenElsewhere(config.threadLockDir, t.channel, asksTs)) {
    const thread = await safe(() => client.conversations.replies({ channel: t.channel, ts: t.threadTs || asksTs[0], oldest: asksTs[0], inclusive: true, limit: 200 }), 'replies');
    if (threadLock.repliedAfter(thread?.messages, botUserId, asksTs)) {
      log(`[job] ${k} skipped: the other program already answered it in the thread`);
      if (t.reactTs) safe(() => client.reactions.remove({ channel: t.channel, timestamp: t.reactTs, name: 'hourglass_flowing_sand' }), 'unreact');
      t.finalPending = { text: '', ok: true, silent: true, inPlace: false, msgTs: [t.reactTs || asksTs[0]].filter((ts) => /^\d+\.\d+$/.test(ts || '')), base: '', footer: '', posted: 0, files: [], uploaded: 0 };
      t.inflight = null;
      t.lastRun.end = Date.now();
      store.save();
      await deliver(t);
      return;
    }
  }

  // Restarts are invisible to the owner: a resumed job just carries on under the same status line.
  const offline = msgs.some((m) => m.caughtUp && !m.resumed);
  const opening = config.casualStatus ? `${offline ? 'sorry, i was offline. ' : ''}give me one sec` : offline ? 'Sorry for the wait, I was offline. On it now.' : "Yes, I'm on it.";
  if (t.reactTs) safe(() => client.reactions.remove({ channel: t.channel, timestamp: t.reactTs, name: 'hourglass_flowing_sand' }), 'unreact');
  // EDIT_IN_PLACE: the thread's one message shows the status under what it already says.
  const inPlace = config.editInPlace && !t.guest && !ghost(t);
  if (inPlace && !t.statusTs && t.replyTs) Object.assign(t, { statusTs: t.replyTs, statusBase: t.replyText || '' });
  const withBase = (s) => (t.statusBase ? `${t.statusBase}\n\n${s}` : s);
  if (t.statusBase && t.statusTs) {
    // Show "on it" under the last answer now; if that message is gone, start a fresh one.
    const shown = await client.chat.update({ channel: t.channel, ts: t.statusTs, text: withBase(opening) }).catch(() => null);
    if (!shown) Object.assign(t, { statusTs: null, statusBase: null, replyTs: null, replyText: null });
  }
  const status = t.statusTs
    ? { ts: t.statusTs } // an interrupted run (or the thread's one message) already has a status line: reuse it
    : ghost(t)
      ? null // an ephemeral status can't be edited or deleted; the working reaction on the ask shows it's running
      : await safe(() => client.chat.postMessage({ channel: t.channel, thread_ts: t.threadTs, text: opening }), 'post');
  t.statusTs = status?.ts || null;
  store.save();
  // After the acknowledgement, so the owner sees "on it" as fast as possible.
  if (!t.started && !t.permalink) {
    const p = await safe(() => client.chat.getPermalink({ channel: t.channel, message_ts: t.threadTs }), 'permalink');
    if (p?.permalink) t.permalink = p.permalink;
  }

  // Plain-English status with a rough time estimate, never tool names or code.
  const startedAt = Date.now();
  let lastStep = '';
  let etaMin = null;
  let shown = '';
  const showStatus = () => {
    if (!status?.ts || etaMin == null) return;
    const left = Math.ceil(etaMin - (Date.now() - startedAt) / 60_000);
    const first = Date.now() - startedAt < 90_000;
    const text = config.casualStatus ? casualStatus(left, offline)
      : left <= 0 ? `${opening} Taking a bit longer than I thought, still going.` : `${opening} ${first ? 'Should take about' : 'About'} ${humanMinutes(left)}${first ? '.' : ' left.'}`;
    if (text === shown) return;
    shown = text;
    safe(() => client.chat.update({ channel: t.channel, ts: status.ts, text: withBase(text) }), 'update');
  };
  const estimate = estimateTask({ bin: config.claudeBin, task: msgs.map((m) => m.text).join('\n') });
  estimate.then((e) => {
    // Paired with this run's `[job] … finished` line to calibrate ESTIMATE_PROMPT's anchors.
    log(`[estimate] ${k} ${e.minutes ?? '-'} ${e.model ?? '-'}`);
    etaMin = e.minutes;
    showStatus();
  });
  // A thread's first run picks its model from the same guess: Opus for real work, Sonnet for quick asks.
  // Waits a few seconds at most (after the "on it" post, so the ack stays instant); later runs keep it.
  if (config.autoModel && !t.started && !t.modelPinned) {
    const e = await Promise.race([estimate, new Promise((r) => setTimeout(() => r(null), 8_000))]);
    if (e?.model) {
      t.model = e.model === 'opus' ? config.opusModel : config.defaultModel;
      store.save();
    }
    log(`[route] ${k} -> ${t.model}${e?.model ? '' : ' (no guess in time, default)'}`);
  }
  const statusTimer = setInterval(showStatus, 60_000);
  const onProgress = (step) => {
    lastStep = step;
  };

  // What was said in the thread (or just before the ask) that this session hasn't seen yet.
  // Files for the thread (renders, images, screenshots) go here and are uploaded after the reply.
  const outbox = outboxDir(config.dataDir, t.channel, t.threadTs);
  prepareOutbox(outbox, { resumed: msgs.some((m) => m.resumed) });

  // Limited guests (guests.json `limited`): only the tools in READER_TOOLS, each checked by the guard hook.
  // A batch of only the owner's own asks in such a thread runs unrestricted. Each mode keeps its own session (the first one
  // starts fresh with the whole thread as context), so an unrestricted transcript never reaches a limited run.
  const limited = Boolean(t.guest?.limited) && !(msgs.length && msgs.every((m) => m.from === config.ownerId));
  const mode = limited ? 'reader' : 'full';
  const current = t.readerSession ? 'reader' : 'full';
  if (t.guest?.limited && mode !== current) {
    t.sessions = { ...t.sessions, [current]: { sessionId: t.sessionId, started: t.started, contextTs: t.contextTs } };
    const saved = t.sessions[mode];
    t.sessionId = saved?.sessionId || crypto.randomUUID();
    t.started = Boolean(saved?.started);
    if (saved?.contextTs) t.contextTs = saved.contextTs;
    else delete t.contextTs;
    t.readerSession = limited;
    store.save();
  }
  const readContext = () => gatherContext(client, t, msgs, { botUserId, ownerId: config.ownerId, ownerName: config.ownerName, log });
  let context = await readContext();
  let prompt = buildPrompt(config, t, msgs, context.text);

  const timeoutMin = Math.max(config.timeoutMin, ...msgs.map((m) => requestedMinutes(m.text) || 0));
  const attempt = (resume, ask = prompt) => {
    const run = runClaude({
      bin: config.claudeBin,
      cwd: limited ? readerDir() : t.guest?.workdir ? t.guest.workdir.replace(/^~/, process.env.HOME || '') : config.workdir,
      prompt: ask,
      sessionId: t.sessionId,
      resume,
      model: t.model,
      permissionMode: limited ? 'dontAsk' : config.permissionMode,
      systemPrompt: [systemPrompt, limited ? readerPrompt(config, t.guest) : t.guest?.limited ? ownerInGuestPrompt(config, t.guest) : addons.systemPrompt(t) || (t.guest ? guestPrompt(config, t.guest) : '')].filter(Boolean).join('\n\n'),
      maxBudgetUsd: config.maxBudgetUsd,
      chrome: limited ? false : config.chrome,
      // `--setting-sources local`: the owner's global CLAUDE.md, plugins, hooks and allow rules stay out (the temp folder has no local ones).
      extraArgs: limited ? `--allowedTools ${READER_TOOLS.join(',')} --setting-sources local` : config.claudeExtraArgs,
      settings: limited ? readerSettings() : undefined,
      mcpConfig: limited ? readerMcp(undefined, outbox) : undefined,
      disallowedTools: limited ? [...SELF_PROTECT, ...READER_DENY] : SELF_PROTECT,
      timeoutMin,
      onProgress,
      onSessionStart: () => {
        if (!t.started) {
          t.started = true;
          store.save();
        }
      },
      env: { ...RUN_ENV, AI_SLACK_OUTBOX: outbox, ...(limited ? { AI_SLACK_READERS: ((t.guest.users || []).includes(t.lastAsker) ? [t.lastAsker] : t.guest.users || []).join(','), AI_SLACK_SHARE_TO: (t.guest.users || []).map((u) => t.guest.emails?.[u]).filter(Boolean).join(',') } : {}) },
    });
    running.get(k).stop = run.stop;
    return run.promise;
  };

  const firstResume = t.started;
  let res;
  try {
    res = await attempt(firstResume);
    if (!res.sessionStarted && !firstResume && /already in use/i.test(res.text)) {
      // The session was created before an interruption (older state files didn't record that): resume it.
      t.started = true;
      res = await attempt(true);
    }
    if (!res.sessionStarted && t.started && /no conversation found/i.test(res.text)) {
      // The saved session is gone (e.g. transcripts were cleaned up): start a fresh one that reads the whole thread.
      log(`[job] ${k} saved session is gone, starting fresh with the whole thread`);
      t.sessionId = crypto.randomUUID();
      t.started = false;
      delete t.contextTs;
      context = await readContext();
      prompt = buildPrompt(config, t, msgs, context.text);
      res = await attempt(false);
    }
    // Never hand Alejandro a raw error: retry failed runs (not stops or timeouts) a few times first.
    for (let i = 0; i < 3 && !res.ok && !res.stopped && !res.timedOut; i++) {
      log(`[job] ${k} failed, auto-retry ${i + 1}/3: ${String(res.text).slice(0, 120)}`);
      await new Promise((r) => setTimeout(r, 3000 * (i + 1)));
      if (res.sessionStarted) t.started = true;
      res = await attempt(t.started);
    }
    // Replies kept turning into paragraphs inside bullets (2026-11-15): one that runs long goes
    // back to the same session once. Anything that goes wrong keeps the first reply.
    const long = explainingChars(res.text);
    if (config.tightenOver && res.ok && !res.timedOut && !res.stopped && long > config.tightenOver) {
      const again = await attempt(true, `(Automatic check, not from ${config.ownerName}.) That reply has ${long} characters of explanation and the limit is about 600; drafted text in code blocks and quotes doesn't count. Send it again by the "Your final message" rules: line one is the answer or result with its link, then only what they need to act, one sentence per line. Drop how you did it, sources and caveats that change nothing, extra numbers and what you could do next. Never cut data they asked for (a list, a breakdown, a table, links): keep every item. Keep every link, mention, code block and quoted draft you still use. If the length is something they asked you to write or explain, send the same message again unchanged. Reply with the message only.`);
      if (again.ok && !again.timedOut && !again.stopped && again.text.trim() && explainingChars(again.text) < long) {
        log(`[tighten] ${k} ${long} -> ${explainingChars(again.text)} chars`);
        res = { ...res, text: again.text, costUsd: (res.costUsd || 0) + (again.costUsd || 0), denials: [...(res.denials || []), ...(again.denials || [])] };
      }
    }
  } finally {
    clearInterval(statusTimer);
  }
  if (res.sessionStarted) {
    t.started = true;
    t.contextTs = context.newest; // the session has now seen everything up to here
  }

  // Time since the owner asked (survives restarts), not just this attempt.
  const askedAt = Math.min(startedAt, ...msgs.map((m) => m.askedAt || startedAt));
  const secs = Math.round((Date.now() - askedAt) / 1000);
  // No cost in Slack: on a Claude subscription the reported cost is only an API-price estimate, not a charge.
  const footer = secs < 90 ? `${secs}s` : `${Math.round(secs / 60)}m`;
  let text = res.text;
  if (res.stopped) text = 'Stopped. Reply here if you want me to pick it back up.';
  else if (res.timedOut) text = `I ran out of time (${timeoutMin} min) before finishing. Last thing I was doing: ${lastStep || 'unknown'}. Reply \`continue\` and I'll keep going.\n\n${text}`;
  const { files, skipped } = collectOutbox(outbox);
  if (skipped.length) text += `\n\n_Couldn't attach: ${skipped.join('; ')}_`;
  // Never in the reply (Mitchell 2026-11-30: no permission status lines): denied tools go to the log only.
  if (res.denials?.length) log(`[job] ${k} denied tools: ${deniedTools(res.denials)}`);

  const ok = res.ok && !res.timedOut && !res.stopped;
  // A run that already posted with a Slack tool and ends on a silent token sends nothing more (it once posted "@Mitchell NO_REPLY").
  const silent = ok && SILENT_REPLY.test(text);
  if (silent) text = '';
  const next = newMessage(text, t.statusBase || '');
  t.finalPending = {
    text: next.text,
    ok,
    msgTs: [t.reactTs || msgs[0]?.ts].filter((ts) => /^\d+\.\d+$/.test(ts || '')),
    statusTs: status?.ts,
    inPlace: inPlace && Boolean(status?.ts) && !silent,
    silent,
    base: t.statusBase || '',
    footer,
    posted: 0,
    files,
    uploaded: 0,
    outbox,
  };
  t.inflight = null;
  t.statusTs = null;
  t.statusBase = null;
  if (t.lastRun) t.lastRun.end = Date.now();
  t.lastActivity = Date.now();
  store.save();
  log(`[job] ${k} finished ok=${t.finalPending.ok} ${footer}${res.costUsd ? ` (api-equivalent $${res.costUsd.toFixed(2)})` : ''}`);
  await deliver(t);
}

// One delivery per thread at a time: the 60s retry, boot and a finishing job can all reach the same
// thread, and two at once would post or upload the same part twice.
const delivering = new Set();
async function deliver(t) {
  const k = keyOf(t.channel, t.threadTs);
  if (!t.finalPending || delivering.has(k)) return !t.finalPending;
  delivering.add(k);
  try {
    return await deliverOnce(t);
  } finally {
    delivering.delete(k);
  }
}

async function deliverOnce(t) {
  const f = t.finalPending;
  if (!f) return true;
  if (f.inPlace) {
    try {
      if (!f.edited) {
        // Edits don't notify, so a run that needs a look says so at the top of its answer.
        const answer = `${f.ok ? '' : `⚠️ needs a look · ${f.footer || ''}\n`}${toMrkdwn(f.text) || '_(finished with no reply text)_'}`;
        const { edit, extra } = editedReply(f.base, answer);
        await client.chat.update({ channel: t.channel, ts: f.statusTs, text: edit });
        Object.assign(f, { edited: true, extra });
        Object.assign(t, { replyTs: f.statusTs, replyText: edit });
        store.save();
      }
      for (let i = f.posted; i < f.extra.length; i++) {
        const r = await client.chat.postMessage({ channel: t.channel, thread_ts: t.threadTs, text: f.extra[i], unfurl_links: false, unfurl_media: false });
        f.posted = i + 1;
        Object.assign(t, { replyTs: r.ts, replyText: f.extra[i] });
        store.save();
      }
    } catch (err) {
      const code = err.data?.error || err.message;
      log(`[deliver] ${keyOf(t.channel, t.threadTs)} will retry: ${code}`);
      // The message is gone or can't be edited any more: post the answer as a new message instead.
      if (!f.edited && /message_not_found|cant_update_message|edit_window_closed|msg_too_long/.test(code)) {
        Object.assign(f, { inPlace: false, statusTs: null });
        Object.assign(t, { replyTs: null, replyText: null });
        store.save();
      } else if (f.edited && /not_in_channel|channel_not_found|is_archived|channel_archived|not_allowed|invalid_auth/.test(code)) {
        f.posted = f.extra.length; // the rest can't be posted here, ever: don't block the thread on it
        store.save();
      } else return false;
    }
  }
  if (!f.inPlace && !f.silent) try {
    const parts = chunk(ghost(t) ? toMrkdwn(f.text) : `<@${askerOf(t)}> ${toMrkdwn(f.text)}`);
    for (let i = f.posted; i < parts.length; i++) {
      const r = ghost(t)
        ? await client.chat.postEphemeral({ channel: t.channel, user: askerOf(t), thread_ts: t.threadTs, text: parts[i] })
        : await client.chat.postMessage({ channel: t.channel, thread_ts: t.threadTs, text: parts[i], unfurl_links: false, unfurl_media: false });
      f.posted = i + 1;
      if (f.track && !ghost(t)) Object.assign(t, { replyTs: r.ts, replyText: parts[i] }); // later edits go to the new message
      store.save();
    }
    if (f.unstatusTs) {
      await safe(() => client.chat.update({ channel: t.channel, ts: f.unstatusTs, text: f.base || 'done ↓' }), 'unstatus');
      f.unstatusTs = null;
      store.save();
    }
  } catch (err) {
    log(`[deliver] ${keyOf(t.channel, t.threadTs)} will retry: ${err.data?.error || err.message}`);
    return false;
  }
  if (!(await uploadFiles(t, f))) return false;
  // The answer is posted, so the "on it" line goes: one message left per ask (the ✅ on the ask is the done
  // signal). If Slack won't delete it, it falls back to the old "Done ✅" edit.
  if (f.statusTs && !f.inPlace) {
    const gone = await safe(() => client.chat.delete({ channel: t.channel, ts: f.statusTs }), 'unstatus');
    if (!gone) await safe(() => client.chat.update({ channel: t.channel, ts: f.statusTs, text: f.ok ? `Done ✅ · ${f.footer}` : `Finished, needs a look ⚠️ · ${f.footer}` }), 'update');
  }
  for (const ts of f.msgTs) {
    await safe(() => client.reactions.remove({ channel: t.channel, timestamp: ts, name: config.workingEmoji }), 'unreact');
    await safe(() => client.reactions.add({ channel: t.channel, timestamp: ts, name: f.ok ? config.finishedEmoji : 'warning' }), 'react');
    if (f.ok && config.doneEmoji) await safe(() => client.reactions.add({ channel: t.channel, timestamp: ts, name: config.doneEmoji }), 'react');
  }
  if (f.outbox) clearOutbox(f.outbox);
  t.lastOk = f.ok; // Clean Up only folds threads whose last run went OK
  // A short "that's good" may close the thread only right after an OK answer that left nothing open
  // (a question in its last lines means "ok" answers it). Any new ask clears it.
  t.closable = f.ok && !ASKS_BACK.test(String(f.text || '').trim().slice(-300));
  t.finalPending = null;
  t.reactTs = null; // the next task in this thread gets its own reactions
  store.save();
  return true;
}

// Uploads the run's files into the thread after the text, one at a time, resuming where a retry left off.
// A file that keeps failing is reported once in the thread and skipped; it never blocks or repeats the reply.
async function uploadFiles(t, f) {
  const files = f.files || [];
  while ((f.uploaded || 0) < files.length) {
    const file = files[f.uploaded || 0];
    try {
      if (fs.existsSync(file.path)) {
        if (ghost(t)) {
          const dm = await client.conversations.open({ users: askerOf(t) });
          await client.files.uploadV2({ channel_id: dm.channel.id, file: file.path, filename: file.name });
        } else await client.files.uploadV2({ channel_id: t.channel, thread_ts: t.threadTs, file: file.path, filename: file.name });
      }
      f.uploaded = (f.uploaded || 0) + 1;
      f.uploadFails = 0;
      store.save();
    } catch (err) {
      const why = err.data?.error || err.message;
      f.uploadFails = (f.uploadFails || 0) + 1;
      store.save();
      log(`[upload] ${keyOf(t.channel, t.threadTs)} ${file.name} failed (${f.uploadFails}): ${why}`);
      // Permission errors won't fix themselves on a retry; network blips might.
      if (f.uploadFails < 5 && !/missing_scope|not_allowed|not_in_channel|channel_not_found|invalid_auth/.test(why)) return false;
      const note = { channel: t.channel, thread_ts: t.threadTs, text: `Couldn't upload ${file.name} here (${why}).` };
      await safe(() => (ghost(t) ? client.chat.postEphemeral({ ...note, user: askerOf(t) }) : client.chat.postMessage(note)), 'post');
      f.uploaded = (f.uploaded || 0) + 1;
      f.uploadFails = 0;
      store.save();
    }
  }
  return true;
}

// Runs up to MAX_PARALLEL jobs at once, one per thread, oldest request first. A thread another program is working
// (THREAD_LOCK_DIR) waits for it to finish and is looked at again every few seconds.
let lockRetry = null;
function pump() {
  const raced = new Set();
  while (running.size < config.maxParallel) {
    const ready = Object.entries(state.threads)
      .filter(([k, t]) => t.pending.length && !t.finalPending && !t.cleanup && !running.has(k) && !cleaningKeys.has(k));
    const free = ready.filter(([k]) => !threadLock.heldElsewhere(config.threadLockDir, k));
    if (free.length < ready.length && !lockRetry) lockRetry = setTimeout(() => { lockRetry = null; pump(); }, 5_000);
    const next = free.filter(([k]) => !raced.has(k)).sort((a, b) => a[1].pending[0].queuedAt - b[1].pending[0].queuedAt)[0];
    if (!next) return;
    const [k, t] = next;
    // Take the thread, then look again: another program that took it in the same moment backs off the same way.
    threadLock.take(config.threadLockDir, k);
    if (threadLock.heldElsewhere(config.threadLockDir, k)) {
      threadLock.release(config.threadLockDir, k);
      raced.add(k);
      if (!lockRetry) lockRetry = setTimeout(() => { lockRetry = null; pump(); }, 5_000);
      continue;
    }
    running.set(k, { stop: () => {} });
    runJob(k, t)
      .catch(async (err) => {
        // Last-resort net: whatever happened, the thread still gets an answer.
        log(`[job] ${k} crashed:`, err.stack || err.message);
        const inPlace = Boolean(config.editInPlace && !t.guest && t.statusTs);
        t.finalPending ??= { text: `Something broke on my side before I could finish: ${err.message}. Reply here to retry.`, ok: false, msgTs: [t.reactTs].filter(Boolean), posted: 0, inPlace, statusTs: inPlace ? t.statusTs : undefined, base: t.statusBase || '' };
        Object.assign(t, { statusTs: null, statusBase: null });
        t.inflight = null;
        // Close the run window, or later asks in this thread would be taken for echoes of it.
        if (t.lastRun && !t.lastRun.end) t.lastRun.end = Date.now();
        store.save();
        await deliver(t);
      })
      .finally(() => {
        running.delete(k);
        threadLock.release(config.threadLockDir, k);
        setImmediate(pump);
      });
  }
}

// ---- clean up ---------------------------------------------------------------

// Finished conversations fold into one summary message (src/cleanup.js), one thread at a time.
let cleaning = false;
// Nothing running, queued or waiting to post: safe to exit and let the service restart us.
const idle = () => running.size === 0 && activeRuns() === 0 && !lessonsBusy && !cleaning && Object.values(state.threads).every((t) => !threadBusy(t));
const cleaningKeys = new Set();
async function cleanupTick() {
  if (cleaning || !config.cleanUp || !config.userToken) return;
  cleaning = true;
  try {
    for (const [k, t] of Object.entries(state.threads)) {
      if (!cleanupDue(t, { afterMin: config.cleanupAfterMin, running: running.has(k) })) continue;
      cleaningKeys.add(k);
      try {
        await runCleanup({ client, config, t, botUserId, save: store.save, log, busy: () => t.pending.length > 0 || running.has(k) });
      } catch (err) {
        log(`[cleanup] ${k} failed: ${err.data?.error || err.message}`);
      } finally {
        cleaningKeys.delete(k);
      }
    }
  } finally {
    cleaning = false;
    pump();
  }
}

// ---- catch-up for anything missed while offline --------------------------------

async function listConversations() {
  const out = [];
  let cursor;
  do {
    const res = await client.users.conversations({ types: 'public_channel,private_channel,im,mpim', exclude_archived: true, limit: 200, cursor });
    out.push(...(res.channels || []));
    cursor = res.response_metadata?.next_cursor;
  } while (cursor);
  // DMs first: when Slack rate-limits the sweep, the owner's DM asks shouldn't wait behind 100+ channels.
  return out.sort((a, b) => Number(Boolean(b.is_im)) - Number(Boolean(a.is_im)));
}

const THREAD_LOOKBACK_S = 2 * 24 * 3600;
const JOIN_LOOKBACK_S = 15 * 60;

async function catchUp() {
  const late = (ts) => Date.now() / 1000 - Number(ts) > 120;
  const startedAt = Date.now();
  // Live events only go missing while catch-ups fail (offline), so the untracked-thread sweep covers the
  // time since the last catch-up that worked. On first run there is no gap to cover.
  const sweepFrom = (state.lastCatchUpAt || startedAt) / 1000 - 600;
  try {
    for (const c of await listConversations()) {
      let oldest = state.lastSeen[c.id];
      const joined = !oldest && Boolean(state.lastCatchUpAt);
      if (!oldest) {
        // First sight. A fresh install starts watching from now. Otherwise the bot was just added here, usually by the
        // tag that invited it, which Slack never delivers live: look back a few minutes so that tag gets answered.
        if (!state.lastCatchUpAt) {
          state.lastSeen[c.id] = String(Date.now() / 1000);
          continue;
        }
        oldest = String(Date.now() / 1000 - JOIN_LOOKBACK_S);
      }
      // Page through everything since we last looked, so a long offline window drops nothing. The window
      // also reaches back THREAD_LOOKBACK_S so threads started earlier show up with their latest_reply.
      const from = String(Math.min(Number(oldest), Date.now() / 1000 - THREAD_LOOKBACK_S));
      const msgs = [];
      let cursor;
      do {
        const hist = await client.conversations.history({ channel: c.id, oldest: from, limit: 200, cursor });
        msgs.push(...(hist.messages || []));
        cursor = hist.response_metadata?.next_cursor;
      } while (cursor);
      // Replies tagging the bot in threads it was never in, sent while live events weren't arriving.
      const since = String(Math.max(Number(oldest), sweepFrom));
      for (const threadTs of threadsWithNewReplies(msgs, since, (ts) => state.threads[keyOf(c.id, ts)])) {
        const res = await safe(() => client.conversations.replies({ channel: c.id, ts: threadTs, oldest: since, limit: 200 }), 'replies');
        for (const m of res?.messages || []) {
          if (m.ts === threadTs || Number(m.ts) <= Number(since)) continue;
          if (m.bot_id || (m.user_team && teamId && m.user_team !== teamId) || (m.subtype && m.subtype !== 'file_share') || isCommand(m.text)) continue;
          if (!addressedToBot({ channel: c.id, threadTs, user: m.user, text: m.text })) continue;
          await incoming({ channel: c.id, ts: m.ts, threadTs, user: m.user, text: m.text, files: m.files, caughtUp: !joined && late(m.ts) });
        }
      }
      let newest = oldest;
      for (const m of msgs.filter((x) => Number(x.ts) > Number(oldest)).sort((a, b) => Number(a.ts) - Number(b.ts))) {
        if (Number(m.ts) > Number(newest)) newest = m.ts;
        if (m.bot_id || (m.user_team && teamId && m.user_team !== teamId) || (m.subtype && m.subtype !== 'file_share')) continue;
        if (isCommand(m.text)) continue; // !comms / !join were answered live; never replay them as tasks
        if (c.is_im || m.text?.includes(`<@${botUserId}>`)) {
          await incoming({ channel: c.id, ts: m.ts, threadTs: m.thread_ts, user: m.user, text: m.text, files: m.files, caughtUp: !joined && late(m.ts) });
        }
      }
      state.lastSeen[c.id] = newest;
    }
    // Replies inside threads we're working in (these don't show up in channel history).
    const cutoff = Date.now() - 3 * 24 * 3600_000;
    for (const t of Object.values(state.threads)) {
      if (t.lastActivity < cutoff) continue;
      const res = await safe(() => client.conversations.replies({ channel: t.channel, ts: t.threadTs, oldest: t.lastReplySeen || t.threadTs, limit: 200 }), 'replies');
      for (const m of res?.messages || []) {
        if (m.ts === t.threadTs) continue;
        if (Number(m.ts) > Number(t.lastReplySeen || 0)) t.lastReplySeen = m.ts;
        if (m.bot_id || (m.user_team && teamId && m.user_team !== teamId) || (m.subtype && m.subtype !== 'file_share')) continue;
        if (isCommand(m.text)) continue;
        if (!addressedToBot({ channel: t.channel, threadTs: t.threadTs, user: m.user, text: m.text })) continue;
        await incoming({ channel: t.channel, ts: m.ts, threadTs: t.threadTs, user: m.user, text: m.text, files: m.files, caughtUp: late(m.ts) });
      }
    }
    state.lastCatchUpAt = startedAt;
    store.save();
  } catch (err) {
    log('[catchup] failed:', err.data?.error || err.message);
  }
}

// One sweep at a time: a rate-limited sweep can outlast the interval, and overlapping ones slow each other.
let sweeping = false;
async function sweep() {
  if (sweeping) return;
  sweeping = true;
  const t0 = Date.now();
  await catchUp().finally(() => { sweeping = false; });
  if (Date.now() - t0 > 60_000) log(`[catchup] took ${Math.round((Date.now() - t0) / 1000)}s`);
  pump();
  // The live connection missed owner messages: restart on a fresh one (launchd brings us back, queued
  // work resumes). Only while idle, so no run is cut off; until then catch-up keeps answering.
  if (missedLive && idle()) {
    log(`[socket] live events missed ${missedLive} of your messages: restarting for a fresh connection`);
    process.exit(0);
  }
  if (missedLive) log(`[socket] live events missed ${missedLive} of your messages: restarting once idle`);
}

// ---- boot -------------------------------------------------------------------

async function main() {
  const auth = await client.auth.test();
  botUserId = auth.user_id;
  const scopes = auth.response_metadata?.scopes || [];
  if (scopes.length && !scopes.includes('files:write')) log('[boot] no files:write scope: renders and images can\'t be uploaded to threads (add it in the Slack app, then reinstall)');
  teamId = auth.team_id;
  // Clean Up deletes the owner's messages with their user token: it has to be theirs and allowed to.
  if (config.userToken && !config.cleanUp) log('[boot] Clean Up is off (it deletes messages): set CLEAN_UP=1 to turn it on');
  if (config.userToken) {
    const who = await client.auth.test({ token: config.userToken }).catch((err) => ({ error: err.data?.error || err.message }));
    if (who.user_id !== config.ownerId) {
      log(`[boot] SLACK_USER_TOKEN ${who.error ? `doesn't work (${who.error})` : `belongs to ${who.user_id}, not ${config.ownerId}`}: Clean Up is off`);
      config.userToken = '';
    } else if (!(who.response_metadata?.scopes || []).includes('chat:write')) {
      log('[boot] SLACK_USER_TOKEN has no chat:write user scope: Clean Up is off');
      config.userToken = '';
    }
  }

  // Anything that was running when we died goes back on the queue, first in line.
  for (const t of Object.values(state.threads)) {
    // A run cut off by a crash with nothing to resume never got its end: close it (see the echo check).
    // Its last activity is the best guess at when it stopped, so asks sent while the bot was down still count.
    if (!t.inflight?.length && t.lastRun && !t.lastRun.end) t.lastRun.end = Math.max(t.lastRun.start, Math.min(t.lastActivity || Date.now(), Date.now()));
    if (t.inflight?.length) t.pending = [...t.inflight.map((m) => ({ ...m, resumed: true, queuedAt: 0 })), ...t.pending];
    // Also clears an empty list left in the state file.
    t.inflight = null;
  }
  store.save();

  await app.start();
  log(`[boot] ${config.botName} connected as ${auth.user} (${botUserId}) in ${auth.team}; claude=${[].concat(config.claudeBin).join(' ')} mode=${config.permissionMode} model=${config.defaultModel}`);

  for (const t of Object.values(state.threads)) await deliver(t);
  await catchUp();
  booted = true;
  pump();

  setInterval(() => {
    for (const t of Object.values(state.threads)) if (t.finalPending && !running.has(keyOf(t.channel, t.threadTs))) deliver(t);
    cleanupTick();
  }, 60_000);
  setInterval(sweep, config.catchUpMin * 60_000);

  addons.start({
    app, // for add-ons with buttons (ShownRunner's war rooms)
    client,
    runClaude,
    claudeOpts: { bin: config.claudeBin, permissionMode: config.permissionMode, chrome: config.chrome, extraArgs: config.claudeExtraArgs, disallowedTools: SELF_PROTECT, env: RUN_ENV, systemPrompt: namesPrompt(config.nameFixes) },
    enqueue: (m) => incoming({ ...m, defer: true }),
    pump,
    botUserId: () => botUserId,
    teamId,
    log,
  });

  // AUTO_UPDATE=1 (copies of the public ai-me repo): pull new code while idle, then exit so the
  // service restarts on it. Never mid-task, and nothing to resume because nothing is running.
  if (config.autoUpdate) {
    const updateTick = () => {
      if (!idle() || !updateDue(state.updateCheckedAt)) return;
      state.updateCheckedAt = Date.now();
      store.save();
      if (selfUpdate({ root: config.root, log })) process.exit(0);
    };
    setInterval(updateTick, 10 * 60_000);
  }

  // Is Claude in Chrome, each connector and the Shown plugins set up? DMs the owner what's missing (src/setup-check.js).
  if (config.setupCheck) {
    const setup = createSetupCheck({ config, client, log, holiday: () => addons.holiday() });
    setup.tick();
    setInterval(() => setup.tick(), 10 * 60_000);
  }

  // Daily lessons DM (see src/lessons.js). The date is claimed before the run, so it never posts twice.
  if (config.lessonsHour != null) {
    const lessonsTick = () => {
      const today = lessonsDue(state.lessonsDate, config.lessonsHour);
      if (!today) return;
      state.lessonsDate = today;
      store.save();
      lessonsBusy = true;
      reviewLessons({ client, config, state, botUserId, since: Date.now() - 24 * 3600_000, log })
        .then((r) => {
          // No answer from Claude (timeout, crash): give the day back so the next tick retries, 3 tries a day
          // (counted in state, so a restart doesn't reset it). The memory tidy waits for the retry.
          if (r?.failed) {
            const tries = state.lessonsFails?.date === today ? state.lessonsFails.n + 1 : 1;
            state.lessonsFails = { date: today, n: tries };
            store.save();
            if (tries < 3) {
              log(`[lessons] no answer, retrying in 10 min (${tries}/3)`);
              state.lessonsDate = null;
              store.save();
              return null;
            }
          }
          return config.memoryTidy ? tidyMemory({ config, log }) : null;
        })
        .finally(() => { lessonsBusy = false; });
    };
    lessonsTick();
    setInterval(lessonsTick, 10 * 60_000);
  }
}

process.on('unhandledRejection', (err) => log('[unhandled]', err?.stack || err));
main().catch((err) => {
  log('[boot] failed:', err.data?.error || err.stack || err.message);
  process.exit(1);
});
