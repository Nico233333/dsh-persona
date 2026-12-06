/**
 * World books (世界书): lore collections shared by several cards.
 *
 * A world book holds entries in the same shape as a card's own lore
 * (`{title, keys, mode, content}`) and is either on for every conversation
 * (`scope: 'global'`) or only for the cards it is bound to (`scope: 'cards'`).
 * Entries are selected with the same keyword rules as card lore and rendered
 * once per prompt, even in a group chat.
 *
 * Layout under the persona data directory: `worldbooks/<id>.json`.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const WORLD_SCOPES = ['global', 'cards'];
const LORE_MODES = ['keyword', 'always', 'off'];
const BOOK_ID_PATTERN = /^wb-[a-z0-9-]{1,60}$/;
const MAX_ENTRIES = 300;
const MAX_BOOKS = 100;
const MAX_CONTENT = 8000;

/** @param {unknown} value @param {number} max */
function text(value, max = MAX_CONTENT) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/** @param {unknown} value @returns {string[]} */
function strings(value) {
  if (typeof value === 'string') return value.split(/[,，、]/u).map((item) => item.trim()).filter(Boolean);
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string').map((item) => item.trim()).filter(Boolean) : [];
}

/** @param {unknown} id */
export function isWorldBookId(id) {
  return typeof id === 'string' && BOOK_ID_PATTERN.test(id);
}

/**
 * Normalize one entry from the editor or an import; null when empty.
 * @param {any} entry
 * @returns {{title: string, keys: string[], mode: string, content: string}|null}
 */
export function normalizeWorldEntry(entry) {
  if (entry === null || typeof entry !== 'object') return null;
  const content = text(entry.content);
  if (content.length === 0) return null;
  const keys = strings(entry.keys).filter((key, index, all) => all.indexOf(key) === index).slice(0, 32);
  const mode = LORE_MODES.includes(entry.mode) ? entry.mode : keys.length > 0 ? 'keyword' : 'always';
  const title = text(entry.title, 80) || keys[0] || '设定';
  return { title, keys, mode, content };
}

/**
 * Normalize a whole book.
 * @param {any} input
 * @param {string} [id]
 */
export function normalizeWorldBook(input, id) {
  const source = input !== null && typeof input === 'object' ? input : {};
  const entries = (Array.isArray(source.entries) ? source.entries : [])
    .map(normalizeWorldEntry)
    .filter(Boolean)
    .slice(0, MAX_ENTRIES);
  return {
    id: id ?? source.id,
    name: text(source.name, 60) || '未命名世界书',
    description: text(source.description, 300),
    enabled: source.enabled !== false,
    scope: WORLD_SCOPES.includes(source.scope) ? source.scope : 'cards',
    cardIds: strings(source.cardIds).filter((cardId) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(cardId)).slice(0, 200),
    entries,
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : new Date().toISOString(),
  };
}

/**
 * Read a SillyTavern world info export (`{entries: {"0": {key, content, ...}}}`)
 * or a character_book-shaped object (`{entries: [{keys, content, ...}]}`).
 * Returns null when the JSON is not world-book shaped.
 * @param {any} input parsed JSON.
 * @param {string} [fallbackName]
 */
export function fromSillyTavernWorld(input, fallbackName = '') {
  if (input === null || typeof input !== 'object') return null;
  const book = input.character_book ?? input.data?.character_book ?? input;
  const raw = book.entries;
  let list;
  if (Array.isArray(raw)) list = raw;
  else if (raw !== null && typeof raw === 'object') list = Object.values(raw);
  else return null;
  const ordered = list
    .filter((entry) => entry !== null && typeof entry === 'object')
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const order = (item) => (Number.isFinite(item.entry.order) ? item.entry.order
        : Number.isFinite(item.entry.insertion_order) ? item.entry.insertion_order : 100);
      return order(a) - order(b) || a.index - b.index;
    });
  const entries = [];
  for (const { entry } of ordered) {
    const keys = [...strings(entry.key ?? entry.keys), ...strings(entry.keysecondary ?? entry.secondary_keys)];
    let mode = keys.length > 0 ? 'keyword' : 'always';
    if (entry.constant === true) mode = 'always';
    if (entry.disable === true || entry.enabled === false) mode = 'off';
    const normalized = normalizeWorldEntry({ title: text(entry.comment, 80) || text(entry.name, 80), keys, mode, content: entry.content });
    if (normalized !== null) entries.push(normalized);
  }
  if (entries.length === 0) return null;
  return normalizeWorldBook({
    name: text(book.name, 60) || text(input.name, 60) || text(fallbackName.replace(/\.json$/i, ''), 60),
    description: text(book.description, 300),
    entries,
    scope: 'cards',
  });
}

/**
 * Export a book in SillyTavern's world info format, so it can be loaded back
 * into SillyTavern or shared.
 * @param {ReturnType<typeof normalizeWorldBook>} book
 */
export function toSillyTavernWorld(book) {
  const entries = {};
  book.entries.forEach((entry, uid) => {
    entries[uid] = {
      uid,
      key: entry.keys,
      keysecondary: [],
      comment: entry.title,
      content: entry.content,
      constant: entry.mode === 'always',
      selective: false,
      disable: entry.mode === 'off',
      order: 100 + uid,
      position: 0,
    };
  });
  return { name: book.name, description: book.description, entries };
}

export class WorldBookStore {
  /** @param {string} root persona data directory. */
  constructor(root) {
    this.dir = join(root, 'worldbooks');
    mkdirSync(this.dir, { recursive: true });
  }

  /** @param {string} id */
  path(id) {
    if (!isWorldBookId(id)) throw new Error('世界书 id 无效');
    return join(this.dir, `${id}.json`);
  }

  /** @returns {ReturnType<typeof normalizeWorldBook>[]} */
  list() {
    let names = [];
    try { names = readdirSync(this.dir); } catch { return []; }
    const books = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      const book = this.get(id);
      if (book !== null) books.push(book);
    }
    return books.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  }

  /** @param {string} id */
  get(id) {
    if (!isWorldBookId(id)) return null;
    try {
      return normalizeWorldBook(JSON.parse(readFileSync(this.path(id), 'utf8')), id);
    } catch {
      return null;
    }
  }

  /**
   * Create (no id) or replace (existing id) a book.
   * @param {any} input
   */
  save(input) {
    const existing = isWorldBookId(input?.id) ? this.get(input.id) : null;
    if (existing === null && this.list().length >= MAX_BOOKS) throw new Error(`世界书最多 ${MAX_BOOKS} 本`);
    const id = existing?.id ?? `wb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const book = normalizeWorldBook({ ...(existing ?? {}), ...input, updatedAt: new Date().toISOString() }, id);
    const file = this.path(id);
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(book, null, 2)}\n`, 'utf8');
    renameSync(temp, file);
    return book;
  }

  /** @param {string} id */
  remove(id) {
    rmSync(this.path(id), { force: true });
  }

  /** Drop a deleted card from every binding. @param {string} cardId */
  forgetCard(cardId) {
    for (const book of this.list()) {
      if (book.cardIds.includes(cardId)) this.save({ ...book, cardIds: book.cardIds.filter((other) => other !== cardId) });
    }
  }

  /**
   * Enabled books that apply to a set of mounted cards.
   * @param {string[]} cardIds
   */
  booksFor(cardIds) {
    const ids = new Set(Array.isArray(cardIds) ? cardIds : []);
    return this.list().filter((book) => book.enabled
      && book.entries.length > 0
      && (book.scope === 'global' || book.cardIds.some((cardId) => ids.has(cardId))));
  }
}
