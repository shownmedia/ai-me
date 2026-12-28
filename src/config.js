// Everything person-specific lives in .env so anyone can run their own copy.
// See .env.example for what each value means.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { windowsClaude } from './claude.js';
import { parseLinks } from './format.js';
import { parseNameFixes } from './names.js';

const env = process.env;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function findClaude() {
  if (env.CLAUDE_BIN) return env.CLAUDE_BIN;
  if (process.platform === 'win32') {
    try {
      return windowsClaude(execFileSync('where.exe', ['claude'], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean));
    } catch {
      return windowsClaude([path.join(os.homedir(), '.local', 'bin', 'claude.exe')].filter((p) => fs.existsSync(p)));
    }
  }
  try {
    return execFileSync('/bin/zsh', ['-lc', 'whence -p claude'], { encoding: 'utf8' }).trim();
  } catch {
    return 'claude';
  }
}

// `Name:Value,Name:Value` → { name (lowercase): value }.
function nameMap(raw) {
  return Object.fromEntries(
    String(raw || '')
      .split(',')
      .map((p) => p.split(':').map((s) => s.trim()))
      .filter(([n, v]) => n && v)
      .map(([n, v]) => [n.toLowerCase(), v]),
  );
}

const required = ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN', 'OWNER_SLACK_ID'];
const missing = required.filter((k) => !env[k]);
if (missing.length) {
  console.error(`[config] missing ${missing.join(', ')} in .env (see .env.example)`);
  process.exit(1);
}

