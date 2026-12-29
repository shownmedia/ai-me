// Claude writes GitHub markdown; Slack speaks mrkdwn. Convert the common bits
// and split long replies so nothing gets truncated.

// Slack has no tables: show a markdown table as an aligned monospace block instead.
function tableToBlock(lines) {
  const rows = lines
    .filter((l) => !/^\s*\|?\s*:?-{2,}/.test(l))
    .map((l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim().replace(/\*\*(.+?)\*\*/g, '$1')));
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => (r[i] || '').length)));
  return '```\n' + rows.map((r) => r.map((c, i) => (c || '').padEnd(widths[i])).join('  ').trimEnd()).join('\n') + '\n```';
}

function convertProse(part) {
  // Pull tables out first so the inline rules below don't touch them.
  const lines = part.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; ) {
    if (/^\s*\|.*\|\s*$/.test(lines[i]) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || '')) {
      const table = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) table.push(lines[i++]);
      out.push({ code: tableToBlock(table) });
    } else out.push(lines[i++]);
  }
  return out
    .map((l) =>
      typeof l === 'object'
        ? l.code
        : l
            // A url copied out of a Slack link can carry its old label ("url|Label"): drop it, or the link won't render.
            .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s|]+)(?:\|[^)]*)?\)/g, '<$2|$1>')
            .replace(/^#{1,6}\s+(.+)$/, '*$1*')
            .replace(/\*\*(.+?)\*\*/g, '*$1*')
            .replace(/__(.+?)__/g, '*$1*')
            .replace(/~~(.+?)~~/g, '~$1~')
            .replace(/^(\s*)[-*]\s+/, '$1• '),
    )
    .join('\n');
}

