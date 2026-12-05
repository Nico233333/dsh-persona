/**
 * Minimal ZIP reader shared by the document importers (docx, odt, epub, bundles).
 *
 * Reads the central directory (including ZIP64 records), stored or deflated
 * entries, and password-protected entries in both traditional PKWARE
 * ("ZipCrypto") and WinZip AES (AE-1/AE-2) encryption.
 */
import { createCipheriv, createHmac, pbkdf2Sync, timingSafeEqual } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

const EOCD = 0x06054b50;
const EOCD64 = 0x06064b50;
const EOCD64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX32 = 0xffffffff;

/** Thrown when an entry is encrypted and the password is missing or wrong. */
export class ZipPasswordError extends Error {
  /** @param {string} message @param {'zip-password-required'|'zip-password-wrong'} code */
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

/** @param {Buffer|Uint8Array} buffer @returns {boolean} */
export function isZip(buffer) {
  if (!(buffer instanceof Uint8Array) || buffer.length < 4) return false;
  return buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
}

/**
 * @typedef {{ name: string, method: number, flags: number, crc: number, compressedSize: number,
 *   uncompressedSize: number, localOffset: number, encrypted: boolean,
 *   aes: { strength: number, method: number, version: number }|null }} ZipEntry
 */

/**
 * List central-directory entries.
 * @param {Buffer|Uint8Array} buffer
 * @returns {ZipEntry[]}
 */
export function listZipEntries(buffer) {
  const bytes = Buffer.from(buffer);
  if (!isZip(bytes)) throw new Error('不是 ZIP 文件');
  const eocd = findEocd(bytes);
  if (eocd < 0) throw new Error('ZIP 目录损坏');
  let count = bytes.readUInt16LE(eocd + 10);
  let offset = bytes.readUInt32LE(eocd + 16);
  // ZIP64: the classic record holds 0xFFFF / 0xFFFFFFFF and a locator precedes it.
  if (eocd >= 20 && bytes.readUInt32LE(eocd - 20) === EOCD64_LOCATOR) {
    const recordOffset = Number(bytes.readBigUInt64LE(eocd - 20 + 8));
    if (recordOffset + 56 <= bytes.length && bytes.readUInt32LE(recordOffset) === EOCD64) {
      count = Number(bytes.readBigUInt64LE(recordOffset + 32));
      offset = Number(bytes.readBigUInt64LE(recordOffset + 48));
    }
  }
  const entries = [];
  for (let index = 0; index < count && index < 65536; index += 1) {
    if (offset + 46 > bytes.length || bytes.readUInt32LE(offset) !== CENTRAL) break;
    const flags = bytes.readUInt16LE(offset + 8);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const entry = {
      name: bytes.subarray(offset + 46, offset + 46 + nameLength).toString('utf8'),
      method: bytes.readUInt16LE(offset + 10),
      flags,
      crc: bytes.readUInt32LE(offset + 16),
      compressedSize: bytes.readUInt32LE(offset + 20),
      uncompressedSize: bytes.readUInt32LE(offset + 24),
      localOffset: bytes.readUInt32LE(offset + 42),
      encrypted: (flags & 1) === 1,
      aes: null,
    };
    readExtra(bytes.subarray(offset + 46 + nameLength, offset + 46 + nameLength + extraLength), entry);
    entries.push(entry);
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/**
 * Apply the ZIP64 (0x0001) and WinZip AES (0x9901) extra fields to one entry.
 * @param {Buffer} extra
 * @param {ZipEntry} entry
 */
function readExtra(extra, entry) {
  let cursor = 0;
  while (cursor + 4 <= extra.length) {
    const id = extra.readUInt16LE(cursor);
    const size = extra.readUInt16LE(cursor + 2);
    const data = extra.subarray(cursor + 4, cursor + 4 + size);
    if (id === 0x0001) {
      let at = 0;
      const next = () => {
        if (at + 8 > data.length) return null;
        const value = Number(data.readBigUInt64LE(at));
        at += 8;
        return value;
      };
      if (entry.uncompressedSize === MAX32) entry.uncompressedSize = next() ?? entry.uncompressedSize;
      if (entry.compressedSize === MAX32) entry.compressedSize = next() ?? entry.compressedSize;
      if (entry.localOffset === MAX32) entry.localOffset = next() ?? entry.localOffset;
    } else if (id === 0x9901 && data.length >= 7) {
      entry.aes = { version: data.readUInt16LE(0), strength: data[4], method: data.readUInt16LE(5) };
    }
    cursor += 4 + size;
  }
}

/**
 * Read (decrypt) and inflate one entry described by `listZipEntries`.
 * @param {Buffer|Uint8Array} buffer
 * @param {ZipEntry} entry
 * @param {string} [password] for encrypted entries.
 * @returns {Buffer}
 */
export function readZipEntryData(buffer, entry, password) {
  const bytes = Buffer.from(buffer);
  if (entry.localOffset + 30 > bytes.length || bytes.readUInt32LE(entry.localOffset) !== LOCAL) {
    throw new Error(`ZIP 条目损坏: ${entry.name}`);
  }
  const nameLength = bytes.readUInt16LE(entry.localOffset + 26);
  const extraLength = bytes.readUInt16LE(entry.localOffset + 28);
  const start = entry.localOffset + 30 + nameLength + extraLength;
  let payload = bytes.subarray(start, start + entry.compressedSize);
  let method = entry.method;
  if (entry.encrypted === true) {
    if (typeof password !== 'string' || password.length === 0) {
      throw new ZipPasswordError('这个压缩包有密码，请输入密码后再导入', 'zip-password-required');
    }
    if (entry.aes !== null && entry.method === 99) {
      payload = decryptAes(payload, entry.aes.strength, password);
      method = entry.aes.method;
    } else {
      // The check byte is the CRC's high byte, or the DOS time's high byte when
      // sizes live in a data descriptor (flag bit 3).
      const check = (entry.flags & 8) !== 0
        ? bytes.readUInt16LE(entry.localOffset + 10) >> 8
        : entry.crc >>> 24;
      payload = decryptZipCrypto(payload, password, check);
    }
  }
  if (method === 0) return Buffer.from(payload);
  if (method === 8) return inflateRawSync(payload);
  throw new Error(`不支持的 ZIP 压缩方法: ${method}`);
}

/**
 * Read one entry by exact name.
 * @param {Buffer|Uint8Array} buffer
 * @param {string} name
 * @param {string} [password]
 * @returns {Buffer|null}
 */
export function readZipEntry(buffer, name, password) {
  const entry = listZipEntries(buffer).find((candidate) => candidate.name === name);
  return entry === undefined ? null : readZipEntryData(buffer, entry, password);
}

/** @param {Buffer} bytes @returns {number} */
function findEocd(bytes) {
  const min = Math.max(0, bytes.length - 22 - 0xffff);
  for (let index = bytes.length - 22; index >= min; index -= 1) {
    if (bytes.readUInt32LE(index) === EOCD) return index;
  }
  return -1;
}

// ---------------------------------------------------------------- ZipCrypto

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** @param {number} crc @param {number} byte */
function crcByte(crc, byte) {
  return (CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)) >>> 0;
}

/**
 * Traditional PKWARE decryption.
 * @param {Buffer} payload 12-byte header + data.
 * @param {string} password
 * @param {number} check expected last header byte.
 * @returns {Buffer}
 */
function decryptZipCrypto(payload, password, check) {
  if (payload.length < 12) throw new Error('ZIP 加密数据损坏');
  const keys = [0x12345678, 0x23456789, 0x34567890];
  const update = (byte) => {
    keys[0] = crcByte(keys[0], byte);
    keys[1] = (Math.imul((keys[1] + (keys[0] & 0xff)) >>> 0, 134775813) + 1) >>> 0;
    keys[2] = crcByte(keys[2], keys[1] >>> 24);
  };
  for (const byte of Buffer.from(password, 'utf8')) update(byte);
  const out = Buffer.alloc(payload.length);
  for (let index = 0; index < payload.length; index += 1) {
    const temp = (keys[2] | 2) & 0xffff;
    const plain = payload[index] ^ ((Math.imul(temp, temp ^ 1) >>> 8) & 0xff);
    out[index] = plain;
    update(plain);
  }
  if (out[11] !== (check & 0xff)) throw new ZipPasswordError('压缩包密码不对', 'zip-password-wrong');
  return out.subarray(12);
}

// ---------------------------------------------------------------- WinZip AES

/**
 * WinZip AES decryption (AE-1 / AE-2): PBKDF2-SHA1 keys, AES-CTR with a
 * little-endian counter, HMAC-SHA1-80 authentication.
 * @param {Buffer} payload salt + verifier + data + 10-byte MAC.
 * @param {number} strength 1 = 128, 2 = 192, 3 = 256 bits.
 * @param {string} password
 * @returns {Buffer}
 */
function decryptAes(payload, strength, password) {
  const keyLength = { 1: 16, 2: 24, 3: 32 }[strength];
  if (keyLength === undefined) throw new Error('不支持的 AES 强度');
  const saltLength = keyLength / 2;
  if (payload.length < saltLength + 2 + 10) throw new Error('ZIP 加密数据损坏');
  const salt = payload.subarray(0, saltLength);
  const verifier = payload.subarray(saltLength, saltLength + 2);
  const data = payload.subarray(saltLength + 2, payload.length - 10);
  const mac = payload.subarray(payload.length - 10);
  const derived = pbkdf2Sync(Buffer.from(password, 'utf8'), salt, 1000, keyLength * 2 + 2, 'sha1');
  const key = derived.subarray(0, keyLength);
  const macKey = derived.subarray(keyLength, keyLength * 2);
  if (!derived.subarray(keyLength * 2).equals(verifier)) throw new ZipPasswordError('压缩包密码不对', 'zip-password-wrong');
  const expected = createHmac('sha1', macKey).update(data).digest().subarray(0, 10);
  if (!timingSafeEqual(expected, mac)) throw new Error('ZIP 加密数据校验失败（文件可能损坏）');
  const cipher = createCipheriv(`aes-${keyLength * 8}-ecb`, key, null);
  cipher.setAutoPadding(false);
  const out = Buffer.alloc(data.length);
  const counter = Buffer.alloc(16);
  for (let block = 0; block * 16 < data.length; block += 1) {
    counter.fill(0);
    counter.writeBigUInt64LE(BigInt(block + 1), 0);
    const stream = cipher.update(counter);
    const base = block * 16;
    for (let index = 0; index < 16 && base + index < data.length; index += 1) out[base + index] = data[base + index] ^ stream[index];
  }
  return out;
}
