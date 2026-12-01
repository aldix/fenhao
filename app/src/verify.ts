/**
 * Regression test for the ledger import.
 *
 * Recomputes every account balance from the app's own tables and diffs it
 * against the balances AceMoney printed into export/Account_tmpall.csv.
 * Holdings are deliberately valued at AceMoney's *own* last quote rather than a
 * fresh one, because the point is to prove the ledger matches, not to compare
 * two different valuation dates.
 *
 * Adopted rows -- imported, then edited here -- stay in the comparison. Fixing
 * a category or a comment must not turn the check red, and changing an amount
 * *should*: at that point the ledger really has diverged from AceMoney and
 * saying so is the whole point of this file.
 *
 * For the same reason `origin = 'app'` rows are excluded. They are transactions
 * recorded here since the export, so of course the CSV does not know about
 * them; counting them would turn a working ledger into a failing check the
 * moment the first expense is recorded here.
 *
 * Accounts are matched on `import_name`, not the display name. Renaming
 * 股票_範例A to 股票_範例B here is a label change; the export still says
 * 範例A and the two must still line up.
 *
 * A ledger that was never imported from AceMoney (`npm run init`) has no CSV;
 * then `verify` returns `skipped` and the caller says so instead of failing.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { open } from './db.js';
import { exportDir } from './paths.js';
import * as D from './decimal.js';

const SHARE_SIGN: Record<string, number> = {
  buy: 1,
  sell: -1,
  dividend: 0,
  add_shares: 1,
  remove_shares: -1,
};

export interface VerifyResult {
  matched: number;
  /** Entries recorded in this app since the export -- excluded from the diff. */
  appEntries: number;
  /** Imported rows edited here -- still included in the diff. */
  adopted: number;
  mismatched: Array<{ account: string; computed: string; printed: string; delta: string }>;
  unmatchedRows: string[];
  /** Set when the AceMoney CSV is absent: nothing was compared. */
  skipped?: string;
}

/** AceMoney writes its CSV exports in CP950, quoted, with grouped numbers. */
function parseCsv(buf: Buffer): string[][] {
  const text = new TextDecoder('big5').decode(buf);
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((line) => {
      const cells: string[] = [];
      let cur = '';
      let quoted = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i]!;
        if (ch === '"') {
          if (quoted && line[i + 1] === '"') {
            cur += '"';
            i++;
          } else quoted = !quoted;
        } else if (ch === ',' && !quoted) {
          cells.push(cur);
          cur = '';
        } else cur += ch;
      }
      cells.push(cur);
      return cells;
    });
}

export function verify(csvPath = join(exportDir(), 'Account_tmpall.csv')): VerifyResult {
  if (!existsSync(csvPath))
    return { matched: 0, appEntries: 0, adopted: 0, mismatched: [], unmatchedRows: [], skipped: csvPath };
  const db = open();

  const acePrice = new Map<number, D.Dec>();
  for (const r of db
    .prepare(
      `SELECT security_id, price FROM security_prices p
        WHERE source = 'acemoney'
          AND date = (SELECT MAX(date) FROM security_prices q
                       WHERE q.security_id = p.security_id AND q.source = 'acemoney'
                         AND CAST(q.price AS REAL) > 0)`,
    )
    .all() as Array<{ security_id: number; price: string }>) {
    acePrice.set(r.security_id, D.parse(r.price));
  }

  const balance = new Map<string, D.Dec>();
  for (const r of db
    .prepare(
      `SELECT COALESCE(a.import_name, a.name) AS name,
              a.initial_balance
              + COALESCE((SELECT SUM(CASE WHEN t.type = 'transfer' THEN -t.amount ELSE t.amount END)
                            FROM transactions t
                           WHERE t.account_id = a.id AND t.bill_id IS NULL
                             AND (t.origin = 'acemoney' OR t.adopted = 1)), 0)
              + COALESCE((SELECT SUM(t.transfer_amount) FROM transactions t
                           WHERE t.to_account_id = a.id AND t.bill_id IS NULL
                             AND (t.origin = 'acemoney' OR t.adopted = 1)), 0) AS minor
         FROM accounts a`,
    )
    .all() as Array<{ name: string; minor: number }>) {
    balance.set(r.name, D.fromMinor(r.minor));
  }

  for (const r of db
    .prepare(
      `SELECT COALESCE(a.import_name, a.name) AS name, tr.security_id AS sid, tr.type, tr.quantity
         FROM trades tr
         JOIN transactions t ON t.id = tr.transaction_id
         JOIN accounts a ON a.id = t.account_id
        WHERE t.bill_id IS NULL AND (t.origin = 'acemoney' OR t.adopted = 1)`,
    )
    .all() as Array<{ name: string; sid: number; type: string; quantity: string | null }>) {
    const sign = SHARE_SIGN[r.type] ?? 0;
    if (!sign) continue;
    const px = acePrice.get(r.sid);
    if (!px) continue;
    balance.set(r.name, (balance.get(r.name) ?? D.ZERO) + D.mul(BigInt(sign) * D.parse(r.quantity), px));
  }

  const appEntries = (
    // Recurring-bill templates carry origin='app' but are not entries -- they
    // never touch a balance, so counting them here would overstate the ledger.
    db.prepare(
      "SELECT COUNT(*) AS n FROM transactions WHERE origin = 'app' AND adopted = 0 AND bill_id IS NULL",
    ).get() as { n: number }
  ).n;
  const adopted = (db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE adopted = 1').get() as { n: number }).n;
  const rows = parseCsv(readFileSync(csvPath));
  const result: VerifyResult = { matched: 0, appEntries, adopted, mismatched: [], unmatchedRows: [] };
  for (const row of rows) {
    if (row.length < 5) continue;
    const name = row[0]!;
    const printed = D.parse((row[3] ?? '0').replace(/,/g, ''));
    const got = balance.get(name);
    if (got === undefined) {
      result.unmatchedRows.push(name);
      continue;
    }
    const a = D.toString(got, 2);
    const b = D.toString(printed, 2);
    if (a === b) result.matched++;
    else result.mismatched.push({ account: name, computed: a, printed: b, delta: D.toString(got - printed, 2) });
  }

  db.close();
  return result;
}