export const config = {
  root,
  botToken: env.SLACK_BOT_TOKEN,
  appToken: env.SLACK_APP_TOKEN,
  ownerId: env.OWNER_SLACK_ID,
  ownerName: env.OWNER_NAME || 'the owner',
  botName: env.BOT_NAME || 'AI Me',
  claudeBin: findClaude(),
  workdir: (env.WORKDIR || os.homedir()).replace(/^~/, os.homedir()),
  defaultModel: env.DEFAULT_MODEL || 'sonnet', // aliases track the newest Sonnet / Opus automatically
  opusModel: env.OPUS_MODEL || 'opus',
  // Each thread's first run picks Sonnet or Opus from the task ("use opus"/"use sonnet" still pins it). AUTO_MODEL=0 turns it off.
  autoModel: !/^(0|false|no)$/i.test(env.AUTO_MODEL || ''),
  permissionMode: env.PERMISSION_MODE || 'bypassPermissions',
  timeoutMin: Number(env.TIMEOUT_MIN || 240),
  maxBudgetUsd: env.MAX_BUDGET_USD || '',
  claudeExtraArgs: env.CLAUDE_EXTRA_ARGS || '',
  // Claude in Chrome (the owner's logged-in browser). On unless CHROME=0.
  chrome: !/^(0|false|no)$/i.test(env.CHROME || ''),
  // DM the owner when Claude in Chrome, a connector or the Shown plugins are missing (src/setup-check.js). Off unless SETUP_CHECK=on (Mitchell 2026-12-28: stop sending these).
  setupCheck: /^(1|true|yes|on)$/i.test(env.SETUP_CHECK || ''),
  dataDir: path.resolve(root, env.DATA_DIR || 'data'),
  // Guest threads (owner-approved teammates who may task the bot in one thread, scoped to one folder).
  guestsFile: path.resolve(root, env.GUESTS_FILE || 'guests.json'),
  catchUpMin: Number(env.CATCHUP_MIN || 5),
  // Socket Mode reconnects with Slack's default retry (100 tries, x1.3 each, no cap): after a few hours
  // offline the next try was hours away, so the bot stayed deaf long after the network came back
  // (2026-11-21). Same curve, capped at 30s between tries, retrying for days.
  connectRetry: { retries: 10_000, factor: 1.3, maxTimeout: 30_000 },
  denyEmoji: env.DENY_EMOJI || 'no_entry_sign',
  workingEmoji: env.WORKING_EMOJI || 'eyes',
  finishedEmoji: env.FINISHED_EMOJI || 'white_check_mark',
  doneEmoji: env.DONE_EMOJI || '',
  // Clean Up (src/cleanup.js) deletes messages, so it's off unless CLEAN_UP=1. Then a finished thread folds
  // into one summary message CLEANUP_AFTER_MIN after its last activity; CLEANUP_AFTER_MIN=off leaves threads
  // alone ("clean up" in a thread still works). Deleting the owner's messages needs their user token (xoxp,
  // user scope chat:write); without it nothing is cleaned.
  cleanUp: /^(1|true|yes|on)$/i.test(env.CLEAN_UP || ''),
  userToken: env.SLACK_USER_TOKEN || '',
  // One bot message per thread: the status line and every answer edit it instead of posting new messages.
  // Off by default (Mitchell 2026-11-21: too hard to talk to); ONE_MESSAGE=1 turns it on. The old
  // EDIT_IN_PLACE flag is ignored, so a stale EDIT_IN_PLACE=1 in an .env doesn't bring it back.
  editInPlace: /^(1|true|yes|on)$/i.test(env.ONE_MESSAGE || ''),
  // Ghost replies: outside a 1:1 DM the answer is only visible to whoever asked; files go to their DM with the bot.
  privateReplies: /^(1|true|yes|on)$/i.test(env.PRIVATE_REPLIES || ''),
  cleanupAfterMin: /^(off|no|false)$/i.test(env.CLEANUP_AFTER_MIN || '') ? null : Math.max(1, Number(env.CLEANUP_AFTER_MIN || 60)),
  lowercase: /^(1|true|yes)$/i.test(env.LOWERCASE || ''),
  // Turn every teammate's plain name into a real Slack tag in the bot's messages (ShownRunner). TAG_NAMES_SKIP:
  // comma-separated ids or names that are never tagged this way.
  tagNames: /^(1|true|yes|on)$/i.test(env.TAG_NAMES || ''),
  tagNamesSkip: String(env.TAG_NAMES_SKIP || '').split(',').map((s) => s.trim()).filter(Boolean),
  nameFixes: parseNameFixes(env.NAME_FIXES), // names that go out misspelled: `Wrong:Right,...` (src/names.js)
  // A file describing how the owner wants the bot to sound (their own phrases, before/after examples).
  // Added to the end of the system prompt on every run, so it wins over the general rules.
  voiceFile: (env.VOICE_FILE || '').replace(/^~/, os.homedir()),
  // A team bot (ShownRunner): anyone in the workspace can task it, not just the owner. Their runs get the
  // bot's normal tools; what those are is set by WORKDIR (its CLAUDE.md, .mcp.json, skills). Off unless TEAM_MODE=1.
  teamMode: /^(1|true|yes|on)$/i.test(env.TEAM_MODE || ''),
  // Loading line: "give me one sec", then "give me about 5 min" counting down. CASUAL_STATUS=0 brings back "Yes, I'm on it. About 3 minutes left."
  casualStatus: !/^(0|false|no|off)$/i.test(env.CASUAL_STATUS || ''),
  // Replaces prompts/system.md (same {{BOT_NAME}} / {{OWNER_NAME}} / {{WORKDIR}} placeholders), for a bot that isn't someone's own Claude Code.
  // A command that gets every channel message as one JSON argument (see route() in index.js). Space-separated, no shell.
  watchCmd: (env.WATCH_CMD || '').split(' ').filter(Boolean).map((a) => a.replace(/^~/, os.homedir())),
  // A folder shared with other programs that answer the same Slack threads (ShownRunner's cron jobs): one run per
  // thread across all of them (src/thread-lock.js). Unset = off.
  threadLockDir: (env.THREAD_LOCK_DIR || '').replace(/^~/, os.homedir()),
  systemPromptFile: (env.SYSTEM_PROMPT_FILE || '').replace(/^~/, os.homedir()),
  // A finished reply with more than this many characters of explanation (code blocks and quotes don't count)
  // goes back to the same session once to be cut down. TIGHTEN_OVER=off turns that off.
  tightenOver: /^(off|no|false|0)$/i.test(env.TIGHTEN_OVER || '') ? null : Math.max(300, Number(env.TIGHTEN_OVER || 600)),
  // Hour (local, 0-23) of the daily lessons DM. Off unless LESSONS_HOUR is set.
  // Lessons are saved to memory when the DM goes out; LESSONS_AUTOSAVE=off goes back to "reply save".
  lessonsAutoSave: !/^(off|no|false)$/i.test(env.LESSONS_AUTOSAVE || ''),
  // LESSONS_DM=off: no DM at all, the lessons are saved quietly (logged as [lessons] in logs/bot.log).
  lessonsDm: !/^(off|no|false)$/i.test(env.LESSONS_DM || ''),
  // After the lessons, tidy the memory they write into (src/memory-tidy.js). MEMORY_TIDY=off stops it.
  memoryTidy: !/^(off|no|false)$/i.test(env.MEMORY_TIDY || ''),
  lessonsHour: !env.LESSONS_HOUR || /^(off|no|false)$/i.test(env.LESSONS_HOUR) ? null : Math.min(23, Math.max(0, Number(env.LESSONS_HOUR))),
  maxParallel: Math.max(1, Number(env.MAX_PARALLEL || 3)),
  // Pull new code from the repo it was cloned from, while idle, and restart on it (src/update.js).
  autoUpdate: /^(1|true|yes)$/i.test(env.AUTO_UPDATE || ''),
  // Launch recaps (src/recaps.js): off unless RECAPS_ENABLED=1. RECAPS_CHANNEL defaults to #launches-bots.
  recapsEnabled: /^(1|true|yes)$/i.test(env.RECAPS_ENABLED || ''),
  // A QA run checks and fixes every recap before it posts (src/recap-prompts.js qaPrompt). RECAP_QA=off skips it.
  recapQa: !/^(0|off|false|no)$/i.test(env.RECAP_QA || ''),
  recapsChannel: env.RECAPS_CHANNEL || 'C0C9ML7MKBL',
  // The new-format recap generator's folder (src/recap-pdf.js); empty = ~/campaign-report, off = post Lumen's own PDF.
  recapGenerator: env.RECAP_GENERATOR_DIR || '',
  // Who gets asked for a launch's main post when it can't be found: `Name:SlackID,Name:SlackID`,
  // keyed by Lumen's Outreach Specialist names. Unknown names fall back to OWNER_SLACK_ID.
  outreachSlackIds: nameMap(env.OUTREACH_SLACK_IDS),
  // Who the 24h/48h recap posts tag: the launch's Launch Strategist (Slack id from Lumen's launch-team
  // API, key LUMEN_LAUNCH_TEAM_KEY), Growth Engineer (GROWTH_SLACK_IDS, names as in Lumen; a launch with
  // none falls back to its pod's, POD_GROWTH_ENGINEERS=1:Sebastian,…) and Outreach Specialist (above).
  growthSlackIds: nameMap(env.GROWTH_SLACK_IDS),
  podGrowthEngineers: nameMap(env.POD_GROWTH_ENGINEERS),
  // Project managers by Lumen name; PM_SLACK_IDS=Name:ID,… adds or overrides these.
  pmSlackIds: { danin: 'U0B5RCJKV63', miralem: 'U0BURENPYK0', tony: 'U0BC9G4FSEN', ...nameMap(env.PM_SLACK_IDS) },
  launchTeamKey: env.LUMEN_LAUNCH_TEAM_KEY || '',
  lumenUrl: env.LUMEN_URL || 'https://lumen.shownmedia.com',
  // Answer teammates' status questions when they tag the owner, and remind assignees the day before a
  // due date the owner set (src/assist.js, add-on). On by default; STAND_IN=off / DUE_REMINDERS=off.
  standIn: !/^(off|0|false|no)$/i.test(env.STAND_IN || ''),
  dueReminders: !/^(off|0|false|no)$/i.test(env.DUE_REMINDERS || ''),
  // Missing links (src/missing-link.js, add-on): a teammate's recap or message in a client launch channel points the
  // client at something without linking it; right away (or after MISSING_LINK_WAIT_MIN) the bot asks them in #launches-bots. MISSING_LINKS=off.
  missingLinks: { enabled: !/^(off|0|false|no)$/i.test(env.MISSING_LINKS || ''), waitMin: Number(env.MISSING_LINK_WAIT_MIN) >= 0 ? Number(env.MISSING_LINK_WAIT_MIN) : 0 },
  // Addendum watch (src/addendum-watch.js, add-on): hourly weekday search for clients asking for new paid work,
  // posted in #financial-addendums with the Shown Addendums app's token (ADDENDUMS_BOT_TOKEN) so its
  // prefilled-form button works. ADDENDUM_TAGS: always tagged (default Mitchell, Andy, Dylan Crispin, Josh).
  addendumWatch: {
    enabled: /^(1|true|yes|on)$/i.test(env.ADDENDUM_WATCH || ''),
    token: env.ADDENDUMS_BOT_TOKEN || '',
    tags: env.ADDENDUM_TAGS ? env.ADDENDUM_TAGS.split(',').map((t) => t.trim()).filter(Boolean) : null, // null = DEFAULT_TAGS in the add-on
  },
  // Launch watch (src/launch-watch.js, add-on): every 30 min, X / LinkedIn post links shared in client launch
  // channels go to Shown Notifier (NOTIFIER_URL + NOTIFIER_LAUNCH_POSTS_KEY = its LAUNCH_POSTS_KEY), which flags
  // any launch it isn't running for. LAUNCH_WATCH_MODEL overrides the model (default DEFAULT_MODEL).
  launchWatch: {
    enabled: /^(1|true|yes|on)$/i.test(env.LAUNCH_WATCH || ''),
    url: env.NOTIFIER_URL || 'https://shown-lead-notifier-production.up.railway.app',
    key: env.NOTIFIER_LAUNCH_POSTS_KEY || '',
    model: env.LAUNCH_WATCH_MODEL || '',
  },
  // Draft watch (src/draft-watch.js): creators whose live post isn't their draft, flagged in #influencers-general.
  // Runs with the recaps (same Lumen key). DRAFT_WATCH=off stops it.
  draftWatch: { enabled: !/^(off|0|false|no)$/i.test(env.DRAFT_WATCH || ''), channel: env.DRAFT_WATCH_CHANNEL || 'C0AMVPTGTHP' },
  // Weekly priorities (src/priorities.js): off unless PRIORITIES_ENABLED=1. Sundays at PRIORITIES_HOUR (New York),
  // the owner gets a suggested priorities message for their PM/EA (PRIORITIES_FOR_NAME, DM channel PRIORITIES_DM).
  priorities: {
    enabled: /^(1|true|yes)$/i.test(env.PRIORITIES_ENABLED || ''),
    hour: Number(env.PRIORITIES_HOUR || 11),
    forName: env.PRIORITIES_FOR_NAME || 'your PM',
    dm: env.PRIORITIES_DM || '',
    timeoutMin: Number(env.PRIORITIES_TIMEOUT_MIN || 60),
  },
  // Deal sources (src/deal-sources.js): off unless DEAL_SOURCES_ENABLED=1. The Monday before the 1st, the owner gets a DM
  // with deals that came from them and aren't credited (Attio's referred-by, the DEAL_SOURCES_TRACKER sheet).
  dealSources: {
    enabled: /^(1|true|yes)$/i.test(env.DEAL_SOURCES_ENABLED || ''),
    hour: Number(env.DEAL_SOURCES_HOUR || 10),
    teamDomain: (env.OWNER_EMAIL || '').toLowerCase().split('@')[1] || '',
    tracker: env.DEAL_SOURCES_TRACKER || '',
    doc: env.DEAL_SOURCES_DOC || '',
    timeoutMin: Number(env.DEAL_SOURCES_TIMEOUT_MIN || 60),
  },
  // Next steps (src/next-steps.js): off unless NEXT_STEPS_ENABLED=1. After a Fathom 1:1 with a teammate, their
  // action items go to them in a DM from the owner's account; drafts only until NEXT_STEPS_REVIEW_UNTIL (YYYY-MM-DD).
  nextSteps: {
    enabled: /^(1|true|yes)$/i.test(env.NEXT_STEPS_ENABLED || ''),
    fathomKey: env.FATHOM_API_KEY || '',
    ownerEmail: (env.OWNER_EMAIL || '').toLowerCase(),
    reviewUntil: env.NEXT_STEPS_REVIEW_UNTIL || '',
  },
  // Sales concepts (src/sales-concepts.js): off unless SALES_CONCEPTS_ENABLED=1. Proven launch concepts
  // added to a prospect call's brief doc when the SDR shares one, or LEAD_HOURS before a sales call.
  salesConcepts: {
    enabled: /^(1|true|yes)$/i.test(env.SALES_CONCEPTS_ENABLED || ''),
    from: String(env.SALES_CONCEPTS_FROM || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    sdrName: env.SALES_CONCEPTS_SDR_NAME || 'the SDR',
    team: String(env.SALES_CONCEPTS_TEAM || env.SALES_CONCEPTS_FROM || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    leadHours: Number(env.SALES_CONCEPTS_LEAD_HOURS || 72),
    // Guests from these domains (plus the sales team's) are never the prospect.
    internal: String(env.SALES_CONCEPTS_INTERNAL_DOMAINS || 'shownmedia.com').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    startHour: Number(env.SALES_CONCEPTS_START_HOUR || 8),
    endHour: Number(env.SALES_CONCEPTS_END_HOUR || 21),
    refsDir: (env.SALES_CONCEPTS_REFS || path.join(os.homedir(), 'social-watch', '.claude', 'skills', 'script-studio', 'data')).replace(/^~/, os.homedir()),
    timeoutMin: Number(env.SALES_CONCEPTS_TIMEOUT_MIN || 60),
    // The owner's running sales master doc: each call becomes a recap tab (from Attio) with a concepts
    // child tab, and the SDR gets the link by DM. Unset = concepts go in the SDR's brief doc as before.
    masterDoc: env.SALES_MASTER_DOC_ID || '',
    sdrSlackId: env.SALES_CONCEPTS_SDR_SLACK_ID || '',
  },
  // Weekly game tape (src/game-tape.js): off unless GAME_TAPE_ENABLED=1. Times are New York.
  gameTape: {
    enabled: /^(1|true|yes)$/i.test(env.GAME_TAPE_ENABLED || ''),
    reviewers: String(env.GAME_TAPE_REVIEWERS || '').split(',').map((s) => s.trim()).filter(Boolean),
    channel: env.GAME_TAPE_CHANNEL || '',
    holidays: String(env.GAME_TAPE_HOLIDAYS || '').split(',').map((s) => s.trim()).filter(Boolean),
    genHour: Number(env.GAME_TAPE_GEN_HOUR || 12),
    postHour: Number(env.GAME_TAPE_POST_HOUR || 17),
    postTime: env.GAME_TAPE_POST_TIME || '10:30',
    timeoutMin: Number(env.GAME_TAPE_TIMEOUT_MIN || 240),
    // Mitchell's standing review notes; the Friday run reads it, review runs add to it.
    lessons: env.GAME_TAPE_LESSONS || path.join(os.homedir(), '.shown', 'game-tape', 'LESSONS.md'),
    teamId: '',
  },
  // Weekly hiring tape: the same loop over the hiring team's recorded candidate calls (ATS).
  hiringTape: {
    enabled: /^(1|true|yes)$/i.test(env.HIRING_TAPE_ENABLED || ''),
    reviewers: String(env.HIRING_TAPE_REVIEWERS || '').split(',').map((s) => s.trim()).filter(Boolean),
    channel: env.HIRING_TAPE_CHANNEL || '',
    holidays: String(env.GAME_TAPE_HOLIDAYS || '').split(',').map((s) => s.trim()).filter(Boolean),
    genHour: Number(env.HIRING_TAPE_GEN_HOUR || 11),
    postHour: Number(env.HIRING_TAPE_POST_HOUR || 15),
    postTime: env.HIRING_TAPE_POST_TIME || '09:00',
    timeoutMin: Number(env.HIRING_TAPE_TIMEOUT_MIN || 240),
    atsUrl: env.ATS_URL || '',
    standard: env.HIRING_TAPE_STANDARD || path.join(os.homedir(), '.shown', 'hiring-tape', 'STANDARD.md'),
    renderer: env.HIRING_TAPE_RENDERER || path.join(os.homedir(), '.shown', 'hiring-tape', 'render.py'),
    lessons: env.HIRING_TAPE_LESSONS || path.join(os.homedir(), '.shown', 'hiring-tape', 'LESSONS.md'),
    teamId: '',
  },
  // !comms: one reminder for DMs ("take it to a channel") and one for channels ("reply in threads").
  // Links are `label|url;label|url`; COMMS_LINKS (or COMMS_LINK_URL/COMMS_LINK_LABEL) is the fallback for both.
  comms: (() => {
    const all = parseLinks(env.COMMS_LINKS || (env.COMMS_LINK_URL && `${env.COMMS_LINK_LABEL || 'comms-guidelines'}|${env.COMMS_LINK_URL}`));
    return {
      enabled: Boolean(all.length || env.COMMS_DM_LINKS || env.COMMS_THREAD_LINKS),
      dm: { text: env.COMMS_DM_TEXT || 'work talk goes in channels, not DMs', links: env.COMMS_DM_LINKS ? parseLinks(env.COMMS_DM_LINKS) : all },
      thread: { text: env.COMMS_THREAD_TEXT || 'messages should be in threads, not new messages', links: env.COMMS_THREAD_LINKS ? parseLinks(env.COMMS_THREAD_LINKS) : all },
    };
  })(),
};
