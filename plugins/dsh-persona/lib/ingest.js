/**
 * Content-driven document import: sniff the bytes, then extract plain text.
 *
 * Supported families: plain/UTF-8 text, HTML/XML-ish markup, RTF, PDF (text
 * layer; scanned PDFs are reported with their page images), DOC (Word 97–2003),
 * DOCX, ODT, EPUB and ZIP bundles (ZIP64, password-protected) of importable files. The caller still
 * runs the extracted text through AI normalization — this module only answers
 * "what is in this file?".
 */
import { inflateRawSync, inflateSync } from 'node:zlib';
import { extractPngCardText } from './png.js';
import { extractDocxText } from './docx.js';
import { isZip, listZipEntries, readZipEntryData, ZipPasswordError } from './zip.js';
import { extractDocText, isCompoundFile } from './doc.js';

const IMAGE_MAGIC = [
  (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  (bytes) => bytes.subarray(0, 4).toString('latin1') === 'GIF8',
  (bytes) => bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP',
  (bytes) => bytes[0] === 0x42 && bytes[1] === 0x4d,
  (bytes) => bytes.subarray(4, 8).toString('latin1') === 'ftyp' && /avi[fs]/.test(bytes.subarray(8, 12).toString('latin1')),
];

const IMPORTABLE_ARCHIVE = /\.(md|markdown|txt|json|html?|rtf|docx?|odt|epub|pdf|png)$/i;

/**
 * Classify one uploaded file.
 * @param {Buffer|Uint8Array} input
 * @returns {{ kind: 'png', text: string|null, bytes: Buffer }
 *   | { kind: 'image' }
 *   | { kind: 'text', text: string, format: string }
 *   | { kind: 'bundle', files: Array<{ name: string, data: Buffer }> }
 *   | { kind: 'unsupported', reason: string }}
 */
export function extractDocument(input, options = {}) {
  try {
    return extractDocumentUnsafe(input, options);
  } catch (error) {
    if (error instanceof ZipPasswordError) return { kind: 'locked', code: error.code, reason: error.message };
    if (error?.code === 'pdf-scanned') return { kind: 'scanned', images: error.images ?? [], reason: error.message };
    throw error;
  }
}

/**
 * @param {Buffer|Uint8Array} input
 * @param {{ password?: string }} options
 */
function extractDocumentUnsafe(input, options) {
  const bytes = Buffer.from(input ?? new Uint8Array());
  if (bytes.length === 0) return { kind: 'unsupported', reason: '文件是空的' };
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { kind: 'png', text: extractPngCardText(bytes), bytes };
  }
  if (IMAGE_MAGIC.some((test) => bytes.length >= 12 && test(bytes))) return { kind: 'image' };
  if (bytes.subarray(0, 4).toString('latin1') === '%PDF') return { kind: 'text', text: pdfToText(bytes), format: 'pdf' };
  if (isCompoundFile(bytes)) {
    try {
      return { kind: 'text', text: extractDocText(bytes), format: 'doc' };
    } catch (error) {
      return { kind: 'unsupported', reason: String(error?.message ?? error) };
    }
  }
  if (isZip(bytes)) return zipFamily(bytes, options.password);
  const head = bytes.subarray(0, 4096).toString('latin1');
  if (head.replace(/^\s+/, '').startsWith('{\\rtf')) return { kind: 'text', text: rtfToText(bytes.toString('latin1')), format: 'rtf' };
  const lowerHead = head.toLowerCase();
  if (lowerHead.includes('<!doctype html') || lowerHead.includes('<html') || lowerHead.includes('<body')) {
    return { kind: 'text', text: htmlToText(bytes.toString('utf8')), format: 'html' };
  }
  const text = decodePlain(bytes);
  if (text === null) return { kind: 'unsupported', reason: '无法识别的二进制文件；文本、Office、PDF、HTML、RTF、ZIP 之外的格式请先转成文本' };
  return { kind: 'text', text, format: 'plain' };
}

