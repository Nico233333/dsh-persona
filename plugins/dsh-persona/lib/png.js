/**
 * SillyTavern PNG character-card extraction.
 *
 * A SillyTavern-exported PNG stores the character card as JSON in one of the
 * PNG text chunks (`tEXt`, `zTXt`, `iTXt`), usually base64-encoded under the
 * keyword `chara` (v2) or `ccv3` (v3). This module extracts that embedded
 * payload without decoding the image itself.
 */
import { inflateSync } from 'node:zlib';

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
