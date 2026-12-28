// Runs one headless Claude Code turn and streams progress back.
// Resolves with { ok, text, sessionStarted, costUsd, denials, timedOut, stopped }.
// onSessionStart fires once, as soon as Claude Code confirms the session exists.
// Never rejects: every failure becomes an { ok: false } result so the caller
// always has something to post back to Slack.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describeTool } from './format.js';
import { GUEST_TOOLS, WEB_TOOLS } from './slack-guard.js';

// Windows can't spawn npm's claude.cmd without a shell (and a shell would let Slack text
// inject commands), so an npm install resolves to [node, the package's own entry point].
export function windowsClaude(found, nodeBin = process.execPath) {
  const exe = found.find((p) => /\.exe$/i.test(p));
  if (exe) return exe;
  for (const shim of found) {
    const pkg = path.join(path.dirname(shim), 'node_modules', '@anthropic-ai', 'claude-code');
    try {
      const { bin } = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8'));
      const entry = path.join(pkg, typeof bin === 'string' ? bin : bin.claude);
      return /\.(c|m)?js$/i.test(entry) ? [nodeBin, entry] : entry;
    } catch {}
  }
  return 'claude.exe';
}

// `bin` is the claude executable, or [executable, ...leading args] (e.g. [node, cli.js] on Windows).
// Never spawned through a shell: the prompt is Slack text and must stay a plain argument.
const spawnBin = (bin, args, opts) => {
  const [cmd, ...pre] = [].concat(bin);
  return spawn(cmd, [...pre, ...args], { ...opts, windowsHide: true });
};

// On Windows, kill() only ends claude itself; taskkill /T also ends the tools it started.
export function killTree(child, signal = 'SIGTERM') {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill());
  } else {
    child.kill(signal);
  }
}

// Commands a Slack-driven run may never use: they could stop the bot that's running it.
// Only commands aimed at the bot itself (its launchd label, node/claude processes) are blocked,
// so runs can still schedule their own launchd jobs.
export const SELF_PROTECT = [
  'Bash(*com.mitchell.ai-mitchell*)', 'Bash(launchctl reboot*)', 'Bash(launchctl bootout gui/501)', 'Bash(launchctl bootout user/501)',
  'Bash(pkill*node*)', 'Bash(pkill*claude*)', 'Bash(pkill*ai-mitchell*)', 'Bash(killall*node*)', 'Bash(killall*claude*)', 'Bash(*bin/install.sh*)',
  'Bash(taskkill*)', 'Bash(schtasks*)', 'Bash(*Stop-Process*)', 'Bash(*Unregister-ScheduledTask*)', 'Bash(*install.ps1*)',
];

// Limited guest runs (guests.json `limited`): dontAsk denies every tool not listed here, so no shell, files,
// browser, code or Slack sends. Slack search is public channels only; channel and thread reads go through
// bin/slack-guard.js, which refuses DMs, group DMs and private channels the asker isn't in, and also gates
// the Google and Melius tools (GUEST_TOOLS in src/slack-guard.js).
export const READER_TOOLS = ['slack_search_public', 'slack_read_channel', 'slack_read_thread', 'slack_search_users', 'slack_read_user_profile']
  .map((t) => `mcp__claude_ai_Slack__${t}`)
  .concat(GUEST_TOOLS, WEB_TOOLS, ['mcp__claude_ai_Melius', 'mcp__attio', 'mcp__lumen', 'mcp__shownroom', 'mcp__render', 'ToolSearch', 'Read', 'Grep']);
export const READER_DENY = ['Bash', 'Glob', 'Write', 'Edit', 'NotebookEdit', 'Agent', 'Task', 'Skill', 'ListMcpResourcesTool', 'ReadMcpResourceTool'];
const guard = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'slack-guard.js');
const shareCreated = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'share-created.js');
const attio = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'attio-mcp.js');
const render = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'render-mcp.js');
// MCP config for limited runs: read-only Attio (the server reads the key itself, so none is written here), plus
// the owner's Lumen and ShownRoom servers, which `--setting-sources local` would otherwise leave out. Only their
// type and url are copied (they sign in with OAuth); the guard keeps them read only. With the thread's outbox,
// bin/render-mcp.js lets the run make image files (HTML to PNG, saved media) that are posted in the thread.
export function readerMcp(file = path.join(os.homedir(), '.claude.json'), outbox = '') {
  let user = {};
  try {
    user = JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers || {};
  } catch {}
  const shared = Object.fromEntries(['lumen', 'shownroom'].filter((n) => user[n]?.url).map((n) => [n, { type: user[n].type || 'http', url: user[n].url }]));
  return JSON.stringify({ mcpServers: { attio: { command: process.execPath, args: [attio] }, ...(outbox ? { render: { command: process.execPath, args: [render, outbox] } } : {}), ...shared } });
}
export const readerSettings = () => JSON.stringify({
  hooks: {
    PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: `"${process.execPath}" "${guard}"`, timeout: 30 }] }],
    // Files the run makes are shared with the guests (bin/share-created.js).
    PostToolUse: [{ matcher: 'mcp__claude_ai_Google_Drive__(create_file|copy_file)', hooks: [{ type: 'command', command: `"${process.execPath}" "${shareCreated}"`, timeout: 90 }] }],
  },
});

