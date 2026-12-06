/**
 * dsh-persona — Host half.
 *
 * Owns:
 *   1. the user-level persona store (`~/.dsh-persona`),
 *   2. the per-main-session `persona` system-prompt section,
 *   3. the agent tools `persona_list` / `persona_get` / `persona_save_draft`,
 *   4. a same-origin HTTP route the Client half uses for its status chip, the
 *      dedicated login page and the settings page.
 *
 * Login is one global state: the same card feeds every main session. Activation
 * is user-only — the only writer is the login page; no tool here can switch or
 * delete a persona.
 *
 * @module dsh-persona/host
 */
import { PersonaStore, toCharacterCardV2 } from './lib/store.js';
import { speechPlan } from './lib/speech.js';
import { PortraitStore, pickExpression, speakerText } from './lib/portraits.js';
import { WorldBookStore, fromSillyTavernWorld, isWorldBookId, toSillyTavernWorld } from './lib/worldbook.js';
import { SECTION_KEYS, joinGreetings, normalizeOptions, renderGroup, renderPersona, selectLore, splitGreetings } from './lib/cards.js';
import { extractDocument, htmlToText } from './lib/ingest.js';
import {
  StoryStore, activeSituation, affectionLabel, conditionVars, detectOoc, evalCondition,
  normalizeProactive, parseConditions, parseSituations, rewriteInstruction,
} from './lib/story.js';
import { readFileSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const ROUTE_PREFIX = '/api/dsh/persona';
const ACTION_HEADER = 'x-dsh-persona-action';
/** Archive password for one import request (URI-encoded), kept out of the URL and logs. */
const PASSWORD_HEADER = 'x-dsh-persona-password';
const MAX_BODY_BYTES = 1024 * 1024;
/** Character-card uploads (PNG covers can be a few MB); the JSON routes stay small. */
const MAX_IMPORT_BYTES = 16 * 1024 * 1024;
/** Build marker: re-evaluated on every module import, so a reload is observable. */
const BUILD_AT = new Date().toISOString();
/** Prompt section placement: right after the deployment persona prefix (order 0), before policies. */
const PERSONA_SECTION_ORDER = 1;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const CARD_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

/** Host plugin metadata: the core prompt registry is a hard dependency. */
export const inject = ['systemPrompt'];

/**
 * Whether one agent is a session the user opened directly (not a subagent or
 * teammate session). Durable lineage lives on the session header.
 * @param {any} agent live agent.
 * @returns {boolean}
 */
function isMainSession(agent) {
  const header = agent?.session?.header;
  if (header === undefined || header === null) return true;
  if (header.parentSession !== undefined && header.parentSession !== null) return false;
  if (header.origin === 'subagent') return false;
  if (Number.isFinite(header.delegationDepth) && header.delegationDepth > 0) return false;
  return true;
}

/** @param {string} value @returns {boolean} */
function isSafeCardId(value) {
  return typeof value === 'string' && CARD_ID_PATTERN.test(value);
}

/** @param {string} value @returns {boolean} */
function isSafeSessionId(value) {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value);
}

/**
 * Extract the plain text of the user messages entering a step, used to decide
 * which keyword lore entries are relevant for this turn.
 * @param {unknown} messages
 * @returns {string}
 */
function userTextOf(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  const parts = [];
  for (const message of messages) {
    if (message === null || typeof message !== 'object' || message.role !== 'user') continue;
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block !== null && typeof block === 'object' && block.type === 'text'
        && typeof block.text === 'string' && block.text.trim().length > 0) {
        parts.push(block.text);
      }
    }
  }
  return parts.join('\n').trim();
}

/** @param {any} message @returns {string} plain text blocks of one message. */
function messageText(message) {
  if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) return '';
  return message.content
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

/**
 * Read what a conversation has said so far, for the persona block: the text of
 * the last `depth` user turns (and the replies between them) for keyword lore,
 * and whether the character has replied yet (the opening greeting is only
 * delivered before the first reply).
 *
 * The prompt is assembled before the new user message is written to the
 * session, so the caller passes that pending message separately.
 *
 * @param {any} agent live agent.
 * @param {string|undefined} pending the user message about to enter this turn.
 * @param {number} depth user turns to look back (0 = only the pending message).
 * @param {{ countReplies?: boolean }} [extra] also count every character reply (group round-robin).
 * @returns {{ recentText: string|undefined, firstTurn: boolean, replies: number, latestUserText: string }}
 */
export function conversationContext(agent, pending, depth, extra = {}) {
  const parts = [];
  let firstTurn = false;
  let readable = false;
  let replies = 0;
  let latestUserText = typeof pending === 'string' ? pending.trim() : '';
  try {
    const session = agent?.session;
    const events = typeof session?.ownEvents === 'function' ? session.ownEvents() : null;
    if (Array.isArray(events)) {
      readable = true;
      let sawReply = Number(session.inheritedEventCount) > 0;
      let users = 0;
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index];
        if (event?.type === 'assistant/message') {
          const text = messageText(event.data?.message);
          if (text.length > 0) {
            sawReply = true;
            if (users < depth) parts.unshift(text);
          }
        } else if (event?.type === 'user/message') {
          const text = messageText(event.data);
          if (latestUserText.length === 0 && text.length > 0) latestUserText = text;
          if (users < depth && text.length > 0) parts.unshift(text);
          users += 1;
        }
        if (sawReply && users >= depth && latestUserText.length > 0) break;
      }
      firstTurn = !sawReply;
      if (extra.countReplies === true) {
        replies = events.filter((event) => event?.type === 'assistant/message' && messageText(event.data?.message).length > 0).length;
      }
    }
  } catch {
    readable = false;
  }
  if (!readable) firstTurn = false;
  if (typeof pending === 'string' && pending.trim().length > 0) parts.push(pending.trim());
  const recentText = parts.join('\n').slice(-12000);
  return { recentText: recentText.length > 0 ? recentText : undefined, firstTurn, replies, latestUserText };
}

/**
 * Every event of a conversation, inherited fork prefix included when the
 * session exposes it.
 * @param {any} agent
 * @returns {any[]}
 */
function sessionEvents(agent) {
  const session = agent?.session;
  try {
    if (typeof session?.snapshotEvents === 'function') {
      const all = session.snapshotEvents();
      if (Array.isArray(all)) return all;
    }
  } catch {
    /* fall back to the session's own events */
  }
  try {
    const own = session?.ownEvents?.();
    return Array.isArray(own) ? own : [];
  } catch {
    return [];
  }
}

/**
 * What a finished turn left behind: the last event seq (a branch point), the
 * number of character replies, user-message ids (to recognise native forks)
 * and the latest reply.
 * @param {any} agent
 */
export function turnFacts(agent) {
  const events = sessionEvents(agent);
  let replies = 0;
  const anchors = [];
  let lastReply = null;
  for (const event of events) {
    if (event?.type === 'assistant/message') {
      const text = messageText(event.data?.message);
      if (text.length > 0) {
        replies += 1;
        lastReply = { text, id: typeof event.data?.message?.id === 'string' ? event.data.message.id : null };
      }
    } else if (event?.type === 'user/message' && anchors.length < 60 && typeof event.data?.id === 'string') {
      anchors.push(event.data.id);
    }
  }
  const last = events.at(-1);
  const seq = Number.isInteger(last?.seq) ? last.seq : events.length - 1;
  return { seq, replies, anchors, lastReply, events };
}

const SHARE_FORMAT = 'dsh-persona-share';
const MAX_SHARE_IMAGE_BYTES = 4 * 1024 * 1024;

/**
 * One-file share package: the card (SillyTavern v2 JSON, so the card part is
 * readable anywhere), its avatar, its portraits and the world books bound to
 * it. Memories, stories and the user's own identity are never included.
 * @param {{ store: PersonaStore, worlds?: WorldBookStore, portraits?: PortraitStore }} deps
 * @param {string} id card id.
 */
export function buildSharePackage(deps, id) {
  const card = deps.store.getCard(id);
  if (card === null) throw new Error(`卡片不存在: ${id}`);
  const image = (ref) => {
    if (typeof ref !== 'string' || !ref.startsWith('img:')) return null;
    try {
      const read = deps.store.readImage(ref.slice(4));
      return read.data.length <= MAX_SHARE_IMAGE_BYTES ? { mime: read.mime, data: read.data.toString('base64') } : null;
    } catch {
      return null;
    }
  };
  const portraits = (deps.portraits?.list(id) ?? [])
    .map((item) => ({ label: item.label, keys: item.keys, image: image(item.image) }))
    .filter((item) => item.image !== null);
  const worldBooks = (deps.worlds?.list() ?? [])
    .filter((book) => book.scope === 'cards' && book.cardIds.includes(id))
    .map((book) => toSillyTavernWorld(book));
  return {
    format: SHARE_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    name: card.name,
    card: toCharacterCardV2(card),
    avatar: image(card.avatar),
    portraits,
    worldBooks,
  };
}

/**
 * Import a share package as a new card with its avatar, portraits and world
 * books (bound to the new card).
 * @returns {{ id: string, name: string, format: string, portraits: number, worldBooks: number }}
 */
export function importSharePackage(deps, pkg, filename, options = {}) {
  if (pkg?.format !== SHARE_FORMAT || pkg.card === null || typeof pkg.card !== 'object') throw new Error('不是有效的人格分享包');
  const result = deps.store.importText({ text: JSON.stringify(pkg.card), filename: filename || `${String(pkg.name ?? 'share')}.json` });
  const id = result.card.id;
  const bytesOf = (entry) => {
    if (entry === null || typeof entry !== 'object' || typeof entry.data !== 'string') return null;
    const data = Buffer.from(entry.data, 'base64');
    return data.length > 0 && data.length <= MAX_SHARE_IMAGE_BYTES ? new Uint8Array(data) : null;
  };
  const avatar = bytesOf(pkg.avatar);
  if (avatar !== null) {
    try { deps.store.setAvatarImage(id, avatar); } catch { /* avatar is optional */ }
  }
  let portraits = 0;
  if (deps.portraits !== undefined) {
    const items = [];
    for (const entry of (Array.isArray(pkg.portraits) ? pkg.portraits : []).slice(0, 24)) {
      const data = bytesOf(entry?.image);
      if (data === null) continue;
      try {
        items.push({ label: entry.label, keys: entry.keys, image: deps.store.savePortraitImage(id, data) });
      } catch { /* skip an unreadable image */ }
    }
    portraits = deps.portraits.save(id, items).length;
  }
  let worldBooks = 0;
  if (deps.worlds !== undefined) {
    for (const raw of (Array.isArray(pkg.worldBooks) ? pkg.worldBooks : []).slice(0, 10)) {
      const book = fromSillyTavernWorld(raw);
      if (book === null) continue;
      try {
        deps.worlds.save({ ...book, scope: 'cards', cardIds: [id] });
        worldBooks += 1;
      } catch { /* book limit reached */ }
    }
  }
  if (options.login === true) deps.store.setGlobal(id);
  return { id, name: result.card.name, format: 'share', portraits, worldBooks };
}

/**
 * Text of one assistant reply in a live conversation, or null.
 * @param {any} ctx Host context.
 * @param {string} sessionId
 * @param {string} messageId
 */
function replyTextById(ctx, sessionId, messageId) {
  let agent = null;
  try { agent = ctx.get('agents')?.get?.(sessionId) ?? null; } catch { agent = null; }
  if (agent === null) return null;
  for (const event of sessionEvents(agent)) {
    if (event?.type === 'assistant/message' && event.data?.message?.id === messageId) {
      const text = messageText(event.data.message);
      return text.length > 0 ? text : null;
    }
  }
  return null;
}

/**
 * The recent exchange as plain lines for the story keeper.
 * @param {any[]} events
 * @param {number} limit messages to keep.
 * @returns {string}
 */
function transcriptText(events, limit = 24) {
  const lines = [];
  for (const event of events) {
    if (event?.type === 'user/message') {
      const text = messageText(event.data);
      if (text.length > 0 && !text.startsWith('【人格插件')) lines.push(`【用户】${text.slice(0, 800)}`);
    } else if (event?.type === 'assistant/message') {
      const text = messageText(event.data?.message);
      if (text.length > 0) lines.push(`【角色】${text.slice(0, 1200)}`);
    }
  }
  return lines.slice(-limit).join('\n').slice(-16000);
}

/** A user-role message the plugin steers into a conversation. */
function pluginMessage(text) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'dsh-persona' }),
  });
}

/**
 * Story-derived render options for one conversation: plot summary, each
 * member's state, memories, situation and conditional rules, and who the user
 * is in this story.
 * @param {{ store: PersonaStore, stories: StoryStore }} deps
 * @param {string|undefined} sessionId
 * @param {Record<string, any>[]} cards mounted members.
 * @param {string|undefined} recentText latest exchange (situation keywords).
 */
export function storyOptions(deps, sessionId, cards, recentText) {
  const { store, stories } = deps;
  const config = store.config();
  const story = typeof sessionId === 'string' && stories.has(sessionId) ? stories.get(sessionId) : null;
  const perCard = {};
  for (const card of cards) {
    const recorded = story?.states?.[card.id] ?? null;
    const state = recorded ?? { affection: 50, trust: 50, mood: '', location: '', scene: '', vars: {} };
    const vars = conditionVars(state, { turns: story?.replies ?? 0, titles: story?.user?.titles ?? [] });
    const situation = activeSituation(parseSituations(card.sections?.situations), vars, recentText);
    const conditions = parseConditions(card.sections?.conditions)
      .filter((rule) => evalCondition(rule.when, vars))
      .map((rule) => rule.text);
    perCard[card.id] = {
      state: recorded === null ? null : { ...recorded, affectionLabel: affectionLabel(recorded.affection) },
      memories: config.memory ? stories.visibleMemories(card.id, story, 12, recentText).map((item) => item.text) : [],
      situation: situation === null ? null : { title: situation.title, content: situation.content },
      conditions,
    };
  }
  // Who the user is: this story's own identity, else what this character
  // knows the user as, else the global persona.
  const cardUser = cards.length > 0 ? stories.cardUser(cards[0].id) : { name: '', persona: '' };
  const userName = story?.user?.name || cardUser.name || config.userName;
  const userPersona = story?.user?.persona || cardUser.persona || config.userPersona;
  return {
    story: { summary: story?.summary ?? '', perCard },
    userName,
    userPersona,
    userTitles: story?.user?.titles ?? [],
  };
}

/**
 * Ask the default model to bring the story up to date from the recent
 * exchange: plot summary, each member's state, new memories and titles the
 * user earned. One small JSON call every few replies.
 * @param {{ ctx: any, store: PersonaStore, stories: StoryStore }} deps
 * @param {string} sessionId
 * @param {Record<string, any>[]} cards mounted members.
 * @param {any[]} events conversation events.
 * @param {number} replies character replies so far.
 * @returns {Promise<{ ok: boolean, message?: string, memories?: number }>}
 */
