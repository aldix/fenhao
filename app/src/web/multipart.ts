/**
 * `multipart/form-data`, for the one form that uploads a file (CSV import).
 *
 * Every other form is urlencoded and capped at 64 KB (server.ts). A file
 * cannot travel urlencoded -- the browser sends only its name -- and a Big5
 * bank export has to arrive as the bytes it is, so the decoding can be chosen
 * on this side. The cap here is per route and still bounded (MAX_CSV_BYTES):
 * past it the read stops and the caller answers 413.
 */
import type { IncomingMessage } from 'node:http';
import { t } from '../i18n/index.js';

export class UploadTooLarge extends Error {
  constructor() {
    super('upload too large');
  }
}

export interface Multipart {
  fields: URLSearchParams;
  files: Map<string, { filename: string; data: Buffer }>;
}

export function readRaw(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length'] ?? 0) > max) {
      reject(new UploadTooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on('data', (c: Buffer) => {
      if (done) return;
      size += c.length;
      if (size > max) {
        done = true;
        reject(new UploadTooLarge());
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (e) => {
      if (done) return;
      done = true;
      reject(e);
    });
  });
}

/** Split a multipart body. Throws on a missing boundary or a malformed part. */
export function parseMultipart(contentType: string | undefined, body: Buffer): Multipart {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType ?? '');
  const boundary = m?.[1] ?? m?.[2];
  if (!/^multipart\/form-data/i.test(contentType ?? '') || !boundary) throw new Error(t('不是檔案上傳表單'));
  const delim = Buffer.from(`--${boundary}`);
  const fields = new URLSearchParams();
  const files = new Map<string, { filename: string; data: Buffer }>();
  let pos = body.indexOf(delim);
  if (pos < 0) throw new Error(t('上傳內容不完整'));
  for (;;) {
    pos += delim.length;
    // `--` after the boundary ends the body.
    if (body[pos] === 0x2d && body[pos + 1] === 0x2d) break;
    if (body[pos] === 0x0d && body[pos + 1] === 0x0a) pos += 2;
    const headEnd = body.indexOf('\r\n\r\n', pos);
    if (headEnd < 0) throw new Error(t('上傳內容不完整'));
    const head = body.subarray(pos, headEnd).toString('utf8');
    const next = body.indexOf(delim, headEnd + 4);
    if (next < 0) throw new Error(t('上傳內容不完整'));
    // The part's data ends with the CRLF that precedes the next boundary.
    const data = body.subarray(headEnd + 4, next - 2);
    const disp = /content-disposition:[^\r\n]*/i.exec(head)?.[0] ?? '';
    const name = /\bname="([^"]*)"/i.exec(disp)?.[1];
    const filename = /\bfilename="([^"]*)"/i.exec(disp)?.[1];
    if (name !== undefined) {
      if (filename !== undefined) files.set(name, { filename, data: Buffer.from(data) });
      else fields.append(name, data.toString('utf8'));
    }
    pos = next;
  }
  return { fields, files };
}
