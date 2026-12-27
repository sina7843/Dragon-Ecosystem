import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { stripImageMetadata } from './metadata.ts';

/** Metadata must go, pixels and orientation must stay, and odd input must come back intact. */

const GPS = 'GPS 35.6892N 51.3890E';

function jpegSegment(marker: number, payload: Buffer): Buffer {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

/** Little-endian EXIF as phones write it: an orientation tag followed by a location. */
function exif(orientation: number): Buffer {
  const tiff = Buffer.alloc(26);
  tiff.write('II*\0', 0, 'latin1');
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x0112, 10);
  tiff.writeUInt16LE(3, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt16LE(orientation, 18);
  return jpegSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff, Buffer.from(GPS)]));
}

const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);
const JFIF = jpegSegment(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1'));
const ICC = jpegSegment(0xe2, Buffer.from('ICC_PROFILE\0\x01\x01colour', 'latin1'));
// A stuffed FF and a restart marker, neither of which ends the scan.
const SCAN = Buffer.concat([jpegSegment(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56])]);
const pixels = Buffer.concat([JFIF, ICC, SCAN]);

describe('JPEG', () => {
  test('location, XMP, and comments are removed while the image data is untouched', () => {
    const photo = Buffer.concat([SOI, JFIF, exif(1), jpegSegment(0xe1, Buffer.from(`http://ns.adobe.com/xap/1.0/\0${GPS}`)), jpegSegment(0xfe, Buffer.from(GPS)), ICC, SCAN, EOI]);
    assert.deepEqual(stripImageMetadata(photo, 'image/jpeg'), Buffer.concat([SOI, pixels, EOI]));
  });

  test('the orientation survives, without the location beside it', () => {
    const stripped = stripImageMetadata(Buffer.concat([SOI, exif(6), pixels, EOI]), 'image/jpeg');
    assert.equal(stripped.includes(GPS), false);
    const at = stripped.indexOf('Exif\0\0', 0, 'latin1');
    assert.notEqual(at, -1, 'the orientation segment is missing');
    // Big-endian IFD: one entry, tag 0x0112, value 6.
    assert.equal(stripped.readUInt16BE(at + 16), 0x0112);
    assert.equal(stripped.readUInt16BE(at + 24), 6);
    // Stripping again changes nothing, so re-uploads still deduplicate.
    assert.deepEqual(stripImageMetadata(stripped, 'image/jpeg'), stripped);
  });

  test('a second photo or video appended after the end is dropped', () => {
    const image = Buffer.concat([SOI, pixels, EOI]);
    assert.deepEqual(stripImageMetadata(Buffer.concat([image, SOI, exif(1), EOI]), 'image/jpeg'), image);
  });
});

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
}

test('PNG: EXIF, text, and trailing bytes are removed, other chunks are kept in order', () => {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const header = pngChunk('IHDR', Buffer.alloc(13));
  const data = pngChunk('IDAT', deflateSync(Buffer.alloc(4)));
  const end = pngChunk('IEND', Buffer.alloc(0));
  const text = ['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME'].map((type) => pngChunk(type, Buffer.from(GPS)));
  assert.deepEqual(
    stripImageMetadata(Buffer.concat([signature, header, ...text, data, end, Buffer.from(GPS)]), 'image/png'),
    Buffer.concat([signature, header, data, end])
  );
});

function webpChunk(type: string, data: Buffer): Buffer {
  const size = Buffer.alloc(4);
  size.writeUInt32LE(data.length);
  return Buffer.concat([Buffer.from(type, 'latin1'), size, data, Buffer.alloc(data.length % 2)]);
}
function webp(...chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks]);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length);
  return Buffer.concat([Buffer.from('RIFF', 'latin1'), size, body]);
}

test('WebP: EXIF and XMP are removed and the header no longer announces them', () => {
  const image = webpChunk('VP8L', Buffer.from([1, 2, 3]));
  const extended = (flags: number) => webpChunk('VP8X', Buffer.from([flags, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
  assert.deepEqual(
    // 0x10 is the alpha flag, which has to stay.
    stripImageMetadata(webp(extended(0x10 | 0x08 | 0x04), image, webpChunk('EXIF', Buffer.from(GPS)), webpChunk('XMP ', Buffer.from(GPS))), 'image/webp'),
    webp(extended(0x10), image)
  );
});

test('truncated or unparseable input is returned unchanged', () => {
  const samples: Array<[string, Buffer]> = [
    ['image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x10, 0x20, 0x30])],
    ['image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])],
    ['image/webp', Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP', 'latin1'), Buffer.from([0x11, 0x22])])]
  ];
  for (const [type, bytes] of samples) assert.deepEqual(stripImageMetadata(bytes, type), bytes);
});
