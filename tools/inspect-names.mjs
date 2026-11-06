// Inspect how a card's character_book entries look for name extraction.
// Usage: node tools/inspect-names.mjs "C:\path\card.png"
import { readFileSync } from 'node:fs';
import { extractPngCardText } from '../plugins/dsh-persona/lib/png.js';

const text = extractPngCardText(readFileSync(process.argv[2]));
if (text === null) { console.log('no card'); process.exit(1); }
const json = JSON.parse(text);
const data = json.data ?? json;
const entries = data.character_book?.entries ?? [];
console.log('entries:', entries.length);
for (const [index, entry] of entries.entries()) {
  const content = String(entry.content ?? '');
  const tag = /^\s*<([A-Za-z][A-Za-z0-9_]*)>/.exec(content);
  const name = /(?:Name|名字|姓名)\s*[:：]\s*([^\n(（]{1,40})/.exec(content);
  const keys = Array.isArray(entry.keys) ? entry.keys : [];
  if (tag === null && name === null) continue;
  console.log(`${index}: tag=${tag?.[1] ?? '-'} keys=${JSON.stringify(keys.slice(0, 5))} name=${JSON.stringify(name?.[1]?.trim() ?? '')} head=${JSON.stringify(content.slice(0, 48))}`);
}
