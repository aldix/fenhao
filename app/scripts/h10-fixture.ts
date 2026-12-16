/** A made-up H.10 release file: the Board's SDMX layout, zipped the way it is served. */
import { deflateRawSync } from 'node:zlib';
import { crc32 } from '../src/unzip.js';

/** `null` is a day without a rate: the file carries it as status ND, value -9999. */
export type Series = Record<string, Array<[date: string, value: string | null]>>;

export function h10Xml(series: Series): string {
  const one = ([id, obs]: [string, Series[string]]) =>
    `<kf:Series CURRENCY="NA" FREQ="9" FX="XXX" SERIES_NAME="${id}" UNIT="Number" UNIT_MULT="1">\n` +
    `<frb:Annotations><common:Annotation><common:AnnotationText>${id}</common:AnnotationText></common:Annotation></frb:Annotations>\n` +
    obs.map(([d, v]) => `<frb:Obs OBS_STATUS="${v === null ? 'ND' : 'A'}" OBS_VALUE="${v ?? '-9999'}" TIME_PERIOD="${d}" />`).join('\n') +
    '\n</kf:Series>';
  return `<?xml version="1.0" encoding="UTF-8"?>\n<message:MessageGroup><frb:DataSet id="H10">\n${Object.entries(series).map(one).join('\n')}\n</frb:DataSet></message:MessageGroup>`;
}

/** `stored` keeps the entries uncompressed, so a test can change one byte of the text. */
export function zip(files: Record<string, string>, stored = false): Buffer {
  const locals: Buffer[] = [];
  const entries: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const body = stored ? Buffer.from(text) : deflateRawSync(Buffer.from(text));
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(stored ? 0 : 8, 4);
    common.writeUInt32LE(crc32(Buffer.from(text)), 10);
    common.writeUInt32LE(body.length, 14);
    common.writeUInt32LE(Buffer.byteLength(text), 18);
    common.writeUInt16LE(Buffer.byteLength(name), 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), common, Buffer.from(name), body]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    entries.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x00', 'latin1'), common, tail, Buffer.from(name)]));
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(entries);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

export const h10Zip = (series: Series): Buffer => zip({ 'H10_H10.xsd': '<xs:schema/>', 'H10_data.xml': h10Xml(series) });
