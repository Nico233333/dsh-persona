/**
 * Portraits (立绘): several images per card, one per expression, switched by
 * what the character just said and its current mood.
 *
 * Layout under the persona data directory: `portraits/<cardId>.json`, holding
 * `{ items: [{ id, label, keys, image }] }` where `image` is an `img:` ref into
 * the shared image store. The first item is the default expression.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CARD_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_ITEMS = 24;

/** Common expression labels and the words that suggest them. */
export const EXPRESSION_PRESETS = {
  开心: ['笑', '开心', '高兴', '欢喜', '雀跃', '嘻嘻', '哈哈'],
  生气: ['生气', '怒', '瞪', '哼', '恼', '不悦'],
  难过: ['哭', '泪', '难过', '伤心', '哽咽', '低落'],
  害羞: ['脸红', '害羞', '羞', '别过脸', '低下头'],
  惊讶: ['惊', '愣住', '诶', '睁大', '怔'],
  平静: ['平静', '淡淡', '沉默'],
};

/** @param {unknown} value @param {number} max */
function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/** Keys an item reacts to: its own, else the preset for its label, plus the label itself. */
export function expressionKeys(item) {
  const own = Array.isArray(item?.keys) ? item.keys.filter((key) => typeof key === 'string' && key.trim().length > 0) : [];
  const label = text(item?.label, 20);
  const base = own.length > 0 ? own : (EXPRESSION_PRESETS[label] ?? []);
  return [...new Set([label, ...base].filter((key) => key.length > 0))];
}

/** @param {any} item */
export function normalizePortrait(item) {
  if (item === null || typeof item !== 'object') return null;
  const image = text(item.image, 80);
  if (!/^img:[a-z0-9-]{1,60}$/i.test(image)) return null;
  const keys = (Array.isArray(item.keys) ? item.keys : typeof item.keys === 'string' ? item.keys.split(/[,，、]/u) : [])
    .filter((key) => typeof key === 'string').map((key) => key.trim()).filter(Boolean).slice(0, 24);
  return {
    id: /^p-[a-z0-9-]{1,40}$/.test(item.id ?? '') ? item.id : `p-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    label: text(item.label, 20) || '默认',
    keys,
    image,
  };
}

/**
 * The lines one speaker said in a group reply (`名字：…` blocks); the whole
 * reply when no line names a speaker.
 * @param {string} reply
 * @param {string[]} names member names (full or short).
 * @param {string} name this speaker.
 */
export function speakerText(reply, names, name) {
  const lines = String(reply ?? '').split('\n');
  const speakerOf = (line) => names.find((candidate) => candidate.length > 0 && new RegExp(`^\\s*${candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[：:]`).test(line));
  if (!lines.some((line) => speakerOf(line) !== undefined)) return String(reply ?? '');
  let current = null;
  const own = [];
  for (const line of lines) {
    const speaker = speakerOf(line);
    if (speaker !== undefined) current = speaker;
    if (current === name) own.push(line);
  }
  return own.join('\n');
}

/**
 * Pick the expression for one character: the item whose keys appear most in
 * what it just said; else the one matching its mood; else the default (first).
 * @param {Array<ReturnType<typeof normalizePortrait>>} items
 * @param {{ replyText?: string, mood?: string }} context
 * @returns {ReturnType<typeof normalizePortrait>|null}
 */
export function pickExpression(items, context = {}) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (list.length === 0) return null;
  const reply = String(context.replyText ?? '');
  let best = null;
  let bestScore = 0;
  if (reply.length > 0) {
    for (const item of list) {
      let score = 0;
      for (const key of expressionKeys(item)) {
        let at = reply.indexOf(key);
        while (at !== -1) {
          score += 1;
          at = reply.indexOf(key, at + key.length);
        }
      }
      if (score > bestScore) {
        best = item;
        bestScore = score;
      }
    }
  }
  if (best !== null) return best;
  const mood = String(context.mood ?? '').trim();
  if (mood.length > 0) {
    const byMood = list.find((item) => expressionKeys(item).some((key) => mood.includes(key) || key.includes(mood)));
    if (byMood !== undefined) return byMood;
  }
  return list[0];
}

export class PortraitStore {
  /** @param {string} root persona data directory. */
  constructor(root) {
    this.dir = join(root, 'portraits');
    mkdirSync(this.dir, { recursive: true });
  }

  /** @param {string} cardId */
  path(cardId) {
    if (!CARD_ID_PATTERN.test(String(cardId))) throw new Error('卡片 id 无效');
    return join(this.dir, `${cardId}.json`);
  }

  /** @param {string} cardId @returns {Array<ReturnType<typeof normalizePortrait>>} */
  list(cardId) {
    try {
      const raw = JSON.parse(readFileSync(this.path(cardId), 'utf8'));
      return (Array.isArray(raw?.items) ? raw.items : []).map(normalizePortrait).filter(Boolean).slice(0, MAX_ITEMS);
    } catch {
      return [];
    }
  }

  /** Replace the whole list (edits, reorder, removal). @param {string} cardId @param {any[]} items */
  save(cardId, items) {
    const list = (Array.isArray(items) ? items : []).map(normalizePortrait).filter(Boolean).slice(0, MAX_ITEMS);
    const file = this.path(cardId);
    if (list.length === 0) {
      rmSync(file, { force: true });
      return [];
    }
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ items: list }, null, 2)}\n`, 'utf8');
    renameSync(temp, file);
    return list;
  }

  /** Append one uploaded image. @param {string} cardId @param {{ label?: string, image: string }} item */
  add(cardId, item) {
    const items = this.list(cardId);
    if (items.length >= MAX_ITEMS) throw new Error(`每张卡最多 ${MAX_ITEMS} 张立绘`);
    return this.save(cardId, [...items, { label: item.label, keys: [], image: item.image }]);
  }

  /** @param {string} cardId */
  forgetCard(cardId) {
    try { rmSync(this.path(cardId), { force: true }); } catch { /* invalid id */ }
  }
}
