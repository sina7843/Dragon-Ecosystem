/**
 * Drops embedded metadata (EXIF/GPS, XMP, comments, text) from an uploaded image, so a
 * phone photo does not publish where it was taken. Works on the container structure only:
 * the pixels are never decoded or re-encoded.
 *
 * Structure that cannot be parsed is copied through unchanged. This is a privacy measure
 * for real photos, not a validator.
 */
export function stripImageMetadata(bytes: Buffer, contentType: string): Buffer {
  switch (contentType) {
    case 'image/jpeg':
      return stripJpeg(bytes);
    case 'image/png':
      return stripPng(bytes);
    case 'image/webp':
      return stripWebp(bytes);
    default:
      return bytes;
  }
}

/** Reads the EXIF orientation (1-8); 1 means upright and is also the fallback. */
function exifOrientation(segment: Buffer): number {
  // FF E1, length, "Exif\0\0", then a TIFF header whose offsets are relative to itself.
  const tiff = segment.subarray(10);
  if (segment.toString('latin1', 4, 10) !== 'Exif\0\0' || tiff.length < 8) return 1;
  const little = tiff.toString('latin1', 0, 2) === 'II';
  const u16 = (at: number): number => (at + 2 > tiff.length ? 0 : little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const ifd = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  for (let i = 0; i < u16(ifd); i += 1) {
    const entry = ifd + 2 + i * 12;
    if (u16(entry) !== 0x0112) continue;
    const value = u16(entry + 8);
    return value >= 1 && value <= 8 ? value : 1;
  }
  return 1;
}

/** A complete EXIF segment holding the orientation tag and nothing else. */
function orientationSegment(orientation: number): Buffer {
  return Buffer.from([
    0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // APP1, length 34, "Exif\0\0"
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // big-endian TIFF, first IFD at 8
    0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00, // one SHORT
    0x00, 0x00, 0x00, 0x00 // no further IFD
  ]);
}

function stripJpeg(bytes: Buffer): Buffer {
  const out: Buffer[] = [bytes.subarray(0, 2)];
  let at = 2;
  while (at + 4 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1] as number;
    if (marker === 0xff) {
      at += 1; // fill byte
      continue;
    }
    // End of image. Phones append a video or a second photo, with its own EXIF, after it.
    if (marker === 0xd9) break;
    let end = at + 2 + bytes.readUInt16BE(at + 2);
    if (end > bytes.length) return Buffer.concat([...out, bytes.subarray(at)]);
    if (marker === 0xda) {
      // Entropy-coded data runs to the next marker that is not a stuffed FF or a restart.
      while (end + 1 < bytes.length && !(bytes[end] === 0xff && !isScanData(bytes[end + 1] as number))) end += 1;
      if (end + 1 >= bytes.length) end = bytes.length;
    }
    const segment = bytes.subarray(at, end);
    if (marker === 0xe1) {
      // Browsers rotate by this tag, so dropping it would turn portrait photos sideways.
      const orientation = exifOrientation(segment);
      if (orientation !== 1) out.push(orientationSegment(orientation));
    } else if (!isJpegMetadata(marker, segment)) {
      out.push(segment);
    }
    at = end;
  }
  // Anything but a clean end is structure this does not understand: keep it as it was.
  const ended = bytes[at] === 0xff && bytes[at + 1] === 0xd9;
  return Buffer.concat([...out, ended ? bytes.subarray(at, at + 2) : bytes.subarray(at)]);
}

function isScanData(next: number): boolean {
  return next === 0x00 || (next >= 0xd0 && next <= 0xd7);
}

/** APPn and comment segments, except the ones decoders need: JFIF, ICC colour, Adobe. */
function isJpegMetadata(marker: number, segment: Buffer): boolean {
  if (marker === 0xfe) return true;
  if (marker < 0xe0 || marker > 0xef || marker === 0xe0 || marker === 0xee) return false;
  return !(marker === 0xe2 && segment.toString('latin1', 4, 15) === 'ICC_PROFILE');
}

const PNG_METADATA = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);

function stripPng(bytes: Buffer): Buffer {
  const out: Buffer[] = [bytes.subarray(0, 8)];
  let at = 8;
  while (at + 12 <= bytes.length) {
    const type = bytes.toString('latin1', at + 4, at + 8);
    const end = at + 12 + bytes.readUInt32BE(at);
    if (end > bytes.length) break;
    if (!PNG_METADATA.has(type)) out.push(bytes.subarray(at, end));
    at = end;
    if (type === 'IEND') return Buffer.concat(out);
  }
  return Buffer.concat([...out, bytes.subarray(at)]);
}

function stripWebp(bytes: Buffer): Buffer {
  const out: Buffer[] = [Buffer.from(bytes.subarray(0, 12))];
  let at = 12;
  while (at + 8 <= bytes.length) {
    const type = bytes.toString('latin1', at, at + 4);
    const size = bytes.readUInt32LE(at + 4);
    const end = at + 8 + size + (size % 2); // chunks are padded to an even length
    if (end > bytes.length) break;
    if (type !== 'EXIF' && type !== 'XMP ') {
      const chunk = Buffer.from(bytes.subarray(at, end));
      // VP8X announces which optional chunks follow; clear its EXIF and XMP flags.
      if (type === 'VP8X' && size > 0) chunk[8] = (chunk[8] as number) & ~0x0c;
      out.push(chunk);
    }
    at = end;
  }
  if (at === 12) return bytes;
  const result = Buffer.concat([...out, bytes.subarray(at)]);
  result.writeUInt32LE(result.length - 8, 4);
  return result;
}