/** @param {Buffer} bytes @returns {any} */
function zipFamily(bytes, password) {
  const entries = listZipEntries(bytes);
  const names = entries.map((entry) => entry.name);
  if (names.includes('word/document.xml')) {
    return { kind: 'text', text: extractDocxText(bytes, password), format: 'docx' };
  }
  if (names.includes('content.xml')) {
    const mimetype = readZipEntryData(bytes, entries.find((entry) => entry.name === 'mimetype') ?? { name: '', method: 0, compressedSize: 0, localOffset: 0 }, password);
    const isOdt = names.includes('mimetype') && mimetype !== null && mimetype.toString('utf8').includes('opendocument.text');
    if (isOdt || names.includes('META-INF/manifest.xml')) {
      const content = readZipEntryData(bytes, entries.find((entry) => entry.name === 'content.xml'), password);
      return { kind: 'text', text: odtToText(content.toString('utf8')), format: 'odt' };
    }
  }
  const hasEpub = names.some((name) => name.endsWith('.opf')) || names.includes('META-INF/container.xml');
  if (hasEpub) return { kind: 'text', text: epubToText(bytes, entries, password), format: 'epub' };
  const files = [];
  for (const entry of entries) {
    if (entry.name.endsWith('/') || entry.name.startsWith('__MACOSX/')) continue;
    if (!IMPORTABLE_ARCHIVE.test(entry.name) || entry.uncompressedSize > 8 * 1024 * 1024) continue;
    files.push({ name: entry.name.split('/').pop() ?? entry.name, data: readZipEntryData(bytes, entry, password) });
    if (files.length >= 12) break;
  }
  if (files.length === 0) {
    return { kind: 'unsupported', reason: 'ZIP 里没有可导入的文件（支持 md/txt/json/html/rtf/doc/docx/odt/epub/pdf/png）' };
  }
  return { kind: 'bundle', files };
}

/**
 * Decode a plain-text buffer, rejecting binary noise.
 * @param {Buffer} bytes
 * @returns {string|null}
 */
function decodePlain(bytes) {
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
  const bad = (text.match(/\uFFFD/g) ?? []).length;
  if (bad > Math.max(2, text.length * 0.02)) return null;
  if (text.includes('\u0000')) return null;
  return text;
}

/**
 * Strip HTML/XML markup into readable text.
 * @param {string} html
 * @returns {string}
 */
export function htmlToText(html) {
  const text = String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|section|article|pre|dd|dt)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '');
  return decodeEntities(text)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Convert ODT `content.xml` to paragraphs.
 * @param {string} xml
 * @returns {string}
 */
