/**
 * SillyTavern PNG character-card extraction.
 *
 * A SillyTavern-exported PNG stores the character card as JSON in one of the
 * PNG text chunks (`tEXt`, `zTXt`, `iTXt`), usually base64-encoded under the
 * keyword `chara` (v2) or `ccv3` (v3). This module extracts that embedded
 * payload without decoding the image itself, and writes it back for export.
 */
import { deflateSync, inflateSync } from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CARD_KEYWORDS = new Set(['chara', 'ccv3', 'character']);

/** @param {Buffer|Uint8Array} buffer @returns {boolean} */
export function isPng(buffer) {
  if (!(buffer instanceof Uint8Array) || buffer.length < 8) return false;
  return PNG_SIGNATURE.equals(Buffer.from(buffer.subarray(0, 8)));
}

/**
 * Extract the embedded character-card JSON text from one PNG buffer.
 * @param {Buffer|Uint8Array} buffer PNG bytes.
 * @returns {string|null} JSON text when the file carries a card, else null.
 */
export function extractPngCardText(buffer) {
  const bytes = Buffer.from(buffer);
  if (!isPng(bytes)) return null;
  const texts = [];
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) break;
    const data = bytes.subarray(dataStart, dataEnd);
    try {
      if (type === 'tEXt') {
        const entry = parseTextChunk(data);
        if (entry !== null) texts.push(entry);
      } else if (type === 'zTXt') {
        const entry = parseCompressedChunk(data);
        if (entry !== null) texts.push(entry);
      } else if (type === 'iTXt') {
        const entry = parseInternationalChunk(data);
        if (entry !== null) texts.push(entry);
      }
    } catch {
      /* a malformed chunk must not reject the whole file */
    }
    offset = dataEnd + 4;
    if (type === 'IEND') break;
  }
  if (texts.length === 0) return null;
  const preferred = texts.find((entry) => CARD_KEYWORDS.has(entry.keyword))
    ?? texts.find((entry) => decodeCardPayload(entry.text) !== null);
  if (preferred === undefined) return null;
  return decodeCardPayload(preferred.text);
}

/**
 * Decode one chunk's text into card JSON. SillyTavern writes base64; other
 * tools write raw JSON, so both are accepted.
 * @param {string} text chunk text.
 * @returns {string|null}
 */
function decodeCardPayload(text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith('{')) return isCardJson(trimmed) ? trimmed : null;
  try {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim();
    if (decoded.startsWith('{') && isCardJson(decoded)) return decoded;
  } catch {
    /* not base64 */
  }
  return null;
}

/** @param {string} text @returns {boolean} */
function isCardJson(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && (typeof parsed.name === 'string' || typeof parsed.data?.name === 'string');
  } catch {
    return false;
  }
}

/** @param {Buffer} data @returns {{ keyword: string, text: string }|null} */
function parseTextChunk(data) {
  const separator = data.indexOf(0);
  if (separator <= 0) return null;
  return {
    keyword: data.subarray(0, separator).toString('latin1'),
    text: data.subarray(separator + 1).toString('utf8'),
  };
}

/** @param {Buffer} data @returns {{ keyword: string, text: string }|null} */
function parseCompressedChunk(data) {
  const separator = data.indexOf(0);
  if (separator <= 0 || separator + 2 > data.length) return null;
  const keyword = data.subarray(0, separator).toString('latin1');
  const method = data[separator + 1];
  if (method !== 0) return null;
  const text = inflateSync(data.subarray(separator + 2)).toString('utf8');
  return { keyword, text };
}

/** @param {Buffer} data @returns {{ keyword: string, text: string }|null} */
function parseInternationalChunk(data) {
  const keywordEnd = data.indexOf(0);
  if (keywordEnd <= 0 || keywordEnd + 2 > data.length) return null;
  const keyword = data.subarray(0, keywordEnd).toString('latin1');
  const compressionFlag = data[keywordEnd + 1];
  let cursor = keywordEnd + 3; // keyword\0 + compression flag + compression method
  const languageEnd = data.indexOf(0, cursor);
  if (languageEnd < 0) return null;
  cursor = languageEnd + 1;
  const translatedEnd = data.indexOf(0, cursor);
  if (translatedEnd < 0) return null;
  cursor = translatedEnd + 1;
  const payload = data.subarray(cursor);
  const text = compressionFlag === 1 ? inflateSync(payload).toString('utf8') : payload.toString('utf8');
  return { keyword, text };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** @param {Buffer} bytes @returns {number} */
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** @param {string} type four-letter chunk type @param {Buffer} data @returns {Buffer} */
function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/**
 * Write text chunks into a PNG, replacing any earlier chunk with the same
 * keyword (so re-exporting an imported card never carries two cards).
 * @param {Buffer|Uint8Array} buffer source PNG.
 * @param {Record<string, string>} entries keyword → Latin-1 safe text (use base64).
 * @returns {Buffer}
 */
export function embedPngText(buffer, entries) {
  const bytes = Buffer.from(buffer);
  if (!isPng(bytes)) throw new Error('不是 PNG 图片');
  const replace = new Set([...Object.keys(entries), ...CARD_KEYWORDS]);
  const out = [PNG_SIGNATURE];
  let offset = 8;
  let wroteText = false;
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (end > bytes.length) break;
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      const separator = data.indexOf(0);
      const keyword = separator > 0 ? data.subarray(0, separator).toString('latin1') : '';
      if (replace.has(keyword)) { offset = end; continue; }
    }
    if (type === 'IEND' && !wroteText) {
      for (const [keyword, text] of Object.entries(entries)) {
        out.push(chunk('tEXt', Buffer.concat([Buffer.from(keyword, 'latin1'), Buffer.from([0]), Buffer.from(text, 'latin1')])));
      }
      wroteText = true;
    }
    out.push(bytes.subarray(offset, end));
    offset = end;
    if (type === 'IEND') break;
  }
  if (!wroteText) throw new Error('PNG 缺少 IEND 块');
  return Buffer.concat(out);
}

/**
 * A plain 400×600 card tile used when a card has no image of its own.
 * @returns {Buffer}
 */
export function placeholderPng() {
  const width = 400;
  const height = 600;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolor RGB
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    const shade = Math.round(54 + (y / height) * 40);
    for (let x = 0; x < width; x += 1) {
      raw[row + 1 + x * 3] = shade;
      raw[row + 2 + x * 3] = shade + 6;
      raw[row + 3 + x * 3] = shade + 22;
    }
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
