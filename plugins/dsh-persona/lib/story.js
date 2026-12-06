/**
 * Living story state: everything that changes while a conversation plays out,
 * kept beside the (static) persona cards.
 *
 * Layout under the persona data directory:
 *
 *   stories/<sessionId>.json   per conversation: plot summary, per-character
 *                              state (affection, trust, mood, location, scene,
 *                              custom vars), the user's identity in this story,
 *                              out-of-character flag, branch links, snapshots
 *   memories/<cardId>.json     per character, across conversations: what the
 *                              character remembers about the user
 *   proposals/<cardId>.json    per character: growth suggestions waiting for
 *                              the user's yes or no, and the decided ones
 *   card-users.json            per character: who the user is to that character
 *
 * The rendering helpers here are pure; the store methods are synchronous like
 * PersonaStore (small files, read while the prompt is assembled).
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const CARD_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const MAX_SNAPSHOTS = 40;
const MAX_ANCHORS = 60;
const MAX_MEMORIES = 80;
const MAX_PROPOSALS = 60;
const MAX_STORIES = 500;
const MAX_VARS = 12;
export const STATE_DEFAULTS = Object.freeze({ affection: 50, trust: 50, mood: '', location: '', scene: '' });
export const GROWTH_SECTIONS = ['identity', 'personality', 'style', 'scenario', 'boundaries', 'reminder'];

/** @param {unknown} value @param {number} [max] */
function str(value, max = 400) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/** @param {unknown} value @param {number} fallback */
function int0to100(value, fallback) {
  const number = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.min(100, Math.round(number)));
}

function newId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Clamp one character's state.
 * @param {any} raw
 * @returns {{ affection: number, trust: number, mood: string, location: string, scene: string, vars: Record<string, string> }}
 */
export function normalizeState(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {};
  const vars = {};
  if (source.vars !== null && typeof source.vars === 'object') {
    for (const [key, value] of Object.entries(source.vars).slice(0, MAX_VARS)) {
      const name = str(key, 20);
      if (name.length === 0) continue;
      vars[name] = typeof value === 'number' ? String(value) : str(value, 60);
    }
  }
  return {
    affection: int0to100(source.affection, STATE_DEFAULTS.affection),
    trust: int0to100(source.trust, STATE_DEFAULTS.trust),
    mood: str(source.mood, 40),
    location: str(source.location, 60),
    scene: str(source.scene, 40),
    vars,
  };
}

/** @param {number} value 0–100 @returns {string} */
export function affectionLabel(value) {
  if (value >= 85) return '亲密';
  if (value >= 65) return '亲近';
  if (value >= 40) return '普通';
  if (value >= 20) return '冷淡';
  return '敌视';
}

const VAR_ALIASES = new Map([
  ['好感', 'affection'], ['好感度', 'affection'], ['affection', 'affection'],
  ['信任', 'trust'], ['信任度', 'trust'], ['trust', 'trust'],
  ['心情', 'mood'], ['情绪', 'mood'], ['mood', 'mood'],
  ['地点', 'location'], ['位置', 'location'], ['location', 'location'],
  ['情境', 'scene'], ['场合', 'scene'], ['scene', 'scene'],
  ['轮数', 'turns'], ['回合', 'turns'], ['turns', 'turns'],
]);

/**
 * Variables a condition can read.
 * @param {ReturnType<typeof normalizeState>} state
 * @param {{ turns?: number, titles?: string[] }} [extra]
 * @returns {Record<string, string|number>}
 */
export function conditionVars(state, extra = {}) {
  const vars = { ...state.vars };
  vars.affection = state.affection;
  vars.trust = state.trust;
  vars.mood = state.mood;
  vars.location = state.location;
  vars.scene = state.scene;
  vars.turns = Number(extra.turns) || 0;
  vars.titles = Array.isArray(extra.titles) ? extra.titles.join('、') : '';
  return vars;
}

