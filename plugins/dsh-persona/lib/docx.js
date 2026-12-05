/**
 * Minimal .docx text extraction built on the shared ZIP reader.
 *
 * A .docx is a ZIP archive; the body lives in `word/document.xml`. WordprocessingML
 * is converted to paragraphs without pulling in an XML or archive dependency.
 */
import { isZip, readZipEntry } from './zip.js';

/** @param {Buffer|Uint8Array} buffer @returns {boolean} */
export function isDocx(buffer) {
  return isZip(buffer);
}

/**
 * Extract the plain text of a .docx file.
 * @param {Buffer|Uint8Array} buffer
 * @returns {string}
 */
export function extractDocxText(buffer, password) {
  const xml = readZipEntry(buffer, 'word/document.xml', password);
  if (xml === null) throw new Error('.docx 里没有 word/document.xml');
  return wordXmlToText(xml.toString('utf8'));
}

/**
 * Turn WordprocessingML into readable paragraphs/lines.
 * @param {string} xml
 * @returns {string}
 */
export function wordXmlToText(xml) {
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
