/**
 * The page script and stylesheets, as same-origin files.
 *
 * They used to be inlined into every page, which forced the Content Security
 * Policy to allow `'unsafe-inline'` scripts: an escaping bug anywhere would have
 * run as script. Served from here, the CSP says `script-src 'self'` and an
 * injected `<script>` or `onclick=` is refused by the browser (security.ts).
 *
 * Like the PWA files they hold nothing of the ledger's, so they are served
 * after the Host allow-list but before the passcode check: the login page needs
 * its stylesheet before anyone is signed in.
 *
 * URLs carry a hash of the content (`assetUrl`), so a browser can keep a file
 * for a year and still never run an old script against a new page. A request
 * without the current hash is answered too, revalidated by ETag.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const STATIC_DIR = join(dirname(fileURLToPath(import.meta.url)), 'static');

const TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

/** Path -> file in web/static. Only these are served; nothing from the request reaches the file system. */
const FILES: Record<string, string> = {
  '/static/app.js': 'app.js',
  '/static/app.css': 'app.css',
  '/static/login.css': 'login.css',
  '/static/offline.css': 'offline.css',
};

interface Loaded {
  body: Buffer;
  type: string;
  hash: string;
}

const cache = new Map<string, Loaded>();

function load(path: string): Loaded | null {
  const name = FILES[path];
  if (!name) return null;
  let hit = cache.get(path);
  if (!hit) {
    const body = readFileSync(join(STATIC_DIR, name));
    hit = {
      body,
      type: TYPES[name.slice(name.lastIndexOf('.'))] ?? 'application/octet-stream',
      hash: createHash('sha256').update(body).digest('hex').slice(0, 12),
    };
    cache.set(path, hit);
  }
  return hit;
}

/** `/static/app.js?v=<hash>`: the URL pages reference. */
export function assetUrl(path: keyof typeof FILES | string): string {
  const a = load(path);
  if (!a) throw new Error(`unknown asset ${path}`);
  return `${path}?v=${a.hash}`;
}

export const ASSET_PATHS = Object.keys(FILES);

/** Serve a static asset for a GET/HEAD; false when the path is not one. */
export function serveAsset(req: IncomingMessage, path: string, query: URLSearchParams, res: ServerResponse): boolean {
  const method = req.method;
  if (method !== 'GET' && method !== 'HEAD') return false;
  const a = load(path);
  if (!a) return false;
  const etag = `"${a.hash}"`;
  const headers: Record<string, string | number> = {
    'content-type': a.type,
    etag,
    // The hashed URL never changes content; an unhashed one must be revalidated.
    'cache-control': query.get('v') === a.hash ? 'public, max-age=31536000, immutable' : 'no-cache',
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  headers['content-length'] = a.body.length;
  res.writeHead(200, headers);
  res.end(method === 'HEAD' ? undefined : a.body);
  return true;
}
