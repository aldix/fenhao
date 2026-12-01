/**
 * Installable web app: manifest, icons, a service worker and its offline page.
 *
 * All of it is static and holds nothing of the ledger's, so it is served before
 * the passcode check (a browser fetches the manifest and icons without the
 * session cookie) but after the Host allow-list. Everything is same-origin, so
 * the CSP's `default-src 'self'` / `script-src 'self'` already cover the
 * manifest and the worker.
 *
 * The service worker caches ONLY these static files. Ledger pages and
 * downloads are financial data that must be current: navigations always go to
 * the network, are never stored, and when the network is unreachable the
 * worker answers with the offline page instead of a stale copy of the ledger.
 *
 * Icons: the abacus mark from the favicon (static/icon.svg). The PNGs were
 * rendered from the two SVGs with headless Chrome at 192, 512 and 180 (the
 * apple-touch icon, full-bleed like the maskable one); re-render them if the
 * mark changes.
 */
import { readFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { htmlLang, t } from '../i18n/index.js';

const STATIC_DIR = join(dirname(fileURLToPath(import.meta.url)), 'static');

/** Light and dark `--plane` from the layout's tokens: the header's background. */
export const THEME_LIGHT = '#f9f9f7';
export const THEME_DARK = '#0d0d0d';

/** Bump when any cached file changes, so installed workers drop the old copies. */
const CACHE = 'fenhao-static-v2';
export const OFFLINE_PATH = '/offline.html';

/**
 * In the ledger's UI language, like the pages. An installed app keeps the
 * manifest and offline page it was installed with until CACHE is bumped, so a
 * language change reaches the offline page after the next worker update.
 */
export const manifest = () => ({
  name: t('Fenhao 分毫'),
  short_name: t('分毫'),
  description: t('自架的資產帳本：每一筆、每一年，分毫不差。'),
  lang: htmlLang(),
  dir: 'ltr',
  id: '/',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  background_color: THEME_LIGHT,
  theme_color: THEME_LIGHT,
  icons: [
    { src: '/icons/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
    { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
  shortcuts: [
    { name: t('快速記帳'), short_name: t('記帳'), url: '/quick', icons: [{ src: '/icons/icon-192.png', sizes: '192x192' }] },
    { name: t('總覽'), url: '/', icons: [{ src: '/icons/icon-192.png', sizes: '192x192' }] },
  ],
});

/** Files the worker precaches: the offline page and what the manifest names. */
const PRECACHE = [OFFLINE_PATH, '/static/offline.css', '/manifest.webmanifest', '/icons/icon.svg', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-maskable-512.png', '/icons/apple-touch-icon.png'];

export const SERVICE_WORKER = `// Fenhao service worker. Caches static files only; ledger pages are never stored.
'use strict';
const CACHE = ${JSON.stringify(CACHE)};
const STATIC = ${JSON.stringify(PRECACHE)};
const OFFLINE = ${JSON.stringify(OFFLINE_PATH)};

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(STATIC)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Static files: cache first (they change only with a new CACHE name).
  if (STATIC.includes(url.pathname)) {
    e.respondWith(caches.match(url.pathname).then((hit) => hit || fetch(req)));
    return;
  }
  // Pages: always the network, never cached. Offline, say so instead of
  // showing an old copy of the ledger as if it were current.
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).catch(() => caches.match(OFFLINE)));
  }
  // Everything else (downloads, refresh polling) goes to the network untouched.
});
`;

export const offlineHtml = () => `<!doctype html>
<html lang="${htmlLang()}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>${t('離線')} · ${t('分毫')}</title>
<link rel="icon" href="/icons/icon.svg">
<link rel="stylesheet" href="/static/offline.css">
</head>
<body><main>
<img src="/icons/icon.svg" alt="">
<h1>${t('你目前離線')}</h1>
<p>${t('連不到分毫的伺服器。帳本的內容不會存在這台裝置上，所以要等連上線才看得到、記得了。')}</p>
<a href="/">${t('重新連線')}</a>
</main></body></html>
`;

interface Asset {
  type: string;
  body: () => Buffer | string;
  cache: string;
}

const file = (name: string) => () => readFileSync(join(STATIC_DIR, name));
const DAY = 'public, max-age=86400';

const ASSETS: Record<string, Asset> = {
  '/manifest.webmanifest': { type: 'application/manifest+json', body: () => JSON.stringify(manifest()), cache: DAY },
  // no-cache: the browser revalidates the worker itself on every navigation anyway,
  // and a stale worker is the one thing that could keep serving old behaviour.
  '/sw.js': { type: 'text/javascript; charset=utf-8', body: () => SERVICE_WORKER, cache: 'no-cache' },
  [OFFLINE_PATH]: { type: 'text/html; charset=utf-8', body: () => offlineHtml(), cache: 'no-cache' },
  '/icons/icon.svg': { type: 'image/svg+xml', body: file('icon.svg'), cache: DAY },
  '/icons/icon-192.png': { type: 'image/png', body: file('icon-192.png'), cache: DAY },
  '/icons/icon-512.png': { type: 'image/png', body: file('icon-512.png'), cache: DAY },
  '/icons/icon-maskable-512.png': { type: 'image/png', body: file('icon-maskable-512.png'), cache: DAY },
  '/icons/apple-touch-icon.png': { type: 'image/png', body: file('apple-touch-icon.png'), cache: DAY },
  // iOS asks for this path on its own when a page is added to the home screen.
  '/apple-touch-icon.png': { type: 'image/png', body: file('apple-touch-icon.png'), cache: DAY },
};

export const PWA_PATHS = Object.keys(ASSETS);

/** Serve a PWA asset for a GET/HEAD; false when the path is not one. */
export function servePwa(method: string | undefined, path: string, res: ServerResponse): boolean {
  const a = ASSETS[path];
  if (!a || (method !== 'GET' && method !== 'HEAD')) return false;
  const body = a.body();
  res.writeHead(200, { 'content-type': a.type, 'cache-control': a.cache, 'content-length': Buffer.byteLength(body) });
  res.end(method === 'HEAD' ? undefined : body);
  return true;
}