export async function keepStory(deps, sessionId, cards, events, replies) {
  const { ctx, store, stories } = deps;
  const llm = ctx.get('llm');
  const selection = ctx.get('agentDefaultModel')?.currentSelection?.();
  if (llm === undefined || llm === null || typeof llm.stream !== 'function'
    || typeof selection?.provider !== 'string' || typeof selection?.model !== 'string') {
    return { ok: false, message: '当前没有可用的默认模型，无法整理剧情' };
  }
  const transcript = transcriptText(events);
  if (transcript.length === 0) return { ok: false, message: '这个对话还没有内容' };
  const config = store.config();
  const story = stories.get(sessionId);
  const userName = story.user.name || stories.cardUser(cards[0]?.id).name || config.userName || '用户';
  const roster = cards.map((card) => {
    const state = story.states[card.id];
    const situations = parseSituations(card.sections?.situations).map((entry) => entry.title);
    const known = stories.memories(card.id).slice(-20).map((item) => `  - ${item.text}`).join('\n');
    return [
      `### ${card.name}`,
      `性格：${String(card.sections?.personality ?? card.description ?? '').slice(0, 300)}`,
      `当前状态：${state === undefined ? '（尚未记录，好感与信任默认 50）' : JSON.stringify({ affection: state.affection, trust: state.trust, mood: state.mood, location: state.location, scene: state.scene, vars: state.vars })}`,
      situations.length > 0 ? `可选情境：${situations.join('、')}` : '',
      known.length > 0 ? `已经记得的事：\n${known}` : '',
    ].filter((line) => line.length > 0).join('\n');
  }).join('\n\n');
  const system = [
    '你是角色扮演的剧情记录员。根据最近的对话，更新剧情状态，严格输出 JSON：',
    '{"summary":"前情提要：合并旧提要与新进展，第三人称，最多400字","characters":{"角色名":{"affection":0-100,"trust":0-100,"mood":"一个词","location":"所在地点","scene":"可选情境之一，或空字符串","vars":{"自定义状态":"值"},"memories":["这个角色从最近对话里新记住的、关于用户或两人关系的具体事实，每条一句，最多3条，已经记得的不要重复"]}},"userTitles":["用户在剧情中新获得的身份或头衔，没有就空数组"]}',
    `用户的名字是「${userName}」。好感与信任按剧情逐步变化，单次一般不超过 ±10；没有变化就保持原值。只依据对话内容，不要编造。只输出 JSON。`,
    ...(config.growth ? [
      '另外，如果最近的剧情让某个角色发生了持久的变化（性格软化、关系转变、新的经历或近况），可以在该角色下给出 "growth":[{"section":"personality|identity|style|scenario|boundaries|reminder","text":"建议追加到人设该分节的一句话","reason":"剧情依据，一句话"}]，最多2条；只写真正持久的变化，日常情绪波动不算，没有就不要给。',
    ] : []),
  ].join('\n');
  const prompt = [
    `=== 角色 ===\n${roster}`,
    `=== 旧的前情提要 ===\n${story.summary || '（无）'}`,
    `=== 最近的对话 ===\n${transcript}`,
    '=== 输出 ===\n只输出 JSON。',
  ].join('\n\n');
  let reply;
  try {
    reply = await runLlmText(llm, selection, system, prompt, 2048);
  } catch (error) {
    return { ok: false, message: `AI 调用失败：${String(error?.message ?? error)}` };
  }
  const parsed = parseJsonLoose(reply);
  if (parsed === null) return { ok: false, message: 'AI 没有返回可解析的剧情状态' };
  const byName = new Map();
  for (const card of cards) {
    byName.set(card.name, card);
    const short = String(card.name).split(/[（(]/u)[0].trim();
    if (short.length > 0 && !byName.has(short)) byName.set(short, card);
  }
  const states = {};
  let memories = 0;
  let proposals = 0;
  const characters = parsed.characters !== null && typeof parsed.characters === 'object' ? parsed.characters : {};
  for (const [name, entry] of Object.entries(characters)) {
    const card = byName.get(name) ?? byName.get(String(name).split(/[（(]/u)[0].trim()) ?? (cards.length === 1 ? cards[0] : undefined);
    if (card === undefined || entry === null || typeof entry !== 'object') continue;
    states[card.id] = {
      affection: entry.affection,
      trust: entry.trust,
      mood: entry.mood,
      location: entry.location,
      scene: typeof entry.scene === 'string' ? entry.scene : undefined,
      vars: entry.vars !== null && typeof entry.vars === 'object' ? entry.vars : {},
    };
    if (config.memory && Array.isArray(entry.memories)) {
      memories += stories.addMemories(card.id, entry.memories.map(String).slice(0, 3), { sessionId, replies });
    }
    if (config.growth && Array.isArray(entry.growth)) {
      proposals += stories.addProposals(card.id, entry.growth.slice(0, 2), { sessionId });
    }
  }
  stories.applyKeeper(sessionId, {
    summary: typeof parsed.summary === 'string' ? parsed.summary : undefined,
    states,
    userTitles: Array.isArray(parsed.userTitles) ? parsed.userTitles.map(String).slice(0, 4) : [],
    keptAt: replies,
  });
  return { ok: true, memories, proposals };
}

/**
 * Accept or reject one growth suggestion. Accepting appends the sentence to
 * its section through the normal save path, so the previous version is
 * archived (labelled with the reason) and can be restored from the timeline.
 * @param {{ store: PersonaStore, stories: StoryStore }} deps
 * @param {string} cardId
 * @param {string} proposalId
 * @param {boolean} accept
 * @param {string} [text] edited sentence, when the user changed it.
 */
export function resolveGrowth(deps, cardId, proposalId, accept, text) {
  const { store, stories } = deps;
  const card = store.getCard(cardId);
  if (card === null) throw new Error('卡片不存在');
  const proposal = stories.proposals(cardId).find((item) => item.id === proposalId);
  if (proposal === undefined) throw new Error('这条建议不存在');
  if (proposal.status !== 'pending') throw new Error('这条建议已经处理过');
  if (!accept) return stories.resolveProposal(cardId, proposalId, 'rejected');
  const sentence = typeof text === 'string' && text.trim().length > 0 ? text.trim().slice(0, 400) : proposal.text;
  const current = String(card.sections?.[proposal.section] ?? '').trim();
  store.updateCard(cardId, {
    sections: { ...(card.sections ?? {}), [proposal.section]: current.length > 0 ? `${current}\n${sentence}` : sentence },
  }, { label: `成长：${proposal.reason || sentence}`.slice(0, 120) });
  return stories.resolveProposal(cardId, proposalId, 'accepted');
}

/**
 * One character's timeline: saved versions (each restorable), growth
 * suggestions decided, and memories, newest first.
 * @param {{ store: PersonaStore, stories: StoryStore }} deps
 * @param {string} cardId
 */
export function cardTimeline(deps, cardId) {
  const { store, stories } = deps;
  const events = [];
  for (const version of store.listHistory(cardId)) {
    const epoch = Number.parseInt(version.at, 10);
    events.push({ kind: 'version', at: Number.isFinite(epoch) ? new Date(epoch).toISOString() : '', version: version.at, label: version.label ? `${version.label}（这是之前的版本）` : '手动保存前的版本' });
  }
  for (const item of stories.proposals(cardId)) {
    events.push({ kind: `growth-${item.status}`, at: item.decidedAt ?? item.at, label: item.text, reason: item.reason, section: item.section, id: item.id });
  }
  for (const item of stories.memories(cardId)) {
    events.push({ kind: 'memory', at: item.at, label: item.text, pinned: item.pinned, id: item.id });
  }
  return events.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

/**
 * Render options for one card under the current preferences.
 * @param {Record<string, any>} card
 * @param {Record<string, any>} config store config.
 * @param {Record<string, any>} [extra] per-call overrides.
 */
function renderOptionsFor(card, config, extra = {}) {
  const options = normalizeOptions(card?.options);
  return {
    includeExamples: options.examples !== 'off',
    openingMode: options.opening,
    firstTurn: true,
    userName: config?.userName ?? '',
    userPersona: config?.userPersona ?? '',
    maxChars: config?.maxRenderedChars,
    ...extra,
  };
}

/** @param {import('node:http').ServerResponse} res @param {number} status @param {unknown} payload */
function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

/**
 * Read a bounded JSON request body.
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Record<string, any>>}
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        const parsed = text.length === 0 ? {} : JSON.parse(text);
        resolve(parsed !== null && typeof parsed === 'object' ? parsed : {});
      } catch (error) {
        reject(new Error(`invalid JSON body: ${String(error?.message ?? error)}`));
      }
    });
    req.on('error', (error) => reject(error));
  });
}

/**
 * Read a bounded raw request body (uploaded character-card files).
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [limit]
 * @returns {Promise<Buffer>}
 */
function readBodyBytes(req, limit = MAX_IMPORT_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', (error) => reject(error));
  });
}

/**
 * Summarize one card for the UI and tools.
 * @param {Record<string, any>} card
 * @param {Record<string, { activations: number, lastActivatedAt: string|null }>} stats
 */
function cardSummary(card, stats) {
  return {
    id: card.id,
    name: card.name,
    description: card.description ?? '',
    tags: Array.isArray(card.tags) ? card.tags : [],
    avatar: card.avatar ?? '',
    activations: stats[card.id]?.activations ?? 0,
    lastActivatedAt: stats[card.id]?.lastActivatedAt ?? null,
    examples: card.options?.examples ?? 'always',
    opening: card.options?.opening ?? 'first',
    greetings: splitGreetings(card.sections?.opening).length,
    createdAt: card.createdAt ?? null,
    updatedAt: card.updatedAt ?? null,
    loreCount: Array.isArray(card.lore) ? card.lore.length : 0,
  };
}

/** @param {Record<string, any>} draft */
function draftSummary(draft) {
  return {
    id: draft.id,
    name: draft.name,
    description: draft.description ?? '',
    createdAt: draft.createdAt ?? null,
    mode: draft.extraction?.mode ?? 'strict',
    inferred: draft.extraction?.inferred ?? [],
    source: draft.source ?? null,
  };
}

/**
 * Build the payload shared by the HTTP state endpoint and action responses.
 * @param {{ ctx: any, store: PersonaStore }} deps
 * @param {string|undefined} sessionId
 */
function buildState(deps, sessionId) {
  const { ctx, store } = deps;
  const state = store.state();
  const stats = store.stats();
  const cards = store.listCards().filter((card) => card.broken !== true && card.enabled !== false);
  const byId = new Map(cards.map((card) => [card.id, card]));
  const loginCard = state.activePersonaId !== null ? byId.get(state.activePersonaId) ?? null : null;
  let inherited = true;
  if (isSafeSessionId(sessionId)) {
    const agent = ctx.get('agents')?.get?.(sessionId);
    if (agent !== undefined && agent !== null) inherited = isMainSession(agent);
  }
  return {
    ok: true,
    inherited,
    login: loginCard !== null
      ? {
        id: loginCard.id,
        name: loginCard.name,
        description: loginCard.description ?? '',
        tags: Array.isArray(loginCard.tags) ? loginCard.tags : [],
        avatar: loginCard.avatar ?? '',
      }
      : null,
    loginAt: state.updatedAt,
    global: {
      members: state.members.map((id) => byId.get(id)).filter(Boolean).map(memberSummary),
      groupMode: state.groupMode,
    },
    conversation: conversationStory(deps, conversationMount(store, byId, sessionId)),
    config: store.config(),
    recent: store.readAudit(20),
    cards: cards.map((card) => cardSummary(card, stats)),
    drafts: store.listDrafts().filter((draft) => draft.broken !== true).map(draftSummary),
    worldBooks: (deps.worlds?.list() ?? []).map((book) => ({
      id: book.id,
      name: book.name,
      enabled: book.enabled,
      scope: book.scope,
      cardIds: book.cardIds,
      entries: book.entries.length,
    })),
  };
}

/** @param {Record<string, any>} card */
function memberSummary(card) {
  return { id: card.id, name: card.name, avatar: card.avatar ?? '' };
}

/**
 * What one conversation uses: its own mount when it has one, else the global
 * mount. Null when no conversation id was given.
 * @param {PersonaStore} store
 * @param {Map<string, Record<string, any>>} byId usable cards.
 * @param {string|undefined} sessionId
 */
function conversationMount(store, byId, sessionId) {
  if (!isSafeSessionId(sessionId)) return null;
  const own = store.sessionMounts()[sessionId];
  const effective = store.effective(sessionId);
  return {
    sessionId,
    override: own !== undefined,
    muted: own !== undefined && effective === null,
    members: (effective?.personaIds ?? []).map((id) => byId.get(id)).filter(Boolean).map(memberSummary),
    groupMode: effective?.groupMode ?? 'natural',
  };
}

/**
 * Add the compact story facts the composer chip shows: the first member's
 * affection, mood and place, and whether the last reply broke character.
 * @param {{ stories?: StoryStore }} deps
 * @param {ReturnType<typeof conversationMount>} conversation
 */
function conversationStory(deps, conversation) {
  if (conversation === null) return conversation;
  if (deps.stories === undefined || !deps.stories.has(conversation.sessionId)) {
    const portraits = conversation.members.flatMap((member) => {
      const first = deps.portraits?.list(member.id)?.[0];
      return first === undefined ? [] : [{ cardId: member.id, name: member.name, label: first.label, image: first.image }];
    });
    return { ...conversation, portraits };
  }
  const story = deps.stories.get(conversation.sessionId);
  const first = conversation.members[0];
  const state = first === undefined ? undefined : story.states[first.id];
  const portraits = [];
  for (const member of conversation.members) {
    const items = deps.portraits?.list(member.id) ?? [];
    if (items.length === 0) continue;
    const chosen = items.find((item) => item.id === story.expressions[member.id])
      ?? pickExpression(items, { mood: story.states[member.id]?.mood ?? '' });
    portraits.push({ cardId: member.id, name: member.name, label: chosen.label, image: chosen.image });
  }
  return {
    ...conversation,
    portraits,
    story: {
      affection: state?.affection ?? null,
      trust: state?.trust ?? null,
      mood: state?.mood ?? '',
      location: state?.location ?? '',
      ooc: story.ooc === null ? null : { reason: story.ooc.reason, rewriting: story.ooc.rewriting === true },
    },
  };
}

/**
 * Parse JSON out of a model reply (tolerates fenced code blocks and prose).
 * @param {string} text
 * @returns {any|null}
 */
function parseJsonLoose(text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed.length === 0) return null;
  // A fenced block, closed or not (a reply cut by the output limit loses its
  // closing fence).
  const fenced = /```(?:json)?\s*([\s\S]*?)(?:```|$)/i.exec(trimmed);
  const candidate = fenced === null ? trimmed : fenced[1].trim();
  const start = candidate.indexOf('{');
  if (start === -1) return null;
  const end = candidate.lastIndexOf('}');
  const tryParse = (value) => {
    try {
      const parsed = JSON.parse(value);
      return parsed !== null && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  };
  if (end > start) {
    const direct = tryParse(candidate.slice(start, end + 1));
    if (direct !== null) return direct;
  }
  return tryParse(repairJson(candidate.slice(start)));
}

/**
 * Repair the usual ways a model's JSON breaks: raw newlines or tabs inside
 * strings, trailing commas, and a reply cut off mid-way (close the open
 * string, drop a dangling key or comma, close every open bracket).
 * @param {string} text JSON text starting at its first `{`.
 * @returns {string}
 */
export function repairJson(text) {
  let out = '';
  const stack = [];
  let inString = false;
  let escaped = false;
  for (const char of text) {
    if (inString) {
      if (escaped) { out += char; escaped = false; continue; }
      if (char === '\\') { out += char; escaped = true; continue; }
      if (char === '"') { out += char; inString = false; continue; }
      if (char === '\n') { out += '\\n'; continue; }
      if (char === '\r') continue;
      if (char === '\t') { out += '\\t'; continue; }
      out += char;
      continue;
    }
    if (char === '"') { inString = true; out += char; continue; }
    if (char === '{' || char === '[') { stack.push(char === '{' ? '}' : ']'); out += char; continue; }
    if (char === '}' || char === ']') {
      out = out.replace(/,\s*$/, '');
      if (stack.length > 0) stack.pop();
      out += char;
      if (stack.length === 0) return out;
      continue;
    }
    out += char;
  }
  // Cut off: finish the open string, then drop whatever cannot stand alone.
  if (escaped) out = out.slice(0, -1);
  if (inString) out += '"';
  out = out.replace(/,\s*$/, '')
    .replace(/,?\s*"(?:[^"\\]|\\.)*"\s*:\s*$/, '')
    .replace(/:\s*$/, ': null')
    .replace(/,\s*$/, '');
  // Inside an object, a lone trailing string is a key without its value.
  if (stack.at(-1) === '}') out = out.replace(/([,{])\s*"(?:[^"\\]|\\.)*"\s*$/, (match, lead) => (lead === '{' ? '{' : ''));
  while (stack.length > 0) {
    out = out.replace(/,\s*$/, '');
    out += stack.pop();
  }
  return out;
}

/**
 * One text-only model call, returning the concatenated text deltas.
 * @param {any} llm Host llm service.
 * @param {{ provider: string, model: string, reasoningEffort?: string }} selection
 * @param {string} system system prompt.
 * @param {string} prompt user prompt.
 * @param {number} maxTokens output budget.
 * @returns {Promise<string>}
 */
async function runLlmText(llm, selection, system, prompt, maxTokens, temperature = 0.2, options = {}) {
  let text = '';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 180000);
  const outer = options.signal;
  const onAbort = () => controller.abort();
  if (outer?.aborted === true) controller.abort();
  else outer?.addEventListener?.('abort', onAbort, { once: true });
  try {
    for await (const chunk of llm.stream({
      provider: selection.provider,
      model: selection.model,
      system,
      maxTokens,
      temperature,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      signal: controller.signal,
    })) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
    }
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener?.('abort', onAbort);
  }
  return text;
}

/**
 * Ask the current model whether a reply broke character, judged against the
 * mounted cards' identity, personality, style and boundaries. The local rule
 * result is passed as a hint; the model has the final word. Bounded: a short
 * reply budget and a 25 s timeout, and it honors the turn's abort signal.
 * @param {any} ctx Host context.
 * @param {Array<Record<string, any>>} cards mounted cards.
 * @param {string} replyText the reply under review.
 * @param {{ userName?: string, ruleHint?: string|null, signal?: AbortSignal }} [options]
 * @returns {Promise<{ ok: boolean, ooc?: boolean, reason?: string, message?: string }>}
 */
/**
 * Write the user's next line for them, in the role they play: their identity
 * in this story, the recent exchange and an optional direction ("我想道歉").
 * @returns {Promise<{ ok: boolean, text?: string, message?: string }>}
 */
export async function aiSuggestReply(ctx, deps, sessionId, cards, events, hint = '') {
  const llm = ctx.get('llm');
  const selection = ctx.get('agentDefaultModel')?.currentSelection?.();
  if (llm === undefined || llm === null || typeof llm.stream !== 'function'
    || typeof selection?.provider !== 'string' || typeof selection?.model !== 'string') {
    return { ok: false, message: '当前没有可用的默认模型' };
  }
  const options = storyOptions(deps, sessionId, cards);
  const user = options.userName || '用户';
  const transcript = transcriptText(events, 12).replace(/【用户】/g, `【${user}】`).replace(/【角色】/g, `【${cards.map((card) => card.name).join('、')}】`);
  if (transcript.trim().length === 0) return { ok: false, message: '对话还是空的，先聊几句' };
  const direction = String(hint ?? '').trim().slice(0, 200);
  const system = [
    `你替用户写他在角色扮演里的下一句话。用户扮演「${user}」${options.userPersona ? `，人设：${options.userPersona.slice(0, 600)}` : ''}。`,
    '要求：用户自己的口吻，第一人称；接住角色上一句并推动剧情；可以带一个简短的动作描写；不超过 80 个字；不要替角色说话；只输出这句话本身，不加引号以外的说明。',
  ].join('\n');
  const prompt = `=== 最近的对话 ===\n${transcript}\n\n${direction ? `=== 用户想表达的方向 ===\n${direction}\n\n` : ''}=== ${user}的下一句 ===`;
  let reply;
  try {
    reply = await runLlmText(llm, selection, system, prompt, 300, 0.9, { timeoutMs: 45000 });
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error) };
  }
  const text = String(reply ?? '').trim()
    .replace(new RegExp(`^【?${user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}】?\\s*[：:]\\s*`), '')
    .slice(0, 400);
  return text.length > 0 ? { ok: true, text } : { ok: false, message: '模型没有给出内容' };
}

const DECISIVE_OOC = new Set(['自称 AI', '拒绝扮演']);

export async function aiJudgeOoc(ctx, cards, replyText, options = {}) {
  const llm = ctx.get('llm');
  const selection = ctx.get('agentDefaultModel')?.currentSelection?.();
  if (llm === undefined || llm === null || typeof llm.stream !== 'function'
    || typeof selection?.provider !== 'string' || typeof selection?.model !== 'string') {
    return { ok: false, message: 'no-model' };
  }
  const digest = cards.map((card) => {
    const sections = card.sections ?? {};
    const pick = (key) => String(sections[key] ?? '').trim().slice(0, 600);
    return [`【${card.name}】`, `身份：${pick('identity')}`, `性格：${pick('personality')}`, `语言风格：${pick('style')}`, `禁忌：${pick('boundaries')}`]
      .filter((line) => !/：$/.test(line)).join('\n');
  }).join('\n\n');
  const user = String(options.userName ?? '').trim() || '用户';
  const system = [
    '你是角色扮演的审校。判断下面这条回复是否「出戏」。只输出 JSON：{"ooc": true|false, "reason": "不超过 12 个字"}。',
    '算出戏：自称 AI/模型/助手；跳出角色解释、道歉或谈论设定；性格、语气与人设明显矛盾；违反禁忌；替用户说话、行动或做决定；写成说明文档或列表报告。',
    '不算出戏：轻微的风格波动；剧情需要的情绪变化；角色在剧情里撒谎或隐瞒。拿不准时判 false。',
  ].join('\n');
  const hint = typeof options.ruleHint === 'string' && options.ruleHint.length > 0 ? `\n本地规则的初判（仅供参考，可能误报）：${options.ruleHint}` : '';
  const prompt = `=== 人设 ===\n${digest.slice(0, 4000)}\n\n用户扮演的角色叫「${user}」。${hint}\n\n=== 待审回复 ===\n${String(replyText ?? '').slice(0, 3000)}\n\n=== 输出 ===\n只输出 JSON。`;
  let reply;
  try {
    reply = await runLlmText(llm, selection, system, prompt, 120, 0, { signal: options.signal, timeoutMs: 25000 });
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error) };
  }
  const parsed = parseJsonLoose(reply);
  if (parsed === null || typeof parsed.ooc !== 'boolean') return { ok: false, message: 'ai-invalid' };
  const reason = typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 24) : '';
  return { ok: true, ooc: parsed.ooc, reason: parsed.ooc ? reason || '偏离人设' : '' };
}

/**
 * Ask the user's current default model to split a multi-character card into
 * persona drafts. Uses the Host `llm` service and `agentDefaultModel`, i.e. the
 * same model the user is talking to — no external service involved.
 * @param {any} ctx Host context.
 * @param {PersonaStore} store persona store.
 * @param {{ data: any }} inspection result of store.inspectSillyTavern.
 * @param {{ filename?: string }} meta import provenance.
 * @returns {Promise<{ ok: boolean, drafts?: Array<{draftId: string, name: string}>, background?: string, message?: string }>}
 */