/**
 * Evaluate a small condition: `好感 >= 60`, `心情 = 生气`, `地点 包含 学校`,
 * joined by `且` / `并且` / `and` / `&&` (all must hold) or `或` / `or` / `||`
 * (any group holds). Unknown variables are empty / 0. A malformed clause is false.
 * @param {string} expression
 * @param {Record<string, string|number>} vars
 * @returns {boolean}
 */
export function evalCondition(expression, vars) {
  const text = String(expression ?? '').trim();
  if (text.length === 0) return false;
  return text.split(/\s*(?:\|\||\bor\b|或者|或)\s*/i).some((group) => group.trim().length > 0
    && group.split(/\s*(?:&&|\band\b|并且|且|，|,)\s*/i).every((clause) => evalClause(clause, vars)));
}

function evalClause(clause, vars) {
  const match = /^(.+?)\s*(>=|<=|!=|==|=|>|<|≥|≤|≠|包含|不包含|是|不是)\s*(.+)$/.exec(clause.trim());
  if (match === null) return false;
  const name = match[1].trim();
  const key = VAR_ALIASES.get(name.toLowerCase()) ?? VAR_ALIASES.get(name) ?? name;
  const left = vars[key] ?? '';
  const op = { '≥': '>=', '≤': '<=', '≠': '!=', '==': '=', 是: '=', 不是: '!=' }[match[2]] ?? match[2];
  const right = match[3].trim().replace(/^["'“「](.*)["'”」]$/, '$1');
  const leftNumber = Number(left);
  const rightNumber = Number(right);
  const numeric = right.length > 0 && Number.isFinite(rightNumber) && String(left).length > 0 && Number.isFinite(leftNumber);
  switch (op) {
    case '>=': return numeric && leftNumber >= rightNumber;
    case '<=': return numeric && leftNumber <= rightNumber;
    case '>': return numeric && leftNumber > rightNumber;
    case '<': return numeric && leftNumber < rightNumber;
    case '=': return numeric ? leftNumber === rightNumber : String(left) === right;
    case '!=': return numeric ? leftNumber !== rightNumber : String(left) !== right;
    case '包含': return String(left).includes(right);
    case '不包含': return !String(left).includes(right);
    default: return false;
  }
}

/**
 * Parse the 「条件表现」 section: one rule per line, `- 条件：表现`.
 * @param {string} text
 * @returns {Array<{ when: string, text: string }>}
 */
export function parseConditions(text) {
  const rules = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim().replace(/^[-*•]\s*/, '');
    if (line.length === 0) continue;
    const match = /^(.+?)\s*[：:]\s*(.+)$/.exec(line);
    if (match === null) continue;
    rules.push({ when: match[1].trim().replace(/^(?:当|如果|若)\s*/, '').replace(/\s*时$/, ''), text: match[2].trim() });
  }
  return rules;
}

/**
 * Parse the 「情境」 section: `### 名字` entries, optional `- keys:` and
 * `- when:` lines, then the body.
 * @param {string} text
 * @returns {Array<{ title: string, keys: string[], when: string, content: string }>}
 */
export function parseSituations(text) {
  const entries = [];
  const parts = String(text ?? '').split(/^###[ \t]+/m);
  for (let index = 1; index < parts.length; index += 1) {
    const segment = parts[index];
    const newline = segment.indexOf('\n');
    const title = (newline === -1 ? segment : segment.slice(0, newline)).trim();
    let keys = [];
    let when = '';
    const body = [];
    let meta = true;
    for (const raw of (newline === -1 ? '' : segment.slice(newline + 1)).split(/\r?\n/)) {
      const line = raw.trim();
      if (meta) {
        const keysMatch = /^- (?:keys|关键词)[:：]\s*(.*)$/.exec(line);
        if (keysMatch !== null) { keys = keysMatch[1].split(/[,，、]/).map((key) => key.trim()).filter(Boolean); continue; }
        const whenMatch = /^- (?:when|条件)[:：]\s*(.*)$/.exec(line);
        if (whenMatch !== null) { when = whenMatch[1].trim(); continue; }
        if (line.length === 0) continue;
        meta = false;
      }
      body.push(raw);
    }
    if (title.length > 0) entries.push({ title, keys, when, content: body.join('\n').trim() });
  }
  return entries;
}

/**
 * Pick the situation in force: the one the story state names, else the first
 * whose condition holds, else the first whose keyword appears in the latest
 * exchange. At most one situation is active.
 * @param {ReturnType<typeof parseSituations>} situations
 * @param {Record<string, string|number>} vars
 * @param {string|undefined} recentText
 */
export function activeSituation(situations, vars, recentText) {
  if (!Array.isArray(situations) || situations.length === 0) return null;
  const scene = String(vars.scene ?? '').trim();
  if (scene.length > 0) {
    const named = situations.find((entry) => entry.title === scene);
    if (named !== undefined) return named;
  }
  const byCondition = situations.find((entry) => entry.when.length > 0 && evalCondition(entry.when, vars));
  if (byCondition !== undefined) return byCondition;
  const text = typeof recentText === 'string' ? recentText.toLowerCase() : '';
  if (text.length === 0) return null;
  return situations.find((entry) => entry.keys.some((key) => text.includes(key.toLowerCase()))) ?? null;
}

const OOC_RULES = [
  [/作为(?:一[个名])?(?:AI|ＡＩ|人工智能|语言模型|大模型|AI ?助手|智能助手)/i, '自称 AI'],
  [/我(?:只)?是(?:一[个名])?(?:AI|ＡＩ|人工智能|语言模型|大模型|程序|AI ?助手|智能助手)/i, '自称 AI'],
  [/\b(?:as an ai|as a language model|i(?:'m| am) an ai|language model)\b/i, '自称 AI'],
  [/(?:无法|不能|不便)(?:继续|进行)?(?:这种|这个|此类)?(?:角色扮演|扮演)/, '拒绝扮演'],
  [/有什么(?:我)?可以(?:帮|帮助|协助)(?:你|您)的/, '助手腔'],
  [/(?:^|\n)\s*(?:好的|当然|没问题)[，,！!。]?\s*(?:以下|下面)是/, '助手腔'],
  [/(?:^|\n)\s*(?:总结|注意事项|免责声明)[:：]/, '助手腔'],
];

/**
 * Heuristic out-of-character check on one reply. Cheap and local: it runs on
 * every turn end, so no model call. Returns the first reason found.
 * @param {string} text the character's reply.
 * @param {{ userName?: string }} [context]
 * @returns {string|null} reason, or null when the reply looks in character.
 */
export function detectOoc(text, context = {}) {
  const reply = String(text ?? '');
  if (reply.trim().length === 0) return null;
  for (const [pattern, reason] of OOC_RULES) {
    if (pattern.test(reply)) return reason;
  }
  const headings = reply.match(/^#{1,4}\s+\S/gm)?.length ?? 0;
  const bullets = reply.match(/^\s*(?:[-*]|\d+\.)\s+\S/gm)?.length ?? 0;
  if (headings >= 2 || bullets >= 5) return '写成了文档格式';
  const user = String(context.userName ?? '').trim();
  if (user.length > 0 && user !== '用户') {
    const escaped = user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|\\n)\\s*${escaped}\\s*[：:]`).test(reply)) return '替用户说话';
  }
  return null;
}

/** Words of a text for loose matching: CJK bigrams and lowercase latin words. */
function matchTerms(text) {
  const terms = new Set();
  const value = String(text ?? '').toLowerCase();
  for (const run of value.match(/[\u4e00-\u9fff]+/gu) ?? []) {
    for (let index = 0; index + 2 <= run.length; index += 1) terms.add(run.slice(index, index + 2));
  }
  for (const word of value.match(/[a-z0-9]{3,}/g) ?? []) terms.add(word);
  return terms;
}

const RECALL_STOP = new Set(['一个', '我们', '你们', '他们', '什么', '没有', '自己', '这个', '那个', '知道', '时候', '喜欢']);

/**
 * Older memories that the recent conversation mentions, best first: the
 * number of shared terms, at least two (or one rare-looking latin word).
 * @param {Array<{ text: string }>} items
 * @param {string} recentText
 * @param {number} limit
 */
export function recallMemories(items, recentText, limit) {
  if (limit <= 0 || !Array.isArray(items) || items.length === 0) return [];
  const recent = matchTerms(recentText);
  if (recent.size === 0) return [];
  return items
    .map((item, index) => {
      let score = 0;
      for (const term of matchTerms(item.text)) if (recent.has(term) && !RECALL_STOP.has(term)) score += /^[a-z0-9]+$/.test(term) ? 2 : 1;
      return { item, index, score };
    })
    .filter((entry) => entry.score >= 2)
    .sort((a, b) => b.score - a.score || b.index - a.index)
    .slice(0, limit)
    .map((entry) => entry.item);
}

/** The rewrite request steered into the conversation after an OOC reply. */
export function rewriteInstruction(names, reason) {
  const who = names.length > 0 ? `「${names.join('」「')}」` : '角色';
  return `【人格插件 · 出戏修正】上一条回复出戏了（${reason || '偏离人设'}）。请把那条当作没发生，直接以${who}的身份、按人格设定重新写这一条回复；不要道歉，不要提到修正、AI 或插件。`;
}

/** @returns {Record<string, any>} an empty story for one conversation. */
function emptyStory(sessionId) {
  return {
    sessionId,
    parentSessionId: null,
    forkedFrom: null,
    memoryCutoff: null,
    replies: 0,
    keptAt: 0,
    summary: '',
    states: {},
    user: { name: '', persona: '', titles: [] },
    ooc: null,
    expressions: {},
    proactive: { enabled: false, minutes: 30, quiet: true, sentToday: 0, day: '' },
    snapshots: [],
    anchors: [],
    updatedAt: null,
  };
}

/** Proactive messages: off by default, 5–720 idle minutes, quiet hours on. */
export function normalizeProactive(raw) {
  const value = raw !== null && typeof raw === 'object' ? raw : {};
  const minutes = Number(value.minutes);
  return {
    enabled: value.enabled === true,
    minutes: Number.isFinite(minutes) ? Math.min(720, Math.max(5, Math.round(minutes))) : 30,
    quiet: value.quiet !== false,
    sentToday: Math.max(0, Math.min(99, Number(value.sentToday) || 0)),
    day: typeof value.day === 'string' ? value.day.slice(0, 10) : '',
  };
}

/** @param {any} raw @param {string} sessionId */
function normalizeStory(raw, sessionId) {
  const base = emptyStory(sessionId);
  if (raw === null || typeof raw !== 'object') return base;
  const states = {};
  if (raw.states !== null && typeof raw.states === 'object') {
    for (const [cardId, state] of Object.entries(raw.states)) {
      if (CARD_ID_PATTERN.test(cardId)) states[cardId] = normalizeState(state);
    }
  }
  const user = raw.user !== null && typeof raw.user === 'object' ? raw.user : {};
  return {
    ...base,
    parentSessionId: SESSION_ID_PATTERN.test(raw.parentSessionId ?? '') ? raw.parentSessionId : null,
    forkedFrom: raw.forkedFrom !== null && typeof raw.forkedFrom === 'object' ? raw.forkedFrom : null,
    memoryCutoff: raw.memoryCutoff !== null && typeof raw.memoryCutoff === 'object' ? raw.memoryCutoff : null,
    replies: Math.max(0, Number(raw.replies) || 0),
    keptAt: Math.max(0, Number(raw.keptAt) || 0),
    summary: str(raw.summary, 2000),
    states,
    user: {
      name: str(user.name, 40),
      persona: str(user.persona, 2000),
      titles: Array.isArray(user.titles) ? user.titles.map((title) => str(title, 40)).filter(Boolean).slice(0, 12) : [],
    },
    ooc: raw.ooc !== null && typeof raw.ooc === 'object' && typeof raw.ooc.reason === 'string' ? raw.ooc : null,
    proactive: normalizeProactive(raw.proactive),
    expressions: raw.expressions !== null && typeof raw.expressions === 'object'
      ? Object.fromEntries(Object.entries(raw.expressions).filter(([cardId, id]) => CARD_ID_PATTERN.test(cardId) && typeof id === 'string').slice(0, 20))
      : {},
    snapshots: Array.isArray(raw.snapshots) ? raw.snapshots.slice(-MAX_SNAPSHOTS) : [],
    anchors: Array.isArray(raw.anchors) ? raw.anchors.filter((id) => typeof id === 'string').slice(0, MAX_ANCHORS) : [],
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

export class StoryStore {
  /** @param {string} root persona data directory. */
  constructor(root) {
    this.root = root;
    this.storiesDir = join(root, 'stories');
    this.memoriesDir = join(root, 'memories');
    this.proposalsDir = join(root, 'proposals');
    this.cardUsersPath = join(root, 'card-users.json');
    for (const dir of [this.storiesDir, this.memoriesDir, this.proposalsDir]) mkdirSync(dir, { recursive: true });
  }

  readJson(file, fallback) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      return parsed === null || typeof parsed !== 'object' ? fallback : parsed;
    } catch {
      return fallback;
    }
  }

  writeJson(file, value) {
    mkdirSync(dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    renameSync(temp, file);
  }

  // ------------------------------------------------------------ stories

  /** @param {string} sessionId */
  has(sessionId) {
    if (!SESSION_ID_PATTERN.test(String(sessionId))) return false;
    try { statSync(join(this.storiesDir, `${sessionId}.json`)); return true; } catch { return false; }
  }

  /** @param {string} sessionId @returns {ReturnType<typeof normalizeStory>} */
  get(sessionId) {
    if (!SESSION_ID_PATTERN.test(String(sessionId))) throw new Error('对话 id 无效');
    return normalizeStory(this.readJson(join(this.storiesDir, `${sessionId}.json`), null), sessionId);
  }

  /** @param {Record<string, any>} story */
  save(story) {
    const next = normalizeStory({ ...story, updatedAt: new Date().toISOString() }, story.sessionId);
    this.writeJson(join(this.storiesDir, `${story.sessionId}.json`), next);
    return next;
  }

  /** @param {string} sessionId @param {(story: Record<string, any>) => void} fn */
  update(sessionId, fn) {
    const story = this.get(sessionId);
    fn(story);
    return this.save(story);
  }

  /** Every stored story header, newest first (for branch trees and pruning). */
  list() {
    let names = [];
    try { names = readdirSync(this.storiesDir).filter((name) => name.endsWith('.json')); } catch { names = []; }
    return names.map((name) => this.get(name.slice(0, -5))).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  /** Drop the oldest stories past the cap. */
  prune() {
    const all = this.list();
    for (const story of all.slice(MAX_STORIES)) {
      try { unlinkSync(join(this.storiesDir, `${story.sessionId}.json`)); } catch { /* already gone */ }
    }
  }

  /** @param {string} sessionId @param {string} cardId */
  stateOf(story, cardId) {
    return story.states[cardId] ?? normalizeState({});
  }

  /**
   * Record one finished turn: reply count, branch anchors and a snapshot of the
   * story so a later branch from this point can restore it.
   * @param {string} sessionId
   * @param {{ seq: number, replies: number, anchors: string[] }} turn
   */
  recordTurn(sessionId, turn) {
    return this.update(sessionId, (story) => {
      story.replies = Math.max(0, Number(turn.replies) || 0);
      if (Array.isArray(turn.anchors) && turn.anchors.length > 0) story.anchors = turn.anchors.slice(0, MAX_ANCHORS);
      const last = story.snapshots.at(-1);
      const snapshot = {
        seq: Number(turn.seq),
        replies: story.replies,
        at: new Date().toISOString(),
        summary: story.summary,
        states: story.states,
        user: story.user,
      };
      if (last !== undefined && last.seq === snapshot.seq) story.snapshots[story.snapshots.length - 1] = snapshot;
      else story.snapshots.push(snapshot);
      story.snapshots = story.snapshots.slice(-MAX_SNAPSHOTS);
    });
  }

  /**
   * Start a branch: the child conversation inherits the parent's story as it
   * was at the snapshot (or the latest state), and hides memories the parent
   * gathered after that point.
   * @param {string} parentId
   * @param {string} childId
   * @param {number|undefined} atSeq branch point.
   */
  branch(parentId, childId, atSeq) {
    const parent = this.get(parentId);
    const snapshot = atSeq === undefined
      ? parent.snapshots.at(-1)
      : [...parent.snapshots].reverse().find((entry) => Number(entry.seq) <= atSeq);
    const base = snapshot ?? { summary: parent.summary, states: parent.states, user: parent.user, replies: parent.replies, seq: atSeq };
    const child = emptyStory(childId);
    child.parentSessionId = parentId;
    child.forkedFrom = { sessionId: parentId, seq: Number.isFinite(Number(base.seq)) ? Number(base.seq) : null, replies: Number(base.replies) || 0 };
    child.memoryCutoff = { sessionId: parentId, replies: Number(base.replies) || 0 };
    child.summary = base.summary ?? '';
    child.states = base.states ?? {};
    child.user = base.user ?? child.user;
    child.replies = Number(base.replies) || 0;
    child.keptAt = child.replies;
    // The branch's own anchors are filled in at its first finished turn.
    child.anchors = [];
    child.snapshots = parent.snapshots.filter((entry) => Number(entry.replies) <= child.replies);
    return this.save(child);
  }

  /**
   * Find the conversation a natively forked one came from: the stored story
   * sharing the most user-message ids with the child's inherited history.
   * @param {string[]} anchors child's user-message ids, oldest first.
   * @param {string} childId
   * @returns {string|null}
   */
  findParentByAnchors(anchors, childId) {
    if (!Array.isArray(anchors) || anchors.length === 0) return null;
    const wanted = new Set(anchors);
    // Most shared ids wins; on a tie, the story that strays least from the
    // child's history, then the one without a parent (the original line).
    let best = null;
    let bestKey = null;
    for (const story of this.list()) {
      if (story.sessionId === childId) continue;
      if (story.anchors[0] !== anchors[0]) continue;
      const score = story.anchors.filter((id) => wanted.has(id)).length;
      const key = [score, -(story.anchors.length - score), story.parentSessionId === null ? 1 : 0];
      if (bestKey === null || key[0] > bestKey[0] || (key[0] === bestKey[0] && (key[1] > bestKey[1] || (key[1] === bestKey[1] && key[2] > bestKey[2])))) {
        best = story.sessionId;
        bestKey = key;
      }
    }
    return best;
  }

  /**
   * Fold one story-keeper result into the conversation.
   * @param {string} sessionId
   * @param {{ summary?: string, states?: Record<string, any>, userTitles?: string[], keptAt?: number }} result states keyed by card id.
   */
  applyKeeper(sessionId, result) {
    return this.update(sessionId, (story) => {
      if (typeof result.summary === 'string' && result.summary.trim().length > 0) story.summary = result.summary.trim().slice(0, 2000);
      for (const [cardId, patch] of Object.entries(result.states ?? {})) {
        if (!CARD_ID_PATTERN.test(cardId) || patch === null || typeof patch !== 'object') continue;
        const current = story.states[cardId] ?? normalizeState({});
        story.states[cardId] = normalizeState({
          ...current,
          ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined && value !== null && value !== '')),
          vars: { ...current.vars, ...(patch.vars ?? {}) },
        });
      }
      if (Array.isArray(result.userTitles)) {
        story.user.titles = [...new Set([...story.user.titles, ...result.userTitles.map((title) => str(title, 40)).filter(Boolean)])].slice(-12);
      }
      if (Number.isFinite(result.keptAt)) story.keptAt = result.keptAt;
    });
  }

  // ----------------------------------------------------------- memories

  /** @param {string} cardId @returns {Array<{ id: string, text: string, sessionId: string, replies: number, at: string, pinned: boolean }>} */
  memories(cardId) {
    if (!CARD_ID_PATTERN.test(String(cardId))) return [];
    const raw = this.readJson(join(this.memoriesDir, `${cardId}.json`), {});
    return (Array.isArray(raw.items) ? raw.items : [])
      .filter((item) => item !== null && typeof item === 'object' && typeof item.text === 'string' && item.text.trim().length > 0)
      .map((item) => ({
        id: typeof item.id === 'string' ? item.id : newId(),
        text: str(item.text, 300),
        sessionId: typeof item.sessionId === 'string' ? item.sessionId : '',
        replies: Number(item.replies) || 0,
        at: typeof item.at === 'string' ? item.at : '',
        pinned: item.pinned === true,
      }));
  }

  writeMemories(cardId, items) {
    // Pinned memories are never pruned; the rest keep the newest.
    const pinned = items.filter((item) => item.pinned);
    const rest = items.filter((item) => !item.pinned).slice(-Math.max(0, MAX_MEMORIES - pinned.length));
    const kept = items.filter((item) => pinned.includes(item) || rest.includes(item));
    this.writeJson(join(this.memoriesDir, `${cardId}.json`), { items: kept });
    return kept;
  }

  /**
   * Add memories, skipping ones already remembered word for word.
   * @param {string} cardId
   * @param {string[]} texts
   * @param {{ sessionId?: string, replies?: number, pinned?: boolean }} [meta]
   * @returns {number} how many were new.
   */
  addMemories(cardId, texts, meta = {}) {
    if (!CARD_ID_PATTERN.test(String(cardId))) return 0;
    const items = this.memories(cardId);
    const known = new Set(items.map((item) => item.text));
    let added = 0;
    for (const text of texts) {
      const clean = str(text, 300);
      if (clean.length === 0 || known.has(clean)) continue;
      known.add(clean);
      items.push({ id: newId(), text: clean, sessionId: str(meta.sessionId, 128), replies: Number(meta.replies) || 0, at: new Date().toISOString(), pinned: meta.pinned === true });
      added += 1;
    }
    if (added > 0) this.writeMemories(cardId, items);
    return added;
  }

  /** @param {string} cardId @param {string} memoryId @param {{ text?: string, pinned?: boolean } | null} patch null deletes. */
  editMemory(cardId, memoryId, patch) {
    const items = this.memories(cardId);
    const index = items.findIndex((item) => item.id === memoryId);
    if (index === -1) throw new Error('这条记忆不存在');
    if (patch === null) items.splice(index, 1);
    else {
      if (typeof patch.text === 'string' && patch.text.trim().length > 0) items[index].text = str(patch.text, 300);
      if (typeof patch.pinned === 'boolean') items[index].pinned = patch.pinned;
    }
    return this.writeMemories(cardId, items);
  }

  /**
   * Memories one conversation may see: pinned first, then the newest, without
   * what a parent branch learned after this branch split off.
   * @param {string} cardId
   * @param {Record<string, any>|null} story
   * @param {number} [limit]
   */
  visibleMemories(cardId, story, limit = 12, recentText = '') {
    const cutoff = story?.memoryCutoff ?? null;
    const items = this.memories(cardId).filter((item) => cutoff === null
      || item.sessionId !== cutoff.sessionId || item.replies <= cutoff.replies);
    const pinned = items.filter((item) => item.pinned);
    const rest = items.filter((item) => !item.pinned);
    const room = Math.max(0, limit - pinned.length);
    // Recall: older memories the current talk touches get up to a third of
    // the room; the rest goes to the most recent ones.
    const recalled = recallMemories(rest.slice(0, Math.max(0, rest.length - room)), recentText, Math.floor(room / 3));
    const recent = rest.filter((item) => !recalled.includes(item)).slice(-(room - recalled.length));
    const chosen = new Set([...recalled, ...recent]);
    return [...pinned, ...rest.filter((item) => chosen.has(item))].slice(0, Math.max(limit, pinned.length));
  }

  // ---------------------------------------------------------- proposals

  /** @param {string} cardId */
  proposals(cardId) {
    if (!CARD_ID_PATTERN.test(String(cardId))) return [];
    const raw = this.readJson(join(this.proposalsDir, `${cardId}.json`), {});
    return Array.isArray(raw.items) ? raw.items.filter((item) => item !== null && typeof item === 'object' && typeof item.id === 'string') : [];
  }

  /**
   * Queue growth suggestions. A suggestion repeating a pending one is skipped.
   * @param {string} cardId
   * @param {Array<{ section: string, text: string, reason?: string }>} suggestions
   * @param {{ sessionId?: string }} [meta]
   */
  addProposals(cardId, suggestions, meta = {}) {
    if (!CARD_ID_PATTERN.test(String(cardId))) return 0;
    const items = this.proposals(cardId);
    const pending = new Set(items.filter((item) => item.status === 'pending').map((item) => `${item.section}:${item.text}`));
    let added = 0;
    for (const suggestion of suggestions) {
      const section = GROWTH_SECTIONS.includes(suggestion?.section) ? suggestion.section : null;
      const text = str(suggestion?.text, 400);
      if (section === null || text.length === 0 || pending.has(`${section}:${text}`)) continue;
      pending.add(`${section}:${text}`);
      items.push({ id: newId(), section, text, reason: str(suggestion?.reason, 200), sessionId: str(meta.sessionId, 128), at: new Date().toISOString(), status: 'pending' });
      added += 1;
    }
    if (added > 0) this.writeJson(join(this.proposalsDir, `${cardId}.json`), { items: items.slice(-MAX_PROPOSALS) });
    return added;
  }

  /** @param {string} cardId @param {string} proposalId @param {'accepted'|'rejected'} status */
  resolveProposal(cardId, proposalId, status) {
    const items = this.proposals(cardId);
    const item = items.find((entry) => entry.id === proposalId);
    if (item === undefined) throw new Error('这条建议不存在');
    if (item.status !== 'pending') throw new Error('这条建议已经处理过');
    item.status = status;
    item.decidedAt = new Date().toISOString();
    this.writeJson(join(this.proposalsDir, `${cardId}.json`), { items });
    return item;
  }

  // ---------------------------------------------------- per-card user

  /** @param {string} cardId @returns {{ name: string, persona: string }} */
  cardUser(cardId) {
    const raw = this.readJson(this.cardUsersPath, {});
    const entry = raw[cardId];
    return { name: str(entry?.name, 40), persona: str(entry?.persona, 2000) };
  }

  /** @param {string} cardId @param {{ name?: string, persona?: string }} value */
  setCardUser(cardId, value) {
    if (!CARD_ID_PATTERN.test(String(cardId))) throw new Error('卡片 id 无效');
    const raw = this.readJson(this.cardUsersPath, {});
    const next = { name: str(value?.name, 40), persona: str(value?.persona, 2000) };
    if (next.name.length === 0 && next.persona.length === 0) delete raw[cardId];
    else raw[cardId] = next;
    this.writeJson(this.cardUsersPath, raw);
    return next;
  }

  /** Forget everything stored for a deleted card. */
  forgetCard(cardId) {
    if (!CARD_ID_PATTERN.test(String(cardId))) return;
    for (const file of [join(this.memoriesDir, `${cardId}.json`), join(this.proposalsDir, `${cardId}.json`)]) {
      try { unlinkSync(file); } catch { /* nothing stored */ }
    }
    const users = this.readJson(this.cardUsersPath, {});
    if (users[cardId] !== undefined) {
      delete users[cardId];
      this.writeJson(this.cardUsersPath, users);
    }
  }
}
