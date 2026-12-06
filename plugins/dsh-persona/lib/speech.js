/**
 * Read-aloud planning for character replies: split a reply into segments per
 * speaker (group chats name the speaker at the start of a line), and keep only
 * what is said aloud when asked (quoted lines; narration and stage directions
 * in brackets or asterisks are dropped).
 *
 * Synthesis itself happens in the browser (Web Speech API) with a voice the
 * user picked per character on that device.
 */

const QUOTES = /[「“"『]([^「」“”"『』]{1,400})[」”"』]/gu;

/** Strip Markdown and stage directions that should never be read. */
export function speakable(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*[^*\n]{1,200}\*/g, ' ')
    .replace(/[（(][^（）()\n]{1,200}[）)]/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*]\s+/gm, '')
    .replace(/[_`~>|]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ +([，。：；！？、”」』])/gu, '$1')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

/** The quoted lines of a passage, or null when it has no quotes. */
export function dialogueOnly(text) {
  const lines = [];
  for (const match of String(text ?? '').matchAll(QUOTES)) lines.push(match[1].trim());
  return lines.length > 0 ? lines.join('\n') : null;
}

/**
 * @param {string} reply full assistant reply.
 * @param {Array<{ id: string, name: string }>} members mounted cards.
 * @param {{ dialogue?: boolean }} [options] keep only quoted lines when present.
 * @returns {Array<{ cardId: string|null, name: string, text: string }>}
 */
export function speechPlan(reply, members, options = {}) {
  const list = Array.isArray(members) ? members : [];
  const variants = list.map((member) => {
    const full = String(member.name ?? '').trim();
    const short = full.split(/[（(]/u)[0].trim();
    return { member, names: [...new Set([full, short].filter((name) => name.length > 0))] };
  });
  const speakerOf = (line) => {
    for (const variant of variants) {
      for (const name of variant.names) {
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const match = new RegExp(`^\\s*(?:\\*\\*)?${escaped}(?:\\*\\*)?\\s*[：:]\\s*`).exec(line);
        if (match !== null) return { member: variant.member, rest: line.slice(match[0].length) };
      }
    }
    return null;
  };
  const blocks = [];
  let current = { member: list.length === 1 ? list[0] : null, lines: [] };
  for (const line of String(reply ?? '').split('\n')) {
    const hit = list.length > 1 ? speakerOf(line) : null;
    if (hit !== null) {
      if (current.lines.length > 0) blocks.push(current);
      current = { member: hit.member, lines: [hit.rest] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.length > 0) blocks.push(current);
  const segments = [];
  for (const block of blocks) {
    const raw = block.lines.join('\n');
    const picked = options.dialogue === true ? dialogueOnly(raw) ?? raw : raw;
    const text = speakable(picked).slice(0, 2000);
    if (text.length === 0) continue;
    const last = segments.at(-1);
    const cardId = block.member?.id ?? null;
    if (last !== undefined && last.cardId === cardId) last.text = `${last.text}\n${text}`;
    else segments.push({ cardId, name: block.member?.name ?? '', text });
  }
  return segments.slice(0, 40);
}