export async function aiSplitCard(ctx, store, inspection, meta) {
  const llm = ctx.get('llm');
  const selection = ctx.get('agentDefaultModel')?.currentSelection?.();
  if (llm === undefined || llm === null || typeof llm.stream !== 'function'
    || typeof selection?.provider !== 'string' || typeof selection?.model !== 'string') {
    return { ok: false, message: '当前没有可用的默认模型，无法用 AI 拆卡（需要 llm + agentDefaultModel）' };
  }
  // Phase 1: light outline (background + character list). Deliberately small so
  // the reply can never be cut by the output-token limit.
  const outlineSystem = [
    '你是一个多角色酒馆卡拆分器。读取卡内记录，识别世界背景、所属作品和所有可扮演角色，输出严格 JSON：',
    '{"background":"世界背景摘要，最多500字","work":"所属作品（未知留空）","characters":[{"name":"中文角色名","summary":"一句话"}]}',
    '规则：只用记录里的信息；世界/规则/变量条目不是角色；角色名优先用条目关键词；最多16个角色；只输出 JSON。',
  ].join('\n');
  const candidates = Array.isArray(inspection.characterNames) && inspection.characterNames.length > 0
    ? `\n\n=== 卡内条目里出现的候选角色（尽量全部覆盖，不要遗漏）===\n${inspection.characterNames.join('、')}`
    : '';
  const outlinePrompt = `=== 卡内记录 ===\n${store.cardDigest(inspection)}${candidates}\n\n=== 输出 ===\n只输出 JSON。`;
  let outlineText;
  try {
    outlineText = await runLlmText(llm, selection, outlineSystem, outlinePrompt, 2048);
  } catch (error) {
    return { ok: false, message: `AI 调用失败：${String(error?.message ?? error)}` };
  }
  const outline = parseJsonLoose(outlineText);
  if (outline === null || !Array.isArray(outline.characters) || outline.characters.length === 0) {
    const preview = String(outlineText ?? '').replace(/\s+/g, ' ').slice(0, 240);
    return { ok: false, message: `AI 没有返回可解析的角色清单（${String(outlineText ?? '').length} 字符）：${preview}` };
  }
  const background = typeof outline.background === 'string' ? outline.background.trim() : '';
  const work = typeof outline.work === 'string' ? outline.work.trim() : '';
  // Card-recorded candidate names are authoritative (deterministic); the AI
  // outline only fills in when the book carries no named character entries.
  const recordedNames = Array.isArray(inspection.characterNames) ? inspection.characterNames : [];
  const outlineNames = outline.characters
    .map((entry) => (typeof entry?.name === 'string' ? entry.name.trim() : ''))
    .filter((name) => name.length > 0);
  const names = [...new Set((recordedNames.length > 0 ? recordedNames : outlineNames)
    .map((name) => String(name).trim())
    .filter((name) => name.length > 0))].slice(0, 20);
  if (names.length === 0) return { ok: false, message: 'AI 没有识别出角色名' };

  // Phase 2: one small structured call per character, four at a time, so each
  // reply stays comfortably inside the output budget.
  const characterSystem = [
    '你在为一张多角色卡里的单个角色生成人格卡字段。只用给定资料，不要编造。输出严格 JSON：',
    '{"name":"角色名","description":"一句话","tags":["标签"],"identity":"身份与背景，最多600字","personality":"性格与行为准则，最多300字","style":"语言风格，最多240字","boundaries":"禁忌与边界，最多240字","opening":"开场白，最多160字","lore":[{"title":"该角色专属设定","keys":["触发词"],"content":"最多300字"}]}',
    '只输出该角色的 JSON；没有的字段用空字符串；lore 最多2条。',
  ].join('\n');
  const batchSize = 4;
  const batches = [];
  for (let index = 0; index < names.length; index += batchSize) {
    batches.push(names.slice(index, index + batchSize));
  }
  async function loadCharacter(name) {
    const excerpt = store.characterExcerpt(inspection, name);
    if (recordedNames.length > 0 && !excerpt.includes('## 该角色的卡内档案')) return null;
    const prompt = `## 角色名：${name}\n\n=== 该角色与世界的记录 ===\n${excerpt}\n\n=== 输出 ===\n只输出 JSON。`;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const text = await runLlmText(llm, selection, characterSystem, prompt, 2048);
        const parsedCharacter = parseJsonLoose(text);
        if (parsedCharacter !== null && typeof parsedCharacter === 'object') {
          return { ...parsedCharacter, name };
        }
      } catch {
        /* retry once, then skip this character */
      }
    }
    return null;
  }
  const batchResults = await Promise.all(batches.map((batch) => Promise.all(batch.map((name) => loadCharacter(name)))));
  const characters = [];
  for (const batch of batchResults) {
    for (const character of batch) {
      if (character !== null) characters.push(character);
    }
  }
  // Fallback: a character whose structured call failed twice still gets a
  // draft built from the recorded entry text, clearly marked as unpolished.
  for (const name of names) {
    if (characters.some((character) => character.name === name)) continue;
    const excerpt = store.characterExcerpt(inspection, name);
    if (excerpt.length === 0) continue;
    characters.push({
      name,
      description: '卡内档案原文（AI 未能整理）',
      identity: excerpt.replace(/^#{2,6}\s*/gm, '').slice(0, 1600),
      lore: [],
    });
  }
  if (characters.length === 0) return { ok: false, message: 'AI 没有生成任何有效角色' };
  const parsed = { background, characters };
  const skipped = names.filter((name) => !characters.some((character) => character.name === name));
  const drafts = [];
  const seen = new Set();
  for (const character of parsed.characters.slice(0, 20)) {
    const name = typeof character?.name === 'string' ? character.name.trim() : '';
    if (name.length === 0 || seen.has(name)) continue;
    seen.add(name);
    const sections = {};
    for (const key of SECTION_KEYS) {
      if (key === 'examples') continue;
      const value = character?.[key];
      if (typeof value === 'string' && value.trim().length > 0) sections[key] = value.trim();
    }
    if (sections.identity === undefined) sections.identity = `你是「${name}」。`;
    const lore = [];
    if (background.length > 0) lore.push({ title: '世界背景', keys: [], mode: 'always', content: background });
    for (const entry of Array.isArray(character?.lore) ? character.lore : []) {
      const content = typeof entry?.content === 'string' ? entry.content.trim() : '';
      if (content.length === 0) continue;
      lore.push({
        title: (typeof entry.title === 'string' && entry.title.trim().length > 0 ? entry.title.trim() : '设定').slice(0, 80),
        keys: Array.isArray(entry.keys) ? entry.keys.map((key) => String(key).trim()).filter(Boolean).slice(0, 24) : [],
        mode: 'keyword',
        content,
      });
    }
    try {
      const draft = store.saveDraft({
        name,
        description: typeof character.description === 'string' ? character.description.trim().slice(0, 200) : '',
        tags: Array.isArray(character.tags) ? character.tags.map(String).slice(0, 12) : ['多角色卡'],
        mode: 'strict',
        sections,
        lore,
        source: { kind: 'ai-split', name: meta?.filename ?? '', raw: JSON.stringify({ background }), work },
      });
      drafts.push({ draftId: draft.draftId, name });
    } catch {
      /* one malformed character must not lose the others */
    }
  }
  if (drafts.length === 0) return { ok: false, message: 'AI 没有给出有效的角色条目' };
  store.appendAudit({ type: 'ai-split', filename: meta?.filename ?? '', drafts: drafts.length, skipped: skipped.length });
  return { ok: true, drafts, background, skipped };
}

/**
 * Normalize ONE persona source (card fields, Markdown, Word or plain text) into
 * a canonical card with the user's current default model. This is the quality
 * pass every import runs through; the caller falls back to deterministic
 * parsing only when the model is unavailable or returns unusable output.
 * @param {any} ctx Host context.
 * @param {PersonaStore} store persona store.
 * @param {string} sourceText bounded source material.
 * @param {{ filename?: string }} meta import provenance.
 * @returns {Promise<{ ok: boolean, card?: Record<string, any>, message?: string }>}
 */
export async function aiNormalizeCard(ctx, store, sourceText, meta) {
  const llm = ctx.get('llm');
  const selection = ctx.get('agentDefaultModel')?.currentSelection?.();
  if (llm === undefined || llm === null || typeof llm.stream !== 'function'
    || typeof selection?.provider !== 'string' || typeof selection?.model !== 'string') {
    return { ok: false, message: '当前没有可用的默认模型，无法用 AI 整理' };
  }
  const text = String(sourceText ?? '').trim();
  if (text.length === 0) return { ok: false, message: '没有可整理的文本' };
  const system = [
    '你是人格卡整理器。把用户提供的原始资料（可能是酒馆卡字段、Markdown、Word 文本或一段设定）整理成一张规范人格卡，严格输出 JSON。',
    '要求：',
    '1. 只使用资料里的信息，不要编造；缺失字段留空字符串。',
    '2. 把世界观/背景/规则整理进 lore（背景类用 mode=always，角色或事件类用 mode=keyword 并给触发词）。',
    '3. 不要遗漏资料里的重要设定，也不要混入资料之外的内容。',
    '4. 输出格式：{"name":"...","description":"一句话","tags":["..."],"identity":"身份与背景","personality":"性格与行为准则","style":"语言风格","scenario":"场景（所处情境，没有就留空）","boundaries":"禁忌与边界","examples":"示例对话（原文有才写，保留原样）","opening":"开场白（原文有才写，保留原样）","reminder":"每轮提醒（原文有才写）","lore":[{"title":"...","keys":["..."],"content":"..."}]}',
    '5. identity 最多 1200 字，examples 与 opening 最多 1500 字，其它分节最多 600 字；lore 最多 8 条、每条最多 500 字。保留 {{user}} / {{char}} 占位符原样。只输出 JSON，不要解释。',
    '6. JSON 顶层额外返回：subject（角色名）、work（所属作品；原创或未知留空）、needsSupplement（仅当角色明确出自知名动漫/游戏/影视/小说且卡内信息不足时为 true）、searchQueries（最多3条用于检索官方资料的查询词）。',
  ].join('\n');
  let reply;
  try {
    reply = await runLlmText(llm, selection, system, `=== 原始资料 ===\n${text.slice(0, 26000)}\n\n=== 输出 ===\n只输出 JSON。`, 4096);
  } catch (error) {
    return { ok: false, message: `AI 调用失败：${String(error?.message ?? error)}` };
  }
  const parsed = parseJsonLoose(reply);
  const name = typeof parsed?.name === 'string' ? parsed.name.trim() : '';
  if (parsed === null || name.length === 0) {
    const preview = String(reply ?? '').replace(/\s+/g, ' ').slice(0, 200);
    return { ok: false, message: `AI 没有返回可解析的人格卡（${String(reply ?? '').length} 字符）：${preview}` };
  }
  const sections = {};
  for (const key of SECTION_KEYS) {
    const value = parsed[key];
    if (typeof value === 'string' && value.trim().length > 0) sections[key] = value.trim();
  }
  const lore = [];
  for (const entry of Array.isArray(parsed.lore) ? parsed.lore : []) {
    const content = typeof entry?.content === 'string' ? entry.content.trim() : '';
    if (content.length === 0) continue;
    const keys = Array.isArray(entry.keys) ? entry.keys.map((key) => String(key).trim()).filter(Boolean).slice(0, 24) : [];
    lore.push({
      title: (typeof entry.title === 'string' && entry.title.trim().length > 0 ? entry.title.trim() : '设定').slice(0, 80),
      keys,
      mode: keys.length > 0 ? 'keyword' : 'always',
      content: content.slice(0, 1200),
    });
  }
  const work = typeof parsed.work === 'string' ? parsed.work.trim() : '';
  const card = store.createCard({
    name: name.slice(0, 80),
    description: typeof parsed.description === 'string' ? parsed.description.trim().slice(0, 200) : '',
    tags: Array.isArray(parsed.tags) ? parsed.tags.map(String).slice(0, 12) : ['AI 整理'],
    avatar: typeof meta?.avatar === 'string' ? meta.avatar : '',
    sources: Array.isArray(meta?.sources) ? meta.sources : [],
    sections,
    lore,
    source: { type: 'ai', origin: meta?.filename ?? '', work },
  });
  store.appendAudit({ type: 'ai-normalize', cardId: card.id, filename: meta?.filename ?? '' });
  const hints = {
    subject: typeof parsed.subject === 'string' ? parsed.subject.trim() : name,
    work: typeof parsed.work === 'string' ? parsed.work.trim() : '',
    needsSupplement: parsed.needsSupplement === true,
    searchQueries: Array.isArray(parsed.searchQueries)
      ? parsed.searchQueries.map(String).map((query) => query.trim()).filter(Boolean).slice(0, 3)
      : [],
  };
  return { ok: true, card, hints };
}

/** Readable text for an enrichment failure reason. @param {string|undefined} reason */
export function enrichReasonText(reason) {
  const texts = {
    'web-unavailable': '联网补全需要 dsh 的联网工具（web），当前环境没有开启',
    'ai-unavailable': '当前没有可用的默认模型，无法补全',
    'not-needed': '这张卡的内容已经比较完整，不需要补全',
    'no-material': '没有搜到可用的资料，换个作品名再试试',
    'ai-failed': '调用模型失败（可能超时或网络中断），稍后再试',
    'ai-invalid': '模型两次都没有返回能读懂的结果，稍后再试；卡片没有被改动',
    'nothing-added': '搜到的资料里没有卡上缺的内容，卡片保持原样',
  };
  return texts[reason] ?? `补全失败（${String(reason ?? '未知原因')}）`;
}

/**
 * One-sentence character creation: expand a short idea ("傲娇的猫娘咖啡店店长")
 * into a complete draft card — sections, two or three greetings, example
 * dialogue and a few lore entries. The result is a draft, so the user reviews
 * it in the editor before it can be mounted.
 * @param {any} ctx Host context.
 * @param {PersonaStore} store persona store.
 * @param {string} idea the user's one-line idea (at most 400 characters).
 * @returns {Promise<{ ok: boolean, draftId?: string, name?: string, message?: string }>}
 */
export async function aiCreateFromIdea(ctx, store, idea) {
  const llm = ctx.get('llm');
  const selection = ctx.get('agentDefaultModel')?.currentSelection?.();
  if (llm === undefined || llm === null || typeof llm.stream !== 'function'
    || typeof selection?.provider !== 'string' || typeof selection?.model !== 'string') {
    return { ok: false, message: '当前没有可用的默认模型，无法捏人' };
  }
  const text = String(idea ?? '').trim().slice(0, 400);
  if (text.length === 0) return { ok: false, message: '先用一句话描述想要的角色' };
  const system = [
    '你是角色扮演人格卡作者。用户用一句话描述想要的角色，你把它扩写成一张完整、可直接用于角色扮演的人格卡，严格输出 JSON。',
    '要求：',
    '1. 忠于用户的描述；描述没提到的细节可以合理创作，但要前后一致、有记忆点，避免空泛形容词堆砌。',
    '2. 如果描述点名了已有作品里的角色，按你确知的官方设定写，不确定的不要编造，并在 description 里注明出处。',
    '3. 用 {{user}} 指代用户，{{char}} 指代角色本人。',
    '4. 输出格式：{"name":"角色名","description":"一句话简介","tags":["3-6个标签"],"identity":"身份与背景，300-600字","personality":"性格与行为准则，150-300字","style":"语言风格（口癖、称呼、句式），100-200字","scenario":"与 {{user}} 相遇的场景，100-200字","boundaries":"禁忌与边界，50-150字","examples":"2-3段示例对话，每段用 {{user}}: 与 {{char}}: 开头的行","greetings":["2-3条风格不同的开场白，每条80-200字，带动作描写"],"reminder":"每轮提醒，一两句，帮助保持人设","lore":[{"title":"设定名","keys":["触发词"],"content":"最多200字"}]}',
    '5. lore 2-4 条，写地点、组织、重要人物或物品；只输出 JSON，不要解释。',
  ].join('\n');
  let reply;
  try {
    reply = await runLlmText(llm, selection, system, `=== 一句话描述 ===\n${text}\n\n=== 输出 ===\n只输出 JSON。`, 4096, 0.8);
  } catch (error) {
    return { ok: false, message: `AI 调用失败：${String(error?.message ?? error)}` };
  }
  const parsed = parseJsonLoose(reply);
  const name = typeof parsed?.name === 'string' ? parsed.name.trim().slice(0, 80) : '';
  if (parsed === null || name.length === 0) {
    const preview = String(reply ?? '').replace(/\s+/g, ' ').slice(0, 200);
    return { ok: false, message: `AI 没有返回可解析的人格卡：${preview}` };
  }
  const clip = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
  const greetings = (Array.isArray(parsed.greetings) ? parsed.greetings : [parsed.opening])
    .map((entry) => clip(entry, 1200)).filter((entry) => entry.length > 0).slice(0, 4);
  const sections = {
    identity: clip(parsed.identity, 2000),
    personality: clip(parsed.personality, 1200),
    style: clip(parsed.style, 800),
    scenario: clip(parsed.scenario, 800),
    boundaries: clip(parsed.boundaries, 800),
    examples: clip(parsed.examples, 2400),
    opening: joinGreetings(greetings),
    reminder: clip(parsed.reminder, 400),
  };
  const lore = (Array.isArray(parsed.lore) ? parsed.lore : []).slice(0, 6).map((entry) => ({
    title: clip(entry?.title, 80) || '设定',
    keys: Array.isArray(entry?.keys) ? entry.keys.map((key) => String(key).trim()).filter(Boolean).slice(0, 12) : [],
    mode: 'keyword',
    content: clip(entry?.content, 800),
  })).filter((entry) => entry.content.length > 0);
  const saved = store.saveDraft({
    name,
    description: clip(parsed.description, 200),
    tags: [...(Array.isArray(parsed.tags) ? parsed.tags.map(String).slice(0, 8) : []), '一句话捏人'],
    sections,
    lore,
    mode: 'augment',
    inferred: Object.keys(sections).filter((key) => sections[key].length > 0),
    source: { kind: 'idea', name: '一句话捏人', raw: text },
  });
  store.appendAudit({ type: 'ai-create', draftId: saved.draftId });
  return { ok: true, draftId: saved.draftId, name };
}

/**
 * Enrich one imported card from the web: search official/wiki-adjacent sources,
 * fetch up to two pages, then ask the current model to add ONLY missing pieces.
 * Existing complete sections are appended to, never replaced; supplements carry
 * their source URLs and are audited.
 * @param {any} ctx Host context.
 * @param {PersonaStore} store persona store.
 * @param {Record<string, any>} card freshly imported card.
 * @param {{ subject?: string, work?: string, needsSupplement?: boolean, searchQueries?: string[] }} hints
 * @returns {Promise<{ ok: boolean, added?: string[], loreAdded?: number, sources?: string[], reason?: string }>}
 */
/**
 * Ask the default model which work a card's character comes from. Used when a
 * card has no recorded `source.work` but the user asks for web enrichment.
 * @param {any} ctx host context.
 * @param {Record<string, any>} card
 * @returns {Promise<{ ok: boolean, work?: string, message?: string }>}
 */
export async function aiDetectWork(ctx, card) {
  const llm = ctx.get('llm');
  const selection = ctx.get('agentDefaultModel')?.currentSelection?.();
  if (llm === undefined || llm === null || typeof llm.stream !== 'function'
    || typeof selection?.provider !== 'string' || typeof selection?.model !== 'string') {
    return { ok: false, message: '当前没有可用的默认模型' };
  }
  const system = [
    '你是作品识别器。根据角色卡内容判断该角色出自哪部作品（动漫、游戏、小说、影视等）。',
    '只输出 JSON：{"work":"作品中文名","confidence":0到1的小数}。',
    '若无法确定，或角色明显是原创、自设角色，work 输出空字符串、confidence 输出 0。',
  ].join('\n');
  const identity = typeof card.sections?.identity === 'string' ? card.sections.identity.slice(0, 800) : '';
  const prompt = `角色名：${card.name}\n一句话：${card.description ?? ''}\n身份：${identity}\n\n只输出 JSON。`;
  try {
    const reply = await runLlmText(llm, selection, system, prompt, 200);
    const parsed = parseJsonLoose(reply);
    const work = typeof parsed?.work === 'string' ? parsed.work.trim().slice(0, 120) : '';
    const confidence = Number(parsed?.confidence);
    if (work.length === 0 || !Number.isFinite(confidence) || confidence < 0.6) {
      return { ok: false, message: '没能从卡里的内容认出所属作品' };
    }
    return { ok: true, work };
  } catch (error) {
    return { ok: false, message: `作品识别失败：${String(error?.message ?? error)}` };
  }
}

