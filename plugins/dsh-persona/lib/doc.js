/**
 * Legacy Word 97–2003 (.doc) text extraction.
 *
 * A .doc is an OLE2 Compound File. The text lives in the `WordDocument`
 * stream, located through the piece table (Clx) in the `0Table`/`1Table`
 * stream. Only the main document text is read (no headers, footnotes or
 * formatting); field instructions are dropped and their results kept.
 */

const FREESECT = 0xffffffff;
const ENDOFCHAIN = 0xfffffffe;

/** @param {Uint8Array} bytes @returns {boolean} */
export function isCompoundFile(bytes) {
  return bytes instanceof Uint8Array && bytes.length >= 512
    && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0
    && bytes[4] === 0xa1 && bytes[5] === 0xb1 && bytes[6] === 0x1a && bytes[7] === 0xe1;
}

/**
 * Read every named stream of a compound file.
 * @param {Uint8Array} input
 * @returns {Map<string, Buffer>}
 */
export function readCompoundFile(input) {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (!isCompoundFile(bytes)) throw new Error('不是 OLE 复合文档');
  const sectorSize = 1 << bytes.readUInt16LE(0x1e);
  const miniSectorSize = 1 << bytes.readUInt16LE(0x20);
  const fatSectorCount = bytes.readUInt32LE(0x2c);
  const firstDirSector = bytes.readUInt32LE(0x30);
  const miniCutoff = bytes.readUInt32LE(0x38);
  const firstMiniFat = bytes.readUInt32LE(0x3c);
  let difatSector = bytes.readUInt32LE(0x44);
  const sectorOffset = (sector) => (sector + 1) * sectorSize;
  const readSector = (sector) => {
    const start = sectorOffset(sector);
    if (start + sectorSize > bytes.length) throw new Error('OLE 扇区越界');
    return bytes.subarray(start, start + sectorSize);
  };

  // DIFAT: 109 entries in the header, then chained DIFAT sectors.
  const fatSectors = [];
  for (let index = 0; index < 109 && fatSectors.length < fatSectorCount; index += 1) {
    const sector = bytes.readUInt32LE(0x4c + index * 4);
    if (sector !== FREESECT) fatSectors.push(sector);
  }
  let guard = 0;
  while (difatSector !== ENDOFCHAIN && difatSector !== FREESECT && fatSectors.length < fatSectorCount && guard < 10000) {
    const data = readSector(difatSector);
    for (let index = 0; index < sectorSize / 4 - 1 && fatSectors.length < fatSectorCount; index += 1) {
      const sector = data.readUInt32LE(index * 4);
      if (sector !== FREESECT) fatSectors.push(sector);
    }
    difatSector = data.readUInt32LE(sectorSize - 4);
    guard += 1;
  }
  const fat = [];
  for (const sector of fatSectors) {
    const data = readSector(sector);
    for (let index = 0; index < sectorSize / 4; index += 1) fat.push(data.readUInt32LE(index * 4));
  }
  const chain = (start, table) => {
    const out = [];
    let sector = start;
    const seen = new Set();
    while (sector !== ENDOFCHAIN && sector !== FREESECT && sector < table.length && !seen.has(sector)) {
      seen.add(sector);
      out.push(sector);
      sector = table[sector];
    }
    return out;
  };
  const readChain = (start, size) => {
    const parts = chain(start, fat).map(readSector);
    return Buffer.concat(parts).subarray(0, size);
  };

  // Directory entries (128 bytes each).
  const dirData = Buffer.concat(chain(firstDirSector, fat).map(readSector));
  const entries = [];
  for (let offset = 0; offset + 128 <= dirData.length; offset += 128) {
    const nameLength = dirData.readUInt16LE(offset + 64);
    const type = dirData[offset + 66];
    if (type === 0 || nameLength < 2) continue;
    entries.push({
      name: dirData.subarray(offset, offset + nameLength - 2).toString('utf16le'),
      type,
      start: dirData.readUInt32LE(offset + 116),
      size: dirData.readUInt32LE(offset + 120),
    });
  }
  const root = entries.find((entry) => entry.type === 5);
  const miniStream = root !== undefined ? readChain(root.start, root.size) : Buffer.alloc(0);
  const miniFat = [];
  if (firstMiniFat !== ENDOFCHAIN && firstMiniFat !== FREESECT) {
    for (const sector of chain(firstMiniFat, fat)) {
      const data = readSector(sector);
      for (let index = 0; index < sectorSize / 4; index += 1) miniFat.push(data.readUInt32LE(index * 4));
    }
  }
  const streams = new Map();
  for (const entry of entries) {
    if (entry.type !== 2) continue;
    if (entry.size < miniCutoff) {
      const parts = chain(entry.start, miniFat).map((sector) => miniStream.subarray(sector * miniSectorSize, (sector + 1) * miniSectorSize));
      streams.set(entry.name, Buffer.concat(parts).subarray(0, entry.size));
    } else {
      streams.set(entry.name, readChain(entry.start, entry.size));
    }
  }
  return streams;
}

