import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { open, APP_DB, type DB } from '../db.js';
import { blockNetworkIfOffline } from '../offline.js';
import { buildServer } from './server.js';
import { stdioPrincipal } from './tokens.js';
import { ledgerLocaleAt } from '../locale.js';
import { setDefaultLocale } from '../i18n/index.js';

export async function runStdio(argv: string[]): Promise<void> {
  const unknown = argv.filter((a) => a !== '--allow-write');
  if (unknown.length) {
    console.error(`fenhao-mcp: unknown argument ${unknown.join(' ')}\nusage: fenhao-mcp [--allow-write]`);
    process.exit(2);
  }
  blockNetworkIfOffline();
  const allowWrite = argv.includes('--allow-write');
  // Open once up front: a pending migration runs (and backs up) here, and a
  // refused one stops the server with the reason instead of failing every call.
  try {
    open().close();
  } catch (e) {
    console.error(`fenhao-mcp: cannot open ${APP_DB}: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  // Text the tools return (health items, notes, refusals) in the ledger's UI language.
  setDefaultLocale(ledgerLocaleAt(APP_DB));
  const server = buildServer({
    principal: stdioPrincipal(allowWrite),
    // One connection per call: the web server may be writing to the same file,
    // and a long-lived handle would only hold an old snapshot open.
    withDb<T>(fn: (db: DB) => T): T {
      const db = open();
      try {
        return fn(db);
      } finally {
        db.close();
      }
    },
  });
  await server.connect(new StdioServerTransport());
  console.error(`fenhao-mcp: ${APP_DB} over stdio, ${allowWrite ? 'read+write (drafts need confirm_draft)' : 'read-only (start with --allow-write to enable drafts)'}`);
}