export function toMrkdwn(md) {
  return md
    .split(/(```[\s\S]*?```)/g)
    .map((part) => (part.startsWith('```') ? part.replace(/^```[\w-]*\n/, '```\n') : splitBlocks(convertProse(part))))
    .join('');
}

// No reply is ever one solid block, whatever the model wrote: a paragraph over `max` characters (urls don't
// count) is broken between sentences, with a blank line between the pieces. Words are never changed; bullets,
// quotes and code stay as they are.
const ABBREV = /(?:^|[\s(])(?:e\.g|i\.e|vs|mr|mrs|ms|dr|st|jr|sr|inc|approx|no|[a-z])\.$/i;
export function splitBlocks(text, max = 180) {
  let code = false; // inside a ``` block (tables are turned into one before this runs)
  return String(text ?? '')
    .split('\n')
    .map((line) => {
      if (line.startsWith('```')) code = !code;
      if (code || /^\s*(>|&gt;|\||•|◦|[-*]\s|\d+[.)]\s)/.test(line) || explainingChars(line) <= max) return line;
      // Sentences, never cut inside a link, a tag, inline code or brackets.
      const parts = [];
      let from = 0;
      for (const m of line.matchAll(/<[^>\n]*>|`[^`\n]*`|\([^()\n]*\)|[.!?]["'”’)]*\s+/g)) {
        if (/^[<`(]/.test(m[0])) continue;
        const end = m.index + m[0].length;
        if (ABBREV.test(line.slice(from, m.index + 1))) continue;
        parts.push(line.slice(from, end).trimEnd());
        from = end;
      }
      if (from < line.length) parts.push(line.slice(from));
      const out = [];
      for (const p of parts) {
        const joined = out.length ? `${out[out.length - 1]} ${p}` : '';
        if (joined && explainingChars(joined) <= max) out[out.length - 1] = joined;
        else out.push(p);
      }
      return out.join('\n\n');
    })
    .join('\n');
}

// A channel or person tag inside a link's words breaks the whole link in Slack: keep the tag's name, or drop it.
export function flatLinks(text) {
  return String(text ?? '').replace(/<(https?:[^|>\s]+)\|((?:[^<>]|<[#@!][^>]*>)*)>/g, (whole, url, label) => {
    if (!label.includes('<')) return whole;
    const words = label.replace(/(?:\s+(?:in|on|from|at|by))?\s*<[#@!][^>|]*>/g, '').replace(/<[#@!][^>|]*\|([^>]*)>/g, '$1').trim().replace(/^['’]s\s+/, '');
    return `<${url}|${words || 'this message'}>`;
  });
}

// Splits long replies on line breaks. A code block cut in two is closed at the end of one
// message and reopened at the start of the next, so both halves still render as code.
export function chunk(text, max = 3500) {
  const out = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max - 4);
    if (cut < max * 0.5) cut = max - 4;
    let piece = rest.slice(0, cut);
    rest = rest.slice(cut).replace(/^\n/, '');
    if ((piece.match(/```/g) || []).length % 2) {
      piece += '\n```';
      rest = '```\n' + rest;
    }
    out.push(piece);
  }
  if (rest.trim()) out.push(rest);
  return out;
}

// EDIT_IN_PLACE: a thread's one bot message gets each new answer added under what it already says.
// When that won't fit in one Slack message, the old text stays as it was and the answer goes in new
// message(s); the last one becomes the message later answers are added to.
export function editedReply(base, answer, max = 3500) {
  const full = base ? `${base}\n\n${answer}` : answer;
  if (full.length <= max) return { edit: full, extra: [] };
  const parts = chunk(answer, max);
  return base ? { edit: base, extra: parts } : { edit: parts[0], extra: parts.slice(1) };
}

// EDIT_IN_PLACE: status, revisions and small follow-ups edit the thread's one message, but a finished
// deliverable gets a new message (edits don't notify). The run asks for one with a first line `[new]`;
// a Google Doc/Drive file the message didn't link yet counts as finished too.
const NEW_MARK = /^\s*\[new\]\s*\n?/i;
const DRIVE_ID = /https?:\/\/(?:docs|drive)\.google\.com\/\S*?(?:\/d\/|[?&]id=|\/folders\/)([\w-]{20,})/g;
export function newMessage(text, base = '') {
  const s = String(text ?? '');
  if (NEW_MARK.test(s)) return { text: s.replace(NEW_MARK, ''), fresh: true };
  const seen = new Set([...String(base).matchAll(DRIVE_ID)].map((m) => m[1]));
  return { text: s, fresh: [...s.matchAll(DRIVE_ID)].some((m) => !seen.has(m[1])) };
}

// How much of a reply is the bot explaining itself: everything outside code blocks, quoted lines
// and table rows (drafted messages, copy-paste text and requested data live in those). Used to send an over-long reply back once.
export function explainingChars(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, '')
    .split('\n')
    .filter((l) => !/^\s*(>|&gt;|\|)/.test(l))
    .join('\n')
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2')
    .replace(/\[([^\]]+)\]\(https?:[^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim().length;
}

// The tools a run was denied, each once, for the log line (never shown in Slack).
export function deniedTools(denials = []) {
  return [...new Set(denials.map((d) => d?.tool_name).filter(Boolean))].join(', ');
}

export function describeTool(name, input = {}) {
  const short = (s, n = 80) => {
    const t = String(s ?? '').replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
  };
  const file = (p) => short(String(p ?? '').replace(/^\/Users\/[^/]+\//, '~/'), 70);
  switch (name) {
    case 'Bash': return `Running \`${short(input.description || input.command, 70)}\``;
    case 'Read': return `Reading ${file(input.file_path)}`;
    case 'Edit':
    case 'Write': return `Editing ${file(input.file_path)}`;
    case 'Grep':
    case 'Glob': return `Searching for ${short(input.pattern, 50)}`;
    case 'WebFetch':
    case 'WebSearch': return `Looking up ${short(input.query || input.url, 60)}`;
    case 'Agent':
    case 'Task': return `Delegating: ${short(input.description, 60)}`;
    default: return `Using ${name.replace(/^mcp__[^_]+__/, '')}`;
  }
}

// Lowercases prose but leaves code, links, mentions and channel tags exactly as they are,
// since changing their case would break them.
export function lowercase(text) {
  return String(text ?? '')
    .split(/(```[\s\S]*?```|`[^`\n]*`|<[^>\s]+>|https?:\/\/\S+)/)
    .map((part, i) => (i % 2 ? part : part.toLowerCase()))
    .join('');
}

// `label|url;label|url` -> [{ label, url }]. Entries without a url are dropped.
export function parseLinks(spec = '') {
  return String(spec || '')
    .split(';')
    .map((part) => {
      const i = part.lastIndexOf('|');
      return { label: part.slice(0, i).trim(), url: part.slice(i + 1).trim() };
    })
    .filter((l) => /^https?:\/\//.test(l.url))
    .map((l) => ({ label: l.label || l.url, url: l.url }));
}

// One link stays a bare link; several become a bulleted list. An intro, if set, goes on top.
export function commsText(links, intro = '') {
  const md = links.map((l) => `<${l.url}|${l.label}>`);
  const list = md.length === 1 ? md[0] : md.map((m) => `• ${m}`).join('\n');
  return intro ? `${intro}\n${list}` : list;
}

// `!comms` only counts as the command when the message is just that: the command, optionally the
// people to remind, and optionally which reminder (`dm` / `thread`). A sentence that merely mentions
// !comms ("can you change how !comms works") is a normal ask, not the command.
// Returns { users, kind } (kind: 'dm' | 'thread' | null for "work it out") or null.
export function parseComms(text = '', botUserId = '') {
  let rest = String(text || '')
    .replace(/\s*\*Sent using\* <@\w+(\|[^>]*)?>\s*$/, '')
    .replace(botUserId ? new RegExp(`<@${botUserId}(\\|[^>]*)?>`, 'g') : /$^/, ' ')
    .trim();
  const m = rest.match(/^!comms\b([\s\S]*)$/i);
  if (!m) return null;
  rest = m[1];
  const users = [...rest.matchAll(/<@(\w+)(\|[^>]*)?>/g)].map((u) => u[1]).filter((u, i, a) => a.indexOf(u) === i);
  const words = rest.replace(/<@\w+(\|[^>]*)?>/g, ' ').toLowerCase().match(/[a-z]+/g) || [];
  const kinds = { dm: 'dm', dms: 'dm', channel: 'dm', channels: 'dm', thread: 'thread', threads: 'thread' };
  if (words.some((w) => !kinds[w])) return null;
  return { users, kind: words.length ? kinds[words[words.length - 1]] : null };
}

// The !comms reply. In a DM or group DM the nudge is "take this to a channel"; in a channel it is
// "reply in threads". Tagged people are greeted by name, and with one link the reminder itself is the link.
export function commsReply({ users = [], kind = null, channel = '', channelType = '' }, comms) {
  const k = kind || (channelType === 'im' || channelType === 'mpim' || String(channel).startsWith('D') ? 'dm' : 'thread');
  const { text, links } = comms[k];
  const hey = users.length ? `Hey ${users.map((u) => `<@${u}>`).join(' ')}, quick reminder that` : 'Hey, quick reminder that';
  if (!links.length) return `${hey} ${text}`;
  if (links.length === 1) return `${hey} <${links[0].url}|${text}>`;
  return commsText(links, `${hey} ${text}`);
}

// Threads that got new replies since `since` (a Slack ts) and are not tracked yet. Live events can be
// lost while the machine is offline; channel history only lists thread parents, so a reply tagging the
// bot in a thread it has never been in would otherwise never be seen.
export function threadsWithNewReplies(msgs = [], since, tracked = () => false) {
  return msgs.filter((m) => m.reply_count && Number(m.latest_reply) > Number(since) && !tracked(m.ts)).map((m) => m.ts);
}

// Guest threads (guests.json): the entry for a thread, and whether a given user may task the bot there.
export function guestThread(guests, channel, threadTs) {
  return (Array.isArray(guests) ? guests : []).find((g) => g.channel === channel && g.thread_ts === threadTs) || null;
}
// An entry with `anywhere: true` (and no channel) lets its users task the bot in any DM, channel or thread,
// read-only only: without `limited` it is ignored, since nothing else scopes a run started anywhere.
export function guestFor(guests, channel, threadTs, user) {
  const g = threadTs ? guestThread(guests, channel, threadTs) : null;
  if (g) return (g.users || []).includes(user) ? g : null;
  // `full: true` + `channel`: those users get the owner's full tools anywhere in that channel (no scope).
  const f = (Array.isArray(guests) ? guests : []).find((e) => e.full && e.channel === channel && !e.thread_ts && (e.users || []).includes(user));
  if (f) return f;
  return (Array.isArray(guests) ? guests : []).find((e) => e.anywhere && e.limited && (e.users || []).includes(user)) || null;
}
