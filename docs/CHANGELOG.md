# Changelog

All notable changes to **dsh-persona**. The format follows
[Keep a Changelog](https://keepachangelog.com/) and the project adheres to
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [2.4.0] — 2026-12-06

### Added
- **帮我想一句**：对话「剧情」面板里，想不出怎么接时点一下，当前模型按你在这段剧情里的身份写好你的下一句，直接放进输入框（可先写个方向，如「道歉」「转移话题」）；改一改再发。

### Changed
- **记忆按话题想起**：注入角色记忆时，除了置顶和最近的记忆，还会把最近对话提到的旧记忆找回来（最多占三分之一名额），聊到很久以前的事角色也能接上。

## [2.3.0] — 2026-12-06

### Added
- **分享包**：卡片「导出 ▾」里新增「分享包」，一个 `.persona.json` 文件里带上卡片（酒馆 V2 格式）、头像、全部立绘和绑定到这张卡的世界书；拖进「导入」就还原成一张新卡，立绘和世界书都挂在新卡上。不包含记忆、剧情和你自己的身份设置。
- **角色主动找你**：在对话的「剧情」面板里打开后，你一段时间（5 分钟到 8 小时可选）没说话，角色会按当前剧情和关系主动发一条消息。每次沉默最多一条（你回话后才会有下一条），每天最多 3 条，默认夜里 23:00–8:00 不打扰；只在 dsh 开着、对话空闲时触发，不会打断正在进行的回合。
- **角色朗读**：挂载了人格的对话里，每条回复下方多一个喇叭，用这个角色的声音读出来；群聊按「角色名：」拆开，每个角色各用各的声音。默认只读台词（有引号时只读引号里的话，括号和星号里的动作描写不读）。每个角色的声音、语速、音调在卡片编辑器里选，可试听；用浏览器/系统自带语音（Web Speech），设置只存在这台设备上。
- **立绘随情绪切换**：编辑器里给卡片上传多张立绘，每张一个表情（「开心 / 生气 / 难过 / 害羞 / 惊讶 / 平静」自带触发词，也可以自定义）。每轮结束按角色刚说的话（群聊只看这个角色自己的台词）和剧情心情选表情；对话里立绘浮在输入框右上方，可隐藏；状态片头像也跟着换。任一立绘可一键设为卡片头像。
- **出戏检测 · 模型精查**：设置里「判定方式」可选模型精查。每轮结束时让当前模型对照人设（身份、性格、语气、禁忌）审一遍回复，能发现性格跑偏、违反禁忌这类本地规则看不出的出戏，也能推翻规则的误报（如剧情里本该出现的列表）；「自称 AI」等确定的命中直接成立。每轮多一次短调用（25 秒超时），模型不可用时自动退回本地规则。剧情面板会注明「模型判定」。
- **世界书**：多张卡共用的设定集（地名、势力、规则、历史……），在人格页新增「世界书」页管理。每本书可设为「所有对话」或「只对绑定的角色」生效；条目与卡片设定条目同规则（常驻 / 关键词命中 / 关闭），群聊里只注入一次；预算紧张时先丢关键词条目。可导入酒馆（SillyTavern）世界书 JSON（也认带 `character_book` 的角色卡），也能导出回酒馆格式。编辑器预览会带上这张卡适用的世界书。

## [2.2.1] — 2026-12-05

### Fixed
- **Web enrichment failed with `ai-invalid` on long cards**: the prompt sent
  the whole card (example dialogue, every greeting), and the model's reply was
  cut off by the 3072-token output limit or came back fenced / with raw
  newlines, so it could not be parsed. Enrichment now sends only the sections
  it may fill, asks for a shorter reply with a 6144-token limit, repairs common
  JSON breakage (unclosed fences, raw newlines, trailing commas, a cut-off
  reply), and retries once.
- Enrichment failures show a readable explanation instead of a code.

## [2.2.0] — 2026-12-05

### Added
- **One-sentence character creation (一句话捏人)**: describe a character in
  one line; the default model writes a full draft (sections, 2–3 greetings,
  example dialogue, lore) that opens in the editor for review.
- **Living story state** (`lib/story.js`, `stories/`, `memories/`):
  - **Relationship & state panel**: per-character affection, trust, mood,
    location (and custom vars), shown on the composer chip and editable in
    the quick panel's new 「剧情」 tab; injected so tone follows the state.
  - **Plot summary (前情提要)**: every `storyEvery` replies (default 3) the
    default model updates the summary, states, memories and the titles the
    user earned, in one background JSON call; also on demand.
  - **Character memory**: per-character memories across conversations;
    pin, forget or add by hand.
  - **Out-of-character detection**: a local check at `agent/turn-stopping`
    (AI self-reference, assistant tone, document formatting, speaking for the
    user). `mark` flags it for a one-click rewrite; `auto` steers one rewrite
    per turn. The flagged reply stays in the log (no plugin API removes it).
  - **Branch & rewind**: a snapshot per turn; 「从这里分支」 forks through
    `sessionController.fork` and restores the story as it was, hiding
    memories learned later. Native forks are linked by shared message ids.
  - **Your identity per conversation**: name and persona per story.
- **Dynamic persona**:
  - **Growth**: the story keeper may suggest lasting changes; the user
    accepts (appended to the section, previous version archived with the
    reason) or rejects them, from the story tab or the timeline.
  - **Situations (情境)**: a card section with `### name` entries switched by
    keyword, by a state condition, or by hand; one is active at a time.
  - **Conditional rules (条件表现)**: `- 好感 >= 60：…` lines injected only
    while their condition holds.
  - **Per-character identity**: who the user is to one character; a
    conversation's own identity still wins. Earned titles are added.
  - **Timeline**: versions (restorable, now 30 kept), growth decisions and
    memories in one list in the editor.

### Fixed
- **Persona page layout**: the one-sentence creator sat inside the cards
  toolbar and wrapped; it now has its own row. Card tiles keep their buttons
  on one row: 「导出」 is a small menu instead of a native select (which sized
  itself to the longest option and took the host's form styling), and short
  button labels no longer break one character per line.
- **Composer chip with the persona page open**: the page polls the global
  state, which erased the chip's conversation (the relationship badge
  vanished) and made the quick panel's 「仅此对话」 actions lose their
  conversation. The chip's conversation and each conversation's mount are now
  kept apart from the page's state.
- Switching a conversation's cast clears a stale out-of-character flag.

## [2.1.0] — 2026-12-05 (shipped in 2.2.0)

### Added
- **Per-conversation mounts**: the composer chip's quick panel mounts a card
  for 「仅此对话」 or globally; a conversation can also use no persona, or go
  back to following the global mount. Stored in `sessions.json`.
- **Group chat**: mount up to 6 cards in one conversation (or globally). The
  model plays every member, each line starting with the speaker's name.
  Speaking order: by situation (a member named in your message answers first)
  or round-robin. The first member delivers the opening greeting.
- **Avatar crop after an illustration split**: each split character gets a
  head-and-shoulders avatar cut from its bounding box (the Host plans the
  square from the image header, the page crops it with a canvas).
- **Import coverage**: Word 97–2003 `.doc`; ZIP64; password-protected ZIP
  (ZipCrypto and WinZip AES) with a password prompt; PDF and PNG files inside
  ZIP bundles; scanned PDFs now return their page images to download and hand
  to a vision model in chat (the plugin itself has no OCR).
- **「全部保存为卡」 enriches group drafts one by one** in the background when
  web enrichment is on.

### Fixed
- **PDF import returned garbage for most real PDFs**: FlateDecode streams were
  inflated as raw deflate (they are zlib-wrapped), embedded font programs were
  read as text, and one global glyph map mixed up fonts. Streams are now
  inflated properly, only content streams are read, and each font uses its own
  `/ToUnicode` map (object streams included).

## [2.0.0] — 2026-12-05

Roleplay release: SillyTavern cards now come across intact, the user has a
persona of their own, and the character opens the conversation.

### Added
- **User persona** (设置 → 你的人设): a name and a short profile. `{{user}}` /
  `<USER>` in cards become that name, `{{char}}` / `<BOT>` the character's name
  (previously both were replaced by the literal words 用户 / 角色), and the
  profile is given to the character as 「对话对象」.
- **Scenario** (场景) and **per-turn reminder** (每轮提醒) sections. The reminder is
  rendered last in the persona block; it maps to SillyTavern
  `post_history_instructions`.
- **Multiple greetings**: alternate greetings are `### 开场 N` sub-headings in the
  opening section. Pick one per card, or a stable random pick per conversation.
- **The character speaks first**: with 开场白用法 = 「新对话第一句由角色说出」
  (the new default), the first turn of a conversation tells the model to reply
  with the chosen greeting. Later turns drop it.
- **SillyTavern PNG export** (V2 `chara` + V3 `ccv3` chunks; the card's own image
  when it has one) and the JSON export in the UI, from the card tile's 导出 menu.
- **Lore scan depth** (设置 → 设定条目扫描范围, default 3): keyword entries match
  the last N turns, including the character's own replies.
- End-to-end test (`scripts/e2e`): the real Host half behind a local server and
  the real Client half rendered in jsdom. CI runs it with the smoke tests.

### Changed
- **SillyTavern cards import field by field** instead of being rewritten by the
  model: greetings, `alternate_greetings`, `mes_example`, `scenario`,
  `post_history_instructions` and the lorebook (`constant`, `enabled`,
  `insertion_order`, `secondary_keys`) are kept. Other formats still go through
  the model, which now also fills scenario / examples / reminder.
  Because they skip the model, imported SillyTavern cards are no longer
  web-enriched automatically; use 「联网补全」 in the editor when a card is thin.
- **Example dialogue is injected every turn** by default. The old default
  (`once`) only sent it on the first prompt assembly, so the style drifted from
  turn two. Cards saved by earlier versions are read with the new defaults
  (examples every turn, character speaks first); choices made in 2.x are kept.
- **Over-budget cards drop whole optional parts first** (examples, then keyword
  lore, then the greeting) before any text is cut.
- The persona prompt section is registered with `interpolate: false`, so card text
  can never be read as host prompt variables.
- Card files are written as format `version: 2`.

### Fixed
- **Keyword lore lagged one turn**: the prompt is assembled before the step's
  messages reach `agent/pre-step`, so entries matched the *previous* user
  message. The pending message is now taken from `agent/inbox/inserted`.
- **History order**: two saves in the same millisecond could be ordered
  randomly, so 「恢复」 might restore the wrong version and pruning might drop the
  newest one. Version stamps are now strictly increasing.

## [1.7.0] — 2026-11-07

Closed-loop and usability pass after a full review.

### Fixed
- **Settings did not save `enrichFromWeb`**: the client only submitted the budget
  and subagent flags, so the “web enrichment” checkbox was a no-op. All four
  fields (`maxRenderedChars`, `inheritToSubagents`, `enrichFromWeb`, `audit`)
  are now submitted together, with a single “保存设置” action and an unsaved hint.
- **Toast severity**: failures used the success colour. Toasts now distinguish
  success / error / info, and errors stay 6 s.
- **Host error messages**: the client surfaced error codes (`no-work`) instead of
  the host’s human-readable message.

### Added
- **Draft editing**: drafts open in the card editor (`GET /card` resolves drafts;
  `saveCard` routes to `updateDraft`), hidden enrichment/history for drafts.
- **Version history**: every card save archives the previous version under
  `history/<id>/` (last 10 per card); the editor lists versions and restores one
  (the restore itself is undoable).
- **Full-text search** across name, description, tags, section bodies and lore
  (`GET /search?q=`), debounced in the client with a local first-paint filter.
- **Restore policies**: importing a backup can copy, skip or overwrite cards with
  the same display name (`importCards.onConflict`).
- **Import progress + cancel** for multi-file imports, and cancel for enrichment.
- **Direct mount** from the card tile (“挂载”), alongside the existing login box.
- **Dirty-guard**: leaving the editor with unsaved changes asks for confirmation.
- **History-aware cleanup**: deleting a card only removes its image / split plan
  when no remaining card or draft still references it.

### Changed
- Card export filenames use the character name instead of the internal id.
- Tag chips collapse to ten entries with a “more” toggle.
- The quick-panel placeholder explains that pasting a long text creates a card.

## [1.6.0] — 2026-11-07

- Card avatars: PNG imports keep the original image (`images/`, `avatar: img:<id>`).
- Source display: `sources` and `source.work` in the card frontmatter, shown in
  the editor with clickable URLs.
- Drafts are enriched from the web on promotion when the recorded work is known.
- Batch actions: multi-select delete, “save all drafts”, ensemble cards
  (`combineCards`).
- PDF import: `/ToUnicode` CMap support for CID fonts.

## [1.5.1] — 2026-11-07

- Cards containing `{{user}}` / `{{char}}` placeholders no longer break prompt
  assembly: placeholders are neutralised at render time, the stored text is kept.

## [1.5.0] — 2026-11-07

- Known-IP enrichment: web search + model merge for thin cards, with cited source
  URLs; optional per-card “联网补全” button.

## [1.4.0] — 2026-11-07

- Content-driven import for HTML, RTF, PDF, ODT, EPUB and ZIP bundles.

## [1.3.0] — 2026-11-07

- Every import is normalised by the current default model; DOCX support.

## [1.2.0] — 2026-11-07

- Group cards are split into per-character drafts by the model, using the recorded
  `character_book`.

## [1.1.0] — 2026-11-07

- Multi-character illustration split (`persona_split_image`): AI bounding boxes,
  one draft per character, background kept as a shared lore entry.

## [1.0.2] — 2026-11-07

- Quick mount/unmount panel in the conversation window.

## [1.0.1] — 2026-11-07

- Universal import entry: SillyTavern PNG/JSON, Markdown and plain text from the
  login page and file upload.

## [1.0.0] — 2026-11-06

- First stable release: global login, per-card prompt injection, preferences,
  backup/restore, audit log, SillyTavern export, drag-and-drop, multi-window sync.

## [0.5.0 – 0.8.0] — 2026-11-06

- Single-login hub (login → cards → drafts → settings), card editor with live
  preview, entry consolidation, keyword lore selection, card
  create/delete/import/export, search/tag/sort.

## [0.1.0] — 2026-11-04

- Initial plugin: user-level card store, prompt section, read-only agent tools,
  persona panel and settings page.

[2.0.0]: https://github.com/Nico233333/dsh-persona/compare/v1.7.0...v2.0.0
[1.7.0]: https://github.com/Nico233333/dsh-persona/compare/v1.6.0...v1.7.0
