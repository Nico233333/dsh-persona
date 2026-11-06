// Generate a SillyTavern-style PNG character card for local import tests.
// Usage: node tools/make-test-png.mjs [outputPath]
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

const card = {
  spec: 'chara_card_v2',
  spec_version: '2.0',
  data: {
    name: 'PNG验证人格',
    description: '来自测试 PNG 的角色卡。',
    personality: '安静、直接。',
    scenario: '测试场景。',
    first_mes: '你好，我是从 PNG 里出来的。',
    mes_example: '<user>测试</user>\n<assistant>收到。</assistant>',
    creator_notes: 'dsh-persona 测试卡',
    tags: ['test', 'png'],
    character_book: {
      entries: [
        { name: '测试设定', keys: ['png', '测试'], content: 'PNG 设定内容。', enabled: true },
      ],
    },
  },
};

const base64 = Buffer.from(JSON.stringify(card), 'utf8').toString('base64');
const chunk = (type, data) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const payload = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  // A real CRC is not needed for metadata extraction; callers only read chunks.
  return Buffer.concat([length, payload, Buffer.alloc(4)]);
};
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', (() => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(1, 0);
    ihdr.writeUInt32BE(1, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // color type RGB
    return ihdr;
  })()),
  chunk('tEXt', Buffer.concat([Buffer.from('chara', 'latin1'), Buffer.from([0]), Buffer.from(base64, 'latin1')])),
  chunk('IDAT', deflateSync(Buffer.from([0, 0, 0, 0]))),
  chunk('IEND', Buffer.alloc(0)),
]);

const out = process.argv[2] ?? join(tmpdir(), 'dsh-persona-test-card.png');
writeFileSync(out, png);
console.log(out);