function odtToText(xml) {
  return decodeEntities(String(xml)
    .replace(/<\/text:(p|h)>/g, '\n')
    .replace(/<text:tab[^>]*\/>/g, '\t')
    .replace(/<text:line-break[^>]*\/>/g, '\n')
    .replace(/<text:s[^>]*\/>/g, ' ')
    .replace(/<[^>]+>/g, ''))
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Concatenate all XHTML chapters of an EPUB.
 * @param {Buffer} bytes
 * @param {Array<any>} entries
 * @returns {string}
 */
function epubToText(bytes, entries, password) {
  const chapters = entries.filter((entry) => /\.(xhtml|html?)$/i.test(entry.name) && !entry.name.startsWith('__MACOSX/'));
  if (chapters.length === 0) throw new Error('EPUB 里没有找到 XHTML 章节');
  return chapters.slice(0, 20)
    .map((entry) => htmlToText(readZipEntryData(bytes, entry, password).toString('utf8').replace(/<\?xml[^>]*\?>/g, '')))
    .filter((text) => text.length > 0)
    .join('\n\n');
}

/**
 * Extract the PDF text layer (FlateDecode streams + Tj/TJ operators).
 * Scanned PDFs and CID-only fonts yield no usable text and are reported.
 * @param {Buffer} bytes
 * @returns {string}
 */
function pdfToText(bytes) {
  const pdf = parsePdfObjects(bytes);
  const globalMap = buildPdfCMap([...pdf.objects.values()].map((object) => object.data).filter((data) => data !== null));
  const fonts = new Map();
  for (const [name, objectNumber] of pdf.fontNames) {
    const font = pdf.objects.get(objectNumber);
    const ref = /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(font?.dict ?? '');
    const cmapData = ref === null ? null : pdf.objects.get(Number(ref[1]))?.data ?? null;
    if (cmapData !== null) fonts.set(name, buildPdfCMap([cmapData]));
  }
  const contents = [...pdf.objects.values()]
    .map((object) => object.data)
    .filter((data) => data !== null && /(?:^|\s)BT\s[\s\S]*?\sET(?:\s|$)/.test(data));
  const text = contents.map((content) => pdfContentToText(content, globalMap, fonts))
    .join('\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (text.length < 20) {
    const pages = pdf.images.length;
    const error = new Error(pages > 0
      ? `这是扫描版 PDF（${pages} 张页面图片，没有文字层）。插件认不出图片里的字：可以把页面图片发到对话里，让模型看图后用 persona_save_draft 整理成草稿。`
      : 'PDF 里没有可提取的文本（可能是扫描件或特殊字体），请先转成 Word/纯文本再导入');
    error.code = pages > 0 ? 'pdf-scanned' : 'pdf-no-text';
    error.images = pdf.images;
    throw error;
  }
  return text;
}

/**
 * Index the objects of a PDF: dictionaries, inflated stream data (including
 * objects packed in object streams), font resource names and JPEG page images.
 * @param {Buffer} bytes
 * @returns {{ objects: Map<number, { dict: string, data: string|null }>, fontNames: Map<string, number>,
 *   images: Buffer[] }}
 */
function parsePdfObjects(bytes) {
  const raw = bytes.toString('latin1');
  const objects = new Map();
  const images = [];
  const objectRe = /(\d+)\s+\d+\s+obj\b([\s\S]*?)\bendobj/g;
  let match;
  while ((match = objectRe.exec(raw)) !== null) {
    const body = match[2];
    const streamAt = /stream\r?\n/.exec(body);
    if (streamAt === null) {
      objects.set(Number(match[1]), { dict: body, data: null });
      continue;
    }
    const dict = body.slice(0, streamAt.index);
    const streamEnd = body.lastIndexOf('endstream');
    let payload = body.slice(streamAt.index + streamAt[0].length, streamEnd < 0 ? body.length : streamEnd);
    payload = payload.replace(/\r?\n$/, '');
    const chunk = Buffer.from(payload, 'latin1');
    if (/\/Subtype\s*\/Image/.test(dict)) {
      if (/\/DCTDecode/.test(dict) && chunk[0] === 0xff && chunk[1] === 0xd8 && images.length < 40) images.push(chunk);
      objects.set(Number(match[1]), { dict, data: null });
      continue;
    }
    const inflated = /\/Filter/.test(dict) ? inflatePdfStream(chunk) : chunk;
    if (inflated === null && looksBinary(chunk)) {
      objects.set(Number(match[1]), { dict, data: null });
      continue;
    }
    const data = (inflated ?? chunk).toString('latin1');
    objects.set(Number(match[1]), { dict, data });
    // Object streams pack further objects: "num offset" pairs, then bodies at /First.
    if (/\/Type\s*\/ObjStm/.test(dict)) {
      const count = Number(/\/N\s+(\d+)/.exec(dict)?.[1] ?? 0);
      const first = Number(/\/First\s+(\d+)/.exec(dict)?.[1] ?? 0);
      const header = data.slice(0, first).trim().split(/\s+/).map(Number);
      for (let index = 0; index < count && index * 2 + 1 < header.length; index += 1) {
        const start = first + header[index * 2 + 1];
        const stop = index + 1 < count ? first + header[(index + 1) * 2 + 1] : data.length;
        if (!objects.has(header[index * 2])) objects.set(header[index * 2], { dict: data.slice(start, stop), data: null });
      }
    }
  }
  // Font resource names: inline `/Font << /F1 5 0 R >>` or `/Font 12 0 R`.
  const fontNames = new Map();
  const addPairs = (text) => {
    for (const pair of text.matchAll(/\/([^\s/<>[\]()]+)\s+(\d+)\s+\d+\s+R/g)) {
      if (!fontNames.has(pair[1])) fontNames.set(pair[1], Number(pair[2]));
    }
  };
  for (const object of objects.values()) {
    for (const inline of object.dict.matchAll(/\/Font\s*<<([\s\S]*?)>>/g)) addPairs(inline[1]);
    for (const ref of object.dict.matchAll(/\/Font\s+(\d+)\s+\d+\s+R/g)) addPairs(objects.get(Number(ref[1]))?.dict ?? '');
  }
  return { objects, fontNames, images };
}

/**
 * Inflate one PDF stream. FlateDecode is zlib-wrapped; some writers emit raw
 * deflate. A truncated tail (stream length off by a byte) is tolerated.
 * @param {Buffer} chunk
 * @returns {Buffer|null} null when the stream is not deflate data.
 */
function inflatePdfStream(chunk) {
  for (const inflate of [inflateSync, inflateRawSync]) {
    try {
      return inflate(chunk, { finishFlush: 2 /* Z_SYNC_FLUSH */ });
    } catch {
      /* try the next framing */
    }
  }
  return null;
}

/** @param {Buffer} chunk @returns {boolean} mostly non-text bytes. */
function looksBinary(chunk) {
  const sample = chunk.subarray(0, 512);
  let control = 0;
  for (const byte of sample) if (byte < 9 || (byte > 13 && byte < 32) || byte > 126) control += 1;
  return sample.length > 0 && control / sample.length > 0.3;
}

/**
 * Build a global glyph→Unicode map from PDF `/ToUnicode` CMaps. A single map
 * across fonts is enough for text import; collisions are rare in practice.
 * @param {string[]} streams inflated stream contents.
 * @returns {Map<string, string>}
 */
function buildPdfCMap(streams) {
  const map = new Map();
  const decodeUnicode = (hex) => {
    const bytes = Buffer.from(hex, 'hex');
    if (bytes.length === 0) return '';
    if (bytes.length % 2 === 0) {
      const swapped = Buffer.from(bytes);
      swapped.swap16();
      return swapped.toString('utf16le');
    }
    return String.fromCharCode(bytes[0]);
  };
  for (const content of streams) {
    const bfcharRe = /beginbfchar([\s\S]*?)endbfchar/g;
    let bfchar;
    while ((bfchar = bfcharRe.exec(content)) !== null) {
      const pairRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
      let pair;
      while ((pair = pairRe.exec(bfchar[1])) !== null) {
        map.set(pair[1].toUpperCase(), decodeUnicode(pair[2]));
      }
    }
    const rangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
    let range;
    while ((range = rangeRe.exec(content)) !== null) {
      const lineRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([^\]]*)\])/g;
      let line;
      while ((line = lineRe.exec(range[1])) !== null) {
        const start = Number.parseInt(line[1], 16);
        const end = Number.parseInt(line[2], 16);
        const width = line[1].length;
        if (line[3] !== undefined) {
          const base = decodeUnicode(line[3]).codePointAt(0) ?? 0;
          for (let code = start; code <= end && code - start < 512; code += 1) {
            map.set(code.toString(16).toUpperCase().padStart(width, '0'), String.fromCodePoint(base + code - start));
          }
        } else {
          const targets = [...line[4].matchAll(/<([0-9A-Fa-f]+)>/g)].map((item) => item[1]);
          targets.forEach((hex, index) => {
            if (start + index > end) return;
            map.set((start + index).toString(16).toUpperCase().padStart(width, '0'), decodeUnicode(hex));
          });
        }
      }
    }
  }
  return map;
}

