// Dump the structure of the JSON embedded in a SillyTavern PNG card.
// Usage: node tools/inspect-tavern-card.mjs "C:\path\card.png"
import { readFileSync } from 'node:fs';
import { extractPngCardText } from '../plugins/dsh-persona/lib/png.js';

const path = process.argv[2];
const bytes = readFileSync(path);
const text = extractPngCardText(bytes);
if (text === null) {
  console.log('no embedded card JSON');
  process.exit(1);
}
const json = JSON.parse(text);
const data = json.data ?? json;
const short = (value, max = 260) => {
  if (typeof value !== 'string') return value;
  const oneLine = value.replace(/\r?\n/g, '\\n');
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
};

console.log('root keys:', Object.keys(json).join(', '));
console.log('data keys:', Object.keys(data).join(', '));
console.log('name:', data.name);
console.log('spec:', json.spec, json.spec_version);
for (const key of ['description', 'personality', 'scenario', 'first_mes', 'mes_example', 'system_prompt', 'post_history_instructions', 'creator_notes', 'creator', 'character_version']) {
  if (data[key] === undefined) continue;
  console.log(`--- ${key} (${String(data[key]).length} chars) ---`);
  console.log(short(data[key]));
}
for (const key of ['tags', 'alternate_greetings', 'group_only_greetings', 'extensions', 'nickname', 'creator_notes_multilingual']) {
  if (data[key] === undefined) continue;
  const value = data[key];
  console.log(`--- ${key} ---`);
  if (Array.isArray(value)) console.log(JSON.stringify(value).slice(0, 800));
  else console.log(JSON.stringify(value).slice(0, 1200));
}
if (data.character_book) {
  const book = data.character_book;
  console.log('--- character_book ---');
  console.log('name:', book.name, 'keys:', Object.keys(book).join(', '));
  for (const [index, entry] of (book.entries ?? []).entries()) {
    console.log(`entry[${index}] name=${JSON.stringify(entry.name)} keys=${JSON.stringify(entry.keys)} enabled=${entry.enabled} insertion_order=${entry.insertion_order}`);
    console.log('  content:', short(entry.content, 420));
  }
}
console.log('all data key lengths:');
for (const [key, value] of Object.entries(data)) {
  console.log(`  ${key}: ${typeof value === 'string' ? `${value.length} chars` : Array.isArray(value) ? `array(${value.length})` : typeof value}`);
}
