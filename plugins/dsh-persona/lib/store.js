/**
 * User-level persona storage.
 *
 * Layout (defaults to `~/.dsh-persona`, overridable through `DSH_PERSONA_DIR`):
 *
 *   config.json      reserved preferences
 *   state.json       { activePersonaId, members, groupMode, updatedAt } — the global mount
 *   sessions.json    { [sessionId]: { members, groupMode, updatedAt } } — per-conversation mounts
 *   overrides.json   legacy (pre-1.0) per-session overrides; cleared on load
 *   stats.json       { [cardId]: { activations, lastActivatedAt } }
 *   personas/        one `<id>.md` per card
 *   drafts/          one `<id>.md` per draft (`draft: true`)
 *   sources/         `<id>.raw` original import text
 *   avatars/         optional card images
 *
 * All methods are synchronous: the files are small, and the prompt section
 * needs a synchronous read on every assembly.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { CARD_FORMAT_VERSION, joinGreetings, normalizeOptions, parseCard, serializeCard, slugify, splitGreetings } from './cards.js';
import { embedPngText, extractPngCardText, isPng, placeholderPng } from './png.js';
import { avatarCrop, imageSize } from './image.js';

const MAX_RAW_BYTES = 200 * 1024;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_SESSION_MOUNTS = 500;
const MAX_GROUP_MEMBERS = 6;
/** How a group chat picks who speaks: the model decides, or members take turns. */
export const GROUP_MODES = ['natural', 'round'];
export const OOC_MODES = ['off', 'mark', 'auto'];
export const OOC_JUDGES = ['rules', 'model'];
const MAX_HISTORY = 30;

/** @param {unknown} value @returns {string[]} unique, safe card ids, capped. */
function normalizeMembers(value) {
  const list = Array.isArray(value) ? value : [];
  const out = [];
  for (const item of list) {
    const id = String(item ?? '');
    if (/^[A-Za-z0-9_-]{1,80}$/.test(id) && !out.includes(id)) out.push(id);
  }
  return out.slice(0, MAX_GROUP_MEMBERS);
}

/** @param {unknown} value @returns {'natural'|'round'} */
function normalizeGroupMode(value) {
  return GROUP_MODES.includes(value) ? value : 'natural';
}
const LORE_MODES = ['keyword', 'always', 'off'];

