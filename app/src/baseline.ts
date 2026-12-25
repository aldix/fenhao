/**
 * The regression baseline that replaces the AceMoney CSV.
 *
 * `verify` was built to prove one thing: that seventeen years moved across
 * intact, by recomputing every balance and comparing it to what AceMoney printed
 * into `export/Account_tmpall.csv`. That proof stays true for ever, but it stops
 * being a *test* the moment the owner starts editing here -- the first divergence
 * is typically a fee corrected by hand, and the CSV has no way to know it was
 * meant. Left alone, the red would accumulate until nobody read it,
 * which is exactly how a warning dies.
 *
 * So the baseline moves into the ledger itself: every account's balance **as of
 * a fixed date**, frozen. The question becomes "does the code still compute the
 * same history?" rather than "does this still match a file that stopped being
 * updated". That question keeps its value for as long as the app exists.
 *
 * ## Why as-of a date and not just "now"
 *
 * A live balance changes every time anything is recorded, so a baseline of
 * current balances would be red by lunchtime. Cutting it as of a date makes it
 * insensitive to new entries and sensitive to exactly what should trip it:
 *
 *   * a code change that alters how balances are computed
 *   * an edit to a transaction dated before the cut
 *   * a deletion of one
 *   * a *backdated* entry -- which is legitimate, and does mean history changed
 *
 * The last one is the only false alarm, and re-cutting is one command.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { ledgerToday } from './today.js';

export interface BaselineRow {
  account: string;
  expected: D.Dec;
  actual: D.Dec;
  delta: D.Dec;
}

export interface BaselineInfo {
  asOf: string;
  cutAt: string;
  accounts: number;
  note: string | null;
}

/**
 * Every account's balance on `asOf`, by the same arithmetic the rest of the app
 * uses: signed amounts out of `account_id`, transfer amounts into
 * `to_account_id`, bill templates excluded.
 */
/**
 * An account's ledger balance at the end of a day, in minor units: the column
 * expression for `FROM accounts a`, with two `?` for the date. Shared with the
 * balance assertions (assertions.ts) -- the baseline and an assertion must
 * agree on what "the balance on that day" is.
 */
export const BALANCE_AT_SQL = `a.initial_balance
              + COALESCE((SELECT SUM(CASE WHEN t.type = 'transfer' THEN -t.amount ELSE t.amount END)
                            FROM transactions t
                           WHERE t.account_id = a.id AND t.bill_id IS NULL AND t.date <= ?), 0)
              + COALESCE((SELECT SUM(t.transfer_amount) FROM transactions t
                           WHERE t.to_account_id = a.id AND t.bill_id IS NULL AND t.date <= ?), 0)`;

function balancesAt(db: DB, asOf: string): Map<string, D.Dec> {
  const out = new Map<string, D.Dec>();
  for (const r of db
    .prepare(`SELECT a.name, ${BALANCE_AT_SQL} AS minor FROM accounts a`)
    .all(asOf, asOf) as Array<{ name: string; minor: number }>) {
    out.set(r.name, D.fromMinor(r.minor));
  }
  return out;
}

/**
 * End of last month.
 *
 * Cutting "as of today" makes the baseline red within the hour -- the first
 * thing recorded today is dated today, and the balance is computed inclusive of
 * the cut date. A closed month is a boundary nothing is still moving across, and
 * it matches the convention `actualCashflow` already uses.
 */
function lastCompleteMonthEnd(today = ledgerToday()): string {
  const first = `${today.slice(0, 7)}-01`;
  return new Date(Date.parse(first) - 86400_000).toISOString().slice(0, 10);
}

export function cutBaseline(db: DB, opts: { asOf?: string; note?: string } = {}): BaselineInfo {
  const asOf = opts.asOf ?? lastCompleteMonthEnd();
  const balances = balancesAt(db, asOf);
  db.transaction(() => {
    db.prepare('DELETE FROM balance_baseline').run();
    const ins = db.prepare('INSERT INTO balance_baseline (account, minor) VALUES (?, ?)');
    for (const [name, v] of balances) ins.run(name, Number(D.toMinor(v)));
    const meta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    meta.run('baseline_as_of', asOf);
    meta.run('baseline_cut_at', new Date().toISOString());
    meta.run('baseline_note', opts.note ?? '');
  })();
  return { asOf, cutAt: new Date().toISOString(), accounts: balances.size, note: opts.note ?? null };
}

export function baselineInfo(db: DB): BaselineInfo | null {
  const get = (k: string) =>
    (db.prepare('SELECT value FROM meta WHERE key = ?').get(k) as { value: string } | undefined)?.value;
  const asOf = get('baseline_as_of');
  if (!asOf) return null;
  const n = (db.prepare('SELECT COUNT(*) AS c FROM balance_baseline').get() as { c: number }).c;
  return { asOf, cutAt: get('baseline_cut_at') ?? '', accounts: n, note: get('baseline_note') || null };
}

export interface BaselineCheck {
  info: BaselineInfo;
  checked: number;
  mismatched: BaselineRow[];
  /** Accounts that exist now but were not in the baseline -- created since. */
  added: string[];
  /** In the baseline but gone now. Deleting an account is not something to do quietly. */
  missing: string[];
}

export function checkBaseline(db: DB): BaselineCheck | null {
  const info = baselineInfo(db);
  if (!info) return null;
  const now = balancesAt(db, info.asOf);
  const expected = new Map(
    (db.prepare('SELECT account, minor FROM balance_baseline').all() as Array<{ account: string; minor: number }>).map(
      (r) => [r.account, D.fromMinor(r.minor)],
    ),
  );
  const mismatched: BaselineRow[] = [];
  const missing: string[] = [];
  for (const [account, exp] of expected) {
    const act = now.get(account);
    if (act === undefined) {
      missing.push(account);
      continue;
    }
    if (act !== exp) mismatched.push({ account, expected: exp, actual: act, delta: act - exp });
  }
  const added = [...now.keys()].filter((a) => !expected.has(a));
  return { info, checked: expected.size, mismatched, added, missing };
}
