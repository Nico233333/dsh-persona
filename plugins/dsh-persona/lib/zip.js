/**
 * Minimal ZIP reader shared by the document importers (docx, odt, epub, bundles).
 *
 * Only the central-directory path is used; entries may be stored or deflated.
 * ZIP64 and password-protected archives are intentionally unsupported.
 */
import { inflateRawSync } from 'node:zlib';

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

/** @param {Buffer|Uint8Array} buffer @returns {boolean} */
export function isZip(buffer) {
  if (!(buffer instanceof Uint8Array) || buffer.length < 4) return false;
  return buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
}

/**
 * List central-directory entries.
 * @param {Buffer|Uint8Array} buffer
 * @returns {Array<{ name: string, method: number, compressedSize: number, uncompressedSize: number, localOffset: number }>}
 */
export function listZipEntries(buffer) {
  const bytes = Buffer.from(buffer);
  if (!isZip(bytes)) throw new Error('不是 ZIP 文件');
  const eocd = findEocd(bytes);
  if (eocd < 0) throw new Error('ZIP 目录损坏');
  const count = bytes.readUInt16LE(eocd + 10);
  let offset = bytes.readUInt32LE(eocd + 16);
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > bytes.length || bytes.readUInt32LE(offset) !== CENTRAL) break;
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    entries.push({
      method: bytes.readUInt16LE(offset + 10),
      compressedSize: bytes.readUInt32LE(offset + 20),
      uncompressedSize: bytes.readUInt32LE(offset + 24),
      name: bytes.subarray(offset + 46, offset + 46 + nameLength).toString('utf8'),
      localOffset: bytes.readUInt32LE(offset + 42),
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/**
 * Read and inflate one entry described by `listZipEntries`.
 * @param {Buffer|Uint8Array} buffer
 * @param {{ name: string, method: number, compressedSize: number, localOffset: number }} entry
 * @returns {Buffer}
 */
export function readZipEntryData(buffer, entry) {
  const bytes = Buffer.from(buffer);
  if (entry.localOffset + 30 > bytes.length || bytes.readUInt32LE(entry.localOffset) !== LOCAL) {
    throw new Error(`ZIP 条目损坏: ${entry.name}`);
  }
  const nameLength = bytes.readUInt16LE(entry.localOffset + 26);
  const extraLength = bytes.readUInt16LE(entry.localOffset + 28);
  const start = entry.localOffset + 30 + nameLength + extraLength;
  const payload = bytes.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) return Buffer.from(payload);
  if (entry.method === 8) return inflateRawSync(payload);
  throw new Error(`不支持的 ZIP 压缩方法: ${entry.method}`);
}

/**
 * Read one entry by exact name.
 * @param {Buffer|Uint8Array} buffer
 * @param {string} name
 * @returns {Buffer|null}
 */
export function readZipEntry(buffer, name) {
  const entry = listZipEntries(buffer).find((candidate) => candidate.name === name);
  return entry === undefined ? null : readZipEntryData(buffer, entry);
}

/** @param {Buffer} bytes @returns {number} */
function findEocd(bytes) {
  const min = Math.max(0, bytes.length - 22 - 0xffff);
  for (let index = bytes.length - 22; index >= min; index -= 1) {
    if (bytes.readUInt32LE(index) === EOCD) return index;
  }
  return -1;
}
