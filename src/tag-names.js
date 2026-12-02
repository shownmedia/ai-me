// TAG_NAMES=1 (ShownRunner, Mitchell 2026-12-02: "whenever it says someone's name it MUST tag them"):
// every message the bot writes has a teammate's plain name turned into a real Slack tag, in code, so it
// never depends on the model remembering. Only people on the workspace's own team (no guests, bots or
// Slack Connect users), only capitalized names, and a first name only when one teammate has it.
// Shared (Slack Connect) channels get full names only, since a client can share a teammate's first name.
// TAG_NAMES_SKIP lists ids or names that are never tagged (an explicit <@id> already written is left alone).

// First names that are also everyday words: mid-sentence a capital means the name ("said Will is out"),
// but at a sentence start ("Will do") only the full name is tagged.
const WORDS = new Set('will mark may june april august grant chase hope faith joy rose art bill frank sky summer max page ray rich sunny guy pat sue jack bob dawn autumn angel crystal eve ivy lane reed wade drew gene sandy holly iris ruby amber jade pearl miles dean young sage river storm penny cash don hunter mason carter tanner cole lee kit'.split(' '));
const DAYS = new Set('monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december i'.split(' '));
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// users: [{ id, name }] for the teammates who can be tagged. skip: ids or names (full or first) never tagged.
export function buildDirectory(users, skip = []) {
  const no = new Set(skip.map((s) => String(s).trim().toLowerCase()).filter(Boolean));
  const full = new Map();
  const firstCount = new Map();
  const first = new Map();
  for (const u of users) {
    const name = String(u.name || '').trim().replace(/\s+/g, ' ');
    if (!name) continue;
    const f = name.split(' ')[0].toLowerCase();
    firstCount.set(f, (firstCount.get(f) || 0) + 1);
    if (no.has(u.id.toLowerCase()) || no.has(name.toLowerCase()) || no.has(f)) continue;
    if (name.includes(' ')) full.set(name.toLowerCase(), u.id);
    if (f.length >= 3) first.set(f, u.id);
  }
  for (const f of [...first.keys()]) if (firstCount.get(f) > 1) first.delete(f);
  return { full, first };
}

// Turns plain names into <@id>. Code, links, existing tags and channel refs are left exactly as written.
export function tagNames(text, dir, { firstNames = true } = {}) {
  if (!text || !dir || (!dir.full.size && !dir.first.size)) return text;
  const fulls = [...dir.full.keys()].sort((a, b) => b.length - a.length).map(esc);
  const re = new RegExp(`(?<![\\w@/.-])(${[...fulls, '[A-Za-z]+(?:-[A-Za-z]+)*'].join('|')})(?![\\w-])`, 'gi');
  const out = String(text)
    .split(/(```[\s\S]*?```|`[^`\n]*`|<[^>\n]+>|https?:\/\/\S+|\S+@\S+\.\S+)/)
    .map((part, i) => {
      if (i % 2) return part;
      return part.replace(re, (m, _g, at, s) => {
        if (!/^[A-Z]/.test(m)) return m;
        const lower = m.toLowerCase();
        if (dir.full.has(lower)) return `<@${dir.full.get(lower)}>`;
        if (!firstNames || !dir.first.has(lower)) return m;
        if (WORDS.has(lower) && /(^|[.!?:\n]\s*|[*_>•-]\s*)$/.test(s.slice(0, at).replace(/^[\s\S]*\n(?=[^\n]*$)/, '\n'))) return m;
        // "Tom Hanks" is someone else when Tom Hanks isn't a teammate: leave it.
        const next = /^\s+([A-Z][\w'-]*)/.exec(s.slice(at + m.length));
        if (next && !DAYS.has(next[1].toLowerCase())) return m;
        return `<@${dir.first.get(lower)}>`;
      });
    })
    .join('');
  // "<@U1> Tom" after tagging reads "<@U1> <@U1>": one tag is enough.
  return out.replace(/<@(U[A-Z0-9]+)>(?:,?\s+(?:and\s+)?<@\1>)+/g, '<@$1>');
}

// Returns (text, channel) => Promise<text> for a Bolt client. The directory is read once and kept for 6h;
// any Slack error leaves the text as it was.
export function createTagger(client, { skip = [], log = () => {} } = {}) {
  let dir = null;
  let at = 0;
  let loading = null;
  const shared = new Map();
  async function load() {
    const team = (await client.auth.test()).team_id;
    const users = [];
    let cursor;
    do {
      const r = await client.users.list({ limit: 1000, cursor });
      for (const u of r.members || []) {
        if (u.deleted || u.is_bot || u.id === 'USLACKBOT' || u.is_restricted || u.is_ultra_restricted) continue;
        if (team && u.team_id && u.team_id !== team) continue;
        users.push({ id: u.id, name: u.real_name || u.profile?.real_name || '' });
      }
      cursor = r.response_metadata?.next_cursor;
    } while (cursor);
    dir = buildDirectory(users, skip);
    at = Date.now();
    log(`[tags] ${dir.full.size} teammates, ${dir.first.size} unique first names`);
  }
  async function isShared(channel) {
    if (!channel || /^[DU]/.test(channel)) return false;
    if (!shared.has(channel)) {
      const c = (await client.conversations.info({ channel })).channel || {};
      shared.set(channel, Boolean(c.is_ext_shared || c.is_shared || c.is_org_shared || c.is_pending_ext_shared));
    }
    return shared.get(channel);
  }
  return async (text, channel) => {
    try {
      if (!dir || Date.now() - at > 6 * 3600e3) await (loading ||= load().finally(() => (loading = null)));
      return tagNames(text, dir, { firstNames: !(await isShared(channel)) });
    } catch (err) {
      log(`[tags] left the names as written: ${err.data?.error || err.message}`);
      return text;
    }
  };
}