// Environment for every Slack-driven run.
// - Headless -p runs end when the model stops talking, so a background task would never report back.
// - Parallel runs each start their own Playwright MCP; without isolation they fight over one browser profile
//   ("Browser is already in use"). Logged-in browsing goes through Claude in Chrome instead.
export const RUN_ENV = { AI_SLACK_BOT: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', BASH_DEFAULT_TIMEOUT_MS: '600000', PLAYWRIGHT_MCP_ISOLATED: 'true' };

export function buildArgs({ prompt, sessionId, resume, model, permissionMode, systemPrompt, maxBudgetUsd, chrome = false, disallowedTools = [], settings, mcpConfig, extraArgs = '' }) {
  // No model means Claude Code's own default (whatever `claude` uses in a terminal).
  // A prompt starting with "-" would be parsed as a CLI option, so lead with a newline.
  const safePrompt = /^\s*-/.test(prompt) ? `\n${prompt}` : prompt;
  const args = ['-p', safePrompt, '--output-format', 'stream-json', '--verbose', ...(model ? ['--model', model] : [])];
  if (permissionMode === 'bypassPermissions') args.push('--dangerously-skip-permissions');
  else args.push('--permission-mode', permissionMode);
  args.push(...(resume ? ['--resume', sessionId] : ['--session-id', sessionId]));
  if (systemPrompt) args.push('--append-system-prompt', systemPrompt);
  if (maxBudgetUsd) args.push('--max-budget-usd', String(maxBudgetUsd));
  // -p runs skip Claude in Chrome unless asked, so the bot couldn't browse as the owner like a terminal session can.
  if (chrome) args.push('--chrome');
  if (disallowedTools.length) args.push('--disallowedTools', ...disallowedTools);
  if (settings) args.push('--settings', settings);
  if (mcpConfig) args.push('--mcp-config', mcpConfig);
  args.push(...extraArgs.split(' ').filter(Boolean));
  return args;
}

// Claude runs in progress from any caller (tasks, the lessons DM, add-ons), so nothing restarts the bot under one.
let active = 0;
export const activeRuns = () => active;

export function runClaude({ bin, cwd, timeoutMin, onProgress, onSessionStart, env, ...argOpts }) {
  const args = buildArgs(argOpts);
  let child;
  const result = { ok: false, text: '', sessionStarted: false, costUsd: 0, denials: [], timedOut: false, stopped: false };

  const promise = new Promise((resolve) => {
    let settled = false;
    let ticker;
    let stdoutBuf = '';
    let stderr = '';
    let lastText = '';
    let activeMs = 0;
    let lastTick = Date.now();

    let counted = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (counted) active--;
      clearInterval(ticker);
      if (!result.text) {
        result.text = lastText || (stderr.trim()
          ? `Claude Code exited with an error:\n\`\`\`\n${stderr.trim().slice(-1500)}\n\`\`\``
          : 'Claude Code exited without a reply.');
      }
      resolve(result);
    };

    try {
      child = spawnBin(bin, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
      active++;
      counted = true;
    } catch (err) {
      result.text = `Could not start Claude Code: ${err.message}`;
      return finish();
    }

    // Count only time the computer was awake, so a laptop nap doesn't trip the timeout.
    ticker = setInterval(() => {
      const now = Date.now();
      activeMs += Math.min(now - lastTick, 20_000);
      lastTick = now;
      if (activeMs > timeoutMin * 60_000 && !result.timedOut) {
        result.timedOut = true;
        killTree(child);
        setTimeout(() => killTree(child, 'SIGKILL'), 10_000).unref();
      }
    }, 5_000);

    child.stdout.on('data', (d) => {
      stdoutBuf += d;
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'system' && ev.subtype === 'init' && !result.sessionStarted) {
          result.sessionStarted = true;
          onSessionStart?.(); // lets the caller persist it now, so a crash mid-run resumes instead of re-creating
        }
        if (ev.type === 'assistant') {
          for (const c of ev.message?.content ?? []) {
            if (c.type === 'tool_use') onProgress?.(describeTool(c.name, c.input));
            if (c.type === 'text' && c.text?.trim()) lastText = c.text.trim();
          }
        }
        if (ev.type === 'result') {
          result.ok = !ev.is_error && ev.subtype === 'success';
          result.text = (ev.result || '').trim() || lastText;
          result.costUsd = ev.total_cost_usd || 0;
          result.denials = ev.permission_denials || [];
          if (!result.ok && ev.subtype && ev.subtype !== 'success') {
            result.text = `${result.text ? `${result.text}\n\n` : ''}(Claude Code stopped: ${[ev.subtype, ...(ev.errors || [])].join(': ')})`;
          }
        }
      }
    });
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-8000); });
    child.on('error', (err) => { result.text = `Could not start Claude Code: ${err.message}`; finish(); });
    child.on('close', finish);
  });

  return {
    promise,
    stop: () => { result.stopped = true; killTree(child); },
  };
}

