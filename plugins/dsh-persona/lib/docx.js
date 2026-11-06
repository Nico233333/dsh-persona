/**
 * Minimal .docx text extraction.
 *
 * A .docx is a ZIP archive; the body lives in `word/document.xml`. This reads
 * the central directory, inflates that one entry, and turns the WordprocessingML
 * into paragraphs without pulling in an archive or XML dependency.
 */
import { inflateRawSync } from 'node:zlib';

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

/** @param {Buffer|Uint8Array} buffer @returns {boolean} */
export function isDocx(buffer) {
  if (!(buffer instanceof Uint8Array) || buffer.length < 4) return false;
  const bytes = Buffer.from(buffer);
  return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

/**
 * Extract the plain text of a .docx file.
 * @param {Buffer|Uint8Array} buffer
 * @returns {string}
 */
export function extractDocxText(buffer) {
  const bytes = Buffer.from(buffer);
  if (!isDocx(bytes)) throw new Error('不是 .docx 文件');
  const xml = readZipEntry(bytes, 'word/document.xml');
  if (xml === null) throw new Error('.docx 里没有 word/document.xml');
  return wordXmlToText(xml.toString('utf8'));
}

/**
 * Read and inflate one ZIP entry (stored or deflated).
 * @param {Buffer} bytes archive bytes.
 * @param {string} name entry name.
 * @returns {Buffer|null}
 */
function readZipEntry(bytes, name) {
  const eocd = findEocd(bytes);
  if (eocd < 0) throw new Error('ZIP 目录损坏');
  const count = bytes.readUInt16LE(eocd + 10);
  let offset = bytes.readUInt32LE(eocd + 16);
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > bytes.length || bytes.readUInt32LE(offset) !== CENTRAL) return null;
    const method = bytes.readUInt16LE(offset + 10);
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const localOffset = bytes.readUInt32LE(offset + 42);
    const entryName = bytes.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (entryName === name) {
      if (localOffset + 30 > bytes.length || bytes.readUInt32LE(localOffset) !== LOCAL) return null;
      const localNameLength = bytes.readUInt16LE(localOffset + 26);
      const localExtraLength = bytes.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localNameLength + localExtraLength;
      const payload = bytes.subarray(start, start + compressedSize);
      if (method === 0) return Buffer.from(payload);
      if (method === 8) return inflateRawSync(payload);
      throw new Error(`不支持的 ZIP 压缩方法: ${method}`);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return null;
}

/** @param {Buffer} bytes @returns {number} */
function findEocd(bytes) {
  const min = Math.max(0, bytes.length - 22 - 0xffff);
  for (let index = bytes.length - 22; index >= min; index -= 1) {
    if (bytes.readUInt32LE(index) === EOCD) return index;
  }
  return -1;
}

/**
 * Turn WordprocessingML into readable paragraphs/lines.
 * @param {string} xml
 * @returns {string}
 */
function wordXmlToText(xml) {
  return xml
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<w:cr\b[^>]*\/>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
