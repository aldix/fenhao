/**
 * Request checks that hold whether or not a passcode is set.
 *
 * The default mode -- loopback, no passcode -- trusts every request that reaches
 * the socket. That is only true for requests the user's own browser sends on
 * purpose. Two kinds arrive otherwise:
 *
 *  - **DNS rebinding.** A page on `evil.example` re-points its own name at
 *    127.0.0.1 and then reads this server as same-origin. The browser still sends
 *    `Host: evil.example`, so an allow-list on the Host header defeats it.
 *  - **Cross-site form posts.** Any page can submit a urlencoded `<form>` to
 *    http://127.0.0.1:PORT/delete without a preflight. Browsers mark such requests
 *    with `Sec-Fetch-Site: cross-site` and an `Origin` that is not ours, so every
 *    state-changing request must come from our own origin.
 *
 * Requests with neither `Sec-Fetch-Site` nor `Origin` (curl, scripts) are allowed:
 * a browser-driven attack always carries at least one of them.
 *
 * Allowed hosts:
 *  - always: `localhost`, `127.0.0.1`, `::1`;
 *  - when bound to a non-loopback address (which requires a passcode): this
 *    machine's own hostname, `<hostname>.local`, and the IP addresses of its
 *    network interfaces -- what a phone on the LAN would type;
 *  - `FENHAO_ALLOWED_HOSTS`: comma-separated extra names, e.g. a reverse proxy's
 *    `mymac.tailnet.ts.net`. A leading dot (`.ts.net`) matches any subdomain;
 *    `*` turns the Host check off entirely (only behind a proxy that checks Host).
 */
import { hostname, networkInterfaces } from 'node:os';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isLoopback } from './auth.js';

const ALWAYS = ['localhost', '127.0.0.1', '::1'];

/** Lower-case hostname out of a Host header or URL authority, without port or brackets. */
export function hostOnly(authority: string): string {
  const a = authority.trim().toLowerCase();
  if (a.startsWith('[')) {
    const end = a.indexOf(']');
    return end > 0 ? a.slice(1, end) : a;
  }
  // A bare IPv6 address has several colons and no port; anything else drops ":port".
  if ((a.match(/:/g) ?? []).length > 1) return a;
  return a.replace(/:\d*$/, '').replace(/\.$/, '');
}

export interface HostPolicy {
  any: boolean;
  exact: Set<string>;
  suffixes: string[];
  /** Names from FENHAO_ALLOWED_HOSTS, which are also accepted as an Origin behind a proxy. */
  configured: Set<string>;
}

export function hostPolicy(bindHost: string, env = process.env.FENHAO_ALLOWED_HOSTS ?? ''): HostPolicy {
  const exact = new Set(ALWAYS);
  const configured = new Set<string>();
  const suffixes: string[] = [];
  let any = false;
  if (!isLoopback(bindHost)) {
    const name = hostname().toLowerCase().replace(/\.local$/, '');
    exact.add(name);
    exact.add(`${name}.local`);
    exact.add(hostOnly(bindHost));
    for (const n of Object.values(networkInterfaces()).flat()) if (n) exact.add(n.address.toLowerCase().replace(/%.*$/, ''));
  }
  for (const raw of env.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (raw === '*') any = true;
    else if (raw.startsWith('.')) suffixes.push(raw);
    else {
      const h = hostOnly(raw);
      exact.add(h);
      configured.add(h);
    }
  }
  exact.delete('0.0.0.0');
  exact.delete('::');
  return { any, exact, suffixes, configured };
}

export function hostAllowed(policy: HostPolicy, header: string | undefined): boolean {
  if (policy.any) return true;
  if (!header) return false;
  const h = hostOnly(header);
  return policy.exact.has(h) || policy.suffixes.some((s) => h.endsWith(s) && h.length > s.length);
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Whether a state-changing request came from our own pages. GET/HEAD/OPTIONS
 * always pass (they change nothing); everything else needs `Sec-Fetch-Site` of
 * `same-origin` or `none`, and an `Origin`, when present, whose host:port is the
 * request's Host (or a configured proxy name).
 */
export function sameOrigin(req: IncomingMessage, policy: HostPolicy): boolean {
  if (SAFE_METHODS.has(req.method ?? 'GET')) return true;
  return !fromOtherSite(req, policy);
}

/**
 * The browser markers of a request sent by a page on another site:
 * `Sec-Fetch-Site` other than `same-origin`/`none`, or an `Origin` that is not
 * this Host (nor a configured proxy name). Requests without either header --
 * curl, scripts, MCP clients -- are not from another site.
 *
 * `/mcp` applies this to every method, GET included: it authenticates by bearer
 * token, not cookie, but a page that obtained a token must still not be able to
 * use it from a visitor's browser, and a rebinding page must not reach it at all.
 */
export function fromOtherSite(req: IncomingMessage, policy: HostPolicy): boolean {
  const site = req.headers['sec-fetch-site'];
  if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') return true;
  const origin = req.headers.origin;
  if (origin === undefined) return false;
  if (origin === 'null') return true;
  let o: URL;
  try {
    o = new URL(origin);
  } catch {
    return true;
  }
  const host = (req.headers.host ?? '').toLowerCase();
  if (o.host.toLowerCase() === host) return false;
  return !policy.configured.has(o.hostname.toLowerCase().replace(/^\[|\]$/g, ''));
}

/**
 * A redirect target that stays on this site: a path starting with exactly one
 * `/`. Rejects `//host`, `/\host` (browsers treat `\` as `/`), schemes and
 * control characters; falls back to `fallback`.
 */
export function localPath(raw: string | null | undefined, fallback = '/'): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//')) return fallback;
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return fallback;
  return raw;
}

/**
 * Headers sent with every response.
 *
 * Scripts: `'self'` only. Pages carry no inline <script> and no on*= handler
 * attributes; their behaviour is /static/app.js, driven by data- attributes
 * (assets.ts). `npm test` crawls every page and fails on an inline script or
 * handler, so one cannot creep back in. An escaping bug can still put markup
 * on a page, but the browser will not run script from it.
 *
 * Styles: stylesheets and <style> elements are `'self'` only (style-src).
 * `style=""` attributes stay allowed (style-src-attr 'unsafe-inline'): about
 * two hundred of them size bars, colour legend swatches and lay out one-off
 * rows, many with computed values (a bar's width is its share). An attribute
 * style cannot load anything (img-src and font-src are 'self') and cannot
 * select other elements, so the CSS-injection tricks that read attribute values
 * through selectors need a <style> element, which this refuses.
 */
export function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; " +
      "img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; " +
      "object-src 'none'; frame-ancestors 'none'",
  );
}