/** @param {unknown} value @param {number} fallback */
function clampString(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

/**
 * Cheap signature check for common raster images, used only to give a helpful
 * import error when a picture carries no character-card metadata.
 * @param {Uint8Array} data
 * @returns {boolean}
 */
function looksLikeImage(data) {
  if (!(data instanceof Uint8Array) || data.length < 12) return false;
  const bytes = Buffer.from(data);
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true; // jpeg
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return true;
  if (bytes.toString('latin1', 0, 3) === 'GIF') return true;
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return true; // avif/mp4 ftyp
  return false;
}

/** @param {unknown} value @returns {string[]} */
function toStringArray(value) {
  return Array.isArray(value) ? value.map((item) => String(item)).filter((item) => item.length > 0) : [];
}

/**
 * Best-effort display name for pasted persona text: first non-empty line with
 * markdown decoration stripped, capped so a whole paragraph never becomes a name.
 * @param {string} text
 * @returns {string}
 */
function derivePersonaName(text) {
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw
      .replace(/^[\s>#*\-–—]+/u, '')
      .replace(/^\*\*|\*\*$/gu, '')
      .replace(/^「|」$/gu, '')
      .trim();
    if (line.length === 0) continue;
    return line.length > 24 ? `${line.slice(0, 24)}…` : line;
  }
  return `新人格 ${new Date().toISOString().slice(0, 10)}`;
}

/**
 * Normalize one lore entry coming from the editor or an import.
 * @param {unknown} entry
 * @returns {{ title: string, keys: string[], mode: string, content: string }|null}
 */
function normalizeLoreEntry(entry) {
  if (entry === null || typeof entry !== 'object') return null;
  const title = clampString(entry.title).trim();
  const content = clampString(entry.content).trim();
  if (title.length === 0 || content.length === 0) return null;
  const keys = toStringArray(entry.keys).map((key) => key.trim()).filter((key) => key.length > 0).slice(0, 32);
  const mode = LORE_MODES.includes(entry.mode) ? entry.mode : keys.length > 0 ? 'keyword' : 'always';
  return { title, keys, mode, content };
}

/**
 * Map a SillyTavern v2 character card (JSON, or the wrapper around it) onto our
 * canonical fields. Returns null when the object is not card-shaped, so the
 * caller can fall back to plain text import.
 * @param {any} input parsed JSON.
 * @returns {Record<string, any>|null}
 */
/**
 * Normalize a card's web/import source list (stored as a JSON scalar to keep
 * the frontmatter parser simple).
 * @param {unknown} value
 * @returns {Array<{ url: string, title: string, via: string }>}
 */
function normalizeSourceList(value) {
  let list = value;
  if (typeof value === 'string') {
    try {
      list = JSON.parse(value);
    } catch {
      list = [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => ({
      url: clampString(item?.url),
      title: clampString(item?.title),
      via: clampString(item?.via),
    }))
    .filter((item) => item.url.length > 0 || item.title.length > 0)
    .slice(0, 20);
}

function mapSillyTavernCard(input) {
  const data = input?.data !== undefined && input?.data !== null && typeof input.data === 'object' ? input.data : input;
  if (data === null || typeof data !== 'object') return null;
  const name = clampString(data.name).trim();
  if (name.length === 0) return null;
  const markers = ['description', 'personality', 'first_mes', 'mes_example', 'scenario', 'character_book', 'spec', 'creator_notes'];
  const cardShaped = markers.some((key) => key in data) || markers.some((key) => key in input);
  if (!cardShaped) return null;
  const text = (value) => clampString(value).trim();
  const sections = {};
  if (text(data.description).length > 0) sections.identity = text(data.description);
  if (text(data.personality).length > 0) sections.personality = text(data.personality);
  if (text(data.scenario).length > 0) sections.scenario = text(data.scenario);
  if (text(data.mes_example).length > 0) sections.examples = text(data.mes_example);
  if (text(data.system_prompt).length > 0) sections.boundaries = text(data.system_prompt);
  // Our own exports keep style and boundaries apart in an extension block.
  const own = data.extensions?.dsh_persona;
  if (own !== null && typeof own === 'object') {
    if (text(own.style).length > 0) sections.style = text(own.style);
    if (text(own.situations).length > 0) sections.situations = text(own.situations);
    if (text(own.conditions).length > 0) sections.conditions = text(own.conditions);
    if (typeof own.boundaries === 'string') {
      if (text(own.boundaries).length > 0) sections.boundaries = text(own.boundaries);
      else delete sections.boundaries;
    }
  }
  if (text(data.post_history_instructions).length > 0) sections.reminder = text(data.post_history_instructions);
  const greetings = [text(data.first_mes), ...(Array.isArray(data.alternate_greetings) ? data.alternate_greetings.map(text) : [])]
    .filter((item) => item.length > 0)
    .slice(0, 32);
  if (greetings.length > 0) sections.opening = joinGreetings(greetings);
  const lore = [];
  const book = data.character_book ?? input?.character_book;
  const entries = (Array.isArray(book?.entries) ? book.entries : [])
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const left = Number.isFinite(a.entry?.insertion_order) ? a.entry.insertion_order : a.index;
      const right = Number.isFinite(b.entry?.insertion_order) ? b.entry.insertion_order : b.index;
      return left - right || a.index - b.index;
    });
  for (const { entry } of entries) {
    const content = text(entry?.content);
    if (content.length === 0) continue;
    const keys = [...toStringArray(entry.keys), ...toStringArray(entry.secondary_keys)]
      .map((key) => key.trim())
      .filter((key, index, all) => key.length > 0 && all.indexOf(key) === index)
      .slice(0, 32);
    let mode = keys.length > 0 ? 'keyword' : 'always';
    if (entry.constant === true) mode = 'always';
    if (entry.enabled === false || entry.disable === true) mode = 'off';
    lore.push({
      title: (text(entry.name) || text(entry.comment) || keys[0] || '设定').slice(0, 80),
      keys,
      mode,
      content,
    });
  }
  return {
    name: name.slice(0, 80),
    description: text(data.creator_notes).slice(0, 200),
    tags: toStringArray(data.tags).slice(0, 12),
    sections,
    lore,
    options: normalizeOptions({}),
  };
}

/**
 * Build a SillyTavern `chara_card_v2` object from one normalized card.
 * @param {Record<string, any>} card
 * @returns {Record<string, any>}
 */
export function toCharacterCardV2(card) {
  const sections = card.sections ?? {};
  const greetings = splitGreetings(sections.opening);
  return {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: card.name,
      description: sections.identity ?? '',
      personality: sections.personality ?? '',
      scenario: sections.scenario ?? '',
      first_mes: greetings[0] ?? '',
      alternate_greetings: greetings.slice(1),
      mes_example: sections.examples ?? '',
      creator_notes: card.description ?? '',
      system_prompt: [sections.style ? `【语言风格】\n${sections.style}` : '', sections.boundaries ?? '']
        .filter((part) => part.length > 0)
        .join('\n\n'),
      post_history_instructions: sections.reminder ?? '',
      tags: card.tags ?? [],
      creator: 'dsh-persona',
      character_version: '1.0',
      extensions: {
        dsh_persona: {
          id: card.id,
          style: sections.style ?? '',
          boundaries: sections.boundaries ?? '',
          situations: sections.situations ?? '',
          conditions: sections.conditions ?? '',
        },
      },
      character_book: {
        name: `${card.name} 的设定`,
        extensions: {},
        entries: (card.lore ?? []).map((entry, index) => ({
          id: index,
          name: entry.title,
          comment: entry.title,
          keys: entry.keys ?? [],
          secondary_keys: [],
          content: entry.content,
          enabled: entry.mode !== 'off',
          constant: entry.mode === 'always',
          selective: false,
          insertion_order: index,
          case_sensitive: false,
          extensions: {},
        })),
      },
    },
  };
}

export class PersonaStore {
  /** @param {{ dir?: string }} [options] */
  constructor(options = {}) {
    const dir = options.dir
      || (typeof process.env.DSH_PERSONA_DIR === 'string' && process.env.DSH_PERSONA_DIR.trim().length > 0
        ? process.env.DSH_PERSONA_DIR.trim()
        : join(homedir(), '.dsh-persona'));
    this.root = dir;
    this.personasDir = join(dir, 'personas');
    this.draftsDir = join(dir, 'drafts');
    this.sourcesDir = join(dir, 'sources');
    this.avatarsDir = join(dir, 'avatars');
    this.imagesDir = join(dir, 'images');
    this.splitsDir = join(dir, 'splits');
    this.historyDir = join(dir, 'history');
    this.statePath = join(dir, 'state.json');
    this.sessionsPath = join(dir, 'sessions.json');
    this.overridesPath = join(dir, 'overrides.json');
    this.statsPath = join(dir, 'stats.json');
    this.ensureDirs();
    this.clearLegacyOverrides();
  }

  /**
   * Per-session overrides are retired: login is a single global state. Wipe the
   * legacy file once so an old override cannot resurrect a forgotten persona.
   */
  clearLegacyOverrides() {
    try {
      const raw = this.readJson(this.overridesPath, {});
      if (Object.keys(raw).length > 0) this.writeJson(this.overridesPath, {});
    } catch {
      /* unreadable legacy file is harmless: it is never consulted again */
    }
  }

  /**
   * Read the plugin preferences, clamping anything hand-edited out of range.
   * @returns {{ maxRenderedChars: number, inheritToSubagents: boolean, audit: boolean, enrichFromWeb: boolean,
   *   userName: string, userPersona: string, loreScanDepth: number }}
   */
  config() {
    const raw = this.readJson(join(this.root, 'config.json'), {});
    const configured = Number.isFinite(raw.maxRenderedChars) ? Number(raw.maxRenderedChars) : 12000;
    const depth = Number.isFinite(raw.loreScanDepth) ? Math.round(raw.loreScanDepth) : 3;
    return {
      maxRenderedChars: Math.min(60000, Math.max(2000, Math.round(configured))),
      inheritToSubagents: raw.inheritToSubagents === true,
      audit: raw.audit !== false,
      enrichFromWeb: raw.enrichFromWeb !== false,
      userName: clampString(raw.userName).trim().slice(0, 40),
      userPersona: clampString(raw.userPersona).trim().slice(0, 2000),
      loreScanDepth: Math.min(10, Math.max(0, depth)),
      memory: raw.memory !== false,
      storyKeeper: raw.storyKeeper !== false,
      storyEvery: Number.isFinite(raw.storyEvery) ? Math.min(20, Math.max(1, Math.round(raw.storyEvery))) : 3,
      oocMode: OOC_MODES.includes(raw.oocMode) ? raw.oocMode : 'mark',
      oocJudge: OOC_JUDGES.includes(raw.oocJudge) ? raw.oocJudge : 'rules',
      growth: raw.growth !== false,
    };
  }

  /**
   * Persist plugin preferences. Fields left out keep their current value.
   * @param {Partial<ReturnType<PersonaStore['config']>>} patch
   * @returns {ReturnType<PersonaStore['config']>}
   */
  saveConfig(patch) {
    const current = this.config();
    const next = {
      maxRenderedChars: Number.isFinite(patch?.maxRenderedChars)
        ? Math.min(60000, Math.max(2000, Math.round(patch.maxRenderedChars)))
        : current.maxRenderedChars,
      inheritToSubagents: typeof patch?.inheritToSubagents === 'boolean' ? patch.inheritToSubagents : current.inheritToSubagents,
      audit: typeof patch?.audit === 'boolean' ? patch.audit : current.audit,
      enrichFromWeb: typeof patch?.enrichFromWeb === 'boolean' ? patch.enrichFromWeb : current.enrichFromWeb,
      userName: typeof patch?.userName === 'string' ? patch.userName.trim().slice(0, 40) : current.userName,
      userPersona: typeof patch?.userPersona === 'string' ? patch.userPersona.trim().slice(0, 2000) : current.userPersona,
      loreScanDepth: Number.isFinite(patch?.loreScanDepth)
        ? Math.min(10, Math.max(0, Math.round(patch.loreScanDepth)))
        : current.loreScanDepth,
      memory: typeof patch?.memory === 'boolean' ? patch.memory : current.memory,
      storyKeeper: typeof patch?.storyKeeper === 'boolean' ? patch.storyKeeper : current.storyKeeper,
      storyEvery: Number.isFinite(patch?.storyEvery)
        ? Math.min(20, Math.max(1, Math.round(patch.storyEvery)))
        : current.storyEvery,
      oocMode: OOC_MODES.includes(patch?.oocMode) ? patch.oocMode : current.oocMode,
      oocJudge: OOC_JUDGES.includes(patch?.oocJudge) ? patch.oocJudge : current.oocJudge,
      growth: typeof patch?.growth === 'boolean' ? patch.growth : current.growth,
    };
    this.writeJson(join(this.root, 'config.json'), next);
    this.appendAudit({ type: 'config-save', config: { ...next, userPersona: next.userPersona.length > 0 ? `(${next.userPersona.length} 字)` : '' } });
    return next;
  }

  /**
   * Append one JSON-lines audit record. Best-effort: audit failures never
   * disturb the action that produced them.
   * @param {{ type: string, [key: string]: unknown }} event
   */
  appendAudit(event) {
    if (this.config().audit === false) return;
    try {
      appendFileSync(join(this.root, 'audit.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, 'utf8');
    } catch {
      /* audit is best-effort */
    }
  }

  /**
   * Read the newest audit records.
   * @param {number} [limit]
   * @returns {Array<Record<string, any>>} newest first.
   */
  readAudit(limit = 20) {
    try {
      const lines = readFileSync(join(this.root, 'audit.jsonl'), 'utf8')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .slice(-Math.max(1, Math.min(200, limit)));
      const out = [];
      for (const line of lines) {
        try { out.push(JSON.parse(line)); } catch { /* skip malformed line */ }
      }
      return out.reverse();
    } catch {
      return [];
    }
  }

  /**
   * Export one card as a SillyTavern v2 character card for sharing.
   * @param {string} id card id.
   * @returns {{ filename: string, text: string }}
   */
  exportSillyTavern(id) {
    const card = this.getCard(id) ?? this.getDraft(id);
    if (card === null) throw new Error(`卡片不存在: ${id}`);
    const payload = toCharacterCardV2(card);
    return { filename: `${card.id}.json`, text: `${JSON.stringify(payload, null, 2)}\n` };
  }

  /**
   * Export one card as a SillyTavern character-card PNG: the card's own image
   * when it has one, otherwise a plain generated tile, with the V2 card JSON in
   * a `chara` text chunk (and `ccv3` for V3-aware readers).
   * @param {string} id card id.
   * @returns {{ filename: string, data: Buffer }}
   */
  exportPng(id) {
    const card = this.getCard(id) ?? this.getDraft(id);
    if (card === null) throw new Error(`卡片不存在: ${id}`);
    let base = null;
    const avatar = clampString(card.avatar);
    if (avatar.startsWith('img:')) {
      try {
        const image = this.readImage(avatar.slice(4));
        if (image !== null && isPng(image.data)) base = image.data;
      } catch {
        base = null;
      }
    }
    if (base === null) base = placeholderPng();
    const v2 = toCharacterCardV2(card);
    const v3 = { ...v2, spec: 'chara_card_v3', spec_version: '3.0' };
    const data = embedPngText(base, {
      chara: Buffer.from(JSON.stringify(v2), 'utf8').toString('base64'),
      ccv3: Buffer.from(JSON.stringify(v3), 'utf8').toString('base64'),
    });
    return { filename: `${card.id}.png`, data };
  }

  /**
   * Snapshot every card as Markdown files, for one-file backup/restore.
   * @returns {{ version: number, exportedAt: string, cards: Array<{ filename: string, text: string }> }}
   */
  backup() {
    const cards = this.listCards()
      .filter((card) => card.broken !== true)
      .map((card) => ({ filename: `${card.id}.md`, text: serializeCard(card) }));
    return { version: 1, exportedAt: new Date().toISOString(), cards };
  }

  /** Create the directory skeleton; safe to call repeatedly. */
  ensureDirs() {
    for (const dir of [this.root, this.personasDir, this.draftsDir, this.sourcesDir, this.avatarsDir, this.imagesDir, this.splitsDir, this.historyDir]) {
      mkdirSync(dir, { recursive: true });
    }
  }

  /** @param {string} file @param {unknown} fallback */
  readJson(file, fallback) {
    try {
      const text = readFileSync(file, 'utf8');
      const parsed = JSON.parse(text);
      return parsed === null || typeof parsed !== 'object' ? fallback : parsed;
    } catch {
      return fallback;
    }
  }

  /** @param {string} file @param {unknown} value */
  writeJson(file, value) {
    mkdirSync(dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    renameSync(temp, file);
  }

  /** @returns {{ activePersonaId: string|null, updatedAt: string|null }} */
  state() {
    const raw = this.readJson(this.statePath, {});
    const members = normalizeMembers(raw.members ?? (typeof raw.activePersonaId === 'string' ? [raw.activePersonaId] : []));
    return {
      activePersonaId: members[0] ?? null,
      members,
      groupMode: normalizeGroupMode(raw.groupMode),
      updatedAt: clampString(raw.updatedAt) || null,
    };
  }

  /** @returns {Record<string, { members: string[], groupMode: string, updatedAt: string|null }>} per-conversation mounts. */
  sessionMounts() {
    const raw = this.readJson(this.sessionsPath, {});
    const out = {};
    for (const [sessionId, value] of Object.entries(raw ?? {})) {
      if (!SESSION_ID_PATTERN.test(sessionId) || value === null || typeof value !== 'object') continue;
      out[sessionId] = {
        members: normalizeMembers(value.members),
        groupMode: normalizeGroupMode(value.groupMode),
        updatedAt: clampString(value.updatedAt) || null,
      };
    }
    return out;
  }

  /** @returns {Record<string, { activations: number, lastActivatedAt: string|null }>} */
  stats() {
    const raw = this.readJson(this.statsPath, {});
    const out = {};
    for (const [cardId, value] of Object.entries(raw)) {
      if (value === null || typeof value !== 'object') continue;
      out[cardId] = {
        activations: Number.isFinite(value.activations) ? Number(value.activations) : 0,
        lastActivatedAt: clampString(value.lastActivatedAt) || null,
      };
    }
    return out;
  }

  /** @param {string} cardId */
  bumpStat(cardId) {
    const stats = this.stats();
    const current = stats[cardId] ?? { activations: 0, lastActivatedAt: null };
    stats[cardId] = { activations: current.activations + 1, lastActivatedAt: new Date().toISOString() };
    this.writeJson(this.statsPath, stats);
  }

  /** @param {string} dir @returns {string[]} file stems of `.md` files */
  listIds(dir) {
    try {
      return readdirSync(dir)
        .filter((name) => name.endsWith('.md'))
        .map((name) => name.slice(0, -3));
    } catch {
      return [];
    }
  }

  /** @param {string} id @returns {boolean} */
  hasPersona(id) {
    return existsSync(join(this.personasDir, `${id}.md`));
  }

  /** @param {string} id @returns {boolean} */
  hasDraft(id) {
    return existsSync(join(this.draftsDir, `${id}.md`));
  }

  /**
   * Read and normalize one card file.
   * @param {string} dir directory holding the card.
   * @param {string} id file stem.
   * @returns {Record<string, any>} normalized card.
   */
  readCard(dir, id) {
    const file = join(dir, `${id}.md`);
    const parsed = parseCard(readFileSync(file, 'utf8'), id);
    const meta = parsed.meta ?? {};
    const options = meta.options ?? {};
    const source = meta.source ?? {};
    const extraction = meta.extraction ?? null;
    return {
      id,
      name: clampString(meta.name) || id,
      description: clampString(meta.description),
      tags: toStringArray(meta.tags),
      avatar: clampString(meta.avatar),
      enabled: meta.enabled !== false,
      draft: meta.draft === true,
      options: normalizeOptions(options, { legacy: !(Number(meta.version) >= CARD_FORMAT_VERSION) }),
      createdAt: clampString(meta.createdAt) || null,
      updatedAt: clampString(meta.updatedAt) || null,
      source: { type: clampString(source.type) || 'native', origin: clampString(source.origin), work: clampString(source.work) },
      sources: normalizeSourceList(meta.sources),
      extraction: extraction !== null && typeof extraction === 'object'
        ? {
          mode: extraction.mode === 'augment' ? 'augment' : 'strict',
          inferred: toStringArray(extraction.inferred),
          at: clampString(extraction.at) || null,
        }
        : null,
      sections: parsed.sections,
      lore: parsed.lore,
      file,
    };
  }

  /**
   * @param {string} id persona id.
   * @returns {Record<string, any>|null} normalized card, or null when absent.
   */
  getCard(id) {
    if (typeof id !== 'string' || id.length === 0 || !this.hasPersona(id)) return null;
    return this.readCard(this.personasDir, id);
  }

  /** @param {string} id @returns {Record<string, any>|null} one draft, or null when absent. */
  getDraft(id) {
    if (typeof id !== 'string' || id.length === 0 || !this.hasDraft(id)) return null;
    return this.readCard(this.draftsDir, id);
  }

  /** @returns {Array<Record<string, any>>} every readable persona card. */
  listCards() {
    const cards = [];
    for (const id of this.listIds(this.personasDir)) {
      try {
        cards.push(this.readCard(this.personasDir, id));
      } catch {
        cards.push({ id, name: id, broken: true, description: '', tags: [], enabled: false, sections: {}, lore: [] });
      }
    }
    return cards.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  /** @returns {Array<Record<string, any>>} every readable draft. */  listDrafts() {
    const drafts = [];
    for (const id of this.listIds(this.draftsDir)) {
      try {
        drafts.push(this.readCard(this.draftsDir, id));
      } catch {
        drafts.push({ id, name: id, broken: true, description: '', tags: [], enabled: false, sections: {}, lore: [] });
      }
    }
    return drafts.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
  }

  /**
   * Resolve the logged-in persona. Login is global: every main session shares
   * the same card, and `sessionId` is accepted only for call-site compatibility.
   * @param {string|undefined} [_sessionId]
   * @returns {{ personaId: string, scope: 'global' }|null}
   */
  effective(sessionId) {
    const usable = (ids) => ids.filter((id) => this.hasPersona(id));
    if (typeof sessionId === 'string' && SESSION_ID_PATTERN.test(sessionId)) {
      const mount = this.sessionMounts()[sessionId];
      if (mount !== undefined) {
        const members = usable(mount.members);
        // An explicit empty mount means "no persona in this conversation".
        if (members.length === 0) return null;
        return { personaId: members[0], personaIds: members, groupMode: mount.groupMode, scope: 'session' };
      }
    }
    const state = this.state();
    const members = usable(state.members);
    if (members.length === 0) return null;
    return { personaId: members[0], personaIds: members, groupMode: state.groupMode, scope: 'global' };
  }

  /**
   * Mount one card globally (replacing any group), or clear the global mount.
   * @param {string|null} cardId
   */
  setGlobal(cardId) {
    this.setGlobalMembers(typeof cardId === 'string' && cardId.length > 0 ? [cardId] : []);
  }

  /**
   * Mount one or more cards globally. Two or more members make a group chat.
   * @param {string[]} cardIds
   * @param {string} [groupMode]
   */
  setGlobalMembers(cardIds, groupMode) {
    const members = normalizeMembers(cardIds).filter((id) => this.hasPersona(id));
    const current = this.state();
    this.writeJson(this.statePath, {
      activePersonaId: members[0] ?? null,
      members,
      groupMode: normalizeGroupMode(groupMode ?? current.groupMode),
      updatedAt: new Date().toISOString(),
    });
    for (const id of members) if (!current.members.includes(id)) this.bumpStat(id);
    if (members.length > 0) this.appendAudit({ type: 'login', cardId: members[0], members });
    else this.appendAudit({ type: 'logout' });
  }

  /**
   * Mount cards for one conversation only. An empty list means this
   * conversation uses no persona even when a global one is mounted.
   * @param {string} sessionId
   * @param {string[]} cardIds
   * @param {string} [groupMode]
   */
  setSessionMembers(sessionId, cardIds, groupMode) {
    if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) throw new Error('会话 id 无效');
    const mounts = this.sessionMounts();
    const previous = mounts[sessionId];
    const members = normalizeMembers(cardIds).filter((id) => this.hasPersona(id));
    mounts[sessionId] = {
      members,
      groupMode: normalizeGroupMode(groupMode ?? previous?.groupMode),
      updatedAt: new Date().toISOString(),
    };
    this.writeSessionMounts(mounts);
    for (const id of members) if (!(previous?.members ?? []).includes(id)) this.bumpStat(id);
    this.appendAudit({ type: 'session-mount', sessionId, members });
  }

  /** Let one conversation follow the global mount again. @param {string} sessionId */
  clearSession(sessionId) {
    const mounts = this.sessionMounts();
    if (mounts[sessionId] === undefined) return;
    delete mounts[sessionId];
    this.writeSessionMounts(mounts);
    this.appendAudit({ type: 'session-follow-global', sessionId });
  }

  /** @param {Record<string, any>} mounts */
  writeSessionMounts(mounts) {
    // Keep the file bounded: the oldest conversations fall off first.
    const entries = Object.entries(mounts)
      .sort((a, b) => String(b[1].updatedAt ?? '').localeCompare(String(a[1].updatedAt ?? '')))
      .slice(0, MAX_SESSION_MOUNTS);
    this.writeJson(this.sessionsPath, Object.fromEntries(entries));
  }

  /** Remove a deleted card from every mount. @param {string} id */
  forgetMember(id) {
    const state = this.state();
    if (state.members.includes(id)) this.setGlobalMembers(state.members.filter((member) => member !== id));
    const mounts = this.sessionMounts();
    let changed = false;
    for (const mount of Object.values(mounts)) {
      if (mount.members.includes(id)) {
        mount.members = mount.members.filter((member) => member !== id);
        changed = true;
      }
    }
    if (changed) this.writeSessionMounts(mounts);
  }

  /** @param {string} base @returns {string} an id unused by both personas and drafts. */
  uniqueId(base) {
    const taken = new Set([...this.listIds(this.personasDir), ...this.listIds(this.draftsDir)]);
    if (!taken.has(base)) return base;
    for (let index = 2; index < 1000; index += 1) {
      const candidate = `${base}-${index}`;
      if (!taken.has(candidate)) return candidate;
    }
    return `${base}-${Date.now().toString(36)}`;
  }

  /**
   * Write one normalized card file atomically.
   * @param {string} dir target directory.
   * @param {Record<string, any>} card card to write.
   */
  writeCard(dir, card) {
    const file = join(dir, `${card.id}.md`);
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, serializeCard(card), 'utf8');
    renameSync(temp, file);
  }

  /** @param {string} id draft id. @param {string} raw original text. */
  writeSource(id, raw) {
    if (typeof raw !== 'string' || raw.length === 0) return;
    const clipped = raw.length > MAX_RAW_BYTES ? raw.slice(0, MAX_RAW_BYTES) : raw;
    writeFileSync(join(this.sourcesDir, `${id}.raw`), clipped, 'utf8');
  }

  /** @param {string} id draft id. @returns {string|null} original text when present. */
  readSource(id) {
    try {
      return readFileSync(join(this.sourcesDir, `${id}.raw`), 'utf8');
    } catch {
      return null;
    }
  }

  /**
   * Create a draft from the model's extraction result.
   * @param {{ name: string, description?: string, tags?: string[], mode?: string, inferred?: string[],
   *   sections?: Record<string, string>, lore?: Array<Record<string, any>>,
   *   source?: { kind?: string, name?: string, raw?: string } }} payload
   * @returns {{ draftId: string, path: string, warnings: string[], missing: string[] }}
   */
  saveDraft(payload) {
    const now = new Date().toISOString();
    const name = clampString(payload.name).trim();
    if (name.length === 0) throw new Error('persona_save_draft: `name` is required');
    const mode = payload.mode === 'augment' ? 'augment' : 'strict';
    const id = this.uniqueId(slugify(name));
    const sections = {};
    for (const [key, value] of Object.entries(payload.sections ?? {})) {
      if (typeof value === 'string' && value.trim().length > 0) sections[key] = value.trim();
    }
    const warnings = [];
    const missing = [];
    for (const [key, title] of [['identity', '身份与背景'], ['personality', '性格与行为准则'], ['style', '语言风格'], ['boundaries', '禁忌与边界']]) {
      if (sections[key] === undefined) missing.push(title);
    }
    if (mode === 'strict' && Array.isArray(payload.inferred) && payload.inferred.length > 0) {
      warnings.push('strict 模式忽略 AI 推断标记：这些字段按原文处理');
    }
    const lore = [];
    for (const entry of Array.isArray(payload.lore) ? payload.lore : []) {
      const title = clampString(entry?.title).trim();
      const content = clampString(entry?.content).trim();
      if (title.length === 0 || content.length === 0) {
        warnings.push('忽略一条缺少标题或正文的设定条目');
        continue;
      }
      const keys = toStringArray(entry.keys);
      const entryMode = ['keyword', 'always', 'off'].includes(entry.mode) ? entry.mode : 'keyword';
      if (entryMode === 'keyword' && keys.length === 0) warnings.push(`设定条目「${title}」缺少关键词，已按常驻处理`);
      lore.push({ title, keys, mode: entryMode === 'keyword' && keys.length === 0 ? 'always' : entryMode, content });
    }
    const source = payload.source ?? {};
    const card = {
      id,
      name,
      description: clampString(payload.description).trim(),
      tags: toStringArray(payload.tags),
      avatar: clampString(payload.avatar),
      enabled: true,
      draft: true,
      options: normalizeOptions({}),
      createdAt: now,
      updatedAt: now,
      source: { type: clampString(source.kind) || 'text', origin: clampString(source.name), work: clampString(source.work) },
      sources: normalizeSourceList(source.sources),
      extraction: { mode, inferred: mode === 'augment' ? toStringArray(payload.inferred) : [], at: now },
      sections,
      lore,
    };
    this.writeCard(this.draftsDir, card);
    this.writeSource(id, clampString(source.raw));
    return { draftId: id, path: join(this.draftsDir, `${id}.md`), warnings, missing };
  }

  /**
   * Create a real (non-draft) card straight from pasted persona text. The text
   * is kept verbatim in the `identity` section, so what the user typed is what
   * the model receives — no model-side rewriting step in between.
   * @param {{ text: string, name?: string, description?: string }} payload
   * @returns {Record<string, any>} the created card.
   */
  createTextCard(payload) {
    const text = clampString(payload.text).trim();
    if (text.length === 0) throw new Error('empty persona text');
    const now = new Date().toISOString();
    const derived = derivePersonaName(text);
    const name = clampString(payload.name).trim() || derived;
    const id = this.uniqueId(slugify(name));
    const card = {
      id,
      name,
      description: clampString(payload.description).trim(),
      tags: [],
      avatar: '',
      enabled: true,
      draft: false,
      options: { examples: 'off', opening: 'off' },
      createdAt: now,
      updatedAt: now,
      source: { type: 'text', origin: '登录页输入' },
      extraction: null,
      sections: { identity: text },
      lore: [],
    };
    this.writeCard(this.personasDir, card);
    return card;
  }

  /**
   * Create one real card from the editor or an import.
   * @param {{ name: string, description?: string, tags?: string[], sections?: Record<string, string>,
   *   lore?: Array<Record<string, any>>, options?: { examples?: string, opening?: string },
   *   source?: { type?: string, origin?: string } }} payload
   * @returns {Record<string, any>} the created card.
   */
  createCard(payload) {
    const now = new Date().toISOString();
    const name = clampString(payload?.name).trim();
    if (name.length === 0) throw new Error('persona: `name` is required');
    const sections = {};
    for (const [key, value] of Object.entries(payload?.sections ?? {})) {
      if (typeof value === 'string' && value.trim().length > 0) sections[key] = value.trim();
    }
    const lore = [];
    for (const raw of Array.isArray(payload?.lore) ? payload.lore : []) {
      const entry = normalizeLoreEntry(raw);
      if (entry !== null) lore.push(entry);
    }
    const options = payload?.options ?? {};
    const source = payload?.source ?? {};
    const id = this.uniqueId(slugify(name));
    const card = {
      id,
      name: name.slice(0, 80),
      description: clampString(payload?.description).trim(),
      tags: toStringArray(payload?.tags).map((tag) => tag.trim()).filter((tag) => tag.length > 0).slice(0, 12),
      avatar: clampString(payload?.avatar),
      enabled: true,
      draft: false,
      options: normalizeOptions(options),
      createdAt: now,
      updatedAt: now,
      source: { type: clampString(source.type) || 'native', origin: clampString(source.origin), work: clampString(source.work) },
      sources: normalizeSourceList(payload?.sources),
      extraction: null,
      sections,
      lore,
    };
    this.writeCard(this.personasDir, card);
    this.appendAudit({ type: 'card-create', cardId: card.id, name: card.name });
    return card;
  }

  /**
   * Delete one card. If it is the logged-in persona the login is cleared first,
   * so no prompt keeps pointing at a removed file.
   * @param {string} id card id.
   * @returns {{ id: string }}
   */
  deleteCard(id) {
    if (!this.hasPersona(id)) throw new Error(`卡片不存在: ${id}`);
    const removed = this.getCard(id);
    this.forgetMember(id);
    try { unlinkSync(join(this.personasDir, `${id}.md`)); } catch { /* already gone */ }
    const stats = this.stats();
    if (Object.prototype.hasOwnProperty.call(stats, id)) {
      delete stats[id];
      this.writeJson(this.statsPath, stats);
    }
    try { unlinkSync(join(this.sourcesDir, `${id}.raw`)); } catch { /* no source */ }
    this.cleanupArtifacts(removed);
    this.appendAudit({ type: 'card-delete', cardId: id });
    return { id };
  }

  /**
   * Drop an avatar image / split plan only when no remaining card or draft still
   * points at it (a split illustration is shared by every character draft).
   * @param {Record<string, any>|null} card the card that was just deleted.
   */
  cleanupArtifacts(card) {
    const avatar = typeof card?.avatar === 'string' ? card.avatar : '';
    if (!avatar.startsWith('img:')) return;
    const key = avatar.slice(4);
    if (!/^[A-Za-z0-9._-]{1,120}$/.test(key)) return;
    const stillUsed = [...this.listCards(), ...this.listDrafts()]
      .some((other) => other.avatar === avatar);
    if (stillUsed) return;
    for (const dir of [this.imagesDir, this.avatarsDir]) {
      try {
        for (const name of readdirSync(dir)) {
          if (name.startsWith(`${key}.`)) {
            try { unlinkSync(join(dir, name)); } catch { /* already gone */ }
          }
        }
      } catch { /* directory is optional */ }
    }
    try { unlinkSync(join(this.splitsDir, `${key}.json`)); } catch { /* no split plan */ }
  }

  /**
   * Serialize one card for download.
   * @param {string} id card id.
   * @returns {{ filename: string, text: string }}
   */
  exportText(id) {
    const card = this.getCard(id);
    if (card === null) throw new Error(`卡片不存在: ${id}`);
    return { filename: `${id}.md`, text: serializeCard(card) };
  }

  /**
   * Import one file's text as a new card. Recognizes SillyTavern v2 JSON and
   * our own Markdown card format; anything else becomes a plain-text card whose
   * text lands verbatim in the identity section.
   * @param {{ text: string, filename?: string }} payload
   * @returns {{ card: Record<string, any>, format: 'sillytavern'|'markdown'|'text' }}
   */
  importText(payload) {
    const raw = clampString(payload?.text);
    if (raw.trim().length === 0) throw new Error('导入内容为空');
    const origin = clampString(payload?.filename).trim();
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        const mapped = mapSillyTavernCard(JSON.parse(trimmed));
        if (mapped !== null) {
          const card = this.createCard({ ...mapped, source: { type: 'sillytavern', origin } });
          this.appendAudit({ type: 'card-import', cardId: card.id, format: 'sillytavern', filename: origin });
          return { card, format: 'sillytavern' };
        }
      } catch {
        /* not JSON, or not a card: fall through to the text paths */
      }
    }
    if (/^---\s*$/m.test(trimmed) || /^##\s+/m.test(trimmed)) {
      const parsed = parseCard(trimmed, 'imported');
      if (parsed.lore.length > 0 || Object.keys(parsed.sections).length > 0) {
        const meta = parsed.meta ?? {};
        const options = meta.options ?? {};
        const card = this.createCard({
          name: clampString(meta.name).trim() || parsed.id || derivePersonaName(raw),
          description: clampString(meta.description),
          tags: toStringArray(meta.tags),
          sections: parsed.sections,
          lore: parsed.lore,
          options: normalizeOptions(options, { legacy: !(Number(meta.version) >= CARD_FORMAT_VERSION) }),
          source: { type: 'markdown', origin },
        });
        this.appendAudit({ type: 'card-import', cardId: card.id, format: 'markdown', filename: origin });
        return { card, format: 'markdown' };
      }
    }
    const textCard = this.createTextCard({
      text: raw,
      description: origin.length > 0 ? `从 ${origin} 导入` : '从文本导入',
    });
    this.appendAudit({ type: 'card-import', cardId: textCard.id, format: 'text', filename: origin });
    return { card: textCard, format: 'text' };
  }

  /**
   * Import one uploaded file's bytes as a card. PNG character cards are read
   * from their embedded metadata; anything else is decoded as UTF-8 text and
   * routed through importText (JSON / Markdown card / plain text).
   * @param {{ data: Uint8Array, filename?: string }} payload
   * @returns {{ card: Record<string, any>, format: string, png: boolean }}
   */
  importBinary(payload) {
    const data = payload?.data;
    if (!(data instanceof Uint8Array) || data.length === 0) throw new Error('导入内容为空');
    const filename = clampString(payload?.filename).trim();
    if (isPng(data)) {
      const text = extractPngCardText(data);
      if (text === null) throw new Error('这张 PNG 里没有找到角色卡数据（需要 SillyTavern 导出的角色卡 PNG）');
      return { ...this.importText({ text, filename }), png: true };
    }
    if (looksLikeImage(data)) {
      throw new Error('这是一张图片，但没有可提取的角色卡数据。若想把多角色插图拆成独立角色，请在对话里把图片发给 AI 并让它拆分（persona_split_image），拆出的角色会出现在草稿箱。');
    }
    const text = Buffer.from(data).toString('utf8').replace(/^\uFEFF/, '');
    if (text.trim().length === 0) throw new Error('文件内容为空或不是文本文件');
    return { ...this.importText({ text, filename }), png: false };
  }

  /**
   * Extract card text from binary uploads without importing anything yet.
   * @param {Uint8Array} data
   * @returns {{ text: string, png: boolean }|null}
   */
  extractBinaryCardText(data) {
    if (!(data instanceof Uint8Array) || data.length === 0) return null;
    if (isPng(data)) {
      const text = extractPngCardText(data);
      return text === null ? null : { text, png: true };
    }
    if (looksLikeImage(data)) return null;
    const text = Buffer.from(data).toString('utf8').replace(/^\uFEFF/, '');
    if (text.trim().length === 0) return null;
    return { text, png: false };
  }

  /**
   * Inspect raw SillyTavern JSON without creating a card. Detects group/world
   * cards whose real content lives in `character_book` instead of description.
   * @param {string} text raw JSON text.
   * @returns {{ data: any, groupLike: boolean, characterNames: string[] }|null}
   */
  inspectSillyTavern(text) {
    const trimmed = clampString(text).trim();
    if (!trimmed.startsWith('{')) return null;
    let json;
    try {
      json = JSON.parse(trimmed);
    } catch {
      return null;
    }
    const data = json?.data !== undefined && json?.data !== null && typeof json.data === 'object' ? json.data : json;
    if (data === null || typeof data !== 'object') return null;
    const entries = Array.isArray(data.character_book?.entries) ? data.character_book.entries : [];
    const tagged = entries.filter((entry) => typeof entry?.content === 'string' && /^\s*<[A-Za-z][A-Za-z0-9_]*>/.test(entry.content));
    const named = entries.filter((entry) => Array.isArray(entry?.keys) && entry.keys.length > 0
      && typeof entry?.content === 'string' && /(?:Name|名字|姓名)\s*[:：]/.test(entry.content));
    const characterEntries = tagged.length >= named.length ? tagged : named;
    const characterNames = [];
    for (const entry of characterEntries) {
      const content = String(entry.content ?? '');
      const tag = /^\s*<([A-Za-z][A-Za-z0-9_]*)>/.exec(content);
      if (tag !== null && /(status|variable|rule|script|world|system)/i.test(tag[1])) continue;
      const nameField = /(?:Name|名字|姓名)\s*[:：]\s*([^\n(（]{1,40})/.exec(content);
      const firstLine = /^<[A-Za-z][A-Za-z0-9_]*>\s*\n?([^\n(（]{2,24})[（(]/.exec(content);
      let candidate = nameField !== null ? nameField[1] : firstLine !== null ? firstLine[1] : '';
      candidate = candidate.replace(/\s+/g, '').trim();
      if (!/[\u4e00-\u9fff]/.test(candidate)) {
        candidate = Array.isArray(entry.keys) && entry.keys.length > 0
          ? String(entry.keys[0]).replace(/\s+/g, '').trim()
          : '';
      }
      if (candidate.length === 0 || candidate.length > 20) continue;
      if (/^[A-Za-z0-9_]+$/.test(candidate)) continue;
      if (!characterNames.includes(candidate)) characterNames.push(candidate);
    }
    return {
      data,
      groupLike: characterNames.length >= 3,
      characterNames: characterNames.slice(0, 24),
    };
  }

  /**
   * Build a bounded text digest of one SillyTavern card for an AI split prompt.
   * Background/world entries and per-character entries are both included; the
   * caller's prompt tells the model how to separate them.
   * @param {{ data: any }} inspection
   * @returns {string}
   */
  cardDigest(inspection) {
    const data = inspection?.data ?? {};
    const parts = [];
    const push = (label, value, max) => {
      if (typeof value !== 'string' || value.trim().length === 0) return;
      parts.push(`## ${label}\n${value.trim().slice(0, max)}`);
    };
    push('卡名', data.name, 120);
    push('描述', data.description, 2000);
    push('性格', data.personality, 1500);
    push('场景', data.scenario, 1500);
    push('开场', data.first_mes, 2500);
    push('示例对话', data.mes_example, 1200);
    const entries = (Array.isArray(data.character_book?.entries) ? data.character_book.entries : [])
      .filter((entry) => entry?.enabled !== false && typeof entry?.content === 'string' && entry.content.trim().length > 0);
    parts.push(`## 卡内设定库（共 ${entries.length} 条；关键词为空的条目通常是世界/背景/规则）`);
    let budget = 26000;
    for (const [index, entry] of entries.entries()) {
      const content = entry.content.trim();
      const sliced = content.slice(0, Math.min(1600, budget));
      if (sliced.length === 0) break;
      budget -= sliced.length;
      if (budget <= 0) break;
      const keys = Array.isArray(entry.keys) ? entry.keys.filter(Boolean).join('、') : '';
      parts.push(`### 条目 ${index + 1}${keys ? `（关键词：${keys}）` : '（无关键词）'}\n${sliced}`);
    }
    return parts.join('\n\n');
  }

  /**
   * Build a bounded excerpt for ONE character, used by the per-character AI
   * pass: world/background entries plus that character's own entry.
   * @param {{ data: any }} inspection
   * @param {string} name character name or key.
   * @returns {string}
   */
  characterExcerpt(inspection, name) {
    const data = inspection?.data ?? {};
    const entries = (Array.isArray(data.character_book?.entries) ? data.character_book.entries : [])
      .filter((entry) => entry?.enabled !== false && typeof entry?.content === 'string' && entry.content.trim().length > 0);
    const needle = String(name ?? '').trim();
    const target = entries.find((entry) => Array.isArray(entry.keys)
      && entry.keys.some((key) => {
        const text = String(key ?? '').trim();
        return text.length > 0 && (text.includes(needle) || needle.includes(text));
      }))
      ?? entries.find((entry) => String(entry.content).includes(needle));
    const world = entries
      .filter((entry) => !Array.isArray(entry.keys) || entry.keys.length === 0)
      .map((entry) => String(entry.content).trim())
      .join('\n\n')
      .slice(0, 4000);
    const parts = [];
    if (typeof data.first_mes === 'string' && data.first_mes.trim().length > 0) {
      parts.push(`## 开场示例\n${data.first_mes.trim().slice(0, 1200)}`);
    }
    if (typeof data.scenario === 'string' && data.scenario.trim().length > 0) {
      parts.push(`## 场景\n${data.scenario.trim().slice(0, 800)}`);
    }
    if (world.length > 0) parts.push(`## 世界背景\n${world}`);
    if (target !== undefined) parts.push(`## 该角色的卡内档案\n${String(target.content).trim().slice(0, 3600)}`);
    return parts.join('\n\n');
  }

  /**
   * Store one source image used by an AI character split.
   * @param {{ data: Uint8Array, filename?: string }} payload
   * @returns {{ id: string, filename: string, ext: string, bytes: number }}
   */
  saveImage(payload) {
    const data = payload?.data;
    if (!(data instanceof Uint8Array) || data.length === 0) throw new Error('图片内容为空');
    const filename = clampString(payload?.filename).trim() || 'image';
    const matched = /\.(png|jpe?g|webp|gif|avif)$/i.exec(filename);
    const ext = (matched?.[0] ?? '.png').toLowerCase() === '.jpeg' ? '.jpg' : (matched?.[0] ?? '.png').toLowerCase();
    const id = `img-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    writeFileSync(join(this.imagesDir, `${id}${ext}`), data);
    return { id, filename, ext, bytes: data.length };
  }

  /**
   * Read one stored source image.
   * @param {string} id image id.
   * @returns {{ data: Buffer, mime: string, filename: string }}
   */
  readImage(id) {
    if (!/^img-[a-z0-9]+$/i.test(String(id ?? ''))) throw new Error('图片 id 无效');
    for (const ext of ['.png', '.jpg', '.webp', '.gif', '.avif']) {
      const file = join(this.imagesDir, `${id}${ext}`);
      if (!existsSync(file)) continue;
      const mime = ext === '.jpg' ? 'image/jpeg' : `image/${ext.slice(1)}`;
      return { data: readFileSync(file), mime, filename: `${id}${ext}` };
    }
    throw new Error(`图片不存在: ${id}`);
  }

  /**
   * Persist one AI split plan (source image + background + character boxes).
   * @param {{ imageId: string, originalName?: string, background?: string,
   *   characters: Array<{ name: string, draftId?: string, bbox?: Record<string, number> }> }} plan
   * @returns {string} plan id.
   */
  saveSplitPlan(plan) {
    const id = `split-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const record = {
      id,
      imageId: plan.imageId,
      originalName: clampString(plan.originalName),
      background: clampString(plan.background),
      characters: Array.isArray(plan.characters) ? plan.characters : [],
      createdAt: new Date().toISOString(),
    };
    this.writeJson(join(this.splitsDir, `${id}.json`), record);
    return id;
  }

  /**
   * Characters split out of an illustration that still have no avatar, with
   * the square to crop from the source image (pixels). The Client draws the
   * crop and sends it back through {@link setAvatarImage}.
   * @returns {Array<{ cardId: string, name: string, draft: boolean, imageId: string, crop: { x: number, y: number, size: number } }>}
   */
  pendingAvatarCrops() {
    const out = [];
    let files = [];
    try {
      files = readdirSync(this.splitsDir).filter((name) => name.endsWith('.json'));
    } catch {
      return out;
    }
    for (const file of files) {
      const plan = this.readJson(join(this.splitsDir, file), null);
      if (plan === null || typeof plan.imageId !== 'string') continue;
      let size = null;
      try {
        size = imageSize(this.readImage(plan.imageId).data);
      } catch {
        size = null;
      }
      if (size === null) continue;
      for (const character of Array.isArray(plan.characters) ? plan.characters : []) {
        const cardId = clampString(character?.draftId);
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(cardId)) continue;
        const draft = this.hasDraft(cardId);
        const card = draft ? this.getDraft(cardId) : this.getCard(cardId);
        if (card === null || clampString(card.avatar).length > 0) continue;
        const crop = avatarCrop(character.bbox, size.width, size.height);
        if (crop === null) continue;
        out.push({ cardId, name: card.name, draft, imageId: plan.imageId, crop });
      }
    }
    return out.slice(0, 48);
  }

  /**
   * Store an avatar image (PNG/JPEG/WebP) for one card or draft.
   * @param {string} cardId
   * @param {Uint8Array} data
   * @returns {string} the new `img:` avatar reference.
   */
  savePortraitImage(cardId, data) {
    if (imageSize(data) === null) throw new Error('不是可识别的图片（支持 PNG / JPEG / WebP）');
    if (!this.hasPersona(cardId)) throw new Error(`卡片不存在: ${cardId}`);
    const kind = isPng(data) ? 'png' : data[0] === 0xff ? 'jpg' : 'webp';
    return `img:${this.saveImage({ data, filename: `portrait.${kind}` }).id}`;
  }

  setAvatarImage(cardId, data) {
    if (imageSize(data) === null) throw new Error('不是可识别的图片');
    const draft = this.hasDraft(cardId);
    if (!draft && !this.hasPersona(cardId)) throw new Error(`卡片不存在: ${cardId}`);
    const kind = isPng(data) ? 'png' : data[0] === 0xff ? 'jpg' : 'webp';
    const saved = this.saveImage({ data, filename: `avatar.${kind}` });
    const avatar = `img:${saved.id}`;
    if (draft) this.updateDraft(cardId, { avatar });
    else this.updateCard(cardId, { avatar });
    this.appendAudit({ type: 'avatar-crop', cardId });
    return avatar;
  }

  /**
   * Promote one draft into a real card.
   * @param {string} draftId draft file stem.
   * @returns {Record<string, any>} the promoted card.
   */
  promoteDraft(draftId) {
    if (!this.hasDraft(draftId)) throw new Error(`草稿不存在: ${draftId}`);
    const card = this.readCard(this.draftsDir, draftId);
    if (this.hasPersona(draftId)) throw new Error(`同名卡片已存在: ${draftId}`);
    card.draft = false;
    card.updatedAt = new Date().toISOString();
    this.writeCard(this.personasDir, card);
    try { unlinkSync(join(this.draftsDir, `${draftId}.md`)); } catch { /* already gone */ }
    this.appendAudit({ type: 'draft-promote', cardId: card.id });
    return card;
  }

  /**
   * Update the editable parts of one existing card.
   * @param {string} id card id.
   * @param {{ name?: string, description?: string, tags?: string[], lore?: Array<Record<string, any>>,
   *   sections?: Record<string, string>, options?: { examples?: string, opening?: string } }} patch
   * @returns {Record<string, any>} the reloaded card.
   */
  /**
   * Snapshot the current card text into `history/<id>/<stamp>.md`, keeping the
   * newest 10 versions. Best-effort: a history failure never blocks a save.
   * @param {Record<string, any>} card card about to be overwritten.
   */
  archiveCard(card, label = '') {
    if (card === null || typeof card !== 'object' || typeof card.id !== 'string') return;
    try {
      const dir = join(this.historyDir, card.id);
      mkdirSync(dir, { recursive: true });
      // Strictly increasing per store so two saves in the same millisecond
      // still sort in save order (restore and pruning depend on it).
      const existing = readdirSync(dir).filter((name) => name.endsWith('.md'))
        .map((name) => Number.parseInt(name, 10)).filter(Number.isFinite);
      const epoch = Math.max(Date.now(), ...existing.map((value) => value + 1));
      const stamp = `${epoch}-${Math.random().toString(36).slice(2, 6)}`;
      writeFileSync(join(dir, `${stamp}.md`), serializeCard(card), 'utf8');
      // A label says why the version after this one exists (growth, restore).
      const labelsPath = join(dir, 'labels.json');
      const labels = this.readJson(labelsPath, {});
      if (typeof label === 'string' && label.length > 0) labels[stamp] = label.slice(0, 120);
      const files = readdirSync(dir).filter((name) => name.endsWith('.md')).sort();
      for (const old of files.slice(0, Math.max(0, files.length - MAX_HISTORY))) {
        try { unlinkSync(join(dir, old)); } catch { /* already gone */ }
        delete labels[old.slice(0, -3)];
      }
      this.writeJson(labelsPath, labels);
    } catch {
      /* history is a convenience, never a save blocker */
    }
  }

  /** @param {string} id @returns {Array<{ at: string, size: number }>} newest first. */
  listHistory(id) {
    try {
      const dir = join(this.historyDir, id);
      const labels = this.readJson(join(dir, 'labels.json'), {});
      return readdirSync(dir)
        .filter((name) => name.endsWith('.md'))
        .sort()
        .reverse()
        .map((name) => ({ at: name.slice(0, -3), size: statSync(join(dir, name)).size, label: typeof labels[name.slice(0, -3)] === 'string' ? labels[name.slice(0, -3)] : '' }));
    } catch {
      return [];
    }
  }

  /** @param {string} id @param {string} at @returns {string} */
  readHistory(id, at) {
    if (typeof at !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(at)) throw new Error('版本号无效');
    return readFileSync(join(this.historyDir, id, `${at}.md`), 'utf8');
  }

  /**
   * Restore one archived version over the live card. The current state is
   * archived first, so a restore is itself undoable.
   * @param {string} id @param {string} at @returns {Record<string, any>} the restored card.
   */
  restoreHistory(id, at) {
    const text = this.readHistory(id, at);
    const current = this.getCard(id);
    if (current !== null) this.archiveCard(current, '回滚前的版本');
    writeFileSync(join(this.personasDir, `${id}.md`), text, 'utf8');
    this.appendAudit({ type: 'card-restore', cardId: id, at });
    return this.getCard(id);
  }

  /** @param {string} name @returns {Record<string, any>|null} first card with that exact display name. */
  findCardByName(name) {
    const wanted = clampString(name).trim();
    if (wanted.length === 0) return null;
    return this.listCards().find((card) => card.broken !== true && card.name === wanted) ?? null;
  }

  /**
   * Update an editable draft in place (the draft editor shares the card editor).
   * @param {string} id draft id.
   * @param {Record<string, any>} patch normalized card fields.
   * @returns {Record<string, any>} the reloaded draft.
   */
  updateDraft(id, patch) {
    if (!this.hasDraft(id)) throw new Error(`草稿不存在: ${id}`);
    const card = this.readCard(this.draftsDir, id);
    const sections = {};
    for (const [key, value] of Object.entries(patch.sections ?? card.sections ?? {})) {
      if (typeof value === 'string') sections[key] = value;
    }
    const next = {
      ...card,
      name: clampString(patch.name).trim() || card.name,
      description: patch.description === undefined ? card.description : clampString(patch.description).trim(),
      avatar: patch.avatar === undefined ? card.avatar : clampString(patch.avatar),
      tags: patch.tags === undefined ? card.tags : toStringArray(patch.tags),
      lore: patch.lore === undefined
        ? card.lore
        : (Array.isArray(patch.lore) ? patch.lore.map(normalizeLoreEntry).filter((entry) => entry !== null) : []),
      sections,
      options: patch.options === undefined
        ? card.options
        : normalizeOptions(patch.options, { fallback: card.options }),
      updatedAt: new Date().toISOString(),
    };
    this.writeCard(this.draftsDir, next);
    return this.readCard(this.draftsDir, id);
  }

  updateCard(id, patch, meta = {}) {
    const card = this.getCard(id);
    if (card === null) throw new Error(`卡片不存在: ${id}`);
    const sections = {};
    for (const [key, value] of Object.entries(patch.sections ?? card.sections ?? {})) {
      if (typeof value === 'string') sections[key] = value;
    }
    const next = {
      ...card,
      name: clampString(patch.name).trim() || card.name,
      description: patch.description === undefined ? card.description : clampString(patch.description).trim(),
      avatar: patch.avatar === undefined ? card.avatar : clampString(patch.avatar),
      sources: patch.sources === undefined ? card.sources ?? [] : normalizeSourceList(patch.sources),
      source: { ...(card.source ?? {}), ...(patch.source ?? {}) },
      tags: patch.tags === undefined ? card.tags : toStringArray(patch.tags),
      lore: patch.lore === undefined
        ? card.lore
        : (Array.isArray(patch.lore) ? patch.lore.map(normalizeLoreEntry).filter((entry) => entry !== null) : []),
      sections,
      options: patch.options === undefined
        ? card.options
        : normalizeOptions(patch.options, { fallback: card.options }),
      updatedAt: new Date().toISOString(),
    };
    this.archiveCard(card, meta.label ?? '');
    this.writeCard(this.personasDir, next);
    this.appendAudit({ type: meta.label ? 'card-grow' : 'card-save', cardId: id });
    return this.getCard(id);
  }

  /** @param {string} draftId */
  deleteDraft(draftId) {
    try { unlinkSync(join(this.draftsDir, `${draftId}.md`)); } catch { /* already gone */ }
    try { unlinkSync(join(this.sourcesDir, `${draftId}.raw`)); } catch { /* no source */ }
  }
}

export { MAX_RAW_BYTES };