/**
 * Extract the main text of a Word 97–2003 document.
 * @param {Uint8Array} input
 * @returns {string}
 */
export function extractDocText(input) {
  const streams = readCompoundFile(input);
  const word = streams.get('WordDocument');
  if (word === undefined) throw new Error('这个 OLE 文件不是 Word 文档（可能是旧版 Excel/PowerPoint）');
  if (word.readUInt16LE(0) !== 0xa5ec) throw new Error('无法识别的 Word 文档版本（只支持 Word 97–2003）');
  const flags = word.readUInt16LE(0x0a);
  if ((flags & 0x0100) !== 0) throw new Error('这个 .doc 有密码保护，请先在 Word 里去掉密码或另存为 .docx');
  const table = streams.get((flags & 0x0200) !== 0 ? '1Table' : '0Table');
  if (table === undefined) throw new Error('Word 文档缺少表格流');

  // FibBase (32) → csw + fibRgW → cslw + fibRgLw → cbRgFcLcb + fibRgFcLcb.
  let cursor = 32;
  const csw = word.readUInt16LE(cursor);
  cursor += 2 + csw * 2;
  const cslw = word.readUInt16LE(cursor);
  const rgLw = cursor + 2;
  const ccpText = cslw > 3 ? word.readInt32LE(rgLw + 3 * 4) : Number.MAX_SAFE_INTEGER;
  cursor = rgLw + cslw * 4;
  const rgFcLcb = cursor + 2;
  const fcClx = word.readUInt32LE(rgFcLcb + 33 * 8);
  const lcbClx = word.readUInt32LE(rgFcLcb + 33 * 8 + 4);
  if (lcbClx === 0 || fcClx + lcbClx > table.length) throw new Error('Word 文档的文本索引损坏');

  // Clx: skip Prc entries (0x01), then the Pcdt (0x02) holds the PlcPcd.
  let at = fcClx;
  const end = fcClx + lcbClx;
  while (at < end && table[at] === 0x01) at += 3 + table.readUInt16LE(at + 1);
  if (table[at] !== 0x02) throw new Error('Word 文档的分段表损坏');
  const plcSize = table.readUInt32LE(at + 1);
  const plc = table.subarray(at + 5, at + 5 + plcSize);
  const pieces = Math.floor((plcSize - 4) / 12);
  const parts = [];
  let remaining = ccpText > 0 ? ccpText : Number.MAX_SAFE_INTEGER;
  for (let index = 0; index < pieces && remaining > 0; index += 1) {
    const cpStart = plc.readUInt32LE(index * 4);
    const cpEnd = plc.readUInt32LE((index + 1) * 4);
    const pcd = (pieces + 1) * 4 + index * 8;
    const fcRaw = plc.readUInt32LE(pcd + 2);
    const count = Math.min(cpEnd - cpStart, remaining);
    if (count <= 0) continue;
    const compressed = (fcRaw & 0x40000000) !== 0;
    if (compressed) {
      const offset = (fcRaw & 0x3fffffff) / 2;
      parts.push(decodeCp1252(word.subarray(offset, offset + count)));
    } else {
      parts.push(word.subarray(fcRaw, fcRaw + count * 2).toString('utf16le'));
    }
    remaining -= count;
  }
  return cleanWordText(parts.join(''));
}

/** Map Word control characters to plain text and drop field instructions. */
function cleanWordText(text) {
  let out = '';
  let depth = 0;
  const hidden = [];
  for (const char of text) {
    const code = char.codePointAt(0);
    if (code === 0x13) { depth += 1; hidden.push(true); continue; }
    if (code === 0x14) { if (hidden.length > 0) hidden[hidden.length - 1] = false; continue; }
    if (code === 0x15) { hidden.pop(); depth = Math.max(0, depth - 1); continue; }
    if (hidden.length > 0 && hidden[hidden.length - 1] === true) continue;
    if (code === 0x0d || code === 0x0b || code === 0x0c) out += '\n';
    else if (code === 0x07) out += '\t';
    else if (code === 0x09 || code === 0x0a) out += char;
    else if (code < 0x20 || code === 0x1e || code === 0x1f) continue;
    else out += char;
  }
  return out.replace(/\t\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const CP1252 = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021,
  0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018,
  0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc,
  0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

/** @param {Buffer} bytes */
function decodeCp1252(bytes) {
  let out = '';
  for (const byte of bytes) out += String.fromCharCode(CP1252[byte] ?? byte);
  return out;
}