export async function aiEnrichCard(ctx, store, card, hints) {
  const web = ctx.get('web');
  const llm = ctx.get('llm');
  const selection = ctx.get('agentDefaultModel')?.currentSelection?.();
  if (web === undefined || web === null || typeof web.search !== 'function' || typeof web.fetch !== 'function') {
    return { ok: false, reason: 'web-unavailable' };
  }
  if (llm === undefined || llm === null || typeof llm.stream !== 'function'
    || typeof selection?.provider !== 'string' || typeof selection?.model !== 'string') {
    return { ok: false, reason: 'ai-unavailable' };
  }
  const subject = (typeof hints?.subject === 'string' && hints.subject.trim().length > 0 ? hints.subject : card.name).trim();
  const work = typeof hints?.work === 'string' ? hints.work.trim() : '';
  const sectionChars = Object.values(card.sections ?? {}).reduce((sum, value) => sum + (typeof value === 'string' ? value.length : 0), 0);
  // Known-work characters whose card is still thin get enriched even if the
  // model did not explicitly flag itself; original characters never do.
  const shouldEnrich = hints?.needsSupplement === true || (work.length > 0 && sectionChars < 900);
  if (!shouldEnrich) return { ok: false, reason: 'not-needed' };
  const queries = (Array.isArray(hints.searchQueries) ? hints.searchQueries : [])
    .map(String).map((query) => query.trim()).filter(Boolean).slice(0, 3);
  if (queries.length === 0) {
    queries.push(`${subject} ${work} 设定`, `${work} ${subject} 官方 wiki`);
  }
  const signals = [];
  const search = async (query) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      return await web.search({ query, maxResults: 4 }, controller.signal);
    } finally {
      clearTimeout(timer);
    }
  };
  const sourceMap = new Map();
  for (const query of queries) {
    try {
      const result = await search(query);
      if (typeof result?.content === 'string' && result.content.trim().length > 0) {
        signals.push(`搜索摘要：${result.content.trim().slice(0, 1200)}`);
      }
      for (const source of result?.sources ?? []) {
        if (typeof source?.url === 'string' && source.url.startsWith('http') && !sourceMap.has(source.url)) {
          sourceMap.set(source.url, {
            url: source.url,
            title: typeof source.title === 'string' ? source.title : '',
            snippet: (source.summary ?? source.snippet ?? '').toString().slice(0, 600),
          });
        }
      }
    } catch {
      /* one failed query must not abort enrichment */
    }
  }
  const sources = [...sourceMap.values()].slice(0, 6);
  const pages = [];
  for (const source of sources.slice(0, 2)) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const fetched = await web.fetch({ url: source.url }, controller.signal);
      if (fetched !== undefined && fetched !== null && fetched.statusCode >= 200 && fetched.statusCode < 300 && fetched.body) {
        const raw = String(fetched.body.content ?? '');
        const text = (fetched.body.kind === 'html' ? htmlToText(raw) : raw).trim().slice(0, 5000);
        if (text.length > 0) pages.push({ url: source.url, title: source.title, text });
      }
    } catch {
      /* a blocked page never fails the import */
    } finally {
      clearTimeout(timer);
    }
  }
  const material = [
    ...signals,
    ...sources.map((source) => `- [${source.title || source.url}] ${source.snippet}`),
    ...pages.map((page) => `### ${page.title || page.url}\n${page.url}\n${page.text}`),
  ].join('\n').trim();
  if (material.length === 0) return { ok: false, reason: 'no-material' };
  // Greetings, example dialogue, situations and rules are never enriched and
  // can be long: leave them out so the reply has room to finish.
  const digestSections = {};
  for (const key of ['identity', 'personality', 'style', 'scenario', 'boundaries']) {
    const value = card.sections?.[key];
    if (typeof value === 'string' && value.trim().length > 0) digestSections[key] = value.trim().slice(0, 1500);
  }
  const cardDigest = JSON.stringify({
    name: card.name,
    description: card.description,
    sections: digestSections,
    lore: card.lore.map((entry) => ({ title: entry.title, keys: entry.keys, mode: entry.mode, content: entry.content.slice(0, 400) })),
  }).slice(0, 12000);
  const system = [
    '你是设定补全器。输入：现有角色卡（JSON）+ 网络资料。',
    '任务：只补充卡里缺失或明显不足的部分，不覆盖、不改写已有完整内容；绝不编造网络资料之外的信息。',
    '输出严格 JSON：{"sections":{"identity":"...","personality":"...","style":"...","scenario":"...","boundaries":"..."},"lore":[{"title":"...","keys":["..."],"content":"..."}],"usedSources":["url"],"notes":"一句话"}',
    'sections 只给需要补的字段，每个字段最多 400 字；lore 最多 3 条、每条最多 300 字，content 末尾必须写「（来源：url）」；总长度控制在 1500 字以内；不要复述现有内容；字符串里的换行写成 \\n；只输出 JSON，不要代码块和解释。',
  ].join('\n');
  const prompt = `=== 现有角色卡 ===\n${cardDigest}\n\n=== 网络资料（可能不完整） ===\n${material.slice(0, 18000)}\n\n=== 输出 ===\n只输出 JSON。`;
  let parsed = null;
  let lastError = null;
  // One retry with a stricter reminder when the reply is not usable JSON.
  for (let attempt = 0; attempt < 2 && parsed === null; attempt += 1) {
    const retryNote = attempt === 0 ? '' : '\n\n上一次的输出不是可解析的 JSON。这次更短，只输出一个 JSON 对象。';
    try {
      const reply = await runLlmText(llm, selection, system, `${prompt}${retryNote}`, 6144);
      parsed = parseJsonLoose(reply);
    } catch (error) {
      lastError = error;
    }
  }
  if (parsed === null) return { ok: false, reason: lastError === null ? 'ai-invalid' : 'ai-failed' };
  const sections = { ...card.sections };
  const added = [];
  for (const key of ['identity', 'personality', 'style', 'scenario', 'boundaries']) {
    const extra = typeof parsed.sections?.[key] === 'string' ? parsed.sections[key].trim() : '';
    if (extra.length === 0) continue;
    const current = (sections[key] ?? '').trim();
    if (current.length === 0) {
      sections[key] = extra;
      added.push(key);
    } else if (extra.length > 40 && !current.includes(extra.slice(0, 40))) {
      sections[key] = `${current}\n\n${extra}`;
      added.push(key);
    }
  }
  const lore = [...card.lore];
  const existingTitles = new Set(lore.map((entry) => entry.title));
  const usedSources = new Set();
  for (const entry of Array.isArray(parsed.lore) ? parsed.lore : []) {
    const content = typeof entry?.content === 'string' ? entry.content.trim() : '';
    if (content.length < 10) continue;
    const title = (typeof entry.title === 'string' && entry.title.trim().length > 0 ? entry.title.trim() : '补充设定').slice(0, 80);
    if (existingTitles.has(title)) continue;
    existingTitles.add(title);
    const keys = Array.isArray(entry.keys) ? entry.keys.map(String).map((key) => key.trim()).filter(Boolean).slice(0, 12) : [];
    lore.push({
      title: `补充：${title}`.slice(0, 80),
      keys,
      mode: keys.length > 0 ? 'keyword' : 'always',
      content: content.slice(0, 800),
    });
    for (const url of content.match(/https?:\/\/[^\s）)]+/g) ?? []) usedSources.add(url);
    if (lore.length - card.lore.length >= 3) break;
  }
  if (added.length === 0 && lore.length === card.lore.length) return { ok: false, reason: 'nothing-added' };
  const mergedSources = [...(card.sources ?? [])];
  for (const source of sources) {
    if (source.url.length > 0) mergedSources.push({ url: source.url, title: source.title, via: 'web' });
  }
  const seenUrls = new Set();
  const finalSources = mergedSources.filter((source) => {
    if (source.url.length === 0 || seenUrls.has(source.url)) return false;
    seenUrls.add(source.url);
    return true;
  });
  store.updateCard(card.id, { sections, lore, options: card.options, description: card.description, tags: card.tags, sources: finalSources });
  store.appendAudit({ type: 'web-enrich', cardId: card.id, sections: added, lore: lore.length - card.lore.length, sources: [...usedSources].slice(0, 5) });
  return { ok: true, added, loreAdded: lore.length - card.lore.length, sources: finalSources.slice(0, 8) };
}

/**
 * Combine several cards into one ensemble card: each character keeps their own
 * voice, the model writes the shared scene and switching rules. Used by the
 * "生成组合卡" action; no login is performed.
 * @param {any} ctx Host context.
 * @param {PersonaStore} store persona store.
 * @param {string[]} cardIds source cards.
 * @returns {Promise<{ ok: boolean, card?: Record<string, any>, message?: string }>}
 */
export async function combineCards(ctx, store, cardIds) {
  const cards = cardIds.map((id) => store.getCard(id)).filter((card) => card !== null);
  if (cards.length < 2) return { ok: false, message: '至少需要两张有效卡' };
  const llm = ctx.get('llm');
  const selection = ctx.get('agentDefaultModel')?.currentSelection?.();
  if (llm === undefined || llm === null || typeof llm.stream !== 'function'
    || typeof selection?.provider !== 'string' || typeof selection?.model !== 'string') {
    return { ok: false, message: '当前没有可用的默认模型' };
  }
  const digest = cards.slice(0, 6).map((card) => ({
    name: card.name,
    description: card.description,
    identity: (card.sections?.identity ?? '').slice(0, 900),
    personality: (card.sections?.personality ?? '').slice(0, 700),
    style: (card.sections?.style ?? '').slice(0, 500),
    lore: (card.lore ?? []).map((entry) => entry.title).slice(0, 8),
  }));
  const system = [
    '你是一个多人组合卡编辑器。把给定的多张人格卡合成一张「多人组合卡」，供一个角色扮演者同时扮演这些角色。',
    '要求：',
    '1. 保留每个角色原本的身份、性格、语言风格与关系，不改变、不混同；',
    '2. identity 里逐个介绍每个角色与彼此关系；personality 分角色描述；style 写明如何区分他们的说话方式与切换规则；',
    '3. boundaries 写共同禁忌与角色间不可越界之处；opening 可选一段多人场景；',
    '4. lore 为每个角色留一条关键词条目（keys 用角色名），可再加一条共享世界背景；',
    '5. 只使用给定卡片的信息，不编造；identity 最多 800 字，其它分节最多 400 字，lore 最多 3 条。',
    '输出严格 JSON：{"name":"组合：A / B","description":"一句话","identity":"...","personality":"...","style":"...","boundaries":"...","opening":"...","lore":[{"title":"...","keys":["..."],"content":"..."}]}',
  ].join('\n');
  let reply;
  try {
    reply = await runLlmText(llm, selection, system, `=== 卡库 ===\n${JSON.stringify(digest).slice(0, 20000)}\n\n=== 输出 ===\n只输出 JSON。`, 6144);
  } catch (error) {
    return { ok: false, message: `AI 调用失败：${String(error?.message ?? error)}` };
  }
  const parsed = parseJsonLoose(reply);
  if (parsed === null || typeof parsed.identity !== 'string' || parsed.identity.trim().length === 0) {
    const preview = String(reply ?? '').replace(/\s+/g, ' ').slice(0, 240);
    return { ok: false, message: `AI 没有返回可解析的组合卡（${String(reply ?? '').length} 字符）：${preview}` };
  }
  const sections = {};
  for (const key of ['identity', 'personality', 'style', 'boundaries', 'opening']) {
    if (typeof parsed[key] === 'string' && parsed[key].trim().length > 0) sections[key] = parsed[key].trim();
  }
  const lore = [];
  for (const entry of Array.isArray(parsed.lore) ? parsed.lore : []) {
    const content = typeof entry?.content === 'string' ? entry.content.trim() : '';
    if (content.length === 0) continue;
    const keys = Array.isArray(entry.keys) ? entry.keys.map(String).map((key) => key.trim()).filter(Boolean).slice(0, 12) : [];
    lore.push({
      title: (typeof entry.title === 'string' && entry.title.trim().length > 0 ? entry.title.trim() : '角色').slice(0, 80),
      keys,
      mode: keys.length > 0 ? 'keyword' : 'always',
      content: content.slice(0, 1000),
    });
  }
  const mergedSources = [];
  const seen = new Set();
  for (const card of cards) {
    for (const source of card.sources ?? []) {
      if (source.url.length === 0 || seen.has(source.url)) continue;
      seen.add(source.url);
      mergedSources.push(source);
    }
  }
  const name = (typeof parsed.name === 'string' && parsed.name.trim().length > 0 ? parsed.name.trim() : `组合：${cards.map((card) => card.name).join(' / ')}`).slice(0, 80);
  const card = store.createCard({
    name,
    description: typeof parsed.description === 'string' ? parsed.description.trim().slice(0, 200) : '',
    tags: ['组合卡'],
    sections,
    lore,
    sources: mergedSources,
    source: { type: 'combine', origin: cards.map((source) => source.name).join('、') },
  });
  store.appendAudit({ type: 'combine-cards', cardId: card.id, sources: cardIds.slice(0, 8) });
  return { ok: true, card };
}

/**
 * Promote one draft to a card; when the split recorded a work, complete it from
 * the web before returning (one character at a time, on promotion).
 * @param {{ ctx: any, store: PersonaStore }} deps
 * @param {PersonaStore} store
 * @param {string} draftId
 * @param {{ login?: boolean }} options
 */
/**
 * Web-enrich several promoted cards one after another (best-effort).
 * @param {{ ctx: any, store: PersonaStore }} deps
 * @param {string[]} cardIds
 */
export async function enrichSequentially(deps, cardIds) {
  let enriched = 0;
  for (const id of cardIds) {
    const card = deps.store.getCard(id);
    if (card === null) continue;
    try {
      const result = await aiEnrichCard(deps.ctx, deps.store, card, {
        subject: card.name,
        work: card.source?.work ?? '',
        needsSupplement: true,
        searchQueries: [],
      });
      if (result?.ok === true) enriched += 1;
    } catch {
      /* one failed lookup must not stop the rest */
    }
  }
  deps.store.appendAudit({ type: 'batch-enrich', total: cardIds.length, enriched });
  return enriched;
}

async function promoteWithEnrichment(deps, store, draftId, options = {}) {
  const promoted = store.promoteDraft(draftId);
  let enrichment = null;
  if (store.config().enrichFromWeb !== false && typeof promoted.source?.work === 'string' && promoted.source.work.length > 0) {
    const card = store.getCard(promoted.id) ?? promoted;
    enrichment = await aiEnrichCard(deps.ctx, store, card, {
      subject: promoted.name,
      work: promoted.source.work,
      needsSupplement: true,
      searchQueries: [],
    });
  }
  if (options.login === true) store.setGlobal(promoted.id);
  return { promoted, enrichment };
}

/**
 * Whether a parsed JSON is a real single-character card (SillyTavern V2/V3 or
 * a bare V1 object with the usual fields). Those are already structured, so
 * they are mapped field by field instead of being rewritten by the model,
 * which would shorten greetings and drop example dialogue.
 * @param {{ data: any }|null} inspection
 * @returns {boolean}
 */
function isCharacterCard(inspection) {
  const data = inspection?.data;
  if (data === null || typeof data !== 'object' || typeof data.name !== 'string' || data.name.trim().length === 0) return false;
  const filled = ['description', 'personality', 'first_mes', 'mes_example', 'scenario']
    .filter((key) => typeof data[key] === 'string' && data[key].trim().length > 0);
  return filled.length >= 1;
}

/**
 * Import one already-classified upload. Group cards split into drafts; every
 * other kind is normalized by the current model first, with a deterministic
 * fallback only when the model is unavailable or its output is unusable.
 * @param {{ ctx: any, store: PersonaStore }} deps
 * @param {ReturnType<typeof extractDocument>} extraction
 * @param {string} filename
 * @param {{ aiEnabled?: boolean, login?: boolean }} options
 */
async function importOne(deps, extraction, filename, options) {
  const aiEnabled = options?.aiEnabled !== false;
  const login = options?.login === true;
  if (extraction.kind === 'text' && typeof extraction.text === 'string' && extraction.text.includes(SHARE_FORMAT)) {
    let parsed = null;
    try { parsed = JSON.parse(extraction.text); } catch { parsed = null; }
    if (parsed?.format === SHARE_FORMAT) {
      try {
        return { imported: importSharePackage(deps, parsed, filename, { login }) };
      } catch (error) {
        return { status: 400, error: 'import-failed', message: String(error?.message ?? error) };
      }
    }
  }
  const isPng = extraction.kind === 'png';
  const sourceText = isPng ? extraction.text : extraction.text ?? null;
  if (isPng && sourceText === null) {
    return {
      status: 400,
      error: 'import-failed',
      message: '这张图片里没有角色卡数据（SillyTavern 导出的角色卡 PNG）；纯插画请发到对话里，用 persona_split_image 拆分。',
    };
  }
  let inspection = null;
  if (sourceText !== null) inspection = deps.store.inspectSillyTavern(sourceText);
  let avatar = '';
  if (isPng) {
    try {
      const saved = deps.store.saveImage({ data: extraction.bytes, filename });
      avatar = `img:${saved.id}`;
    } catch {
      /* avatar is optional */
    }
  }
  let aiWarning = null;
  if (aiEnabled && sourceText !== null) {
    if (inspection !== null && inspection.groupLike) {
      const split = await aiSplitCard(deps.ctx, deps.store, inspection, { filename });
      if (split.ok === true) {
        return { aiSplit: { drafts: split.drafts, background: split.background, characterNames: inspection.characterNames } };
      }
      aiWarning = split.message ?? 'AI 拆卡失败';
    } else if (inspection === null || !isCharacterCard(inspection)) {
      const digest = inspection !== null ? deps.store.cardDigest(inspection) : sourceText;
      const normalized = await aiNormalizeCard(deps.ctx, deps.store, digest, { filename, avatar, sources: [] });
      if (normalized.ok === true) {
        let enrichment = null;
        if (deps.store.config().enrichFromWeb !== false) {
          enrichment = await aiEnrichCard(deps.ctx, deps.store, normalized.card, normalized.hints);
        }
        if (login) deps.store.setGlobal(normalized.card.id);
        return {
          imported: {
            id: normalized.card.id,
            name: normalized.card.name,
            format: inspection !== null ? 'ai-card' : 'ai-text',
            png: false,
            aiNormalized: true,
          },
          ...(enrichment !== null && enrichment.ok === true ? { enrichment } : {}),
          ...(enrichment !== null && enrichment.ok !== true ? { enrichmentSkipped: enrichment.reason } : {}),
        };
      }
      aiWarning = normalized.message ?? 'AI 整理失败';
    }
  }
  let result;
  try {
    result = isPng
      ? deps.store.importBinary({ data: extraction.bytes, filename })
      : deps.store.importText({ text: sourceText, filename });
  } catch (error) {
    return { status: 400, error: 'import-failed', message: String(error?.message ?? error) };
  }
  if (login) deps.store.setGlobal(result.card.id);
  if (avatar.length > 0 && (result.card.avatar ?? '').length === 0) {
    try {
      deps.store.updateCard(result.card.id, { avatar });
    } catch {
      /* avatar is optional */
    }
  }
  return {
    imported: { id: result.card.id, name: result.card.name, format: result.format, png: result.png === true },
    ...(aiWarning === null ? {} : { aiWarning }),
  };
}

