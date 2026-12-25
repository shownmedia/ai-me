// Setup check: is everything the bot is much better with actually on this computer? Claude in Chrome (the
// extension, so runs can use sites the owner is logged into), the Slack/Google/Fathom/Melius/Shownroom
// connectors, and the Shown plugins. If something is missing the bot DMs the owner what and how to fix it:
// right away when the missing set changes (so first start after setup, or a connector that dropped), and
// again every Monday at 10am New York while it's still missing. Nothing missing: silent.
// State: data/setup-check.json. SETUP_CHECK=off turns it off. Never on a holiday (the caller says so).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const TZ = 'America/New_York';
const nyDate = (d) => d.toLocaleDateString('en-CA', { timeZone: TZ });
const nyHour = (d) => Number(d.toLocaleString('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }));

export const CHROME_EXTENSION_ID = 'fcoeoabgfenejglbffodgkkbkcdhcgfn'; // Claude in Chrome

// What each check needs, in the order the DM lists them. `match` is the start of the server's name in `claude mcp list`.
export const CONNECTORS = [
  { key: 'slack', label: 'Slack', match: 'claude.ai Slack', fix: 'claude.ai/settings/connectors: Browse connectors, Slack, Connect' },
  { key: 'drive', label: 'Google Drive', match: 'claude.ai Google Drive', fix: 'claude.ai/settings/connectors: Browse connectors, Google Drive, Connect' },
  { key: 'gmail', label: 'Gmail', match: 'claude.ai Gmail', fix: 'claude.ai/settings/connectors: Browse connectors, Gmail, Connect' },
  { key: 'calendar', label: 'Google Calendar', match: 'claude.ai Google Calendar', fix: 'claude.ai/settings/connectors: Browse connectors, Google Calendar, Connect' },
  { key: 'fathom', label: 'Fathom', match: 'claude.ai Fathom', fix: 'claude.ai/settings/connectors: Browse connectors, Fathom, Connect' },
  { key: 'melius', label: 'Melius', match: 'claude.ai Melius', fix: 'claude.ai/settings/connectors: Add custom connector, name Melius, URL https://mcp.melius.com/mcp, Connect' },
  { key: 'shownroom', label: 'Shownroom', match: 'shownroom', fix: 'claude.ai/settings/connectors: Add custom connector, name Shownroom, URL https://room-mcp.shownmedia.com/mcp, Connect' },
];

export const CHROME_FIX = 'install it from https://claude.ai/chrome in the Chrome you use for work, then sign in with the same Claude account';

/** True when the Claude in Chrome extension is in any Chrome profile on this computer. */
export function chromeInstalled({ home = os.homedir(), platform = process.platform, env = process.env, fsx = fs } = {}) {
  const roots = platform === 'win32'
    ? [path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Google', 'Chrome', 'User Data')]
    : platform === 'darwin'
      ? [path.join(home, 'Library', 'Application Support', 'Google', 'Chrome')]
      : [path.join(home, '.config', 'google-chrome')];
  return roots.some((root) => {
    try {
      return fsx.readdirSync(root).some((p) => fsx.existsSync(path.join(root, p, 'Extensions', CHROME_EXTENSION_ID)));
    } catch {
      return false;
    }
  });
}

/** Connectors from `claude mcp list` that aren't "✔ Connected". Empty when the list can't be read. */
export function missingConnectors(listOutput) {
  const lines = String(listOutput || '').split('\n').filter((l) => /^\S.*: .* - /.test(l));
  if (!lines.length) return [];
  return CONNECTORS.filter((c) => {
    const line = lines.find((l) => l.toLowerCase().startsWith(c.match.toLowerCase()));
    return !line || !/✔|Connected/.test(line) || /Needs authentication|Failed/.test(line);
  });
}

/** True when the Shown plugins (skills like ai-me, de-slopify, face-swap) are installed. */
export function shownPluginInstalled({ home = os.homedir(), fsx = fs } = {}) {
  try {
    const list = JSON.parse(fsx.readFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), 'utf8')).plugins || {};
    return Object.keys(list).some((k) => k.startsWith('shown-core@'));
  } catch {
    return false;
  }
}

export function runMcpList(bin) {
  const [cmd, ...pre] = [].concat(bin);
  try {
    return execFileSync(cmd, [...pre, 'mcp', 'list'], { encoding: 'utf8', timeout: 90_000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (err) {
    return String(err.stdout || '');
  }
}

/** Everything missing right now: [{ key, label, fix }]. */
export function findMissing({ listOutput, chrome = chromeInstalled(), plugin = shownPluginInstalled() }) {
  const out = [];
  if (!chrome) out.push({ key: 'chrome', label: 'Claude in Chrome', fix: CHROME_FIX });
  for (const c of missingConnectors(listOutput)) out.push({ key: c.key, label: c.label, fix: c.fix });
  if (!plugin) out.push({ key: 'plugin', label: 'the Shown plugins', fix: 'in Claude Code run the shown-setup skill ("run Shown setup"), it installs them' });
  return out;
}

export function setupMessage(ownerName, missing) {
  const lines = missing.map((m) => `• ${m.label}: ${m.fix}`);
  return `hey ${ownerName}, your bot is missing ${missing.length === 1 ? 'one thing it works much better with' : `${missing.length} things it works much better with`}:\n${lines.join('\n')}\nonce it's done the bot notices on its own and stops asking`;
}

/** The date a check is due (a Monday from 10am, or a changed missing set at any time), else null. */
export function checkDue({ state = {}, missingKeys, now = new Date() }) {
  const date = nyDate(now);
  const monday = new Date(`${date}T12:00:00Z`).getUTCDay() === 1 && nyHour(now) >= 10 && state.mondayDate !== date;
  const changed = missingKeys.join(',') !== (state.notified || []).join(',');
  return changed || monday ? date : null;
}

export function setupStore(dataDir) {
  const file = path.join(dataDir, 'setup-check.json');
  const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
  const write = (s) => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(s, null, 2));
    fs.renameSync(`${file}.tmp`, file);
  };
  return { file, read, write };
}

export function createSetupCheck({ config, client, log = () => {}, holiday = () => false, now = () => Date.now(), list = () => runMcpList(config.claudeBin), chrome = chromeInstalled, plugin = shownPluginInstalled }) {
  const store = setupStore(config.dataDir);
  let busy = false;
  // Cheap when nothing is due: the (slow) `claude mcp list` only runs once an hour, or on a Monday morning.
  let lastRun = 0;
  return {
    async tick() {
      if (busy || holiday()) return;
      const t = new Date(now());
      const state = store.read();
      const mondayDue = new Date(`${nyDate(t)}T12:00:00Z`).getUTCDay() === 1 && nyHour(t) >= 10 && state.mondayDate !== nyDate(t);
      if (!mondayDue && now() - lastRun < 3600_000 && lastRun) return;
      busy = true;
      try {
        lastRun = now();
        const missing = findMissing({ listOutput: list(), chrome: chrome(), plugin: plugin() });
        const keys = missing.map((m) => m.key);
        if (!missing.length) {
          if (state.notified?.length) store.write({ ...state, notified: [] });
          return;
        }
        const date = checkDue({ state, missingKeys: keys, now: t });
        if (!date) return;
        const { channel } = await client.conversations.open({ users: config.ownerId });
        await client.chat.postMessage({ channel: channel.id, text: setupMessage(config.ownerName, missing) });
        store.write({ ...state, notified: keys, mondayDate: mondayDue ? date : state.mondayDate });
        log(`[setup-check] DMed ${config.ownerName}: missing ${keys.join(', ')}`);
      } catch (err) {
        log(`[setup-check] failed: ${err.message}`);
      } finally {
        busy = false;
      }
    },
  };
}
