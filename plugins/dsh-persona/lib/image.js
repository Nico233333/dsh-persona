/**
 * Image helpers for avatar cropping. The Host never decodes pixels: it reads
 * the dimensions from the file header and plans the crop; the Client draws
 * the crop with a canvas (browsers decode every format we store).
 */

/**
 * Read width/height from a PNG, JPEG, GIF or WebP header.
 * @param {Uint8Array} data
 * @returns {{ width: number, height: number }|null}
 */
export function imageSize(data) {
  if (!(data instanceof Uint8Array) || data.length < 24) return null;
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  // PNG: IHDR is the first chunk.
  if (bytes.readUInt32BE(0) === 0x89504e47 && bytes.toString('latin1', 12, 16) === 'IHDR') {
    return positive(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  }
  // GIF: logical screen size.
  if (bytes.toString('latin1', 0, 3) === 'GIF') {
    return positive(bytes.readUInt16LE(6), bytes.readUInt16LE(8));
  }
  // WebP: VP8 (lossy), VP8L (lossless) or VP8X (extended).
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP' && bytes.length >= 30) {
    const kind = bytes.toString('latin1', 12, 16);
    if (kind === 'VP8 ') return positive(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
    if (kind === 'VP8L') {
      const bits = bytes.readUInt32LE(21);
      return positive((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
    }
    if (kind === 'VP8X') {
      return positive(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1);
    }
    return null;
  }
  // JPEG: walk markers to the first start-of-frame.
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) { offset += 1; continue; }
      const marker = bytes[offset + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
      const length = bytes.readUInt16BE(offset + 2);
      const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isFrame) return positive(bytes.readUInt16BE(offset + 7), bytes.readUInt16BE(offset + 5));
      offset += 2 + length;
    }
  }
  return null;
}

/** @param {number} width @param {number} height */
function positive(width, height) {
  return width > 0 && height > 0 ? { width, height } : null;
}

/**
 * Plan a square avatar crop from a character's normalized bounding box: the
 * square is as wide as the box (or as tall, for a wide box), anchored at the
 * top so it holds the head and shoulders of a standing figure, padded a little
 * and kept inside the image.
 * @param {{ x?: number, y?: number, width?: number, height?: number }} bbox normalized 0..1.
 * @param {number} width image width in pixels.
 * @param {number} height image height in pixels.
 * @returns {{ x: number, y: number, size: number }|null} pixel square, or null for an unusable box.
 */
export function avatarCrop(bbox, width, height) {
  if (bbox === null || typeof bbox !== 'object' || !(width > 0) || !(height > 0)) return null;
  const clamp01 = (value) => Math.min(1, Math.max(0, Number(value)));
  const bx = clamp01(bbox.x) * width;
  const by = clamp01(bbox.y) * height;
  const bw = Math.min(width - bx, clamp01(bbox.width) * width);
  const bh = Math.min(height - by, clamp01(bbox.height) * height);
  if (!(bw >= 8) || !(bh >= 8) || [bx, by, bw, bh].some((value) => !Number.isFinite(value))) return null;
  const side = Math.min(Math.round(Math.min(bw, bh) * 1.1), width, height);
  const centerX = bx + bw / 2;
  // Tall box: start slightly above its top edge; wide box: centre vertically.
  const top = bh > bw ? by - side * 0.05 : by + bh / 2 - side / 2;
  const x = Math.round(Math.min(width - side, Math.max(0, centerX - side / 2)));
  const y = Math.round(Math.min(height - side, Math.max(0, top)));
  return { x, y, size: side };
}