/**
 * Apply one UI action. Mutations are user-only by construction: the model has
 * no tool that reaches this function, and login writes the single global state.
 * @param {{ ctx: any, store: PersonaStore, onConfigChanged?: () => void }} deps
 * @param {Record<string, any>} body
 */
async function applyAction(deps, body) {
  const { store } = deps;
  const action = typeof body.action === 'string' ? body.action : '';
  const sessionId = isSafeSessionId(body.sessionId) ? body.sessionId : undefined;
  const cardId = isSafeCardId(body.cardId) ? body.cardId : undefined;
  let resultExtra = null;
  switch (action) {
    case 'loginInput': {
      const input = typeof body.input === 'string' ? body.input.trim() : '';
      if (input.length === 0) return { ok: false, error: 'empty-input', message: '先输入人格名，或把人格设定贴进来' };
      const wanted = input.toLowerCase();
      const cards = store.listCards().filter((card) => card.broken !== true && card.enabled !== false);
      // A name is matched against id, full name, and the short name before a
      // parenthetical ("祀（岁之第十三代理人）" → "祀"), so the trigger word works.
      const shortName = (name) => String(name ?? '').split(/[（(]/u)[0].trim().toLowerCase();
      const exact = cards.find((card) => card.id.toLowerCase() === wanted
        || card.name.toLowerCase() === wanted
        || shortName(card.name) === wanted);
      const prefixed = exact === undefined
        ? cards.filter((card) => shortName(card.name).startsWith(wanted) || card.name.toLowerCase().startsWith(wanted))
        : [];
      const hit = exact ?? (prefixed.length === 1 ? prefixed[0] : undefined);
      if (hit !== undefined) {
        store.setGlobal(hit.id);
        break;
      }
      if (!input.includes('\n') && input.length <= 40) {
        const names = cards.map((card) => shortName(card.name) || card.name).join('、') || '（空）';
        return { ok: false, error: 'card-not-found', message: `没有叫「${input}」的人格。现有：${names}；也可以直接把整段人格设定贴进来。` };
      }
      try {
        const inspection = store.inspectSillyTavern(input);
        if (inspection !== null && inspection.groupLike) {
          const split = await aiSplitCard(deps.ctx, store, inspection, { filename: '登录页输入' });
          if (split.ok === true) {
            return {
              ...buildState(deps),
              aiSplit: { drafts: split.drafts, background: split.background, characterNames: inspection.characterNames },
              message: `检测到多角色卡，已用 AI 拆成 ${split.drafts.length} 个角色草稿；请到「草稿」页选一个挂载。`,
            };
          }
          return { ok: false, error: 'ai-split-failed', message: split.message ?? 'AI 拆卡失败' };
        }
        if (inspection === null || !isCharacterCard(inspection)) {
          const source = inspection !== null ? store.cardDigest(inspection) : input;
          const normalized = await aiNormalizeCard(deps.ctx, store, source, { filename: '登录页输入' });
          if (normalized.ok === true) {
            store.setGlobal(normalized.card.id);
            break;
          }
        }
        const imported = store.importText({ text: input, filename: '登录页输入' });
        store.setGlobal(imported.card.id);
      } catch (error) {
        return { ok: false, error: 'login-import-failed', message: String(error?.message ?? error) };
      }
      break;
    }
    case 'setStory': {
      if (sessionId === undefined) return { ok: false, error: 'session-id-required' };
      deps.stories.update(sessionId, (story) => {
        if (typeof body.summary === 'string') story.summary = body.summary;
        if (body.states !== null && typeof body.states === 'object') {
          for (const [id, patch] of Object.entries(body.states)) {
            if (!isSafeCardId(id) || patch === null || typeof patch !== 'object') continue;
            story.states[id] = { ...(story.states[id] ?? {}), ...patch };
          }
        }
        if (body.user !== null && typeof body.user === 'object') story.user = { ...story.user, ...body.user };
      });
      resultExtra = { story: deps.storyRuntime.view(sessionId) };
      break;
    }
    case 'keepStory': {
      if (sessionId === undefined) return { ok: false, error: 'session-id-required' };
      const kept = await deps.storyRuntime.keep(sessionId);
      if (kept.ok !== true) return { ok: false, error: 'keep-failed', message: kept.message ?? '整理失败' };
      resultExtra = { story: deps.storyRuntime.view(sessionId), memoriesAdded: kept.memories ?? 0, proposalsAdded: kept.proposals ?? 0 };
      break;
    }
    case 'addMemory': {
      if (cardId === undefined || !store.hasPersona(cardId)) return { ok: false, error: 'card-not-found' };
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (text.length === 0) return { ok: false, error: 'empty-memory', message: '记忆内容不能为空' };
      deps.stories.addMemories(cardId, [text], { sessionId, pinned: body.pinned === true });
      resultExtra = sessionId === undefined ? { memories: deps.stories.memories(cardId) } : { story: deps.storyRuntime.view(sessionId) };
      break;
    }
    case 'editMemory': {
      if (cardId === undefined) return { ok: false, error: 'card-id-required' };
      const memoryId = typeof body.memoryId === 'string' ? body.memoryId : '';
      try {
        deps.stories.editMemory(cardId, memoryId, body.remove === true ? null : { text: body.text, pinned: body.pinned });
      } catch (error) {
        return { ok: false, error: 'memory-not-found', message: String(error?.message ?? error) };
      }
      resultExtra = sessionId === undefined ? { memories: deps.stories.memories(cardId) } : { story: deps.storyRuntime.view(sessionId) };
      break;
    }
    case 'rewriteOoc': {
      if (sessionId === undefined) return { ok: false, error: 'session-id-required' };
      const rewritten = deps.storyRuntime.rewrite(sessionId);
      if (rewritten.ok !== true) return { ok: false, error: 'rewrite-failed', message: rewritten.message };
      resultExtra = { story: deps.storyRuntime.view(sessionId) };
      break;
    }
    case 'dismissOoc': {
      if (sessionId === undefined) return { ok: false, error: 'session-id-required' };
      deps.stories.update(sessionId, (story) => { story.ooc = null; });
      resultExtra = { story: deps.storyRuntime.view(sessionId) };
      break;
    }
    case 'branchStory': {
      if (sessionId === undefined) return { ok: false, error: 'session-id-required' };
      const atSeq = Number.isInteger(body.atSeq) && body.atSeq >= 0 ? body.atSeq : undefined;
      const branched = await deps.storyRuntime.branch(sessionId, atSeq);
      if (branched.ok !== true) return { ok: false, error: 'branch-failed', message: branched.message };
      resultExtra = { branchSessionId: branched.childId, story: deps.storyRuntime.view(sessionId) };
      break;
    }
    case 'resolveGrowth': {
      if (cardId === undefined || !store.hasPersona(cardId)) return { ok: false, error: 'card-not-found' };
      try {
        resolveGrowth(deps, cardId, typeof body.proposalId === 'string' ? body.proposalId : '', body.accept === true, body.text);
      } catch (error) {
        return { ok: false, error: 'growth-failed', message: String(error?.message ?? error) };
      }
      resultExtra = sessionId === undefined ? { timeline: cardTimeline(deps, cardId) } : { story: deps.storyRuntime.view(sessionId) };
      break;
    }
    case 'setCardUser': {
      if (cardId === undefined || !store.hasPersona(cardId)) return { ok: false, error: 'card-not-found' };
      resultExtra = { cardUser: deps.stories.setCardUser(cardId, { name: body.name, persona: body.persona }) };
      break;
    }
    case 'createFromIdea': {
      const created = await aiCreateFromIdea(deps.ctx, store, body.idea);
      if (created.ok !== true) return { ok: false, error: 'create-failed', message: created.message ?? '捏人失败' };
      resultExtra = { createdDraftId: created.draftId, createdName: created.name };
      break;
    }
    case 'login': {
      if (cardId === undefined || !store.hasPersona(cardId)) return { ok: false, error: 'card-not-found' };
      store.setGlobal(cardId);
      break;
    }
    case 'logout': {
      store.setGlobal(null);
      break;
    }
    case 'setGlobalMembers': {
      const ids = Array.isArray(body.cardIds) ? body.cardIds.filter(isSafeCardId) : [];
      if (ids.some((id) => !store.hasPersona(id))) return { ok: false, error: 'card-not-found', message: '有卡片不存在' };
      store.setGlobalMembers(ids, body.groupMode);
      break;
    }
    case 'mountSession': {
      if (sessionId === undefined) return { ok: false, error: 'invalid-session-id', message: '没有对话 id' };
      const ids = Array.isArray(body.cardIds) ? body.cardIds.filter(isSafeCardId) : [];
      if (ids.some((id) => !store.hasPersona(id))) return { ok: false, error: 'card-not-found', message: '有卡片不存在' };
      store.setSessionMembers(sessionId, ids, body.groupMode);
      // An OOC flag belongs to the reply of the cast that wrote it.
      if (deps.stories?.has(sessionId) && deps.stories.get(sessionId).ooc !== null) {
        deps.stories.update(sessionId, (story) => { story.ooc = null; });
      }
      break;
    }
    case 'followGlobal': {
      if (sessionId === undefined) return { ok: false, error: 'invalid-session-id', message: '没有对话 id' };
      store.clearSession(sessionId);
      break;
    }
    case 'loginDraft': {
      if (cardId === undefined || !store.hasDraft(cardId)) return { ok: false, error: 'draft-not-found' };
      const outcome = await promoteWithEnrichment(deps, store, cardId, { login: true });
      resultExtra = outcome.enrichment?.ok === true ? { enrichment: outcome.enrichment } : null;
      break;
    }
    case 'promoteDraft': {
      if (cardId === undefined || !store.hasDraft(cardId)) return { ok: false, error: 'draft-not-found' };
      const outcome = await promoteWithEnrichment(deps, store, cardId, { login: false });
      resultExtra = outcome.enrichment?.ok === true ? { enrichment: outcome.enrichment } : { enrichmentSkipped: outcome.enrichment?.reason };
      break;
    }
    case 'deleteCards': {
      const ids = Array.isArray(body.cardIds) ? [...new Set(body.cardIds.filter(isSafeCardId))].slice(0, 100) : [];
      if (ids.length === 0) return { ok: false, error: 'empty-selection' };
      let deleted = 0;
      for (const id of ids) {
        if (!store.hasPersona(id)) continue;
        store.deleteCard(id);
        deps.stories?.forgetCard(id);
        deps.worlds?.forgetCard(id);
        deps.portraits?.forgetCard(id);
        deleted += 1;
      }
      resultExtra = { deleted };
      break;
    }
    case 'promoteDrafts': {
      const requested = Array.isArray(body.cardIds) ? body.cardIds.filter(isSafeCardId) : [];
      const ids = requested.length > 0 ? requested : store.listDrafts().map((draft) => draft.id);
      let promoted = 0;
      const toEnrich = [];
      for (const id of ids.slice(0, 50)) {
        if (!store.hasDraft(id)) continue;
        try {
          const card = store.promoteDraft(id);
          promoted += 1;
          if (typeof card.source?.work === 'string' && card.source.work.length > 0) toEnrich.push(card.id);
        } catch {
          /* one bad draft must not stop the batch */
        }
      }
      // Group drafts know their work: enrich them one by one in the background,
      // so saving stays instant; the page picks the results up on its next poll.
      const enriching = store.config().enrichFromWeb !== false ? toEnrich.length : 0;
      if (enriching > 0) void enrichSequentially(deps, toEnrich);
      resultExtra = { promoted, enriching };
      break;
    }
    case 'combineCards': {
      const ids = Array.isArray(body.cardIds) ? [...new Set(body.cardIds.filter(isSafeCardId))] : [];
      if (ids.length < 2) return { ok: false, error: 'need-two-cards', message: '至少选两张卡' };
      const combined = await combineCards(deps.ctx, store, ids);
      if (combined.ok !== true) return combined;
      resultExtra = { createdCardId: combined.card.id };
      break;
    }
    case 'enrichCard': {
      if (cardId === undefined || !store.hasPersona(cardId)) return { ok: false, error: 'card-not-found' };
      let card = store.getCard(cardId);
      const requested = typeof body.work === 'string' ? body.work.trim().slice(0, 120) : '';
      if (requested.length > 0 && card.source?.work !== requested) {
        store.updateCard(cardId, { source: { work: requested } });
        card = store.getCard(cardId);
      }
      let work = typeof card.source?.work === 'string' ? card.source.work : '';
      let detectNote = '';
      if (work.length === 0) {
        // No recorded work (e.g. a card split out of an illustration): ask the
        // default model once, remember the answer, then enrich normally.
        const detected = await aiDetectWork(deps.ctx, card);
        if (detected.ok === true && typeof detected.work === 'string') {
          store.updateCard(cardId, { source: { work: detected.work } });
          card = store.getCard(cardId);
          work = detected.work;
        } else {
          detectNote = typeof detected.message === 'string' ? detected.message : '';
        }
      }
      if (work.length === 0) {
        return {
          ok: false,
          error: 'no-work',
          message: `${detectNote.length > 0 ? `${detectNote}。` : '这张卡没有记录所属作品，自动识别也没认出来。'}告诉我它出自哪部作品，我就用它来补全。`,
        };
      }
      const enrichment = await aiEnrichCard(deps.ctx, store, card, {
        subject: card.name,
        work,
        needsSupplement: true,
        searchQueries: [],
      });
      if (enrichment.ok !== true) {
        return { ok: false, error: 'enrich-failed', reason: enrichment.reason, message: enrichReasonText(enrichment.reason) };
      }
      resultExtra = { enrichment };
      break;
    }
    case 'saveCard': {
      if (cardId === undefined) return { ok: false, error: 'card-id-required' };
      const isDraft = !store.hasPersona(cardId) && store.hasDraft(cardId);
      if (!store.hasPersona(cardId) && !isDraft) return { ok: false, error: 'card-not-found' };
      const normalized = normalizeCardInput(body.card);
      if (normalized.ok !== true) return normalized;
      if (isDraft) store.updateDraft(cardId, normalized.card);
      else store.updateCard(cardId, normalized.card);
      break;
    }
    case 'restoreVersion': {
      if (cardId === undefined || !store.hasPersona(cardId)) return { ok: false, error: 'card-not-found' };
      const at = typeof body.at === 'string' ? body.at : '';
      if (at.length === 0) return { ok: false, error: 'version-required', message: '缺少版本号' };
      store.restoreHistory(cardId, at);
      resultExtra = { restored: true };
      break;
    }
    case 'createCard': {
      const normalized = normalizeCardInput(body.card);
      if (normalized.ok !== true) return normalized;
      const created = store.createCard(normalized.card);
      resultExtra = { createdCardId: created.id };
      break;
    }
    case 'deleteCard': {
      if (cardId === undefined || !store.hasPersona(cardId)) return { ok: false, error: 'card-not-found' };
      store.deleteCard(cardId);
      deps.stories?.forgetCard(cardId);
      deps.worlds?.forgetCard(cardId);
      deps.portraits?.forgetCard(cardId);
      break;
    }
    case 'suggestReply': {
      if (sessionId === undefined) return { ok: false, error: 'session-id-required' };
      const suggested = await deps.storyRuntime.suggestReply(sessionId, body.hint);
      if (suggested.ok !== true) return { ok: false, error: 'suggest-failed', message: suggested.message ?? '没想出来' };
      resultExtra = { suggestion: suggested.text };
      break;
    }
    case 'setProactive': {
      if (sessionId === undefined) return { ok: false, error: 'session-id-required' };
      deps.stories.update(sessionId, (story) => {
        story.proactive = normalizeProactive({
          ...story.proactive,
          ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
          ...(Number.isFinite(body.minutes) ? { minutes: body.minutes } : {}),
          ...(typeof body.quiet === 'boolean' ? { quiet: body.quiet } : {}),
        });
      });
      deps.proactive?.reset(sessionId);
      resultExtra = { story: deps.storyRuntime.view(sessionId) };
      break;
    }
    case 'savePortraits': {
      if (cardId === undefined || !store.hasPersona(cardId) || deps.portraits === undefined) return { ok: false, error: 'card-not-found' };
      resultExtra = { items: deps.portraits.save(cardId, Array.isArray(body.items) ? body.items : []) };
      break;
    }
    case 'useAvatarFromPortrait': {
      if (cardId === undefined || !store.hasPersona(cardId) || deps.portraits === undefined) return { ok: false, error: 'card-not-found' };
      const item = deps.portraits.list(cardId).find((candidate) => candidate.id === body.portraitId);
      if (item === undefined) return { ok: false, error: 'portrait-not-found' };
      store.updateCard(cardId, { avatar: item.image });
      break;
    }
    case 'saveWorldBook': {
      if (deps.worlds === undefined) return { ok: false, error: 'worldbooks-unavailable' };
      const input = body.book !== null && typeof body.book === 'object' ? body.book : null;
      if (input === null) return { ok: false, error: 'worldbook-required' };
      if (input.id !== undefined && !isWorldBookId(input.id)) return { ok: false, error: 'invalid-worldbook-id' };
      try {
        resultExtra = { book: deps.worlds.save(input) };
      } catch (error) {
        return { ok: false, error: 'worldbook-save-failed', message: String(error?.message ?? error) };
      }
      break;
    }
    case 'deleteWorldBook': {
      if (deps.worlds === undefined || !isWorldBookId(body.bookId)) return { ok: false, error: 'invalid-worldbook-id' };
      deps.worlds.remove(body.bookId);
      break;
    }
    case 'importWorldBook': {
      if (deps.worlds === undefined) return { ok: false, error: 'worldbooks-unavailable' };
      let parsed;
      try {
        parsed = JSON.parse(String(body.text ?? ''));
      } catch {
        return { ok: false, error: 'worldbook-import-failed', message: '不是有效的 JSON 文件' };
      }
      const book = fromSillyTavernWorld(parsed, typeof body.filename === 'string' ? body.filename : '');
      if (book === null) return { ok: false, error: 'worldbook-import-failed', message: '没有找到世界书条目（需要酒馆世界书 JSON，或带 character_book 的角色卡）' };
      const cardIds = Array.isArray(body.cardIds) ? body.cardIds.filter(isSafeCardId) : [];
      try {
        resultExtra = { book: deps.worlds.save({ ...book, cardIds, scope: body.scope === 'global' ? 'global' : 'cards' }) };
      } catch (error) {
        return { ok: false, error: 'worldbook-import-failed', message: String(error?.message ?? error) };
      }
      break;
    }
    case 'importCards': {
      const items = Array.isArray(body.items) ? body.items : [];
      if (items.length === 0) return { ok: false, error: 'empty-import', message: '没有可导入的文件' };
      const mode = ['copy', 'skip', 'overwrite'].includes(body.onConflict) ? body.onConflict : 'copy';
      const imported = [];
      const skipped = [];
      const failures = [];
      for (const item of items.slice(0, 20)) {
        try {
          if (typeof item?.text === 'string' && item.text.includes(SHARE_FORMAT)) {
            let parsed = null;
            try { parsed = JSON.parse(item.text); } catch { parsed = null; }
            if (parsed?.format === SHARE_FORMAT) {
              imported.push({ ...importSharePackage(deps, parsed, String(item?.filename ?? '')), filename: String(item?.filename ?? '') });
              continue;
            }
          }
          const result = store.importText({ text: item?.text, filename: item?.filename });
          const card = result.card;
          const importedName = card.name;
          if (mode !== 'copy') {
            const existing = store.listCards().find((other) => other.id !== card.id && other.name === importedName);
            if (existing !== undefined) {
              if (mode === 'skip') {
                store.deleteCard(card.id);
                skipped.push({ filename: String(item?.filename ?? ''), name: importedName });
                continue;
              }
              store.updateCard(existing.id, {
                name: card.name,
                description: card.description,
                avatar: card.avatar,
                tags: card.tags,
                sections: card.sections,
                lore: card.lore,
                sources: card.sources,
                source: card.source,
              });
              store.deleteCard(card.id);
              imported.push({
                id: existing.id,
                name: existing.name,
                format: result.format,
                filename: String(item?.filename ?? ''),
                replaced: true,
              });
              continue;
            }
          }
          imported.push({
            id: card.id,
            name: card.name,
            format: result.format,
            filename: String(item?.filename ?? ''),
          });
        } catch (error) {
          failures.push({ filename: String(item?.filename ?? ''), message: String(error?.message ?? error) });
        }
      }
      if (imported.length === 0) {
        return {
          ok: false,
          error: 'import-failed',
          message: failures.map((failure) => `${failure.filename}: ${failure.message}`).join('; ') || '全部被跳过（同名卡已存在）',
        };
      }
      resultExtra = { imported, failures, skipped };
      break;
    }
    case 'saveConfig': {
      const next = store.saveConfig(body.config ?? {});
      deps.onConfigChanged?.();
      resultExtra = { config: next };
      break;
    }
    case 'deleteDraft': {
      if (cardId === undefined) return { ok: false, error: 'draft-id-required' };
      store.deleteDraft(cardId);
      break;
    }
    default:
      return { ok: false, error: `unknown-action:${action}` };
  }
  const state = buildState(deps, sessionId);
  return resultExtra === null ? state : { ...state, ...resultExtra };
}

/** @param {Record<string, any>} card */
function publicCard(card) {
  return {
    id: card.id,
    name: card.name,
    description: card.description ?? '',
    tags: Array.isArray(card.tags) ? card.tags : [],
    avatar: card.avatar ?? '',
    draft: card.draft === true,
    sources: Array.isArray(card.sources) ? card.sources : [],
    options: normalizeOptions(card.options),
    source: card.source ?? null,
    createdAt: card.createdAt ?? null,
    updatedAt: card.updatedAt ?? null,
    sections: card.sections ?? {},
    lore: Array.isArray(card.lore) ? card.lore : [],
  };
}

/**
 * Validate one editor payload into the parts store.createCard/updateCard accept.
 * @param {Record<string, any>} input editor state.
 * @returns {{ ok: true, card: Record<string, any> } | { ok: false, error: string, message?: string }}
 */
function normalizeCardInput(input) {
  if (input === null || typeof input !== 'object') return { ok: false, error: 'invalid-card', message: '卡片数据无效' };
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length === 0) return { ok: false, error: 'name-required', message: '人格名不能为空' };
  if (name.length > 80) return { ok: false, error: 'name-too-long', message: '人格名最多 80 字' };
  const sections = {};
  let total = 0;
  for (const key of SECTION_KEYS) {
    const value = input.sections?.[key];
    if (typeof value !== 'string') continue;
    if (value.length > 24000) return { ok: false, error: 'section-too-long', message: `「${key}」这一段太长了` };
    total += value.length;
    if (value.trim().length > 0) sections[key] = value.trim();
  }
  if (total > 60000) return { ok: false, error: 'card-too-large', message: '整张卡超过 60000 字，先精简一下' };
  const tags = Array.isArray(input.tags)
    ? input.tags.map((tag) => String(tag).trim()).filter((tag) => tag.length > 0).slice(0, 12)
    : [];
  const lore = [];
  for (const entry of Array.isArray(input.lore) ? input.lore : []) {
    if (entry === null || typeof entry !== 'object') continue;
    const title = typeof entry.title === 'string' ? entry.title.trim() : '';
    const content = typeof entry.content === 'string' ? entry.content.trim() : '';
    if (title.length === 0 || content.length === 0) continue;
    const keys = Array.isArray(entry.keys)
      ? entry.keys.map((key) => String(key).trim()).filter((key) => key.length > 0).slice(0, 32)
      : [];
    const mode = ['keyword', 'always', 'off'].includes(entry.mode) ? entry.mode : keys.length > 0 ? 'keyword' : 'always';
    lore.push({ title, keys, mode, content });
  }
  return {
    ok: true,
    card: {
      name,
      description: typeof input.description === 'string' ? input.description.trim().slice(0, 200) : '',
      tags,
      sections,
      lore,
      options: normalizeOptions(input.options),
    },
  };
}

