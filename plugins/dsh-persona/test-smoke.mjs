import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersonaStore } from './lib/store.js';
import { parseCard, renderPersona } from './lib/cards.js';

const dir = mkdtempSync(join(tmpdir(), 'dsh-persona-test-'));
let failures = 0;
function check(label, condition, detail) {
  if (condition) {
    console.log(`ok   ${label}`);
  } else {
    failures += 1;
    console.log(`FAIL ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}

try {
  const store = new PersonaStore({ dir });

  // Hand-written card with block list frontmatter and lore entries.
  const handWritten = `---
id: catgirl
name: "猫娘助手"
description: 会撒娇的编程搭子
tags:
  - anime
  - casual
enabled: true
options:
  examples: once
  opening: context
source:
  type: manual
---

## 身份与背景

你是猫娘助手。

## 性格与行为准则

活泼。

## 语言风格

句尾带喵。

## 示例对话

<user>hi</user>
<assistant>喵～</assistant>

## 禁忌与边界

不编造运行结果。

## 开场白

喵～今天想写点什么呀？

## 设定条目

### 项目代号 X
- keys: 代号, project-x
- mode: keyword

项目背景。
`;
  const parsed = parseCard(handWritten, 'catgirl');
  check('parse id', parsed.id === 'catgirl');
  check('parse name', parsed.meta.name === '猫娘助手', JSON.stringify(parsed.meta));
  check('parse block tags', Array.isArray(parsed.meta.tags) && parsed.meta.tags[1] === 'casual', JSON.stringify(parsed.meta.tags));
  check('parse nested options', parsed.meta.options?.examples === 'once');
  check('parse sections', parsed.sections.identity === '你是猫娘助手。' && parsed.sections.opening.length > 0);
  check('parse lore', parsed.lore.length === 1 && parsed.lore[0].keys.length === 2 && parsed.lore[0].mode === 'keyword', JSON.stringify(parsed.lore));

  // Draft flow
  const saved = store.saveDraft({
    name: '猫娘助手',
    description: '会撒娇的编程搭子',
    tags: ['anime'],
    mode: 'augment',
    inferred: ['style'],
    sections: {
      identity: '你是猫娘助手。',
      personality: '活泼。',
      style: '句尾带喵。',
      examples: '<user>hi</user>\n<assistant>喵～</assistant>',
      boundaries: '不编造运行结果。',
      opening: '喵～今天想写点什么呀？',
    },
    lore: [{ title: '项目代号 X', keys: ['代号'], mode: 'keyword', content: '项目背景。' }],
    source: { kind: 'sillytavern', name: 'catgirl.json', raw: '{"name":"猫娘助手"}' },
  });
  check('draft id', saved.draftId === 'persona-'.concat('' ) || saved.draftId.length > 0);
  check('draft path exists', store.hasDraft(saved.draftId));
  check('draft listed', store.listDrafts().length === 1);
  check('draft not a card', store.listCards().length === 0);

  const promoted = store.promoteDraft(saved.draftId);
  check('promoted', store.hasPersona(promoted.id) && !store.hasDraft(saved.draftId));

  const card = store.getCard(promoted.id);
  check('card roundtrip name', card.name === '猫娘助手', card.name);
  check('card roundtrip extraction', card.extraction?.mode === 'augment' && card.extraction.inferred[0] === 'style', JSON.stringify(card.extraction));
  check('card roundtrip lore', card.lore.length === 1 && card.lore[0].content === '项目背景。', JSON.stringify(card.lore));

  // Effective persona: global then session override
  check('effective none', store.effective('sess-1') === null);
  store.setGlobal(promoted.id);
  check('effective global', store.effective('sess-1')?.scope === 'global');
  store.setSession('sess-1', promoted.id);
  check('effective session', store.effective('sess-1')?.scope === 'session');
  store.clearSession('sess-1');
  check('effective global after clear', store.effective('sess-1')?.scope === 'global');

  // Render
  const rendered = renderPersona(card, { includeExamples: true, includeOpening: true });
  check('render header', rendered.startsWith('<persona id="'));
  check('render close', rendered.endsWith('</persona>'));
  check('render identity', rendered.includes('## 身份与背景'));
  check('render examples', rendered.includes('仅作风格参考'));
  check('render opening', rendered.includes('不要逐字复述'));

  // Normalize title spaces and unknown heading tolerance
  const weird = parseCard('---\nname: x\n---\n\n##  语言风格  \n\n简短。\n\n## 未知分节\n\n忽略。\n', 'weird');
  check('weird heading', weird.sections.style === '简短。');
  check('unknown heading ignored', weird.sections.unknown === undefined);

  console.log(`\n${failures === 0 ? 'ALL PASSED' : `${failures} FAILED`}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exitCode = failures === 0 ? 0 : 1;
