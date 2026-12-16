/**
 * One file out of a ZIP archive, with Node's own zlib: the Federal Reserve's H.10
 * file is the only ZIP this app reads. Anything unusual (ZIP64, encryption, another
 * compression method, a size or checksum that does not match) is an error, never a
 * partial or altered file.
 */
import { inflateRawSync } from 'node:zlib';

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

/** zlib.crc32 exists from Node 22.2 on only. */
export function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function unzipEntry(zip: Buffer, name: string, maxBytes: number): Buffer {
  const bad = (why: string) => new Error(`ZIP: ${why}`);
  // The end record is the last thing in the file, before a comment of at most 64 KB.
  let end = zip.length - 22;
  const floor = Math.max(0, end - 0xffff);
  while (end >= floor && zip.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < floor) throw bad('not an archive, or cut off');
  try {
    const directory = zip.readUInt32LE(end + 16);
    let at = directory;
    for (let left = zip.readUInt16LE(end + 10); left > 0; left--) {
      if (zip.readUInt32LE(at) !== 0x02014b50) throw bad('broken directory');
      const flags = zip.readUInt16LE(at + 8);
      const method = zip.readUInt16LE(at + 10);
      const crc = zip.readUInt32LE(at + 16);
      const packed = zip.readUInt32LE(at + 20);
      const size = zip.readUInt32LE(at + 24);
      const nameLength = zip.readUInt16LE(at + 28);
      const local = zip.readUInt32LE(at + 42);
      if (zip.toString('utf8', at + 46, at + 46 + nameLength) === name) {
        if (flags & 1) throw bad(`${name} is encrypted`);
        if (method !== 0 && method !== 8) throw bad(`${name} uses compression method ${method}`);
        if (size > maxBytes) throw bad(`${name} is larger than expected (${size} bytes)`);
        // The entry's own header has to describe the same file.
        const localName = zip.toString('utf8', local + 30, local + 30 + zip.readUInt16LE(local + 26));
        if (zip.readUInt32LE(local) !== 0x04034b50 || zip.readUInt16LE(local + 8) !== method || localName !== name)
          throw bad(`${name} does not match the directory`);
        const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
        if (start + packed > directory) throw bad(`${name} is cut off`);
        const body = zip.subarray(start, start + packed);
        const out = method === 0 ? body : inflateRawSync(body, { maxOutputLength: maxBytes });
        if (out.length !== size) throw bad(`${name} is incomplete`);
        if (crc32(out) !== crc) throw bad(`${name} is damaged (checksum)`);
        return out;
      }
      at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    }
  } catch (e) {
    if (e instanceof RangeError) throw bad('broken directory');
    throw e;
  }
  throw bad(`no ${name} in the archive`);
}