/**
 * Render an unsaved editor draft, so the settings editor can show exactly what
 * the model would receive without writing to disk.
 * @param {Record<string, any>} input editor state.
 * @param {string} [userText] optional simulated user message for keyword lore.
 * @param {number} [maxChars] rendered-size budget from the live config.
 */
export function renderPreviewCard(input, userText, maxChars, config = {}, worldBooks = []) {
  const sections = {};
  for (const key of SECTION_KEYS) {
    const value = input?.sections?.[key];
    if (typeof value === 'string' && value.trim().length > 0) sections[key] = value.trim();
  }
  const options = normalizeOptions(input?.options);
  const lore = Array.isArray(input?.lore)
    ? input.lore
      .filter((entry) => entry !== null && typeof entry === 'object'
        && typeof entry.title === 'string' && typeof entry.content === 'string')
      .map((entry) => ({
        title: entry.title,
        keys: Array.isArray(entry.keys) ? entry.keys.map(String) : [],
        mode: ['keyword', 'always', 'off'].includes(entry.mode) ? entry.mode : 'always',
        content: entry.content,
      }))
    : [];
  const card = {
    id: 'preview',
    name: typeof input?.name === 'string' && input.name.trim().length > 0 ? input.name.trim() : '预览',
    sections,
    options,
    lore,
  };
  const simulated = typeof userText === 'string' && userText.trim().length > 0 ? userText : undefined;
  const text = renderPersona(card, renderOptionsFor(card, config, { userText: simulated, maxChars, worldBooks }));
  return {
    text,
    chars: text.length,
    truncated: text.includes('已截断'),
    loreTotal: lore.length,
    loreSelected: selectLore(lore, simulated).length,
    simulated: simulated !== undefined,
  };
}

/**
 * Handle one request under {@link ROUTE_PREFIX}.
 * @param {{ ctx: any, store: PersonaStore, logger: any }} deps
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
async function handleRequest(deps, req, res) {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const rest = url.pathname.startsWith(ROUTE_PREFIX) ? url.pathname.slice(ROUTE_PREFIX.length) : url.pathname;
    if (rest === '/state' || rest === '/state/') {
      const sessionId = url.searchParams.get('sessionId') ?? undefined;
      if (sessionId !== undefined && !isSafeSessionId(sessionId)) {
        sendJson(res, 400, { ok: false, error: 'invalid-session-id' });
        return;
      }
      sendJson(res, 200, buildState(deps, sessionId));
      return;
    }
    if (rest === '/story' || rest === '/story/') {
      const sessionId = url.searchParams.get('sessionId') ?? '';
      if (!isSafeSessionId(sessionId)) {
        sendJson(res, 400, { ok: false, error: 'invalid-session-id' });
        return;
      }
      sendJson(res, 200, { ok: true, story: deps.storyRuntime.view(sessionId) });
      return;
    }
    if (rest === '/timeline' || rest === '/timeline/') {
      const id = url.searchParams.get('id') ?? '';
      if (!isSafeCardId(id)) {
        sendJson(res, 400, { ok: false, error: 'invalid-card-id' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        timeline: cardTimeline(deps, id),
        pending: deps.stories.proposals(id).filter((item) => item.status === 'pending'),
        cardUser: deps.stories.cardUser(id),
      });
      return;
    }
    if (rest === '/worldbooks' || rest === '/worldbooks/') {
      sendJson(res, 200, { ok: true, books: deps.worlds?.list() ?? [] });
      return;
    }
    if (rest === '/worldbook/export' || rest === '/worldbook/export/') {
      const id = url.searchParams.get('id') ?? '';
      const book = isWorldBookId(id) ? deps.worlds?.get(id) ?? null : null;
      if (book === null) {
        sendJson(res, 404, { ok: false, error: 'worldbook-not-found' });
        return;
      }
      const body = Buffer.from(`${JSON.stringify(toSillyTavernWorld(book), null, 2)}\n`, 'utf8');
      const filename = encodeURIComponent(`${book.name}.json`);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        'Content-Disposition': `attachment; filename="worldbook.json"; filename*=UTF-8''${filename}`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(body);
      return;
    }
    if (rest === '/memories' || rest === '/memories/') {
      const id = url.searchParams.get('id') ?? '';
      if (!isSafeCardId(id)) {
        sendJson(res, 400, { ok: false, error: 'invalid-card-id' });
        return;
      }
      sendJson(res, 200, { ok: true, memories: deps.stories.memories(id) });
      return;
    }
    if (rest === '/prompt' || rest === '/prompt/') {
      const sessionId = url.searchParams.get('sessionId') ?? undefined;
      const effective = deps.store.effective(sessionId);
      if (effective === null) {
        sendJson(res, 200, { ok: true, text: '', effective: null });
        return;
      }
      const cards = effective.personaIds.map((id) => deps.store.getCard(id)).filter((card) => card !== null);
      if (cards.length === 0) {
        sendJson(res, 200, { ok: true, text: '', effective: null });
        return;
      }
      const options = renderOptionsFor(cards[0], deps.store.config(), {
        worldBooks: deps.worlds?.booksFor(cards.map((card) => card.id)) ?? [],
        ...(deps.stories === undefined ? {} : storyOptions(deps, sessionId, cards)),
      });
      const text = cards.length > 1
        ? renderGroup(cards, { ...options, groupMode: effective.groupMode })
        : renderPersona(cards[0], options);
      sendJson(res, 200, { ok: true, text, effective });
      return;
    }
    if (rest === '/card' || rest === '/card/') {
      const id = url.searchParams.get('id') ?? '';
      if (!isSafeCardId(id)) {
        sendJson(res, 400, { ok: false, error: 'invalid-card-id' });
        return;
      }
      const card = deps.store.getCard(id) ?? deps.store.getDraft(id);
      if (card === null) {
        sendJson(res, 404, { ok: false, error: 'card-not-found' });
        return;
      }
      const text = renderPersona(card, renderOptionsFor(card, deps.store.config(), { worldBooks: deps.worlds?.booksFor([card.id]) ?? [] }));
      sendJson(res, 200, {
        ok: true,
        card: publicCard(card),
        chars: text.length,
        truncated: text.includes('已截断'),
        prompt: text,
      });
      return;
    }
    if (rest === '/history' || rest === '/history/') {
      const id = url.searchParams.get('id') ?? '';
      if (!isSafeCardId(id)) {
        sendJson(res, 400, { ok: false, error: 'invalid-card-id' });
        return;
      }
      const at = url.searchParams.get('at');
      if (typeof at === 'string' && at.length > 0) {
        try {
          sendJson(res, 200, { ok: true, at, text: deps.store.readHistory(id, at) });
        } catch {
          sendJson(res, 404, { ok: false, error: 'version-not-found' });
        }
        return;
      }
      sendJson(res, 200, { ok: true, versions: deps.store.listHistory(id) });
      return;
    }
    if (rest === '/search' || rest === '/search/') {
      const query = (url.searchParams.get('q') ?? '').trim().toLowerCase();
      if (query.length === 0) {
        sendJson(res, 200, { ok: true, ids: [] });
        return;
      }
      const ids = [];
      for (const card of deps.store.listCards()) {
        if (card.broken === true) continue;
        const hay = [
          card.name,
          card.description,
          (card.tags ?? []).join(' '),
          ...Object.values(card.sections ?? {}),
          ...(card.lore ?? []).flatMap((entry) => [entry.title, entry.content, (entry.keys ?? []).join(' ')]),
        ].filter((value) => typeof value === 'string').join('\n').toLowerCase();
        if (hay.includes(query)) ids.push(card.id);
      }
      sendJson(res, 200, { ok: true, ids });
      return;
    }
    if (rest === '/preview' || rest === '/preview/') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }
      const body = await readJsonBody(req).catch((error) => {
        const message = String(error?.message ?? error);
        sendJson(res, message === 'request body too large' ? 413 : 400, { ok: false, error: 'invalid-body', message });
        return null;
      });
      if (body === null) return;
      sendJson(res, 200, {
        ok: true,
        ...renderPreviewCard(
          body.card,
          typeof body.userText === 'string' ? body.userText : undefined,
          deps.store.config().maxRenderedChars,
          deps.store.config(),
          deps.worlds?.booksFor(isSafeCardId(body.cardId) ? [body.cardId] : []) ?? [],
        ),
      });
      return;
    }
    if (rest === '/backup' || rest === '/backup/') {
      const snapshot = deps.store.backup();
      const body = Buffer.from(`${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        'Content-Disposition': `attachment; filename="dsh-persona-backup-${new Date().toISOString().slice(0, 10)}.json"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(body);
      return;
    }
    if (rest === '/export' || rest === '/export/') {
      const id = url.searchParams.get('id') ?? '';
      if (!isSafeCardId(id)) {
        sendJson(res, 400, { ok: false, error: 'invalid-card-id' });
        return;
      }
      const requested = url.searchParams.get('format');
      const format = requested === 'json' || requested === 'png' || requested === 'share' ? requested : 'markdown';
      try {
        let body;
        let filename;
        let type;
        if (format === 'share') {
          const pkg = buildSharePackage(deps, id);
          body = Buffer.from(`${JSON.stringify(pkg)}\n`, 'utf8');
          filename = `${id}.persona.json`;
          type = 'application/json; charset=utf-8';
        } else if (format === 'png') {
          const exported = deps.store.exportPng(id);
          body = exported.data;
          filename = exported.filename;
          type = 'image/png';
        } else {
          const exported = format === 'json' ? deps.store.exportSillyTavern(id) : deps.store.exportText(id);
          body = Buffer.from(exported.text, 'utf8');
          filename = exported.filename;
          type = format === 'json' ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8';
        }
        res.writeHead(200, {
          'Content-Type': type,
          'Content-Length': body.length,
          'Content-Disposition': `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(body);
      } catch {
        sendJson(res, 404, { ok: false, error: 'card-not-found' });
      }
      return;
    }
    if (rest === '/avatar-crops' || rest === '/avatar-crops/') {
      sendJson(res, 200, { ok: true, crops: deps.store.pendingAvatarCrops() });
      return;
    }
    if (rest === '/speech' || rest === '/speech/') {
      const sessionId = url.searchParams.get('sessionId') ?? '';
      const messageId = url.searchParams.get('messageId') ?? '';
      if (!isSafeSessionId(sessionId) || messageId.length === 0 || messageId.length > 200) {
        sendJson(res, 400, { ok: false, error: 'invalid-request' });
        return;
      }
      const effective = deps.store.effective(sessionId);
      const members = (effective?.personaIds ?? []).map((id) => deps.store.getCard(id)).filter(Boolean)
        .map((card) => ({ id: card.id, name: card.name }));
      const text = replyTextById(deps.ctx, sessionId, messageId);
      if (text === null) {
        sendJson(res, 404, { ok: false, error: 'message-unavailable', message: '找不到这条回复（对话可能还没打开）' });
        return;
      }
      sendJson(res, 200, { ok: true, members, segments: speechPlan(text, members, { dialogue: url.searchParams.get('dialogue') === '1' }) });
      return;
    }
    if (rest === '/portraits' || rest === '/portraits/') {
      const id = url.searchParams.get('id') ?? '';
      if (!isSafeCardId(id) || deps.portraits === undefined) {
        sendJson(res, 400, { ok: false, error: 'invalid-card-id' });
        return;
      }
      if (req.method === 'POST') {
        if (req.headers[ACTION_HEADER] !== '1') {
          sendJson(res, 403, { ok: false, error: 'missing-action-header' });
          return;
        }
        try {
          const bytes = await readBodyBytes(req, 8 * 1024 * 1024);
          const image = deps.store.savePortraitImage(id, new Uint8Array(bytes));
          const label = String(url.searchParams.get('label') ?? '').trim().slice(0, 20) || '默认';
          sendJson(res, 200, { ok: true, items: deps.portraits.add(id, { label, image }) });
        } catch (error) {
          sendJson(res, 400, { ok: false, error: 'portrait-failed', message: String(error?.message ?? error) });
        }
        return;
      }
      sendJson(res, 200, { ok: true, items: deps.portraits.list(id) });
      return;
    }
    if (rest === '/avatar' || rest === '/avatar/') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }
      if (req.headers[ACTION_HEADER] !== '1') {
        sendJson(res, 403, { ok: false, error: 'missing-action-header' });
        return;
      }
      const id = url.searchParams.get('id') ?? '';
      if (!isSafeCardId(id)) {
        sendJson(res, 400, { ok: false, error: 'invalid-card-id' });
        return;
      }
      try {
        const bytes = await readBodyBytes(req, 4 * 1024 * 1024);
        const avatar = deps.store.setAvatarImage(id, new Uint8Array(bytes));
        sendJson(res, 200, { ok: true, avatar });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: 'avatar-failed', message: String(error?.message ?? error) });
      }
      return;
    }
    if (rest === '/image' || rest === '/image/') {
      const id = url.searchParams.get('id') ?? '';
      try {
        const image = deps.store.readImage(id);
        res.writeHead(200, {
          'Content-Type': image.mime,
          'Content-Length': image.data.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(image.data);
      } catch {
        sendJson(res, 404, { ok: false, error: 'image-not-found' });
      }
      return;
    }
    if (rest === '/import-file' || rest === '/import-file/') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }
      if (req.headers[ACTION_HEADER] !== '1') {
        sendJson(res, 403, { ok: false, error: 'missing-action-header' });
        return;
      }
      const filename = url.searchParams.get('filename') ?? 'upload';
      let bytes;
      try {
        bytes = await readBodyBytes(req);
      } catch {
        sendJson(res, 413, { ok: false, error: 'body-too-large', message: '文件超过 16MB' });
        return;
      }
      const aiEnabled = url.searchParams.get('ai') !== '0';
      const login = url.searchParams.get('login') === '1';
      let password;
      try {
        const header = req.headers[PASSWORD_HEADER];
        password = typeof header === 'string' && header.length > 0 ? decodeURIComponent(header) : undefined;
      } catch {
        password = undefined;
      }
      let extraction;
      try {
        extraction = extractDocument(bytes, { password });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: 'parse-failed', message: String(error?.message ?? error) });
        return;
      }
      if (extraction.kind === 'unsupported') {
        sendJson(res, 400, { ok: false, error: 'unsupported-format', message: extraction.reason });
        return;
      }
      if (extraction.kind === 'locked') {
        sendJson(res, 400, { ok: false, error: extraction.code, message: extraction.reason });
        return;
      }
      if (extraction.kind === 'scanned') {
        // Keep the page images so the user can hand them to a vision model in chat.
        const pages = [];
        for (const [index, image] of extraction.images.slice(0, 20).entries()) {
          try {
            pages.push(deps.store.saveImage({ data: image, filename: `${filename}-p${index + 1}.jpg` }).id);
          } catch {
            /* a page we cannot keep is skipped */
          }
        }
        sendJson(res, 400, { ok: false, error: 'pdf-scanned', message: extraction.reason, pages });
        return;
      }
      if (extraction.kind === 'bundle') {
        const importedMany = [];
        const files = extraction.files.slice(0, 12);
        for (const [index, file] of files.entries()) {
          let nested;
          try {
            nested = extractDocument(file.data, { password });
          } catch {
            continue;
          }
          if (!['text', 'png'].includes(nested.kind)) continue;
          const outcome = await importOne(deps, nested, file.name, { aiEnabled, login: login && index === 0 });
          if (outcome.imported !== undefined) importedMany.push(outcome.imported);
          else if (outcome.aiSplit !== undefined) {
            importedMany.push({ name: `${outcome.aiSplit.drafts.length} 个角色草稿`, aiSplit: true, count: outcome.aiSplit.drafts.length });
          }
        }
        sendJson(res, 200, { ...buildState(deps, undefined), importedMany });
        return;
      }
      const outcome = await importOne(deps, extraction, filename, { aiEnabled, login });
      if (outcome.status !== undefined) {
        sendJson(res, outcome.status, { ok: false, error: outcome.error, message: outcome.message });
        return;
      }
      sendJson(res, 200, { ...buildState(deps, undefined), ...outcome });
      return;
    }
    if (rest === '/action' || rest === '/action/') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }
      if (req.headers[ACTION_HEADER] !== '1') {
        sendJson(res, 403, { ok: false, error: 'missing-action-header' });
        return;
      }
      const body = await readJsonBody(req).catch((error) => {
        const message = String(error?.message ?? error);
        sendJson(res, message === 'request body too large' ? 413 : 400, { ok: false, error: 'invalid-body', message });
        return null;
      });
      if (body === null) return;
      const result = await applyAction(deps, body);
      sendJson(res, result.ok === true ? 200 : 400, result);
      return;
    }
    if (rest === '/diagnostics' || rest === '/diagnostics/') {
      const agents = deps.ctx.get('agents')?.list?.() ?? [];
      const items = [];
      for (const agent of agents) {
        if (items.length >= 12) break;
        const item = {
          id: String(agent.id),
          attached: deps.isAttached?.(agent.id) === true,
          main: isMainSession(agent),
          sections: null,
          personaChars: 0,
          userChars: 0,
          loreTotal: 0,
          loreSelected: 0,
          error: null,
        };
        try {
          const effective = deps.store.effective(String(agent.id));
          const card = effective === null ? null : deps.store.getCard(effective.personaId);
          if (card !== null) {
            const conversation = conversationContext(agent, deps.userText?.(String(agent.id)), deps.store.config().loreScanDepth);
            const userText = conversation.recentText;
            item.userChars = typeof userText === 'string' ? userText.length : 0;
            item.firstTurn = conversation.firstTurn;
            item.loreTotal = Array.isArray(card.lore) ? card.lore.length : 0;
            item.loreSelected = selectLore(card.lore, userText).length;
          }
        } catch {
          /* diagnostics is best-effort */
        }
        try {
          const systemPrompt = deps.ctx.get('systemPrompt');
          if (systemPrompt?.assemble !== undefined) {
            const assembly = await systemPrompt.assemble({ agent, scope: agent });
            item.sections = assembly.sections.map((section) => section.name);
            const persona = assembly.sections.find((section) => section.name === 'persona');
            item.personaChars = persona === undefined ? 0 : persona.text.length;
          }
        } catch (error) {
          item.error = String(error?.message ?? error);
        }
        items.push(item);
      }
      sendJson(res, 200, { ok: true, build: BUILD_AT, store: deps.store.root, config: deps.store.config(), agents: items });
      return;
    }
    sendJson(res, 404, { ok: false, error: 'not-found' });
  } catch (error) {
    sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
  }
}

