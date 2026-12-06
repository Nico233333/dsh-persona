# 架构说明

这份文档说明 dsh-persona 在 DeepSeek Harness 里的落点：它由哪两半组成、状态存在哪里、
提示词如何被注入、以及为什么模型改不了人格。

## 两半

```
plugins/dsh-persona/
├── index.js      Host 半（Node，随 profile 启动）
└── client.js     Client 半（浏览器模块，由 Web UI 的模块加载器加载）
```

### Host 半

职责：

| 模块 | 作用 |
|---|---|
| `lib/store.js` | 用户级存储：状态、配置、卡片、草稿、历史、导入导出、审计 |
| `lib/cards.js` | 卡片解析 / 序列化 / `<persona>` 渲染 |
| `lib/ingest.js` | 文件嗅探与格式解析（docx / pdf / epub / odt / html / rtf / zip / png） |
| `index.js` | 提示词段、HTTP 路由、agent 工具、模型调用（整理 / 拆分 / 组合 / 补全） |

启动时：

1. 打开 `~/.dsh-persona/`，读入配置与当前挂载；
2. 对每个**主会话** agent 注册 `persona` 系统提示词段（`agent/created` + 启动时补挂）；
3. 注册同源 HTTP 路由（供 Client 半调用）；
4. 注册四个 agent 工具（只读 + 起草）。

### Client 半

通过 `window.__ModuleLoader__` 注册到 Web UI 的四个槽位：

| 槽位 | 内容 |
|---|---|
| `conversation.input.left` | 输入框左侧的只读状态片（当前挂载 / 未挂载） |
| `shell.overlay` | 快速挂载面板（点状态片打开） |
| `main` | 「人格」整页（登录 / 卡片 / 草稿 / 设置） |
| `sidebar.panellist` | 左侧栏的「人格」图标 |

页面与面板共享同一个模块级 store（`useSyncExternalStore`），页面可见时每 5 秒、
状态片每 15 秒重新拉取一次全局状态，因此多窗口/多标签能在一个轮询周期内保持一致。

## 提示词注入

```
UI 挂载/登录 ──> state.json ──> section.text() ──> <persona> 段 ──> 下一次请求
```

- 段名固定为 `persona`，`order` 位于部署级人格前缀之后、策略段之前，`interpolate: false`；
- `text` 是函数，每次装配都重新求值，所以挂载/编辑**不需要重启会话**；
- 渲染顺序固定：身份 → 性格 → 风格 → 场景 → 禁忌 → 对话对象（你的人设）→ lore（常驻在前）
  → 示例对话 → 开场白 → 每轮提醒（最后，离对话最近）；
- `{{user}}` / `<USER>` 换成 `config.userName`（空则「用户」），`{{char}}` / `<BOT>` 换成卡名，
  其它 `{{…}}` 变成 `〔…〕`；卡片文本不能闭合 `<persona>` 段；
- 超过 `maxRenderedChars` 时依次整段省略示例对话 → 关键词 lore → 开场白，仍超出才截断。

### 每轮上下文

DSH 在一步开始时**先装配系统提示，再**跑 `agent/pre-step`，新用户消息此时还没写进会话。
所以 `renderForAgent()` 用 `conversationContext()` 拼出这一轮的上下文：

- **待处理消息**：`agent/inbox/inserted` 记下刚进收件箱的用户消息（`pre-step` 之后清掉，
  因为那时它已在会话里）；
- **历史**：从 `agent.session.ownEvents()` 倒读最近 `loreScanDepth` 轮的 `user/message` 与
  `assistant/message` 文本；
- **是否第一轮**：会话里还没有任何有内容的 `assistant/message`（且不是 fork 来的会话）。
  读不到会话时按「不是第一轮」处理，避免重复开场。

lore 用「历史 + 待处理消息」做关键词匹配；开场白只在第一轮、且卡片的开场白用法为 `first`
时注入。`examples: once` 仍按「每个会话第一次装配」处理。

只有主会话注册该段。`inheritToSubagents` 打开时，subagent / teammate / workflow
子会话也会挂载；关闭时 `syncAgents()` 会把已经挂上的段摘掉。

### 剧情状态（2.2）

`lib/story.js` 的 `StoryStore` 管理随剧情变化的部分，和静态的卡片分开放：

