/**
 * End-to-end check for dsh-persona without a running DeepSeek Harness.
 *
 * - Host half: `apply(ctx)` runs against a small fake Cordis context. Its HTTP
 *   route is served by a local server, and a fake main-session agent receives
 *   the persona prompt section exactly as DSH would register it.
 * - Client half: `client.js` is loaded through a stub module loader and its
 *   persona page is rendered with React in jsdom, talking to the real route.
 *
 * Run: `npm install && npm test` in this folder.
 */
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = process.env.PLUGIN_DIR ?? join(here, '..', '..', 'plugins', 'dsh-persona');
const dataDir = mkdtempSync(join(tmpdir(), 'dsh-persona-e2e-'));
process.env.DSH_PERSONA_DIR = dataDir;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let failures = 0;
function check(label, condition, detail) {
  if (condition) console.log(`ok   ${label}`);
  else {
    failures += 1;
    console.log(`FAIL ${label}${detail === undefined ? '' : ` — ${String(detail).slice(0, 400)}`}`);
  }
}

// The DOM globals must exist before react-dom is imported (it probes them once).
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1/', pretendToBeVisual: true });
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
globalThis.HTMLElement = window.HTMLElement;
window.confirm = () => true;
const { default: React, act } = await import('react');
const { createRoot } = await import('react-dom/client');

// ---------------------------------------------------------------- fake host
function makeScope() {
  const listeners = new Map();
  return {
    listeners,
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      return () => listeners.get(name)?.delete(fn);
    },
    emit(name, payload) {
      // Listeners start synchronously; awaiting the result waits for async
      // ones too (dsh awaits serial hooks such as agent/turn-stopping).
      return Promise.all([...(listeners.get(name) ?? [])].map((fn) => fn(payload)));
    },
    async waterfall(name, payload) {
      let result;
      for (const fn of listeners.get(name) ?? []) result = await fn(payload, async () => ({ kind: 'enter' }));
      return result;
    },
    effect(fn) {
      const dispose = fn();
      return typeof dispose === 'function' ? dispose : () => {};
    },
  };
}

const sections = new Map();
function makeAgent(id) {
  const events = [];
  const scope = makeScope();
  const steered = [];
  const agent = {
    id,
    steered,
    followups: [],
    status: 'idle',
    steer: (message) => steered.push(message),
    followup(message) { this.followups.push(message); },
    session: { header: {}, inheritedEventCount: 0, ownEvents: () => events },
    ctx: {
      ...scope,
      systemPrompt: {
        section(definition) {
          sections.set(id, definition);
          return () => sections.delete(id);
        },
      },
    },
  };
  return { agent, events, scope };
}

let routeHandler = null;
const tools = new Map();
const hostScope = makeScope();
const agentsList = [];
// Fake model: tests set `llmReply` to answer `(system, prompt) => text`; null means no model.
let llmReply = null;
const llmCalls = [];
const fakeLlm = {
  async* stream(request) {
    const prompt = request.messages?.[0]?.content?.[0]?.text ?? '';
    llmCalls.push({ system: request.system, prompt, temperature: request.temperature });
    yield { type: 'text-delta', text: String(llmReply(request.system, prompt) ?? '') };
  },
};
const fakeWeb = {
  async search() { return { content: '祀是岁之第十三代理人。', sources: [{ url: 'https://wiki.example/si', title: '祀 - wiki', summary: '岁之代理人' }] }; },
  async fetch() { return { statusCode: 200, body: { kind: 'text', content: '祀，岁之第十三代理人，掌管时间。' } }; },
};
const forks = [];
const fakeController = {
  async fork(request) {
    forks.push(request);
    return { sessionId: `sess-branch-${forks.length}` };
  },
};
const hostCtx = {
  ...hostScope,
  logger: { warn: (...args) => console.warn('[host]', ...args), info() {}, debug() {} },
  get(name) {
    if (name === 'agents') return { list: () => agentsList, get: (id) => agentsList.find((agent) => agent.id === id) };
    if (name === 'llm') return llmReply === null ? undefined : fakeLlm;
    if (name === 'sessionController') return fakeController;
    if (name === 'web' && llmReply !== null) return fakeWeb;
    if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'fake', model: 'fake-1' }) };
    return undefined;
  },
  inject(names, fn) {
    if (names.includes('tools')) {
      fn({ get: () => ({ register: (definition) => { tools.set(definition.name, definition); return () => {}; } }), effect: () => {} });
    }
    if (names.includes('webServer')) {
      fn({ get: () => ({ register: (route) => { routeHandler = route.handler; return () => {}; } }), effect: (f) => f() });
    }
  },
};

const host = await import(join(pluginDir, 'index.js'));
const hostApi = host.apply(hostCtx);
check('host registers route', typeof routeHandler === 'function');

const server = createServer((req, res) => routeHandler(req, res));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

