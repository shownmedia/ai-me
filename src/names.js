// Names that keep going out misspelled (NAME_FIXES in .env). Call transcripts hear a client's name as
// another word and the model copies it, so the bot corrects the spelling in everything it posts and
// tells every run the right one.

// `Wrong:Right,Wrong:Right` -> [[wrong, right]]. Case is kept: only the wrong spelling exactly as written is fixed.
export function parseNameFixes(raw = '') {
  return String(raw || '')
    .split(',')
    .map((p) => p.split(':').map((s) => s.trim()))
    .filter(([wrong, right]) => wrong && right && wrong !== right);
}

// Swaps each wrong spelling for the right one, whole words only and case-sensitive, so "Kite" is fixed
// and "fly a kite" is not. Links, mentions, channel tags and inline code stay exactly as they are;
// fenced blocks are fixed too, since that is where drafted messages go.
export function fixNames(text, fixes = []) {
  if (typeof text !== 'string' || !fixes.length) return text;
  return text
    .split(/(`[^`\n]+`|<[@#!][^>]*>|https?:\/\/[^\s|>)]+)/)
    .map((part, i) =>
      i % 2
        ? part
        : fixes.reduce(
            (s, [wrong, right]) => s.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${wrong.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`, 'gu'), () => right),
            part,
          ),
    )
    .join('');
}

// The same rule for a run's system prompt ('' with no fixes): what the bot posts is fixed above, but
// drafts, docs and messages a run sends through its own tools never pass through the bot.
export function namesPrompt(fixes = []) {
  if (!fixes.length) return '';
  return `Spelling: call transcripts and notes get these names wrong. Always write ${fixes.map(([wrong, right]) => `"${right}" (never "${wrong}")`).join(', ')}, in everything you write or send.`;
}