- **每轮结束**（`agent/status` 变成 `idle`）：`turnFacts()` 读出最后一个事件的 seq、角色回复数、
  用户消息 id，`recordTurn()` 存一个回溯点（摘要 + 各角色状态 + 你的身份，最多 40 个）。
  距上次整理满 `storyEvery` 轮时，后台跑 `keepStory()`：一次 JSON 模型调用，更新前情提要、
  状态（好感/信任 0–100，心情，地点，情境，自定义变量）、新记忆、你获得的头衔；
- **渲染**：`storyOptions()` 把这些交给 `renderPersona` / `renderGroup`，在身份与性格之后输出
  「对话对象」「前情提要」「当前状态」「记得的事」「当前情境」「此刻生效的表现」；
- **出戏**：`agent/turn-stopping`（serial，回合关闭前，dsh 会 await）对最后一条回复跑本地规则 `detectOoc()`。
  `oocJudge: model` 时再调 `aiJudgeOoc()`（人设摘要 + 回复 + 规则初判，120 token、25 秒超时、跟随回合的 abort signal），
  模型的结论为准；「自称 AI」「拒绝扮演」这类确定的规则命中不再问模型；模型不可用或回复不是 JSON 时退回规则结果。
  标记模式只写 `story.ooc`；自动模式用 `agent.steer()` 追加一条重写请求，每回合最多一次。
  dsh 没有给插件删除或替换消息的接口，所以出戏的那条回复会留在记录里，重写是新的一条；
- **分支**：插件用 Host 的 `sessionController.fork({ sessionId, atSeq })` 在回溯点分支，
  `branch()` 把那个回溯点的剧情拷给新对话，并记下 `memoryCutoff`，父对话之后学到的记忆不显示。
  原生「分支」按钮分出的对话没有 `parentSession`，插件在 `agent/created` 里按用户消息 id
  （fork 会保留原消息 id）找到父对话再接上。

### 动态人设（2.2）

- **成长**：`growth` 打开时，剧情记录员的 JSON 可以带 `growth: [{ section, text, reason }]`，存进
  `proposals/<cardId>.json` 等用户决定。采纳走 `store.updateCard(..., { label })`：先归档旧版本并在
  `history/<id>/labels.json` 记下原因，再把这句话追加到对应分节；
- **情境 / 条件表现**是两个普通分节（`## 情境`、`## 条件表现`），不原样注入：`storyOptions()` 用
  `parseSituations()` / `parseConditions()` 解析，按「剧情里指定的情境 > 条件成立 > 关键词命中」选一套情境，
  条件表现只注入成立的那几行。条件语法见 `evalCondition()`；
- **你的身份**：此对话 `story.user` > `card-users.json` 里这个角色的设置 > `config.userName/userPersona`，
  再加上剧情记录员记下的头衔；
- **时间线**：`cardTimeline()` 合并版本（可恢复）、成长建议、记忆，按时间倒序。

### 主动消息

`story.proactive = {enabled, minutes, quiet, sentToday, day}`（默认关）。Host 每 60 秒 `proactive.tick()`：对已挂载、空闲（`agent.status === 'idle'`）
且沉默超过设定分钟数的对话，用 `agent.followup(pluginMessage(...))` 唤起一轮，让角色先开口。`agent/status` idle 记沉默起点，
用户消息（`agent/inbox/inserted`，source 不是本插件）解除「已发、等回话」；夜间按 Host 本地时间判断，每天计数按本地日期。
插件来源的消息在 dsh 里显示成上下文提示，不是用户气泡。

### 朗读

客户端在 `conversation.chat.assistant-actions` 注册喇叭按钮（拿到 `messageId`），向 `/speech` 要朗读计划：
Host 在活跃 agent 的事件里按 id 找到回复，`speechPlan()`（lib/speech.js）按「角色名：」拆段、可只留引号里的台词、去掉动作描写和 Markdown。
合成在浏览器里做（`speechSynthesis`），每个角色的声音/语速/音调存 `localStorage['dsh-persona:voices']`，因为可用声音随设备而变。

### 立绘

`PortraitStore`（lib/portraits.js）存 `portraits/<cardId>.json`：`[{id, label, keys, image: 'img:…'}]`，第一张为默认。
`agent/status` idle 时 `updateExpressions()` 用 `pickExpression()` 选表情（触发词在回复里出现次数最多的 > 心情匹配 > 默认；
群聊用 `speakerText()` 只取该角色的台词），写进 `story.expressions`；`buildState` 的 `conversation.portraits` 给客户端。
客户端 `PortraitOverlay`（shell.overlay）只在有输入框状态片挂着时显示，显示期间每 8 秒刷新一次。

