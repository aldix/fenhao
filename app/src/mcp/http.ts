/**
 * `/mcp`: the MCP tool layer over Streamable HTTP, on the web server's own port.
 *
 * Order of checks (the Host allow-list has already run in server.ts):
 *   1. browser markers of another site (`Sec-Fetch-Site`, a foreign `Origin`)
 *      -> 403, for every method. MCP clients are not browsers and send neither;
 *      a page in a visitor's browser always sends at least one.
 *   2. POST only (stateless server: no session, no server-initiated stream) -> 405.
 *   3. `Authorization: Bearer fh_...` naming a live token -> else 401. The session
 *      cookie is ignored here: a cookie is what a browser attaches on its own,
 *      which is exactly what a cross-site request would rely on. Failed attempts
 *      share the login form's per-address slowdown.
 *   4. a simple per-token rate limit -> 429, and the 64 KB body limit -> 413.
 *
 * Each request gets its own McpServer and transport bound to the token's
 * principal (stateless mode), so scope can never leak between clients.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { open, type DB } from '../db.js';
import { failureDelayMs, noteFailure } from '../web/auth.js';
import { fromOtherSite, type HostPolicy } from '../web/security.js';
import { readRaw, UploadTooLarge } from '../web/multipart.js';
import { buildServer } from './server.js';
import { authenticate } from './tokens.js';
import { t } from '../i18n/index.js';

export const MCP_PATH = '/mcp';
const MAX_BODY = 65536;
/** Requests per token per minute. Generous for an agent, a ceiling for a runaway loop. */
export const RATE_PER_MINUTE = 240;

const windows = new Map<string, { start: number; n: number }>();
function overLimit(key: string): boolean {
  const now = Date.now();
  const w = windows.get(key);
  if (!w || now - w.start >= 60_000) {
    windows.set(key, { start: now, n: 1 });
    return false;
  }
  return ++w.n > RATE_PER_MINUTE;
}

function jsonError(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
}

export async function handleMcp(
  req: IncomingMessage,
  res: ServerResponse,
  opts: { policy: HostPolicy; ip: string; log: (outcome: string) => void },
): Promise<void> {
  if (fromOtherSite(req, opts.policy)) {
    opts.log('拒絕跨站請求'); // i18n-ignore: access log
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
    res.end('cross-site request refused\n', () => req.destroy());
    return;
  }
  if (req.method !== 'POST') {
    opts.log(`${req.method} 405`);
    return jsonError(res, 405, 'Method not allowed: this server is stateless; send JSON-RPC with POST.', { allow: 'POST' });
  }

  let db: DB | undefined = open();
  const done = () => {
    db?.close();
    db = undefined;
  };
  try {
    const principal = authenticate(db, req.headers.authorization);
    if (!principal) {
      const delay = failureDelayMs(opts.ip);
      noteFailure(opts.ip);
      if (delay) await new Promise((r) => setTimeout(r, delay));
      opts.log('需要權杖 401'); // i18n-ignore: access log
      done();
      return jsonError(res, 401, t('Missing or invalid bearer token. Create one on the AI 代理 page (/agents).'), {
        'www-authenticate': 'Bearer realm="fenhao"',
      });
    }
    if (overLimit(principal.id)) {
      opts.log(`[${principal.label}] 429`);
      done();
      return jsonError(res, 429, `Too many requests: at most ${RATE_PER_MINUTE} per minute per token.`, { 'retry-after': '60' });
    }
    let body: unknown;
    try {
      const raw = await readRaw(req, MAX_BODY);
      body = JSON.parse(raw.toString('utf8'));
    } catch (e) {
      done();
      if (e instanceof UploadTooLarge) {
        res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
        res.end('body too large', () => req.destroy());
        return;
      }
      return jsonError(res, 400, 'Body must be a JSON-RPC message.');
    }
    opts.log(`[${principal.label}${principal.canWrite ? ' 讀寫' : ' 唯讀'}]`); // i18n-ignore: access log
    const handle = db;
    const server = buildServer({ principal, withDb: (fn) => fn(handle) });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
      done();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (e) {
    done();
    throw e;
  }
}