// ------------------------------------------------------- host-side behavior
const action = async (body) => {
  const response = await fetch(`${base}/api/dsh/persona/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-persona-action': '1' },
    body: JSON.stringify(body),
  });
  return response.json();
};

const stCard = {
  spec: 'chara_card_v2',
  data: {
    name: '白鹭',
    description: '{{char}} 是灯塔看守。',
    personality: '安静。',
    scenario: '暴风雨夜，{{user}} 敲门。',
    first_mes: '……这么晚了，谁？',
    alternate_greetings: ['进来吧。'],
    mes_example: '{{user}}: 你好\n{{char}}: 嗯。',
    post_history_instructions: '始终保持角色。',
    character_book: { entries: [{ keys: ['灯塔'], content: '灯塔建于百年前。' }] },
  },
};
const imported = await fetch(`${base}/api/dsh/persona/import-file?filename=bailu.json`, {
  method: 'POST',
  headers: { 'content-type': 'application/octet-stream', 'x-dsh-persona-action': '1' },
  body: JSON.stringify(stCard),
}).then((response) => response.json());
const importedId = imported?.imported?.id ?? imported?.results?.[0]?.imported?.id;
check('import route maps ST card without a model', typeof importedId === 'string', JSON.stringify(imported));

const configSaved = await action({ action: 'saveConfig', config: { userName: '旅人', userPersona: '迷路的邮差' } });
check('saveConfig accepts user persona', configSaved?.config?.userName === '旅人', JSON.stringify(configSaved?.config));
const loggedIn = await action({ action: 'login', cardId: importedId });
check('login', loggedIn?.ok !== false, JSON.stringify(loggedIn).slice(0, 200));

const { agent, events, scope } = makeAgent('sess-main');
agentsList.push(agent);
hostScope.emit('agent/created', { agent });
const section = sections.get('sess-main');
check('section registered', section !== undefined && section.name === 'persona');
check('section disables host interpolation', section?.interpolate === false);

// Turn 1: a message enters the inbox, then the prompt is assembled.
scope.emit('agent/inbox/inserted', { agent, message: { role: 'user', content: [{ type: 'text', text: '你好' }] } });
let prompt = section.text();
check('turn 1 greets with the opening', prompt.includes('第一条回复') && prompt.includes('……这么晚了，谁？'), prompt);
check('turn 1 resolves {{user}}/{{char}}', prompt.includes('旅人 敲门') && prompt.includes('白鹭 是灯塔看守') && !prompt.includes('{{'));
check('turn 1 keyword lore stays out', !prompt.includes('百年前'));
await scope.waterfall('agent/pre-step', { agent, messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }] });
events.push({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '你好' }] } });
events.push({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '……这么晚了，谁？' }] } } });

// Turn 2: the keyword is in the NEW message — lore must apply this turn, not next.
scope.emit('agent/inbox/inserted', { agent, message: { role: 'user', content: [{ type: 'text', text: '这座灯塔多老了？' }] } });
prompt = section.text();
check('turn 2 no greeting', !prompt.includes('第一条回复'));
check('turn 2 keyword lore applies to the current message', prompt.includes('百年前'), prompt);
check('examples stay after turn 1', prompt.includes('示例对话'));
check('reminder present', prompt.includes('始终保持角色'));


// Per-conversation mount + group chat through the real routes.
const second = await fetch(`${base}/api/dsh/persona/import-file?filename=heron.json`, {
  method: 'POST',
  headers: { 'content-type': 'application/octet-stream', 'x-dsh-persona-action': '1' },
  body: JSON.stringify({ spec: 'chara_card_v2', data: { name: '渡鸦', description: '{{char}} 是信使。', first_mes: '有你的信。' } }),
}).then((response) => response.json());
const secondId = second?.imported?.id;
check('second card imported', typeof secondId === 'string', JSON.stringify(second).slice(0, 200));
const other = makeAgent('sess-other');
agentsList.push(other.agent);
hostScope.emit('agent/created', { agent: other.agent });
const mounted = await action({ action: 'mountSession', sessionId: 'sess-other', cardIds: [secondId] });
check('mountSession returns conversation state', mounted?.conversation?.override === true && mounted.conversation.members[0]?.id === secondId, JSON.stringify(mounted?.conversation));
check('other conversation speaks as its own card', sections.get('sess-other').text().includes('渡鸦 是信使'));
check('main conversation still global', sections.get('sess-main').text().includes('白鹭') && !sections.get('sess-main').text().includes('渡鸦'));
await action({ action: 'mountSession', sessionId: 'sess-other', cardIds: [secondId, importedId], groupMode: 'round' });
const groupPrompt = sections.get('sess-other').text();
check('group prompt in that conversation', groupPrompt.includes('同时扮演以下 2 个角色') && groupPrompt.includes('轮流'), groupPrompt.slice(0, 400));
await action({ action: 'followGlobal', sessionId: 'sess-other' });
check('followGlobal restores global persona', sections.get('sess-other').text().includes('白鹭') && !sections.get('sess-other').text().includes('渡鸦 是信使'));


// Illustration split → avatar crop plan → avatar upload.
{
  const { placeholderPng } = await import(join(pluginDir, 'lib', 'png.js'));
  const imagePath = join(dataDir, 'group.png');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(imagePath, placeholderPng());
  const split = await tools.get('persona_split_image').execute({
    imagePath,
    background: '海边',
    characters: [
      { name: '左边的人', bbox: { x: 0.05, y: 0.1, width: 0.4, height: 0.85 } },
      { name: '右边的人', bbox: { x: 0.55, y: 0.1, width: 0.4, height: 0.85 } },
    ],
  });
  check('split creates drafts', split.drafts.length === 2);
  const crops = await fetch(`${base}/api/dsh/persona/avatar-crops`).then((response) => response.json());
  check('avatar crops planned in pixels', crops.crops.length === 2 && crops.crops[0].crop.size > 100 && crops.crops[0].crop.x < crops.crops[1].crop.x, JSON.stringify(crops));
  const upload = await fetch(`${base}/api/dsh/persona/avatar?id=${crops.crops[0].cardId}`, {
    method: 'POST',
    headers: { 'content-type': 'image/png', 'x-dsh-persona-action': '1' },
    body: placeholderPng(),
  }).then((response) => response.json());
  check('avatar upload sets img avatar', /^img:img-/.test(upload.avatar ?? ''), JSON.stringify(upload));
  const after = await fetch(`${base}/api/dsh/persona/avatar-crops`).then((response) => response.json());
  check('cropped draft leaves the pending list', after.crops.length === 1);
  const rejected = await fetch(`${base}/api/dsh/persona/avatar?id=${crops.crops[1].cardId}`, { method: 'POST', body: 'x' });
  check('avatar upload needs the action header', rejected.status === 403);
}


// One-sentence character creation → a reviewable draft with greetings.
{
  llmReply = () => JSON.stringify({
    name: '可可', description: '猫娘咖啡店店长', tags: ['猫娘', '咖啡'],
    identity: '{{char}} 经营一家小咖啡店。', personality: '嘴硬心软。', style: '句尾带“喵”。',
    scenario: '雨天，{{user}} 走进店里。', boundaries: '不谈前任。',
    examples: '{{user}}: 一杯拿铁\n{{char}}: 哼，等着喵。',
    greetings: ['欢迎光临……才不是在等你喵。', '又下雨了，进来躲躲吧。'],
    reminder: '保持嘴硬。', lore: [{ title: '猫爪咖啡', keys: ['咖啡店'], content: '开在巷尾。' }],
  });
  const empty = await action({ action: 'createFromIdea', idea: '  ' });
  check('createFromIdea rejects an empty idea', empty.ok === false);
  const created = await action({ action: 'createFromIdea', idea: '嘴硬心软的猫娘咖啡店店长' });
  check('createFromIdea returns a draft', typeof created.createdDraftId === 'string' && created.drafts.some((draft) => draft.id === created.createdDraftId), JSON.stringify(created).slice(0, 300));
  check('createFromIdea uses a creative temperature', llmCalls.at(-1)?.temperature > 0.5 && llmCalls.at(-1)?.prompt.includes('猫娘咖啡店店长'));
  const draft = await fetch(`${base}/api/dsh/persona/card?id=${created.createdDraftId}`).then((response) => response.json());
  check('created draft keeps both greetings', /### 开场/.test(draft.card?.sections?.opening ?? '') && draft.card.sections.opening.includes('进来躲躲'), JSON.stringify(draft.card?.sections ?? {}).slice(0, 400));
  check('created draft has lore and examples', draft.card?.lore?.length === 1 && draft.card.sections.examples.includes('拿铁'));
  llmReply = () => 'not json';
  const broken = await action({ action: 'createFromIdea', idea: '随便' });
  check('createFromIdea reports an unparsable reply', broken.ok === false && /解析/.test(broken.message ?? ''), JSON.stringify(broken));
  await action({ action: 'deleteDraft', cardId: created.createdDraftId });
  llmReply = null;
}

// Web enrichment survives fenced, cut-off model JSON and explains failures.
{
  const thin = await action({ action: 'createCard', card: { name: '祀（岁之第十三代理人）', sections: { identity: '岁之代理人。', examples: '{{user}}: 你好\n{{char}}: 嗯。'.repeat(200) } } });
  const thinId = thin.createdCardId;
  await action({ action: 'saveCard', cardId: thinId, card: { name: '祀（岁之第十三代理人）', sections: { identity: '岁之代理人。' } } });
  await fetch(`${base}/api/dsh/persona/action`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-persona-action': '1' }, body: JSON.stringify({ action: 'enrichCard', cardId: thinId, work: '明日方舟' }) });
  llmReply = (system) => (system.includes('设定补全器')
    ? '```json\n{"sections":{"personality":"淡漠，\n惜字如金。"},"lore":[{"title":"岁","keys":["岁"],"content":"岁之代理人共十三位。（来源：https://wiki.example/si）"},{"title":"截断的条目","content":"写到一半'
    : '{}');
  const enriched = await action({ action: 'enrichCard', cardId: thinId, work: '明日方舟' });
  check('enrichment parses fenced, cut-off JSON', enriched.ok !== false && enriched.enrichment?.added?.includes('personality'), JSON.stringify(enriched).slice(0, 300));
  const enrichCall = llmCalls.filter((call) => call.system.includes('设定补全器')).at(-1);
  check('enrichment leaves examples out of the prompt', enrichCall !== undefined && !enrichCall.prompt.includes('{{user}}: 你好'));
  llmReply = (system) => (system.includes('设定补全器') ? '抱歉，我无法完成。' : '{}');
  const before = llmCalls.length;
  const failed = await action({ action: 'enrichCard', cardId: thinId, work: '明日方舟' });
  check('unusable reply is retried once', llmCalls.length - before === 2);
  check('failure message is readable', failed.ok === false && failed.reason === 'ai-invalid' && failed.message.includes('卡片没有被改动'), JSON.stringify(failed));
  await action({ action: 'deleteCard', cardId: thinId });
  llmReply = null;
}

// Living story: snapshots, story keeper (summary, state, memories, titles), OOC, branches.
{
  const storyAgent = makeAgent('sess-story');
  agentsList.push(storyAgent.agent);
  hostScope.emit('agent/created', { agent: storyAgent.agent });
  await action({ action: 'mountSession', sessionId: 'sess-story', cardIds: [importedId] });
  let seq = 0;
  const say = (role, text) => {
    const message = { id: `m-${seq}`, role, content: [{ type: 'text', text }] };
    storyAgent.events.push(role === 'user'
      ? { seq: seq++, type: 'user/message', data: message }
      : { seq: seq++, type: 'assistant/message', data: { message } });
  };
  const idle = () => storyAgent.scope.emit('agent/status', { agent: storyAgent.agent, status: 'idle' });
  const story = async () => (await fetch(`${base}/api/dsh/persona/story?sessionId=sess-story`).then((response) => response.json())).story;
  say('user', '你好'); say('assistant', '……这么晚了，谁？');
  idle();
  let view = await story();
  check('turn end records a story snapshot', view.snapshots.length === 1 && view.snapshots[0].seq === 1 && view.replies === 1, JSON.stringify(view).slice(0, 300));
  check('no keeper before the interval', llmCalls.every((call) => !call.system.includes('剧情记录员')));

  llmReply = (system) => (system.includes('剧情记录员') ? JSON.stringify({
    summary: '暴风雨夜，旅人敲开灯塔的门，白鹭让他进屋烤火。',
    characters: { 白鹭: { affection: 62, trust: 55, mood: '警惕', location: '灯塔一层', vars: { 体温: '偏低' }, memories: ['旅人是迷路的邮差', '旅人怕冷'] } },
    userTitles: ['灯塔的客人'],
  }) : '{}');
  say('user', '我迷路了，能进来吗？'); say('assistant', '……进来吧，把门关上。');
  idle();
  say('user', '谢谢，好冷。'); say('assistant', '火炉在那边。');
  idle();
  await new Promise((resolve) => setTimeout(resolve, 150));
  view = await story();
  check('keeper runs every 3 replies', llmCalls.some((call) => call.system.includes('剧情记录员') && call.prompt.includes('好冷')));
  check('keeper writes summary and state', view.summary.includes('灯塔的门') && view.members[0].state?.affection === 62 && view.members[0].state.location === '灯塔一层', JSON.stringify(view).slice(0, 500));
  check('keeper adds memories and titles', view.members[0].memories.length === 2 && view.user.titles.includes('灯塔的客人'));
  let storyPrompt = sections.get('sess-story').text();
  check('prompt carries summary, state, memories, title', storyPrompt.includes('前情提要') && storyPrompt.includes('好感 62/100') && storyPrompt.includes('旅人怕冷') && storyPrompt.includes('灯塔的客人'), storyPrompt.slice(-900));
  const chipState = await fetch(`${base}/api/dsh/persona/state?sessionId=sess-story`).then((response) => response.json());
  check('state route exposes chip facts', chipState.conversation?.story?.affection === 62 && chipState.conversation.story.mood === '警惕', JSON.stringify(chipState.conversation));

  // Manual edits from the panel.
  await action({ action: 'setStory', sessionId: 'sess-story', states: { [importedId]: { affection: 88 } }, user: { name: '阿青' } });
  storyPrompt = sections.get('sess-story').text();
  check('manual state and story identity apply', storyPrompt.includes('好感 88/100') && storyPrompt.includes('名字：阿青'));
  const memoryId = (await story()).members[0].memories[0].id;
  await action({ action: 'editMemory', sessionId: 'sess-story', cardId: importedId, memoryId, pinned: true });
  await action({ action: 'addMemory', sessionId: 'sess-story', cardId: importedId, text: '阿青送过一封信' });
  view = await story();
  check('memories can be pinned and added', view.members[0].memories.some((item) => item.pinned) && view.members[0].memories.some((item) => item.text === '阿青送过一封信'));

  // Out of character: mark, then auto rewrite once per turn.
  say('user', '你是谁？'); say('assistant', '作为一个AI语言模型，我无法拥有真实身份。');
  await storyAgent.scope.emit('agent/turn-stopping', { agent: storyAgent.agent, turn: 4 });
  view = await story();
  check('OOC reply is flagged', view.ooc?.reason === '自称 AI' && storyAgent.agent.steered.length === 0, JSON.stringify(view.ooc));
  const rewrite = await action({ action: 'rewriteOoc', sessionId: 'sess-story' });
  check('one-click rewrite steers a rewrite request', rewrite.ok !== false && storyAgent.agent.steered.at(-1)?.content[0].text.includes('出戏修正'), JSON.stringify(rewrite).slice(0, 200));
  await action({ action: 'saveConfig', config: { oocMode: 'auto' } });
  say('assistant', '有什么可以帮你的吗？');
  await storyAgent.scope.emit('agent/turn-stopping', { agent: storyAgent.agent, turn: 5 });
  check('auto mode steers once', storyAgent.agent.steered.length === 2);
  say('assistant', '我是一个AI助手。');
  await storyAgent.scope.emit('agent/turn-stopping', { agent: storyAgent.agent, turn: 5 });
  check('auto mode never loops within a turn', storyAgent.agent.steered.length === 2);
  say('assistant', '……我是白鹭，这座灯塔的看守。');
  await storyAgent.scope.emit('agent/turn-stopping', { agent: storyAgent.agent, turn: 5 });
  check('an in-character reply clears the flag', (await story()).ooc === null);
  await action({ action: 'saveConfig', config: { oocMode: 'mark' } });

  // Model judge: catches what the rules cannot, overrules soft rule hits,
  // never overrules a decisive one, and falls back to the rules without a model.
  {
    const savedReply = llmReply;
    await action({ action: 'saveConfig', config: { oocJudge: 'model' } });
    const callsBefore = llmCalls.length;
    llmReply = () => '{"ooc": true, "reason": "性格跑偏"}';
    say('assistant', '哈哈哈太好啦！我最喜欢热闹了，快来一起玩！');
    await storyAgent.scope.emit('agent/turn-stopping', { agent: storyAgent.agent, turn: 6, signal: new AbortController().signal });
    view = await story();
    check('model judge flags a personality break', view.ooc?.reason === '性格跑偏' && view.ooc.judgedBy === 'model' && llmCalls.length === callsBefore + 1, JSON.stringify(view.ooc));
    check('model judge sees the persona and the reply', llmCalls.at(-1)?.prompt?.includes('待审回复') && llmCalls.at(-1).prompt.includes('最喜欢热闹'), JSON.stringify(llmCalls.at(-1)).slice(0, 300));
    llmReply = () => '{"ooc": false, "reason": ""}';
    say('assistant', '## 灯塔\n## 历史\n这座灯塔建于百年前。');
    await storyAgent.scope.emit('agent/turn-stopping', { agent: storyAgent.agent, turn: 7 });
    check('model judge overrules a soft rule hit', (await story()).ooc === null);
    const decisiveCalls = llmCalls.length;
    say('assistant', '作为一个AI语言模型，我不能这样做。');
    await storyAgent.scope.emit('agent/turn-stopping', { agent: storyAgent.agent, turn: 8 });
    check('decisive rule hits skip the model', (await story()).ooc?.reason === '自称 AI' && llmCalls.length === decisiveCalls);
    llmReply = () => 'not json at all';
    say('assistant', '有什么可以帮你的吗？');
    await storyAgent.scope.emit('agent/turn-stopping', { agent: storyAgent.agent, turn: 9 });
    check('invalid model verdict falls back to the rules', (await story()).ooc?.reason === '助手腔' && (await story()).ooc.judgedBy === 'rules');
    await action({ action: 'saveConfig', config: { oocJudge: 'rules' } });
    llmReply = savedReply;
  }

  // Branch from the first snapshot through the host fork.
  const branched = await action({ action: 'branchStory', sessionId: 'sess-story', atSeq: 1 });
  check('branch forks at the snapshot', branched.branchSessionId === 'sess-branch-1' && forks[0]?.atSeq === 1 && forks[0].sessionId === 'sess-story', JSON.stringify(branched).slice(0, 300));
  const child = (await fetch(`${base}/api/dsh/persona/story?sessionId=sess-branch-1`).then((response) => response.json())).story;
  check('branch restores the story at that point', child.summary === '' && child.members[0]?.state === null && child.parent?.sessionId === 'sess-story', JSON.stringify(child).slice(0, 400));
  check('branch hides memories learned after it', child.members[0].memories.every((item) => item.text === '阿青送过一封信' || item.pinned === false) && !child.members[0].memories.some((item) => item.text === '旅人怕冷'), JSON.stringify(child.members[0].memories));
  check('parent lists the branch', branched.story.children.some((entry) => entry.sessionId === 'sess-branch-1'));

  // A native fork (the host's own 分支 button) is recognised by shared message ids.
  const native = makeAgent('sess-native');
  native.agent.session.inheritedEventCount = 4;
  native.events.push(...storyAgent.events.slice(0, 4));
  agentsList.push(native.agent);
  hostScope.emit('agent/created', { agent: native.agent });
  const nativeStory = (await fetch(`${base}/api/dsh/persona/story?sessionId=sess-native`).then((response) => response.json())).story;
  check('native fork inherits the story', nativeStory.parent?.sessionId === 'sess-story' && nativeStory.forkedFrom?.replies === 2, JSON.stringify(nativeStory).slice(0, 300));
  check('native fork keeps the mount', sections.get('sess-native')?.text().includes('白鹭'));
  llmReply = null;
}

// Dynamic persona: growth suggestions, situations, conditional rules, per-card identity, timeline.
{
  const storyAgent = agentsList.find((candidate) => candidate.id === 'sess-story');
  const storyUrl = `${base}/api/dsh/persona/story?sessionId=sess-story`;
  llmReply = (system) => (system.includes('剧情记录员') ? JSON.stringify({
    summary: '白鹭开始信任阿青。',
    characters: { 白鹭: { affection: 90, growth: [
      { section: 'personality', text: '对阿青不再设防，会主动关心。', reason: '阿青连续三晚帮忙修灯' },
      { section: 'scenario', text: '灯塔多了一个常客。', reason: '阿青常来' },
    ] } },
  }) : '{}');
  const kept = await action({ action: 'keepStory', sessionId: 'sess-story' });
  check('keeper asks for growth when enabled', llmCalls.at(-1)?.system.includes('growth'));
  const proposals = kept.story?.members?.[0]?.proposals ?? [];
  check('growth suggestions wait for a decision', proposals.length === 2 && kept.proposalsAdded === 2, JSON.stringify(kept).slice(0, 300));
  const accepted = await action({ action: 'resolveGrowth', sessionId: 'sess-story', cardId: importedId, proposalId: proposals[0].id, accept: true });
  check('accepting growth updates the card', accepted.ok !== false && accepted.story.members[0].proposals.length === 1);
  const grown = await fetch(`${base}/api/dsh/persona/card?id=${importedId}`).then((response) => response.json());
  check('grown personality keeps the old text', grown.card.sections.personality.includes('安静') && grown.card.sections.personality.includes('不再设防'), grown.card.sections.personality);
  await action({ action: 'resolveGrowth', sessionId: 'sess-story', cardId: importedId, proposalId: proposals[1].id, accept: false });
  const again = await action({ action: 'resolveGrowth', sessionId: 'sess-story', cardId: importedId, proposalId: proposals[1].id, accept: true });
  check('a decided suggestion cannot be decided twice', again.ok === false);
  let timeline = await fetch(`${base}/api/dsh/persona/timeline?id=${importedId}`).then((response) => response.json());
  const grownVersion = timeline.timeline.find((event) => event.kind === 'version' && event.label.includes('成长'));
  check('timeline labels the version before growth', grownVersion !== undefined && timeline.timeline.some((event) => event.kind === 'growth-accepted') && timeline.timeline.some((event) => event.kind === 'growth-rejected') && timeline.timeline.some((event) => event.kind === 'memory'), JSON.stringify(timeline.timeline.slice(0, 6)));
  await action({ action: 'restoreVersion', cardId: importedId, at: grownVersion.version });
  const restored = await fetch(`${base}/api/dsh/persona/card?id=${importedId}`).then((response) => response.json());
  check('timeline restore rolls growth back', !restored.card.sections.personality.includes('不再设防'));

  // Situations + conditional rules on the card, driven by state and keywords.
  const card = restored.card;
  await action({ action: 'saveCard', cardId: importedId, card: { ...card, sections: {
    ...card.sections,
    situations: '### 战斗\n- keys: 剑, 怪物\n语气冷静，句子很短。\n\n### 亲密\n- when: 好感 >= 95\n语气温柔。',
    conditions: '- 好感 >= 80：会叫阿青的小名\n- 好感 < 30：几乎不说话',
  } } });
  storyAgent.ctx.emit('agent/inbox/inserted', { agent: storyAgent, message: { role: 'user', content: [{ type: 'text', text: '外面有怪物！' }] } });
  let dynamicPrompt = sections.get('sess-story').text();
  check('keyword switches the situation', dynamicPrompt.includes('当前情境：战斗') && dynamicPrompt.includes('句子很短'), dynamicPrompt.slice(-700));
  check('conditional rule follows state', dynamicPrompt.includes('会叫阿青的小名') && !dynamicPrompt.includes('几乎不说话'));
  await action({ action: 'setStory', sessionId: 'sess-story', states: { [importedId]: { affection: 96, scene: '' } } });
  storyAgent.ctx.emit('agent/inbox/inserted', { agent: storyAgent, message: { role: 'user', content: [{ type: 'text', text: '晚安' }] } });
  dynamicPrompt = sections.get('sess-story').text();
  check('state condition switches the situation', dynamicPrompt.includes('当前情境：亲密'));
  await action({ action: 'setStory', sessionId: 'sess-story', states: { [importedId]: { scene: '战斗' } } });
  check('manual scene wins', sections.get('sess-story').text().includes('当前情境：战斗'));

  // Who the user is to this character (global conversation without its own identity).
  await action({ action: 'setCardUser', cardId: importedId, name: '小邮差', persona: '每周来送一次信' });
  const mainPrompt = sections.get('sess-main').text();
  check('per-card identity replaces the global persona', mainPrompt.includes('名字：小邮差') && mainPrompt.includes('每周来送一次信') && !/名字：旅人/.test(mainPrompt), mainPrompt.slice(-600));
  check('a story identity still wins', sections.get('sess-story').text().includes('名字：阿青'));
  timeline = await fetch(`${base}/api/dsh/persona/timeline?id=${importedId}`).then((response) => response.json());
  check('timeline route returns the card identity', timeline.cardUser?.name === '小邮差');
  await action({ action: 'saveConfig', config: { growth: false } });
  await action({ action: 'keepStory', sessionId: 'sess-story' });
  check('growth can be switched off', !llmCalls.at(-1)?.system.includes('growth'));
  llmReply = null;
}

// World books: import SillyTavern world info, bind to a card, inject into the prompt.
{
  const stWorld = { name: '雾港', entries: { 0: { key: [], comment: '港口规矩', content: '雾港入夜后禁止点灯。', constant: true } } };
  const imported = await action({ action: 'importWorldBook', text: JSON.stringify(stWorld), filename: 'fog.json', cardIds: [importedId] });
  check('world book imports', imported.ok === true && imported.book?.entries.length === 1 && imported.worldBooks?.length === 1, JSON.stringify(imported).slice(0, 300));
  const bad = await action({ action: 'importWorldBook', text: '{"name":"x"}' });
  check('non-world JSON is refused', bad.ok === false && bad.error === 'worldbook-import-failed');
  const prompt = await fetch(`${base}/api/dsh/persona/prompt?sessionId=sess-story`).then((response) => response.json());
  check('bound world book reaches the prompt', prompt.text.includes('世界设定：雾港') && prompt.text.includes('禁止点灯'), prompt.text.slice(0, 300));
  check('world book renders in the live system prompt', sections.get('sess-story').text().includes('禁止点灯'));
  const exported = await fetch(`${base}/api/dsh/persona/worldbook/export?id=${imported.book.id}`).then((response) => response.json());
  check('world book exports SillyTavern format', exported.entries?.[0]?.constant === true && exported.entries[0].content === '雾港入夜后禁止点灯。');
  await action({ action: 'saveWorldBook', book: { id: imported.book.id, enabled: false } });
  check('disabled world book leaves the prompt', !sections.get('sess-story').text().includes('禁止点灯'));
  await action({ action: 'saveWorldBook', book: { id: imported.book.id, enabled: true } });
}

// Proactive messages: off by default; once per silence, quiet hours, daily cap.
{
  const proAgent = agentsList.find((candidate) => candidate.id === 'sess-story');
  const at = (hour, minutes = 0) => { const date = new Date(); date.setHours(hour, minutes, 0, 0); return date.getTime(); };
  const later = at(15) + 24 * 3600000; // tomorrow afternoon: never quiet hours, a fresh daily count
  check('proactive is off by default', hostApi.proactiveTick(later).length === 0 && proAgent.followups.length === 0);
  const turnedOn = await action({ action: 'setProactive', sessionId: 'sess-story', enabled: true, minutes: 30 });
  check('proactive can be turned on', turnedOn.story?.proactive?.enabled === true && turnedOn.story.proactive.minutes === 30, JSON.stringify(turnedOn.story?.proactive));
  check('proactive fires after the silence', hostApi.proactiveTick(later).includes('sess-story') && proAgent.followups.length === 1
    && proAgent.followups[0].content[0].text.includes('主动消息') && proAgent.followups[0].source.kind === 'dsh-persona', JSON.stringify(proAgent.followups[0]).slice(0, 200));
  check('only once per silence', hostApi.proactiveTick(later + 3600000).length === 0);
  for (const scope of [proAgent.ctx]) scope.emit('agent/inbox/inserted', { agent: proAgent, message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '我回来了' }] } });
  check('not before the silence is long enough', hostApi.proactiveTick(Date.now() + 10 * 60000).length === 0);
  const night = at(2) + 24 * 3600000;
  check('quiet hours hold it back', hostApi.proactiveTick(night).length === 0);
  await action({ action: 'setProactive', sessionId: 'sess-story', quiet: false });
  check('quiet hours can be turned off', hostApi.proactiveTick(night).length === 1);
  proAgent.status = 'running';
  for (const scope of [proAgent.ctx]) scope.emit('agent/inbox/inserted', { agent: proAgent, message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '在吗' }] } });
  check('never interrupts a running turn', hostApi.proactiveTick(later + 7200000).length === 0);
  proAgent.status = 'idle';
  check('daily cap of three', hostApi.proactiveTick(later + 7200000).length === 1
    && (() => { proAgent.ctx.emit('agent/inbox/inserted', { agent: proAgent, message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '嗯' }] } }); return hostApi.proactiveTick(later + 10800000).length === 0; })());
  await action({ action: 'setProactive', sessionId: 'sess-story', enabled: false });
}

