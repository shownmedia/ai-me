// One run per Slack thread across programs on the same machine (THREAD_LOCK_DIR). ShownRunner's call-setter job
// and this bot both answer scheduling threads; on 2026-12-01 they answered one Delphi thread at the same minute and
// offered the client different times. Each holder writes <channel>_<thread ts>.<owner> with its pid in it; a thread
// another live holder has waits for it, and the run that starts after reads the thread fresh. Unset dir = off.
import fs from 'node:fs';
import path from 'node:path';

const OWNER = 'engine';
const base = (k) => k.replace(':', '_');

function alive(pid) {
  if (!Number(pid)) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// True when a live process other than this bot holds thread k ("C…:ts").
export function heldElsewhere(dir, k) {
  if (!dir) return false;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return false;
  }
  const prefix = `${base(k)}.`;
  return names.some((n) => {
    if (!n.startsWith(prefix) || n.slice(prefix.length) === OWNER) return false;
    try {
      return alive(fs.readFileSync(path.join(dir, n), 'utf8').trim());
    } catch {
      return false;
    }
  });
}

export function take(dir, k) {
  if (!dir) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${base(k)}.${OWNER}`), String(process.pid));
  } catch {}
}

export function release(dir, k) {
  if (!dir) return;
  try {
    fs.unlinkSync(path.join(dir, `${base(k)}.${OWNER}`));
  } catch {}
}

// An ask tagged by an edit: the other program may already have answered its untagged first version. Mathias added
// the tag to a reply under a ShownRunner call offer that the call-setter was already answering, and both posted
// times (2026-12-07). The other program marks each message it takes as <dir>/taken/<channel>_<ts>; no marker means
// it never had the ask, so the bot answers.
export function takenElsewhere(dir, channel, asksTs) {
  return Boolean(dir && asksTs.length && asksTs.every((ts) => fs.existsSync(path.join(dir, 'taken', `${channel}_${ts}`))));
}

// True when the bot (botUserId, the Slack user both programs post as) has a message in the thread newer than every ask.
export function repliedAfter(messages, botUserId, asksTs) {
  if (!botUserId || !asksTs.length) return false;
  const newest = Math.max(...asksTs.map(Number));
  return (messages || []).some((m) => m.user === botUserId && !m.subtype && Number(m.ts) > newest);
}