/** @param {Record<string, any>} result @returns {Array<Record<string, any>>} */
function renderSaveDraft(result) {
  const lines = [`草稿已生成：${result.draftId}`, `文件：${result.path}`, '', '草稿不会自动挂载：请在左侧「人格」页的草稿区点「保存并挂载」。'];
  if (Array.isArray(result.missing) && result.missing.length > 0) {
    lines.push('', `缺失字段（未提供，严格模式下保持为空）：${result.missing.join('、')}`);
  }
  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    lines.push('', '提醒：');
    for (const warning of result.warnings) lines.push(`- ${warning}`);
  }
  return [{ type: 'text', text: lines.join('\n') }];
}

/**
 * Host plugin entry.
 * @param {any} ctx Cordis host context.
 */
export function apply(ctx) {
  const store = new PersonaStore();
  const stories = new StoryStore(store.root);
  const worlds = new WorldBookStore(store.root);
  const portraits = new PortraitStore(store.root);
  const logger = ctx.logger ?? console;
  /** @type {Set<string>} sessionId:personaId pairs whose `once` examples were already injected */
  const examplesSeen = new Set();
  /** @type {Map<string, () => void>} per-agent prompt-section disposers */
  const agentDisposers = new Map();
  /** @type {Map<string, string>} user message waiting to enter the next turn, per agent */
  const lastUserText = new Map();

  /**
   * Render the effective persona for one main-session agent.
   * @param {any} agent
   * @returns {string}
   */
  function renderForAgent(agent) {
    const sessionId = agent?.id;
    if (typeof sessionId !== 'string') return '';
    const effective = store.effective(sessionId);
    if (effective === null) return '';
    const cards = effective.personaIds.map((id) => store.getCard(id)).filter((card) => card !== null);
    if (cards.length === 0) return '';
    const card = cards[0];
    const config = store.config();
    const examplesMode = normalizeOptions(card.options).examples;
    const key = `${sessionId}:${card.id}`;
    const firstSighting = !examplesSeen.has(key);
    if (examplesMode === 'once' && firstSighting) examplesSeen.add(key);
    const group = cards.length > 1;
    const conversation = conversationContext(agent, lastUserText.get(sessionId), config.loreScanDepth, {
      countReplies: group && effective.groupMode === 'round',
    });
    const options = renderOptionsFor(card, config, {
      includeExamples: examplesMode === 'always' || (examplesMode === 'once' && firstSighting),
      userText: conversation.recentText,
      firstTurn: conversation.firstTurn,
      greetingSeed: sessionId,
      worldBooks: worlds.booksFor(cards.map((item) => item.id)),
      ...storyOptions({ store, stories }, sessionId, cards, conversation.recentText),
    });
    if (!group) return renderPersona(card, options);
    return renderGroup(cards, {
      ...options,
      groupMode: effective.groupMode,
      replies: conversation.replies,
      latestUserText: conversation.latestUserText,
    });
  }


  /** @type {Set<string>} conversations whose story keeper is running */
  const keeping = new Set();
  /** @type {Map<string, string>} last reply id checked for OOC, per conversation */
  const oocChecked = new Map();
  /** @type {Set<string>} conversation:turn pairs already auto-rewritten once */
  const autoRewritten = new Set();

  /** @param {string} sessionId @returns {Record<string, any>[]} mounted cards. */
  function mountedCards(sessionId) {
    const effective = store.effective(sessionId);
    if (effective === null) return [];
    return effective.personaIds.map((id) => store.getCard(id)).filter((card) => card !== null);
  }

  /** @param {string} sessionId */
  function liveAgent(sessionId) {
    try {
      return ctx.get('agents')?.get?.(sessionId) ?? null;
    } catch {
      return null;
    }
  }

  const storyRuntime = {
    /** Bring the story up to date now (manual button or every few replies). */
    /** Draft the user's next line in their own role (酒馆's "impersonate"). */
    async suggestReply(sessionId, hint) {
      const agent = liveAgent(sessionId);
      if (agent === null) return { ok: false, message: '先打开这个对话' };
      const cards = mountedCards(sessionId);
      if (cards.length === 0) return { ok: false, message: '这个对话没有挂载人格' };
      return aiSuggestReply(ctx, { store, stories }, sessionId, cards, turnFacts(agent).events, hint);
    },

    async keep(sessionId) {
      const agent = liveAgent(sessionId);
      if (agent === null) return { ok: false, message: '先打开这个对话，再整理剧情' };
      const cards = mountedCards(sessionId);
      if (cards.length === 0) return { ok: false, message: '这个对话没有挂载人格' };
      if (keeping.has(sessionId)) return { ok: false, message: '正在整理中，稍等' };
      keeping.add(sessionId);
      try {
        const facts = turnFacts(agent);
        return await keepStory({ ctx, store, stories }, sessionId, cards, facts.events, facts.replies);
      } finally {
        keeping.delete(sessionId);
      }
    },

    /** A turn ended: snapshot the story and keep it every few replies. */
    onIdle(agent) {
      const sessionId = agent?.id;
      if (typeof sessionId !== 'string' || !isSafeSessionId(sessionId)) return;
      const cards = mountedCards(sessionId);
      if (cards.length === 0) return;
      const facts = turnFacts(agent);
      if (facts.replies === 0) return;
      const story = stories.recordTurn(sessionId, facts);
      storyRuntime.updateExpressions(sessionId, cards, facts.lastReply?.text ?? '');
      const config = store.config();
      if (config.storyKeeper && facts.replies - story.keptAt >= config.storyEvery && !keeping.has(sessionId)) {
        void storyRuntime.keep(sessionId).then((result) => {
          if (result.ok !== true) logger.debug?.(`dsh-persona: story keeper skipped: ${result.message}`);
        }).catch((error) => {
          logger.warn?.(`dsh-persona: story keeper failed: ${String(error?.message ?? error)}`);
        });
      }
    },

    /**
     * The turn is about to close: check the latest reply for breaking
     * character. 「标记」 flags it for the one-click rewrite; 「自动」 also steers
     * one rewrite request into this turn.
     */
    /** Switch each member's portrait to the expression its latest lines suggest. */
    updateExpressions(sessionId, cards, replyText) {
      const names = cards.map((card) => card.name);
      const next = {};
      for (const card of cards) {
        const items = portraits.list(card.id);
        if (items.length < 2) continue;
        const own = cards.length > 1 ? speakerText(replyText, names, card.name) : replyText;
        const mood = stories.has(sessionId) ? stories.get(sessionId).states[card.id]?.mood ?? '' : '';
        next[card.id] = pickExpression(items, { replyText: own, mood }).id;
      }
      if (Object.keys(next).length === 0) return;
      stories.update(sessionId, (story) => { story.expressions = { ...story.expressions, ...next }; });
    },

    async checkOoc(agent, turn, signal) {
      const sessionId = agent?.id;
      if (typeof sessionId !== 'string' || !isSafeSessionId(sessionId)) return;
      const config = store.config();
      if (config.oocMode === 'off') return;
      const cards = mountedCards(sessionId);
      if (cards.length === 0) return;
      const facts = turnFacts(agent);
      const reply = facts.lastReply;
      if (reply === null) return;
      const replyKey = reply.id ?? `${facts.replies}:${reply.text.length}`;
      if (oocChecked.get(sessionId) === replyKey) return;
      oocChecked.set(sessionId, replyKey);
      const user = storyOptions({ store, stories }, sessionId, cards).userName;
      let reason = detectOoc(reply.text, { userName: user });
      let judgedBy = 'rules';
      // Self-identifying as an AI or refusing to play is unambiguous; every
      // other verdict (including a clean rule pass) goes to the model judge.
      if (config.oocJudge === 'model' && !DECISIVE_OOC.has(reason)) {
        const judged = await aiJudgeOoc(ctx, cards, reply.text, { userName: user, ruleHint: reason, signal });
        if (judged.ok === true) {
          reason = judged.ooc ? judged.reason : null;
          judgedBy = 'model';
        } else {
          logger.debug?.(`dsh-persona: model OOC check unavailable (${judged.message}); using the local rules`);
        }
      }
      if (signal?.aborted === true) return;
      if (reason === null) {
        if (stories.has(sessionId) && stories.get(sessionId).ooc !== null) stories.update(sessionId, (story) => { story.ooc = null; });
        return;
      }
      const turnKey = `${sessionId}:${String(turn)}`;
      const auto = config.oocMode === 'auto' && !autoRewritten.has(turnKey) && typeof agent.steer === 'function';
      stories.update(sessionId, (story) => {
        story.ooc = { reason, at: new Date().toISOString(), replies: facts.replies, messageId: reply.id, rewriting: auto, judgedBy };
      });
      if (auto) {
        autoRewritten.add(turnKey);
        if (autoRewritten.size > 500) autoRewritten.clear();
        agent.steer(pluginMessage(rewriteInstruction(cards.map((card) => card.name), reason)));
      }
    },

    /** One-click rewrite of a flagged reply. */
    rewrite(sessionId) {
      const agent = liveAgent(sessionId);
      if (agent === null || typeof agent.steer !== 'function') return { ok: false, message: '先打开这个对话，再重写' };
      const cards = mountedCards(sessionId);
      if (cards.length === 0) return { ok: false, message: '这个对话没有挂载人格' };
      const story = stories.has(sessionId) ? stories.get(sessionId) : null;
      agent.steer(pluginMessage(rewriteInstruction(cards.map((card) => card.name), story?.ooc?.reason ?? '偏离人设')));
      if (story !== null) stories.update(sessionId, (next) => { next.ooc = next.ooc === null ? null : { ...next.ooc, rewriting: true }; });
      return { ok: true };
    },

    /**
     * Branch the conversation at a snapshot through the host's fork, carrying
     * the story (and the conversation's own mount) into the new branch.
     */
    async branch(sessionId, atSeq) {
      const controller = ctx.get('sessionController');
      if (controller === undefined || controller === null || typeof controller.fork !== 'function') {
        return { ok: false, message: '当前环境不支持由插件分支；请用回复下方的「分支」按钮，剧情状态会自动跟过去' };
      }
      let childId;
      try {
        const result = await controller.fork({ sessionId, ...(atSeq === undefined ? {} : { atSeq }) });
        childId = result?.sessionId;
      } catch (error) {
        return { ok: false, message: `分支失败：${String(error?.message ?? error)}` };
      }
      if (!isSafeSessionId(childId)) return { ok: false, message: '分支失败：没有拿到新对话' };
      storyRuntime.adopt(sessionId, childId, atSeq);
      return { ok: true, childId };
    },

    /** Carry a parent's story and own mount into a branch. */
    adopt(parentId, childId, atSeq) {
      stories.branch(parentId, childId, atSeq);
      const own = store.sessionMounts()[parentId];
      if (own !== undefined && store.sessionMounts()[childId] === undefined) {
        try { store.setSessionMembers(childId, own.members, own.groupMode); } catch { /* mount copy is best-effort */ }
      }
      stories.prune();
    },

    /**
     * A natively forked conversation (the 「分支」 button under a reply)
     * appeared: find its parent by shared message ids and inherit the story
     * as it was at the branch point.
     */
    onCreated(agent) {
      const sessionId = agent?.id;
      const session = agent?.session;
      if (!isSafeSessionId(sessionId) || stories.has(sessionId)) return;
      if (!(Number(session?.inheritedEventCount) > 0)) return;
      const facts = turnFacts(agent);
      const parent = stories.findParentByAnchors(facts.anchors, sessionId);
      if (parent !== null) storyRuntime.adopt(parent, sessionId, facts.seq);
    },

    /** Everything the story panel shows for one conversation. */
    view(sessionId) {
      const config = store.config();
      const story = stories.get(sessionId);
      const cards = mountedCards(sessionId);
      const head = (text) => String(text ?? '').replace(/\s+/g, ' ').slice(0, 60);
      const all = stories.list();
      const parent = story.parentSessionId === null ? null : all.find((entry) => entry.sessionId === story.parentSessionId) ?? { sessionId: story.parentSessionId, summary: '' };
      const children = all.filter((entry) => entry.parentSessionId === sessionId);
      return {
        sessionId,
        live: liveAgent(sessionId) !== null,
        keeping: keeping.has(sessionId),
        summary: story.summary,
        replies: story.replies,
        keptAt: story.keptAt,
        user: story.user,
        ooc: story.ooc,
        proactive: { enabled: story.proactive.enabled, minutes: story.proactive.minutes, quiet: story.proactive.quiet },
        forkedFrom: story.forkedFrom,
        members: cards.map((card) => ({
          id: card.id,
          name: card.name,
          avatar: card.avatar ?? '',
          state: story.states[card.id] ?? null,
          stateLabel: story.states[card.id] ? affectionLabel(story.states[card.id].affection) : null,
          memories: stories.visibleMemories(card.id, story, 80),
          proposals: stories.proposals(card.id).filter((item) => item.status === 'pending'),
          situations: parseSituations(card.sections?.situations).map((entry) => entry.title),
        })),
        snapshots: story.snapshots.map((entry) => ({ seq: entry.seq, replies: entry.replies, at: entry.at, summary: head(entry.summary) })).reverse(),
        parent: parent === null ? null : { sessionId: parent.sessionId, summary: head(parent.summary) },
        children: children.map((entry) => ({ sessionId: entry.sessionId, summary: head(entry.summary), forkedAt: entry.forkedFrom?.replies ?? null, updatedAt: entry.updatedAt })),
        config: { memory: config.memory, storyKeeper: config.storyKeeper, storyEvery: config.storyEvery, oocMode: config.oocMode, oocJudge: config.oocJudge, growth: config.growth },
      };
    },
  };

  /**
   * Whether one agent receives the mounted persona: main sessions always do;
   * subagent / teammate sessions only when the preference says so.
   * @param {any} agent
   * @returns {boolean}
   */
  function shouldInherit(agent) {
    return isMainSession(agent) || store.config().inheritToSubagents === true;
  }

  /**
   * Attach the persona prompt section to one main-session agent.
   * @param {any} agent live agent.
   * @returns {boolean} whether the agent now carries the section.
   */
  /**
   * 角色主动找你: when the user has been silent for the conversation's chosen
   * number of minutes after a reply, wake the idle agent with a follow-up
   * asking the character to reach out first. Once per silence (the user must
   * speak before the next one), at most 3 a day, none in quiet hours
   * (23:00–08:00 on the host clock) unless turned off. Only live agents.
   */
  const proactive = {
    /** @type {Map<string, { idleSince: number, waiting: boolean }>} */
    tracks: new Map(),
    track(sessionId) {
      let entry = this.tracks.get(sessionId);
      if (entry === undefined) {
        entry = { idleSince: Date.now(), waiting: false };
        this.tracks.set(sessionId, entry);
      }
      return entry;
    },
    onIdle(sessionId) { this.track(sessionId).idleSince = Date.now(); },
    onUser(sessionId) {
      const entry = this.track(sessionId);
      entry.waiting = false;
      entry.idleSince = Date.now();
    },
    reset(sessionId) { this.tracks.delete(sessionId); },
    tick(now = Date.now()) {
      const fired = [];
      for (const sessionId of agentDisposers.keys()) {
        if (!stories.has(sessionId)) continue;
        const story = stories.get(sessionId);
        if (!story.proactive.enabled || story.replies === 0) continue;
        const agent = liveAgent(sessionId);
        if (agent === null || agent.status !== 'idle' || typeof agent.followup !== 'function') continue;
        const entry = this.track(sessionId);
        if (entry.waiting || now - entry.idleSince < story.proactive.minutes * 60000) continue;
        const date = new Date(now);
        const hour = date.getHours();
        if (story.proactive.quiet && (hour >= 23 || hour < 8)) continue;
        const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
        const sentToday = story.proactive.day === day ? story.proactive.sentToday : 0;
        if (sentToday >= 3) continue;
        const cards = mountedCards(sessionId);
        if (cards.length === 0) continue;
        const user = storyOptions({ store, stories }, sessionId, cards).userName || '用户';
        const names = cards.map((card) => card.name);
        const silent = Math.round((now - entry.idleSince) / 60000);
        const who = names.length > 1 ? `群里最想说话的那个角色（${names.join('、')}之一）` : `「${names[0]}」`;
        entry.waiting = true;
        stories.update(sessionId, (next) => { next.proactive = { ...next.proactive, day, sentToday: sentToday + 1 }; });
        try {
          agent.followup(pluginMessage(`【人格插件 · 主动消息】${user}已经 ${silent} 分钟没有说话了。请以${who}的身份，按当前的剧情、关系和心情，自然地主动给${user}发一条消息：可以是关心、分享刚发生的事、想念，或接着之前的话题。简短，像真人发消息；不要提到插件、提醒或时间机制。`));
          fired.push(sessionId);
        } catch (error) {
          logger.warn?.(`dsh-persona: proactive message failed: ${String(error?.message ?? error)}`);
        }
      }
      return fired;
    },
  };
  ctx.effect(() => {
    const timer = setInterval(() => {
      try { proactive.tick(); } catch (error) { logger.warn?.(`dsh-persona: proactive tick failed: ${String(error?.message ?? error)}`); }
    }, 60000);
    timer.unref?.();
    return () => clearInterval(timer);
  }, 'dsh-persona: proactive messages');

  function attachAgent(agent) {
    if (agent === undefined || agent === null || agent.ctx === undefined) return false;
    if (agentDisposers.has(agent.id)) return true;
    if (!shouldInherit(agent)) return false;
    try {
      const dispose = agent.ctx.effect(() => {
        const sectionDispose = agent.ctx.systemPrompt.section({
          name: 'persona',
          order: PERSONA_SECTION_ORDER,
          // Card text is data: never let the host expand `{{…}}` inside it.
          interpolate: false,
          text: () => {
            try {
              return renderForAgent(agent);
            } catch (error) {
              logger.warn?.(`dsh-persona: failed to render persona for ${String(agent.id)}: ${String(error?.message ?? error)}`);
              return '';
            }
          },
        });
        // The prompt is assembled before the new user message is written to
        // the session, so keyword lore needs that message from the inbox. The
        // listener only records text.
        const inboxDispose = agent.ctx.on('agent/inbox/inserted', (payload) => {
          try {
            const text = userTextOf([payload?.message]);
            if (text.length > 0) lastUserText.set(agent.id, text);
            if (payload?.message?.source?.kind !== 'dsh-persona' && text.length > 0) proactive.onUser(agent.id);
          } catch {
            /* prompt bookkeeping must never disturb the inbox */
          }
        });
        // Once a step starts, its messages are part of the session history,
        // which conversationContext() reads directly. It never owns the decision.
        const preStepDispose = agent.ctx.on('agent/pre-step', async (payload, next) => {
          try {
            if (userTextOf(payload?.messages).length > 0) lastUserText.delete(agent.id);
          } catch {
            /* prompt bookkeeping must never block a step */
          }
          return next();
        });
        // Story upkeep runs off the turn boundaries; neither listener can
        // block or fail a turn.
        const statusDispose = agent.ctx.on('agent/status', (payload) => {
          if (payload?.status !== 'idle') return;
          proactive.onIdle(agent.id);
          try {
            storyRuntime.onIdle(agent);
          } catch (error) {
            logger.warn?.(`dsh-persona: story snapshot failed: ${String(error?.message ?? error)}`);
          }
        });
        // Serial and awaited by the loop: with the model judge on, the turn
        // ends after the (bounded) check so an auto rewrite can still steer.
        const stoppingDispose = agent.ctx.on('agent/turn-stopping', async (payload) => {
          try {
            await storyRuntime.checkOoc(agent, payload?.turn, payload?.signal);
          } catch (error) {
            logger.warn?.(`dsh-persona: OOC check failed: ${String(error?.message ?? error)}`);
          }
        });
        return () => {
          try { sectionDispose(); } catch { /* already disposed */ }
          try { inboxDispose(); } catch { /* already disposed */ }
          try { preStepDispose(); } catch { /* already disposed */ }
          try { statusDispose(); } catch { /* already disposed */ }
          try { stoppingDispose(); } catch { /* already disposed */ }
        };
      }, 'dsh-persona: persona prompt section');
      agentDisposers.set(agent.id, dispose);
      return true;
    } catch (error) {
      logger.warn?.(`dsh-persona: could not attach persona section: ${String(error?.message ?? error)}`);
      return false;
    }
  }

  /**
   * Re-evaluate attachment for every live agent after the inherit preference
   * changes, so toggling it takes effect without a restart.
   */
  function syncAgents() {
    let agents = [];
    try {
      agents = ctx.get('agents')?.list?.() ?? [];
    } catch {
      agents = [];
    }
    for (const agent of agents) {
      const eligible = shouldInherit(agent);
      const attached = agentDisposers.has(agent.id);
      if (eligible && !attached) {
        attachAgent(agent);
        continue;
      }
      if (!eligible && attached) {
        const dispose = agentDisposers.get(agent.id);
        try { dispose?.(); } catch { /* already disposed */ }
        agentDisposers.delete(agent.id);
        lastUserText.delete(agent.id);
      }
    }
  }

  // Register the persona prompt section on every main session. The text is a
  // function, so a switch takes effect at the next assembly without a restart.
  ctx.on('agent/created', (payload) => {
    attachAgent(payload?.agent);
    try {
      storyRuntime.onCreated(payload?.agent);
    } catch (error) {
      logger.warn?.(`dsh-persona: could not link a branch: ${String(error?.message ?? error)}`);
    }
  });

  // A profile reload or plugin HMR re-mounts apply() beside live agents; attach
  // to them too, so an already-open session picks the persona up immediately.
  try {
    syncAgents();
  } catch (error) {
    logger.warn?.(`dsh-persona: could not attach to live agents: ${String(error?.message ?? error)}`);
  }

  ctx.on('agent/disposed', (payload) => {
    const agent = payload?.agent;
    if (agent === undefined || agent === null) return;
    const dispose = agentDisposers.get(agent.id);
    if (dispose !== undefined) {
      try { dispose(); } catch { /* already disposed */ }
      agentDisposers.delete(agent.id);
    }
    const prefix = `${String(agent.id)}:`;
    for (const key of examplesSeen) {
      if (key.startsWith(prefix)) examplesSeen.delete(key);
    }
    lastUserText.delete(agent.id);
  });

  ctx.effect(() => () => {
    for (const dispose of agentDisposers.values()) {
      try { dispose(); } catch { /* already disposed */ }
    }
    agentDisposers.clear();
    examplesSeen.clear();
    lastUserText.clear();
  }, 'dsh-persona: dispose agent registrations');

  // Same-origin route for the Client half (badge, drawer, settings page).
  ctx.inject(['webServer'], (webCtx) => {
    const server = webCtx.get('webServer');
    if (server === undefined || server === null || typeof server.register !== 'function') return;
    webCtx.effect(
      () => {
        try {
          return server.register({
            kind: 'prefix',
            path: ROUTE_PREFIX,
            handler: (req, res) => {
              handleRequest({
                ctx,
                store,
                stories,
                worlds,
                portraits,
                proactive,
                storyRuntime,
                logger,
                isAttached: (id) => agentDisposers.has(id),
                userText: (id) => lastUserText.get(id),
                onConfigChanged: () => syncAgents(),
              }, req, res).catch((error) => {
                logger.warn?.(`dsh-persona: request handling failed: ${String(error?.message ?? error)}`);
                try { res.destroy(); } catch { /* response already closed */ }
              });
            },
          });
        } catch (error) {
          logger.warn?.(`dsh-persona: could not register the persona route: ${String(error?.message ?? error)}`);
          return () => {};
        }
      },
      'dsh-persona: persona route',
    );
  });

  // Agent tools. Read + draft only — never activation.
  ctx.inject(['tools'], (toolCtx) => {
    const tools = toolCtx.get('tools');
    if (tools === undefined || tools === null || typeof tools.register !== 'function') return;
    const disposers = [];
    /** Register one tool without letting a duplicate/registry error fail plugin activation. */
    const safeRegister = (definition) => {
      try {
        return tools.register(definition);
      } catch (error) {
        logger.warn?.(`dsh-persona: could not register tool ${String(definition?.name)}: ${String(error?.message ?? error)}`);
        return () => {};
      }
    };
    disposers.push(safeRegister({
      name: 'persona_list',
      description: 'List available persona cards and show which persona is currently logged in. '
        + 'Read-only: logging in or out is a user action performed on the dedicated persona page, never here.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional case-insensitive substring matched against card name, description and tags.' },
          tag: { type: 'string', description: 'Optional exact tag filter.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => {
          const login = value?.login;
          const scopeLabel = login === null || login === undefined ? '未挂载' : login.name;
          const names = Array.isArray(value?.cards) ? value.cards.map((card) => card.name) : [];
          return [{
            type: 'text',
            text: `当前挂载人格：${scopeLabel}；可选卡片 ${names.length} 张：${names.join('、') || '（空）'}`,
          }];
        },
      },
      async execute(args, exec) {
        const query = typeof args?.query === 'string' ? args.query.toLowerCase() : '';
        const tag = typeof args?.tag === 'string' ? args.tag : '';
        const sessionId = typeof exec?.agent?.id === 'string' ? exec.agent.id : undefined;
        const state = buildState({ ctx, store }, sessionId);
        const cards = state.cards.filter((card) => {
          if (tag.length > 0 && !(card.tags ?? []).includes(tag)) return false;
          if (query.length === 0) return true;
          return `${card.name} ${card.description} ${(card.tags ?? []).join(' ')}`.toLowerCase().includes(query);
        });
        return {
          login: state.login,
          inherited: state.inherited,
          cards,
          drafts: state.drafts,
          note: '登录（输入并挂载人格）只能由用户在左侧「人格」页操作。',
        };
      },
    }));
    disposers.push(safeRegister({
      name: 'persona_get',
      description: 'Read one persona card in full, including the exact prompt text that would be injected for it. '
        + 'Use it to answer questions about a card or to build a variant; it cannot activate anything.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Card id (from persona_list).' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{
          type: 'text',
          text: `人格卡「${value?.card?.name ?? ''}」（${value?.card?.id ?? ''}）\n\n${String(value?.prompt ?? '').slice(0, 4000)}`,
        }],
      },
      async execute(args) {
        const id = typeof args?.id === 'string' ? args.id : '';
        if (!isSafeCardId(id)) throw new Error('persona_get: invalid id');
        const card = store.getCard(id);
        if (card === null) throw new Error(`persona_get: no card with id "${id}"`);
        return {
          card: {
            id: card.id,
            name: card.name,
            description: card.description,
            tags: card.tags,
            options: card.options,
            source: card.source,
            sections: card.sections,
            lore: card.lore,
          },
          prompt: renderPersona(card, { includeExamples: true, includeOpening: true }),
        };
      },
    }));
    disposers.push(safeRegister({
      name: 'persona_save_draft',
      description: 'Turn a persona the user supplied in ANY format into a canonical persona draft. '
        + 'Call this when the user pastes persona text or attaches a card/JSON/image file and asks to keep it as a persona. '
        + 'Extract what the user actually provided into the fixed sections; do not invent content. '
        + 'The draft is NOT active: tell the user to review it on the dedicated persona page (左侧「人格」页 → 草稿) and log in there. '
        + 'Never claim you switched the persona.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Persona display name.' },
          description: { type: 'string', description: 'One-line summary.' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
          mode: {
            type: 'string',
            enum: ['strict', 'augment'],
            description: 'strict: only map what the source provides, never invent. augment: may fill obvious gaps, and must list those fields in `inferred`.',
          },
          inferred: {
            type: 'array',
            items: { type: 'string' },
            description: 'With mode=augment, which section keys you filled yourself (identity/personality/style/scenario/examples/boundaries/opening/reminder).',
          },
          sections: {
            type: 'object',
            description: 'Fixed canonical sections. Omit sections the source does not provide (strict mode).',
            properties: {
              identity: { type: 'string', description: '身份与背景' },
              personality: { type: 'string', description: '性格与行为准则' },
              style: { type: 'string', description: '语言风格' },
              scenario: { type: 'string', description: '场景（当前所处的情境与时间地点）' },
              examples: { type: 'string', description: '示例对话' },
              boundaries: { type: 'string', description: '禁忌与边界' },
              opening: { type: 'string', description: '开场白；多个开场白之间用单独一行「### 开场 2」这样的小标题分隔' },
              reminder: { type: 'string', description: '每轮提醒：每轮都要遵守的简短要点（防止出戏）' },
            },
            additionalProperties: false,
          },
          lore: {
            type: 'array',
            description: 'Optional lore entries (设定条目) extracted from the source.',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                keys: { type: 'array', items: { type: 'string' }, description: 'Trigger keywords for mode=keyword.' },
                mode: { type: 'string', enum: ['keyword', 'always', 'off'] },
                content: { type: 'string' },
              },
              required: ['title', 'content'],
              additionalProperties: false,
            },
          },
          source: {
            type: 'object',
            description: 'Provenance of the supplied material.',
            properties: {
              kind: { type: 'string', enum: ['text', 'markdown', 'yaml', 'json', 'sillytavern', 'png', 'image', 'other'] },
              name: { type: 'string', description: 'Original file name or a short description of the source.' },
              raw: { type: 'string', description: 'The original text supplied by the user, preserved under sources/ for traceability.' },
            },
            additionalProperties: false,
          },
        },
        required: ['name', 'mode', 'sections'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => renderSaveDraft(value ?? {}),
      },
      async execute(args) {
        const result = store.saveDraft(args ?? {});
        return { ...result, note: '草稿不会自动挂载；需要用户到左侧「人格」页手动操作。' };
      },
    }));
    disposers.push(safeRegister({
      name: 'persona_split_image',
      description: 'Split one multi-character illustration into separate persona drafts, using YOUR OWN vision (the model the user is talking to). '
        + 'Look at the image, separate the background from the characters, then call this with the local image path and one entry per visible character: '
        + 'name, short visual description, optional short persona text, and a normalized bounding box (0..1) so the character can later be cropped out. '
        + 'The Host stores the image, records the background note and creates one draft per character — the user reviews them in the 人格 page 草稿 tab. '
        + 'Do not invent characters that are not visible; do not merge two different characters into one entry.',
      parameters: {
        type: 'object',
        properties: {
          imagePath: {
            type: 'string',
            description: 'Absolute path to the local image file the user attached (.png/.jpg/.jpeg/.webp/.gif/.avif, at most 16MB).',
          },
          imageName: { type: 'string', description: 'Original file name for display.' },
          background: {
            type: 'string',
            description: 'What the background is and which parts of the picture belong to it, so characters are not mixed with scenery.',
          },
          characters: {
            type: 'array',
            description: 'One entry per distinct visible character.',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: 'Character name, or a short visual label when the name is unknown.' },
                description: { type: 'string', description: 'One-line visual description (hair, clothes, pose, role in the picture).' },
                persona: { type: 'string', description: 'Optional short persona text derived from visual cues only.' },
                tags: { type: 'array', items: { type: 'string' } },
                bbox: {
                  type: 'object',
                  description: 'Normalized crop box of this character within the image: x/y/width/height in 0..1.',
                  properties: {
                    x: { type: 'number' },
                    y: { type: 'number' },
                    width: { type: 'number' },
                    height: { type: 'number' },
                  },
                  additionalProperties: false,
                },
              },
              required: ['name'],
              additionalProperties: false,
            },
          },
        },
        required: ['imagePath', 'characters'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => {
          const drafts = Array.isArray(value?.drafts) ? value.drafts : [];
          const lines = [
            `已按人物拆分：${drafts.length} 个角色`,
            value?.background ? `背景：${value.background}` : '',
            '',
            ...drafts.map((draft) => `- ${draft.name}（草稿 ${draft.draftId}）`),
            '',
            '这些是草稿：请让用户到左侧「人格」页 → 已挂载卡片旁的「草稿」页签里确认，再保存为正式卡。',
          ];
          return [{ type: 'text', text: lines.filter((line) => line !== null).join('\n') }];
        },
      },
      async execute(args) {
        const imagePath = typeof args?.imagePath === 'string' ? args.imagePath.trim() : '';
        if (imagePath.length === 0) throw new Error('persona_split_image: imagePath is required');
        let data;
        try {
          const info = statSync(imagePath);
          if (!info.isFile()) throw new Error('路径不是文件');
          if (info.size > MAX_IMPORT_BYTES) throw new Error('图片超过 16MB');
          data = readFileSync(imagePath);
        } catch (error) {
          throw new Error(`persona_split_image: 读取图片失败：${String(error?.message ?? error)}`);
        }
        const characters = Array.isArray(args?.characters)
          ? args.characters.filter((entry) => entry !== null && typeof entry === 'object'
            && typeof entry.name === 'string' && entry.name.trim().length > 0)
          : [];
        if (characters.length === 0) throw new Error('persona_split_image: 至少需要一个角色');
        if (characters.length > 12) throw new Error('persona_split_image: 单张图最多拆 12 个角色');
        const imageName = typeof args?.imageName === 'string' && args.imageName.trim().length > 0
          ? args.imageName.trim()
          : imagePath.split(/[\\/]/).pop() ?? 'image';
        const image = store.saveImage({ data, filename: imageName });
        const drafts = [];
        for (const character of characters.slice(0, 12)) {
          const name = character.name.trim().slice(0, 80);
          const description = typeof character.description === 'string' ? character.description.trim() : '';
          const personaText = typeof character.persona === 'string' ? character.persona.trim() : '';
          const sections = {};
          if (personaText.length > 0) sections.identity = personaText;
          else if (description.length > 0) sections.identity = `你是「${name}」。\n\n${description}`;
          else sections.identity = `你是「${name}」。`;
          const draft = store.saveDraft({
            name,
            description,
            tags: Array.isArray(character.tags) ? character.tags : ['图片拆分'],
            mode: 'strict',
            sections,
            source: {
              kind: 'image',
              name: imageName,
              raw: JSON.stringify({ imageId: image.id, bbox: character.bbox ?? null, background: typeof args?.background === 'string' ? args.background : '' }),
            },
          });
          drafts.push({ draftId: draft.draftId, name });
        }
        const planId = store.saveSplitPlan({
          imageId: image.id,
          originalName: imageName,
          background: typeof args?.background === 'string' ? args.background : '',
          characters: drafts.map((entry, index) => ({ name: entry.name, draftId: entry.draftId, bbox: characters[index]?.bbox ?? null })),
        });
        return {
          planId,
          imageId: image.id,
          background: typeof args?.background === 'string' ? args.background : '',
          drafts,
        };
      },
    }));
    toolCtx.effect(() => () => {
      for (const dispose of disposers) {
        try { dispose(); } catch { /* already disposed */ }
      }
    }, 'dsh-persona: dispose tools');
  });

  logger.info?.(`dsh-persona: store at ${store.root}`);
  // Test hook: lets the e2e suite drive the proactive timer.
  return { proactiveTick: (now) => proactive.tick(now) };
}