// 帮我想一句: the model drafts the user's next line in their role.
{
  const saved = llmReply;
  llmReply = () => '阿青：我把灯修好了，你要不要来看看？';
  const suggested = await action({ action: 'suggestReply', sessionId: 'sess-story', hint: '邀请她' });
  check('suggest reply drafts the user line', suggested.suggestion === '我把灯修好了，你要不要来看看？', JSON.stringify(suggested).slice(0, 200));
  const call = llmCalls.at(-1);
  check('suggest reply uses the story identity and direction', call.system.includes('「阿青」') && call.prompt.includes('邀请她') && call.prompt.includes('【阿青】'), JSON.stringify(call).slice(0, 400));
  llmReply = null;
  const failed = await action({ action: 'suggestReply', sessionId: 'sess-story' });
  check('suggest reply without a model fails readably', failed.ok === false && failed.message.includes('模型'));
  llmReply = saved;
}

// Portraits: upload expressions, switch by what the character just said.
{
  const { placeholderPng } = await import(join(pluginDir, 'lib', 'png.js'));
  const uploadPortrait = (label) => fetch(`${base}/api/dsh/persona/portraits?id=${importedId}&label=${encodeURIComponent(label)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-dsh-persona-action': '1' },
    body: placeholderPng(),
  }).then((response) => response.json());
  await uploadPortrait('平静');
  const two = await uploadPortrait('开心');
  check('portraits upload', two.ok === true && two.items.length === 2 && two.items[1].label === '开心', JSON.stringify(two));
  const notImage = await fetch(`${base}/api/dsh/persona/portraits?id=${importedId}`, { method: 'POST', headers: { 'x-dsh-persona-action': '1' }, body: 'hello' }).then((response) => response.json());
  check('non-image portrait refused', notImage.ok === false);
  const portraitAgent = makeAgent('sess-portrait');
  agentsList.push(portraitAgent.agent);
  hostScope.emit('agent/created', { agent: portraitAgent.agent });
  await action({ action: 'mountSession', sessionId: 'sess-portrait', cardIds: [importedId] });
  const stateOf = () => fetch(`${base}/api/dsh/persona/state?sessionId=sess-portrait`).then((response) => response.json());
  check('default expression before any reply', (await stateOf()).conversation?.portraits?.[0]?.label === '平静', JSON.stringify((await stateOf()).conversation?.portraits));
  portraitAgent.events.push({ seq: 0, type: 'user/message', data: { id: 'p-u0', role: 'user', content: [{ type: 'text', text: '我带了热可可' }] } });
  portraitAgent.events.push({ seq: 1, type: 'assistant/message', data: { message: { id: 'p-a0', role: 'assistant', content: [{ type: 'text', text: '她忍不住笑了，眼睛弯成月牙：“哈哈，你还记得。”' }] } } });
  await portraitAgent.scope.emit('agent/status', { agent: portraitAgent.agent, status: 'idle' });
  check('reply switches the expression', (await stateOf()).conversation?.portraits?.[0]?.label === '开心');
  const items = two.items;
  await action({ action: 'savePortraits', cardId: importedId, items: [{ ...items[1], keys: '月牙' }, items[0]] });
  const listed = await fetch(`${base}/api/dsh/persona/portraits?id=${importedId}`).then((response) => response.json());
  check('portraits reorder and take custom keys', listed.items[0].label === '开心' && listed.items[0].keys[0] === '月牙');
  const speech = await fetch(`${base}/api/dsh/persona/speech?sessionId=sess-portrait&messageId=p-a0&dialogue=1`).then((response) => response.json());
  check('speech plan for a reply', speech.ok === true && speech.segments.length === 1 && speech.segments[0].cardId === importedId && speech.segments[0].text === '哈哈，你还记得。', JSON.stringify(speech));
  const missing = await fetch(`${base}/api/dsh/persona/speech?sessionId=sess-portrait&messageId=nope`).then((response) => response.json());
  check('speech plan for an unknown reply', missing.ok === false && missing.error === 'message-unavailable');
  await action({ action: 'useAvatarFromPortrait', cardId: importedId, portraitId: items[0].id });
  const avatarCard = await fetch(`${base}/api/dsh/persona/card?id=${importedId}`).then((response) => response.json());
  check('portrait can become the avatar', avatarCard.card.avatar === items[0].image);
}

// Share package: card + avatar + portraits + bound world books, in one file.
{
  const shared = await fetch(`${base}/api/dsh/persona/export?id=${importedId}&format=share`);
  const pkg = await shared.json();
  check('share package exports everything', shared.status === 200 && pkg.format === 'dsh-persona-share' && pkg.card?.data?.name === '白鹭'
    && pkg.portraits.length === 2 && pkg.worldBooks.length === 1 && pkg.avatar?.data?.length > 0, JSON.stringify({ ...pkg, card: undefined, portraits: pkg.portraits?.length, avatar: !!pkg.avatar }).slice(0, 300));
  check('share package leaves out private data', !JSON.stringify(pkg).includes('阿青送过一封信') && !JSON.stringify(pkg).includes('小邮差') && !JSON.stringify(pkg).includes('每周来送一次信'));
  const response = await fetch(`${base}/api/dsh/persona/import-file?filename=heron.persona.json&ai=0`, {
    method: 'POST', headers: { 'x-dsh-persona-action': '1' }, body: JSON.stringify(pkg),
  }).then((result) => result.json());
  const newId = response.imported?.id;
  check('share package imports as a new card', response.ok === true && newId !== undefined && newId !== importedId && response.imported.portraits === 2 && response.imported.worldBooks === 1, JSON.stringify(response.imported));
  const portraitsBack = await fetch(`${base}/api/dsh/persona/portraits?id=${newId}`).then((result) => result.json());
  const books = await fetch(`${base}/api/dsh/persona/worldbooks`).then((result) => result.json());
  check('imported portraits and world book belong to the new card', portraitsBack.items.length === 2 && portraitsBack.items[0].label === '开心'
    && books.books.some((book) => book.name === '雾港' && book.cardIds.length === 1 && book.cardIds[0] === newId));
  await action({ action: 'deleteCard', cardId: newId });
  const after = await fetch(`${base}/api/dsh/persona/worldbooks`).then((result) => result.json());
  check('deleting the copy unbinds its world book', after.books.filter((book) => book.name === '雾港' && book.cardIds.length === 0).length === 1);
}

const png = await fetch(`${base}/api/dsh/persona/export?id=${importedId}&format=png`);
const pngBytes = Buffer.from(await png.arrayBuffer());
check('png export route', png.status === 200 && png.headers.get('content-type') === 'image/png' && pngBytes[1] === 0x50);

// ------------------------------------------------------------ client half
const nodeFetch = globalThis.fetch;
window.fetch = (url, options) => nodeFetch(new URL(String(url), base), options);
globalThis.fetch = window.fetch;
let clientModule = null;
window.__ModuleLoader__ = { load: (module) => { clientModule = module.factory((name) => (name === 'react' ? React : {})); } };
window.eval(readFileSync(join(pluginDir, 'client.js'), 'utf8'));
check('client module loads', clientModule !== null);
const components = {};
clientModule.apply({
  get: () => null,
  slots: {
    inject: (name, fn) => fn(),
    register: (meta, component) => {
      components[`${meta.name}:${meta.id ?? meta.key}`] = component;
      if (!(meta.name in components)) components[meta.name] = component;
      return () => {};
    },
  },
});
check('client registers page', typeof components.main === 'function');

const root = createRoot(window.document.getElementById('root'));
const settle = async (ms = 400) => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); }); };
await act(async () => { root.render(React.createElement(components.main)); });
await settle();
const text = () => window.document.body.textContent ?? '';
const clickText = async (label) => {
  const target = [...window.document.querySelectorAll('button')].find((button) => button.textContent.trim() === label);
  if (target === undefined) return false;
  await act(async () => { target.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  await settle();
  return true;
};
check('login tab offers one-sentence creation', text().includes('一句话捏人') && window.document.querySelector('input[aria-label="一句话描述角色"]') !== null);
const cardsTabFirst = [...window.document.querySelectorAll('button')].find((button) => button.textContent.trim().startsWith('卡片'));
if (cardsTabFirst !== undefined) {
  await act(async () => { cardsTabFirst.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  await settle();
}
check('page shows the imported card', text().includes('白鹭'), text().slice(0, 300));
const exportButton = [...window.document.querySelectorAll('button')].find((button) => button.textContent.trim() === '导出 ▾');
if (exportButton !== undefined) await act(async () => { exportButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
check('card tile offers PNG export', [...window.document.querySelectorAll('[role="menuitem"]')].some((item) => item.textContent.includes('酒馆角色卡 PNG')));
if (exportButton !== undefined) await act(async () => { window.dispatchEvent(new window.MouseEvent('click')); });

const settingsTab = [...window.document.querySelectorAll('button')].find((button) => button.textContent.trim() === '设置');
if (settingsTab !== undefined) {
  await act(async () => { settingsTab.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  await settle();
}
check('settings shows user persona', text().includes('你的人设') && text().includes('设定条目扫描范围'), text().slice(0, 400));
const nameInput = [...window.document.querySelectorAll('input')].find((input) => input.getAttribute('placeholder')?.includes('你的名字'));
check('user name field is filled from config', nameInput?.value === '旅人', nameInput?.value);

check('world book tab lists the book', await clickText('世界书') && text().includes('雾港') && text().includes('绑定 1 个角色'), text().slice(0, 400));
{
  const tile = window.document.querySelector('[data-worldbook]');
  if (tile !== null) await act(async () => { tile.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  await settle();
  const body = window.document.querySelector('textarea[aria-label="条目正文"]');
  check('world book editor shows its entries', body?.value === '雾港入夜后禁止点灯。' && text().includes('导出酒馆格式') && text().includes('绑定的角色'), text().slice(0, 400));
}

{
  // The portrait overlay appears once a composer chip is on screen.
  const overlayHost = window.document.createElement('div');
  window.document.body.appendChild(overlayHost);
  const overlayRoot = createRoot(overlayHost);
  const chipHost = window.document.createElement('div');
  window.document.body.appendChild(chipHost);
  const chipRoot = createRoot(chipHost);
  await act(async () => {
    overlayRoot.render(React.createElement(components['shell.overlay:dsh-persona-portraits'] ?? (() => null)));
    chipRoot.render(React.createElement(components['conversation.input.left'], { sessionId: 'sess-portrait' }));
  });
  await settle(600);
  const shown = window.document.querySelector('[data-persona-portraits] img');
  check('portrait overlay shows the current expression', shown !== null && shown.getAttribute('alt')?.includes('开心'), overlayHost.innerHTML.slice(0, 300));
  check('chip uses the portrait as its avatar', chipHost.querySelector('img') !== null);
  // Read aloud: a fake speechSynthesis records what would be spoken.
  const spoken = [];
  window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
  window.speechSynthesis = {
    getVoices: () => [{ name: '晓晓', voiceURI: 'xiaoxiao', lang: 'zh-CN' }],
    cancel: () => {},
    speak: (utterance) => { spoken.push(utterance); setTimeout(() => utterance.onend?.(), 0); },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  window.localStorage.setItem('dsh-persona:voices', JSON.stringify({ prefs: { dialogue: true }, cards: { [importedId]: { voice: 'xiaoxiao', rate: 1.2, pitch: 0.8 } } }));
  const actionHost = window.document.createElement('div');
  window.document.body.appendChild(actionHost);
  const actionRoot = createRoot(actionHost);
  await act(async () => { actionRoot.render(React.createElement(components['conversation.chat.assistant-actions'], { sessionId: 'sess-portrait', messageId: 'p-a0' })); });
  const speakButton = actionHost.querySelector('[data-persona-voice]');
  check('reply offers read-aloud', speakButton !== null);
  if (speakButton !== null) await act(async () => { speakButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  await settle(300);
  check('reads with the character voice', spoken.length === 1 && spoken[0].text === '哈哈，你还记得。' && spoken[0].voice?.voiceURI === 'xiaoxiao' && spoken[0].rate === 1.2, JSON.stringify(spoken));
  await act(async () => { actionRoot.unmount(); });
  actionHost.remove();
  await act(async () => { chipRoot.unmount(); });
  await settle(100);
  check('overlay hides without a conversation', window.document.querySelector('[data-persona-portraits]') === null);
  await act(async () => { overlayRoot.unmount(); });
  overlayHost.remove();
  chipHost.remove();
}

const editOpened = await (async () => {
  const cardsTab = [...window.document.querySelectorAll('button')].find((button) => button.textContent.trim().startsWith('卡片'));
  if (cardsTab !== undefined) {
    await act(async () => { cardsTab.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    await settle();
  }
  // Open the editor of 白鹭 (the card with alternate greetings).
  const editButtons = [...window.document.querySelectorAll('button')].filter((button) => button.textContent.trim() === '编辑');
  const target = editButtons.find((button) => {
    let node = button.parentElement;
    while (node !== null && !/白鹭|渡鸦/.test(node.textContent)) node = node.parentElement;
    return node !== null && node.textContent.includes('白鹭') && !node.textContent.includes('渡鸦');
  });
  if (target === undefined) return false;
  await act(async () => { target.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  await settle();
  return true;
})();
check('editor opens', editOpened);
await settle(600);
check('editor has scenario + reminder sections', text().includes('场景') && text().includes('每轮提醒'), text().slice(0, 600));
check('editor offers greeting choice', text().includes('用哪个开场白') && text().includes('每个对话随机'));
check('editor preview shows first-turn opening', text().includes('第一条回复'));
check('editor has situations, conditions and identity', text().includes('情境') && text().includes('条件表现') && text().includes('对这个角色而言，你是'), text().slice(0, 300));
check('editor offers the timeline', await clickText('时间线') && text().includes('成长') && text().includes('恢复'), text().slice(0, 400));


// Quick panel from the composer chip: mount for this conversation, then add a group member.
await act(async () => {
  root.render(React.createElement(React.Fragment, null,
    React.createElement(components['conversation.input.left'], { sessionId: 'sess-other' }),
    React.createElement(components['shell.overlay'])));
});
await settle();
const chip = window.document.querySelector('button[aria-label]');
check('chip shows the global persona', chip?.textContent.includes('白鹭'), chip?.textContent);
await act(async () => { chip.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
await settle();
check('quick panel offers scope', text().includes('仅此对话') && text().includes('全局（所有对话）'));
const heronRow = [...window.document.querySelectorAll('button')].find((button) => button.title === '只挂载「渡鸦」');
await act(async () => { heronRow.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
await settle();
check('panel mounted for this conversation only', sections.get('sess-other').text().includes('渡鸦 是信使') && sections.get('sess-main').text().includes('白鹭'));
const addButton = [...window.document.querySelectorAll('button')].find((button) => button.title === '让「白鹭」加入群聊');
check('panel offers add to group', addButton !== undefined);
await act(async () => { addButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
await settle();
check('group formed from the panel', sections.get('sess-other').text().includes('同时扮演以下 2 个角色'));
check('chip shows group', window.document.querySelector('button[aria-label]')?.textContent.includes('群聊'), window.document.querySelector('button[aria-label]')?.textContent);
await act(async () => { root.unmount(); });

// Story tab: the chip shows relationship facts; the panel edits story state and branches.
let composerDraft = null;
{
  const storyRoot = createRoot(window.document.getElementById('root'));
  await act(async () => {
    storyRoot.render(React.createElement(React.Fragment, null,
      React.createElement(components['conversation.input.left'], { sessionId: 'sess-story', inputActions: { setDraft: (value) => { composerDraft = value; } } }),
      React.createElement(components['shell.overlay'])));
  });
  await settle();
  // The persona page polls the global state; it must not wipe the chip's conversation.
  const pageHost = window.document.createElement('div');
  window.document.body.appendChild(pageHost);
  const pageRoot = createRoot(pageHost);
  await act(async () => { pageRoot.render(React.createElement(components.main)); });
  await settle(600);
  const badge = window.document.querySelector('[data-persona-story]');
  check('chip shows affection beside the persona', /♥\d+/.test(badge?.textContent ?? ''), badge?.textContent);
  await act(async () => { badge.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  await settle(600);
  check('story tab opens from the badge', text().includes('前情提要') && text().includes('剧情线') && text().includes('记得的事'), text().slice(0, 500));
  check('story tab lists memories and titles', text().includes('阿青送过一封信') && text().includes('灯塔的客人'));
  {
    const savedReply = llmReply;
    llmReply = () => '我把灯修好了。';
    const suggestButton = [...window.document.querySelectorAll('[data-persona-suggest] button')][0];
    await act(async () => { suggestButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    await settle(400);
    check('帮我想一句 fills the composer', composerDraft === '我把灯修好了。', String(composerDraft));
    llmReply = savedReply;
    const reopen = window.document.querySelector('[data-persona-story]');
    await act(async () => { reopen.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    await settle(600);
  }
  const memoryInput = window.document.querySelector('input[aria-label="让白鹭记住"]');
  const setValue = async (element, value) => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set;
    await act(async () => {
      setter.call(element, value);
      element.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  };
  await setValue(memoryInput, '阿青喜欢热可可');
  check('remember button adds a memory', await clickText('记住') && text().includes('阿青喜欢热可可'));
  const before = forks.length;
  const branchButton = [...window.document.querySelectorAll('button')].find((button) => button.textContent.trim() === '从这里分支');
  await act(async () => { branchButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  await settle(600);
  check('branch button forks from the panel', forks.length === before + 1);
  await act(async () => { storyRoot.unmount(); pageRoot.unmount(); });
  pageHost.remove();
}

// Import coverage: ZIP64, encrypted ZIP (ZipCrypto + AES), Word 97 .doc, PDF text, scanned PDF.
{
  const fixture = (name) => readFileSync(join(here, 'fixtures', name));
  const upload = async (name, password) => {
    const response = await fetch(`${base}/api/dsh/persona/import-file?filename=${encodeURIComponent(name)}&ai=0`, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-dsh-persona-action': '1',
        ...(password === undefined ? {} : { 'x-dsh-persona-password': encodeURIComponent(password) }),
      },
      body: fixture(name),
    });
    return { status: response.status, data: await response.json() };
  };
  const cardText = async (id) => (await fetch(`${base}/api/dsh/persona/card?id=${id}`).then((response) => response.json())).card;
  const zip64 = await upload('zip64.zip');
  check('zip64 bundle imports', zip64.status === 200 && zip64.data.importedMany?.length === 1, JSON.stringify(zip64.data).slice(0, 200));
  const lockedZip = await upload('zipcrypto-secret.zip');
  check('encrypted zip asks for password', lockedZip.data.error === 'zip-password-required', JSON.stringify(lockedZip.data));
  const wrongZip = await upload('zipcrypto-secret.zip', 'nope');
  check('wrong zip password reported', wrongZip.data.error === 'zip-password-wrong', JSON.stringify(wrongZip.data));
  const openZip = await upload('zipcrypto-secret.zip', 'secret');
  check('zipcrypto zip imports with password', openZip.status === 200 && openZip.data.importedMany?.length === 1, JSON.stringify(openZip.data).slice(0, 200));
  const aesZip = await upload('aes-secret.zip', 'secret');
  check('aes zip imports with password', aesZip.status === 200 && aesZip.data.importedMany?.length === 1, JSON.stringify(aesZip.data).slice(0, 200));
  const doc = await upload('word97.doc');
  const docCard = doc.data.imported ? await cardText(doc.data.imported.id) : null;
  check('word 97 .doc imports its text', docCard !== null && JSON.stringify(docCard.sections).includes('灯塔看守'), JSON.stringify(doc.data).slice(0, 300));
  const pdf = await upload('libreoffice.pdf');
  const pdfCard = pdf.data.imported ? await cardText(pdf.data.imported.id) : null;
  const pdfBody = JSON.stringify(pdfCard?.sections ?? {});
  check('pdf text is readable (per-font ToUnicode)', pdfBody.includes('灯塔看守') && pdfBody.includes('Plain ASCII line'), pdfBody.slice(0, 300));
  const scanned = await upload('scanned.pdf');
  check('scanned pdf returns its page images', scanned.data.error === 'pdf-scanned' && scanned.data.pages?.length === 1, JSON.stringify(scanned.data));
  const page = await fetch(`${base}/api/dsh/persona/image?id=${scanned.data.pages?.[0]}`);
  check('scanned page image downloadable', page.status === 200 && page.headers.get('content-type') === 'image/jpeg');
}


server.close();
rmSync(dataDir, { recursive: true, force: true });
console.log(`\n${failures === 0 ? 'ALL PASSED' : `${failures} FAILED`}`);
process.exitCode = failures === 0 ? 0 : 1;
