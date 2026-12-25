/** Shared discovery for the regression crawler and local static demo exporter. */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ledgerToday } from '../src/today.js';
const APP = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Paths from the ROUTES table, read from the source so a new page is never left out. */
export function routePaths(): string[] {
  const src = readFileSync(join(APP, 'src/web/server.ts'), 'utf8');
  const table = src.slice(src.indexOf('const ROUTES'), src.indexOf('};', src.indexOf('const ROUTES')));
  return [...table.matchAll(/'(\/[^']*)': \{ title:/g)].map((m) => m[1]!);
}

/** One URL per thing a parametrised page can show, from the ledger itself. */
export async function entityUrls(dbPath?: string): Promise<string[]> {
  const { open } = await import('../src/db.js');
  const db = open(dbPath);
  try {
    const ids = (sql: string) => (db.prepare(sql).all() as Array<{ v: string | number }>).map((r) => String(r.v));
    const year = ledgerToday().slice(0, 4);
    const tx = ids('SELECT MAX(id) AS v FROM transactions WHERE bill_id IS NULL');
    // The entry form says something else for each kind of row: by type and trade, alone, first or
    // later in a group, posted by a bill or not, in one category or several.
    const kinds = ids(`SELECT MAX(t.id) AS v, (SELECT COUNT(*) FROM transaction_splits s WHERE s.transaction_id = t.id) > 1 AS split
        FROM transactions t LEFT JOIN trades d ON d.transaction_id = t.id WHERE t.bill_id IS NULL
       GROUP BY t.type, d.type, t.pair_id IS NULL, t.pair_id = t.id, t.from_bill IS NULL, split`);
    return [
      ...ids('SELECT id AS v FROM accounts').flatMap((id) => [`/account?id=${id}`, `/account/edit?id=${id}`]),
      ...ids('SELECT DISTINCT asset_class AS v FROM accounts').map((c) => `/class?code=${encodeURIComponent(c)}`),
      ...ids('SELECT id AS v FROM bills').map((id) => `/recurring/edit?id=${id}`),
      ...ids('SELECT account_id AS v FROM credit_cards').map((id) => `/cards/edit?id=${id}`),
      ...ids('SELECT id AS v FROM loans').map((id) => `/loans/edit?id=${id}`),
      ...ids('SELECT id AS v FROM properties').map((id) => `/property/edit?id=${id}`),
      ...ids("SELECT id AS v FROM accounts WHERE asset_class = 'insurance'").map((id) => `/insurance/edit?account=${id}`),
      ...ids("SELECT id AS v FROM accounts WHERE asset_class = 'pension'").map((id) => `/pension/edit?account=${id}`),
      ...ids("SELECT id AS v FROM accounts WHERE asset_class = 'bond'").map((id) => `/bonds/edit?account=${id}`),
      ...ids("SELECT id AS v FROM accounts WHERE asset_class = 'structured'").map((id) => `/structured/edit?account=${id}`),
      ...ids('SELECT id AS v FROM securities').map((id) => `/prices/edit?security=${id}`),
      ...ids('SELECT id AS v FROM properties').map((id) => `/property/edit?id=${id}`),
      ...ids("SELECT id AS v FROM accounts WHERE asset_class = 'insurance'").map((id) => `/insurance/edit?account=${id}`),
      ...ids("SELECT id AS v FROM accounts WHERE asset_class = 'pension'").map((id) => `/pension/edit?account=${id}`),
      ...ids("SELECT id AS v FROM accounts WHERE asset_class = 'bond'").map((id) => `/bonds/edit?account=${id}`),
      ...kinds.map((id) => `/new?edit=${id}`),
      ...tx.map((id) => `/new?from=${id}`),
      '/transactions?sort=amount&dir=asc',
      '/transactions?sort=amount',
      '/transactions?type=expense&offset=50',
      '/transactions?dist=all',
      '/search?q=Corner',
      `/tax?year=${year}`,
      `/tax?year=${Number(year) - 1}&rest=0`,
      `/spending?year=${Number(year) - 1}`,
      '/report?scope=all',
      '/report?inv=1',
      '/income?basis=contracted',
      '/income?cash=1',
      '/accounts?sort=balance',
      '/accounts?closed=1',
      '/portfolio?all=1',
      '/?ex=real_estate',
    ];
  } finally {
    db.close();
  }
}