// A quick (~3s) guess at how long a task will take (for the Slack status line) and how hard it is
// (to pick the model). Sonnet with calibration anchors; Haiku guessed wildly (90 min to send one message).
// Resolves to { minutes, model } where model is 'opus' | 'sonnet' | null. Never rejects.
const ESTIMATE_PROMPT = [
  'An AI agent (Claude Code) with full access to the user\'s computer, repos, CLIs, Slack and Google will do the task below. It works fast: it reads and searches in seconds and runs tools back to back.',
  'Typical times: answer a question, look something up, or check status across Slack, calendar, email or a database: 1 min. Gather info and send or post a message: 2-3 min. Small code change with tests, push and deploy: 5-10 min. Bigger feature or a bulk data cleanup: 15-30 min. Only huge multi-repo projects take longer. When unsure, guess lower.',
  'Then pick the model. opus: changing code or a bot, building or fixing anything, multi-step work across tools, data cleanup or analysis, writing that has to be good (scripts, docs, copy), anything with images or video. sonnet: a question, a lookup, a status check, sending or scheduling a message, a quick edit to a doc or post.',
  'Reply with only the whole number of minutes and the model, like: 3 sonnet',
  '',
  'Task:',
  '',
].join('\n');

// "take 4 hours", "spend 90 min", "for 2 hrs": a run length the owner asked for, in minutes (max 12h), or null.
export function requestedMinutes(text) {
  const m = String(text ?? '').match(/\b(?:take|spend|run|work|go|for|up to)\s+(?:about\s+|around\s+|at least\s+)?(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m)\b/i);
  if (!m) return null;
  const n = Number(m[1]) * (/^h/i.test(m[2]) ? 60 : 1);
  return n > 0 ? Math.min(Math.round(n), 720) : null;
}

export function parseEstimate(text) {
  const s = String(text ?? '');
  const n = Number(s.match(/\d+/)?.[0]);
  const model = s.match(/\b(opus|sonnet)\b/i)?.[1]?.toLowerCase() || null;
  // Past an hour a guess isn't useful, and it tends to run high.
  return { minutes: n > 0 ? Math.min(n, 60) : null, model };
}

// One quick tool-less, MCP-less answer from Claude (no session kept). Resolves to the text, or null.
export function askClaude({ bin, prompt, model = 'sonnet', timeoutMs = 45_000 }) {
  active++;
  return new Promise((resolve) => {
    let out = '';
    let child;
    const args = ['-p', prompt, '--model', model, '--output-format', 'json', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', '', '--tools', ''];
    try {
      child = spawnBin(bin, args, { cwd: os.tmpdir(), env: process.env, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return resolve(null);
    }
    const timer = setTimeout(() => { killTree(child, 'SIGKILL'); resolve(null); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        resolve(String(JSON.parse(out).result ?? ''));
      } catch {
        resolve(null);
      }
    });
  }).finally(() => { active--; });
}

export async function estimateTask({ bin, task, timeoutMs = 45_000 }) {
  return parseEstimate(await askClaude({ bin, prompt: ESTIMATE_PROMPT + task, timeoutMs }));
}