/** @param {string} content @param {Map<string, string>} cmap @returns {string} */
function pdfContentToText(content, globalMap, fonts = new Map()) {
  let out = '';
  let cmap = globalMap;
  const tokenRe = /\/([^\s/<>[\]()]+)\s+[-\d.]+\s+Tf|\((?:\\[\s\S]|[^\\()])*\)|<[0-9A-Fa-f\s]+>|\[[^\]]*\]\s*(?:TJ|'|")|T\*|Td|TD|ET/g;
  const literal = (text) => {
    const plain = pdfLiteral(text);
    // A font with a one-byte ToUnicode map: decode each byte through it.
    if (cmap !== globalMap && [...cmap.keys()].some((key) => key.length === 2)) {
      let decoded = '';
      for (const char of plain) decoded += cmap.get(char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')) ?? char;
      return decoded;
    }
    return plain;
  };
  let match;
  while ((match = tokenRe.exec(content)) !== null) {
    const token = match[0];
    if (match[1] !== undefined) {
      cmap = fonts.get(match[1]) ?? globalMap;
    } else if (token.startsWith('(')) {
      out += literal(token.slice(1, -1));
    } else if (token.startsWith('<')) {
      const hex = token.slice(1, -1).replace(/\s+/g, '');
      out += decodeHexString(hex, cmap);
    } else if (token.startsWith('[')) {
      const inner = token.replace(/\s*(?:TJ|'|")\s*$/, '');
      const stringRe = /\((?:\\[\s\S]|[^\\()])*\)/g;
      let stringMatch;
      while ((stringMatch = stringRe.exec(inner)) !== null) out += literal(stringMatch[0].slice(1, -1));
      // TJ arrays may also hold hex strings.
      for (const hexMatch of inner.matchAll(/<([0-9A-Fa-f\s]+)>/g)) out += decodeHexString(hexMatch[1], cmap);
    } else if (token === 'T*' || token === 'Td' || token === 'TD' || token === 'ET') {
      out += '\n';
    }
  }
  return out;
}

/**
 * Decode a hex string through a ToUnicode map. Codes are 1 or 2 bytes
 * depending on the font: prefer a 2-byte match, fall back to a 1-byte one.
 * @param {string} hexText
 * @param {Map<string, string>} cmap
 */
function decodeHexString(hexText, cmap) {
  const hex = hexText.replace(/\s+/g, '');
  let decoded = '';
  let index = 0;
  while (index + 2 <= hex.length) {
    const wide = index + 4 <= hex.length ? cmap.get(hex.slice(index, index + 4).toUpperCase()) : undefined;
    if (wide !== undefined) { decoded += wide; index += 4; continue; }
    const narrow = cmap.get(hex.slice(index, index + 2).toUpperCase());
    if (narrow !== undefined) { decoded += narrow; index += 2; continue; }
    index += hex.length % 4 === 0 ? 4 : 2;
  }
  return decoded;
}

/** @param {string} value @returns {string} */
function pdfLiteral(value) {
  return value.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (whole, escape) => {
    const simple = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' };
    if (escape.length > 1 || simple[escape] === undefined) return String.fromCharCode(parseInt(escape, 8));
    return simple[escape];
  });
}

/**
 * Convert RTF to plain text (control words stripped, hex escapes decoded).
 * @param {string} rtf latin1-decoded RTF source
 * @returns {string}
 */
function rtfToText(rtf) {
  const codepage = /\\ansicpg(\d+)/.exec(rtf)?.[1];
  const marked = rtf.replace(/\\'([0-9a-fA-F]{2})/g, (whole, hex) => `\uE000${hex}\uE001`);
  const stripped = marked
    .replace(/\\u(-?\d+)\s?\??/g, (whole, code) => {
      const value = Number.parseInt(code, 10);
      return String.fromCharCode(value < 0 ? value + 65536 : value);
    })
    .replace(/\\par[d]?\b/g, '\n')
    .replace(/\\line\b/g, '\n')
    .replace(/\\tab\b/g, '\t')
    .replace(/\\[a-zA-Z]+-?\d*\s?/g, '')
    .replace(/[{}]/g, '')
    .replace(/\\[^a-zA-Z]/g, (whole) => whole.slice(1));
  return decodeRtfBytes(stripped, codepage);
}

/**
 * Decode `\'hh` runs using the document code page (GBK when ansicpg=936).
 * @param {string} text
 * @param {string|undefined} codepage
 * @returns {string}
 */
function decodeRtfBytes(text, codepage) {
  return text.replace(/(?:\uE000([0-9a-fA-F]{2})\uE001)+/g, (run) => {
    const bytes = [...run.matchAll(/\uE000([0-9a-fA-F]{2})\uE001/g)].map((match) => Number.parseInt(match[1], 16));
    try {
      return new TextDecoder(codepage === '936' ? 'gbk' : 'windows-1252').decode(Uint8Array.from(bytes));
    } catch {
      return String.fromCharCode(...bytes);
    }
  });
}

/**
 * Decode named and numeric HTML entities.
 * @param {string} text
 * @returns {string}
 */
function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (whole, entity) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    if (entity.startsWith('#')) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”' };
    return named[entity] ?? whole;
  });
}