### 世界书

`WorldBookStore.booksFor(cardIds)` 给出对挂载角色生效的书（启用、有条目，且 `scope: global` 或绑定了其中一张卡）。
渲染时作为 `options.worldBooks` 传给 `renderPersona` / `renderGroup`：每本书按 `selectLore` 同样规则选条目，
常驻条目进「世界设定：书名（所有角色共享的背景）」，关键词命中的进「（与当前话题相关）」；群聊里放在共享部分只注入一次；
预算紧张时关键词部分和卡片关键词条目一起先丢。导入 `fromSillyTavernWorld()`（`entries` 对象或数组），导出 `toSillyTavernWorld()`。

## 状态与文件

```
~/.dsh-persona/
├── state.json        { activePersonaId, updatedAt }        ← 唯一“已挂载”
├── config.json       { userName, userPersona, loreScanDepth, maxRenderedChars, inheritToSubagents, enrichFromWeb, audit }
├── stats.json        使用次数
├── audit.jsonl       审计日志（JSON Lines，best-effort）
├── personas/         正式卡 <id>.md
├── drafts/           草稿 <id>.md（draft: true）
├── history/<id>/     保存前快照 <epoch>-<rand>.md（每卡最近 30 版）+ labels.json（版本被替换的原因）
├── sources/          导入原文 <id>.raw（不参与注入）
├── images/           拆图/头像原图
├── avatars/          头像文件
├── splits/           插画拆分计划 <id>.json
├── stories/          每个对话的剧情 <sessionId>.json（最多 500 个，旧的先删）
├── memories/         每个角色的记忆 <cardId>.json（最多 80 条，置顶的不淘汰）
├── proposals/        每个角色的成长建议 <cardId>.json
├── card-users.json   你在每个角色面前的身份
└── worldbooks/       世界书 <wb-id>.json（lib/worldbook.js）：{name, enabled, scope: global|cards, cardIds, entries}
```

卡片是单个 Markdown 文件，YAML frontmatter 存元数据（`version: 2`，`options.examples` /
`options.opening` / `options.greeting`），正文按 `## 分节` 组织，`## 设定条目` 下用
`### 标题` + `- keys` / `- mode` 定义 lore。`## 开场白` 里用 `### 开场 N` 分隔多个开场白。
`version` 低于 2 的旧卡读入时把旧默认值（`once` / `context`）当作新默认值（`always` / `first`）。

## 安全模型

- **挂载权在用户**：HTTP `/action` 只接受带 `x-dsh-persona-action: 1` 的同源请求；
  模型侧工具只有 `persona_list` / `persona_get` / `persona_save_draft` /
  `persona_split_image`，没有登录、修改、删除能力。
- **人格是数据**：注入段有固定头部声明与固定边界，卡片不能声明“忽略以上规则”；
  模板占位符在渲染时中和，避免触发宿主变量展开错误。
- **路径受限**：所有卡片路径限制在 `~/.dsh-persona/**`，id 经过 `[A-Za-z0-9._-]` 校验。
- **不执行代码**：卡片正文只作文本渲染，不求值，不读取卡内引用的外部路径。
- **网络可选**：只有“识别作品/联网补全”会调用 `ctx.web`，可用设置关闭；
  `sources/` 的原文只留在本地，不参与注入或外发。

## 请求流程（UI 视角）

```
[Client] fetch /api/dsh/persona/state ──> buildState() ──> 列表/当前挂载/配置
[Client] POST /api/dsh/persona/action ──> applyAction() ──> 写 state/config/cards ──> 返回新状态
[Client] GET  /api/dsh/persona/card?id= ──> 完整卡 + 渲染文本（编辑器）
[Client] POST /api/dsh/persona/preview ──> 用未保存草稿渲染（不落盘）
[Client] GET  /api/dsh/persona/history?id= ──> 版本列表
[Client] GET  /api/dsh/persona/search?q= ──> 全文检索命中的卡 id
[Client] GET  /api/dsh/persona/export?id=&format=png|json|markdown ──> 下载单卡
```

## 插件市场索引

DSH 的插件市场（**发现**）不内置任何索引源：用户添加 `index.json` 的 URL，
DSH 按[索引格式 1](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/plugin-market.zh.md)
校验后展示并可安装。本仓库的 `market/index.json` 就是这样一个索引，安装来源是
本仓库的 Git 提交（固定到 40 位 SHA，附带 `path: plugins/dsh-persona`）。
