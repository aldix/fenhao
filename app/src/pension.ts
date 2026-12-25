/**
 * 勞工退休金個人專戶（勞退新制）。
 *
 * 勞保局 是唯一的權威來源，而它只給累計數字，不給每一期的明細：
 *
 *   累計提繳年資  10 年 0 月（含舊制 0 年 0 月）
 *   雇主提繳      累計 1,000,000   收益累計   300,000
 *   個人提繳      累計   600,000   收益累計   150,000
 *   （虛構的示意數字）
 *
 * 帳本這邊通常只有一半：**個人自提**每月一筆轉帳，
 * **雇主提繳**頂多是某天一次補記的總數，之後沒再動過。
 * 而**收益從來不會出現在帳本裡** —— 它可能佔這兩個帳戶價值的三分之一以上。
 *
 * ## 對帳單的資料截止到哪一期，是從帳本反推的
 *
 * 勞保局 不寫資料日期。但帳本的自提累計會在某一期**剛好等於**對帳單的個人提繳累計
 * （例如每月 5,000 × 120 期 = 600,000），之後若又繳了兩期，那兩期就是還沒入帳的部分。
 * 這樣推出的截止期，跟勞保局約兩個月的入帳延遲一致。
 *
 * 那兩期是真的已經扣款、已經進到專戶裡的錢，只是勞保局還沒顯示 ——
 * 所以帳戶價值是「對帳單金額 ＋ 對帳單日之後的提繳」，不是直接用對帳單金額。
 * 直接用會少算那兩期；把整份對帳單日期改成今天會謊報那兩期的收益。
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { array, date, dec, hasSeed, int, loadSeed, object, str, type Spec } from './seedfile.js';
import { adopt, adoptedIds, attempt, FormError, parseDate, parseDecimal, parseInteger, sourceOrDefault, trimDec } from './edits.js';
import { t } from './i18n/index.js';
import { ledgerToday } from './today.js';

export interface PensionStatement {
  account: string;
  /**
   * Last period the statement's figures cover -- reverse-engineered from the
   * ledger, not printed on the statement. See the module comment.
   */
  asOf: string;
  /** 提繳累計 -- what went in. */
  contributions: string;
  /** 收益累計 -- what the fund earned on it. */
  earnings: string;
  /** 累計提繳年資, for the annualised figure. */
  seniorityMonths: number;
  source: string;
}

const PENSION_SEED: Spec<PensionStatement[]> = array(
  object({ account: str, asOf: date, contributions: dec, earnings: dec, seniorityMonths: int, source: str }),
);

/** Pension statements from `$LEDGER_HOME/seed/pension.json`. */
export function loadPensionSeed(): PensionStatement[] {
  return loadSeed('pension', PENSION_SEED, []);
}

/**
 * Seed `pension_statements` from the file. Statements used to be read from the
 * file on every request, so the file stays authoritative for every pension
 * account the app has not adopted: their statements are replaced by the file's.
 * An account with a statement added, changed or deleted in the app is skipped.
 * Without a file there is nothing to seed and the table is left as it is.
 */
export function seedPension(db: DB): number {
  if (!hasSeed('pension')) return 0;
  const adopted = adoptedIds(db, 'pension');
  const ins = db.prepare(
    `INSERT OR REPLACE INTO pension_statements (account_id, as_of, contributions, earnings, seniority_months, source)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  let n = 0;
  db.transaction(() => {
    for (const { account_id } of db.prepare('SELECT DISTINCT account_id FROM pension_statements').all() as Array<{ account_id: number }>)
      if (!adopted.has(account_id)) db.prepare('DELETE FROM pension_statements WHERE account_id = ?').run(account_id);
    for (const st of loadPensionSeed()) {
      const acc = db.prepare('SELECT id FROM accounts WHERE name = ?').get(st.account) as { id: number } | undefined;
      if (!acc || adopted.has(acc.id)) continue;
      ins.run(acc.id, st.asOf, st.contributions, st.earnings, st.seniorityMonths, st.source);
      n++;
    }
  })();
  return n;
}

/** Every statement in the table, oldest first. */
export function pensionStatements(db: DB, accountId?: number): Array<PensionStatement & { accountId: number }> {
  return (
    db
      .prepare(
        `SELECT p.account_id, a.name, p.as_of, p.contributions, p.earnings, p.seniority_months, p.source
           FROM pension_statements p JOIN accounts a ON a.id = p.account_id
          ${accountId === undefined ? '' : 'WHERE p.account_id = ?'}
          ORDER BY p.account_id, p.as_of`,
      )
      .all(...(accountId === undefined ? [] : [accountId])) as Array<{
      account_id: number;
      name: string;
      as_of: string;
      contributions: string;
      earnings: string;
      seniority_months: number;
      source: string;
    }>
  ).map((r) => ({
    accountId: r.account_id,
    account: r.name,
    asOf: r.as_of,
    contributions: r.contributions,
    earnings: r.earnings,
    seniorityMonths: r.seniority_months,
    source: r.source,
  }));
}

/** Add or replace the statement for one cut-off date. Adopts the account. */
export function savePensionStatement(
  db: DB,
  input: {
    accountId: number;
    asOf?: string | null;
    contributions?: string | null;
    earnings?: string | null;
    seniorityMonths?: string | null;
    source?: string | null;
  },
): { ok: true } | { ok: false; error: string } {
  return attempt(() => {
    const a = db.prepare('SELECT id, name, asset_class FROM accounts WHERE id = ?').get(input.accountId) as
      | { id: number; name: string; asset_class: string }
      | undefined;
    if (!a) throw new FormError(t('找不到這個帳戶'));
    if (a.asset_class !== 'pension') throw new FormError(t('「{name}」不是退休金類帳戶', { name: a.name }));
    const asOf = parseDate(input.asOf, t('對帳單資料截止日'));
    const contributions = parseDecimal(input.contributions, t('提繳累計'));
    const earnings = parseDecimal(input.earnings, t('收益累計'), { allowNegative: true });
    const months = (input.seniorityMonths ?? '').trim() ? parseInteger(input.seniorityMonths, t('年資（月）'), 0, 1200) : 0;
    db.transaction(() => {
      db.prepare(
        `INSERT OR REPLACE INTO pension_statements (account_id, as_of, contributions, earnings, seniority_months, source)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(a.id, asOf, trimDec(contributions), trimDec(earnings), months, sourceOrDefault(input.source));
      adopt(db, 'pension', a.id);
    })();
    return {};
  });
}

export function deletePensionStatement(db: DB, accountId: number, asOf: string): { ok: boolean; error?: string } {
  const r = db.prepare('DELETE FROM pension_statements WHERE account_id = ? AND as_of = ?').run(accountId, asOf);
  if (!r.changes) return { ok: false, error: t('找不到這份對帳單') };
  adopt(db, 'pension', accountId);
  return { ok: true };
}

export interface PensionValue {
  accountId: number;
  name: string;
  /** Statement total: contributions + earnings. */
  statement: D.Dec;
  /** Contributions the ledger has recorded after the statement's cut-off. */
  since: D.Dec;
  /** statement + since -- what the account is worth now. */
  value: D.Dec;
  contributions: D.Dec;
  earnings: D.Dec;
  seniorityMonths: number;
  asOf: string;
  source: string;
}

/**
 * Account values from the statements, carried forward by later contributions.
 *
 * `asOf` clamps both parts, so the net-worth curve gets a value that is right
 * for each month rather than today's figure smeared backwards.
 */
export function pensionValues(db: DB, asOf?: string): PensionValue[] {
  const on = asOf ?? ledgerToday();
  const out: PensionValue[] = [];
  // The latest statement on or before `on`, per account. Before the first
  // statement there is nothing to say; the ledger walk stands.
  const latest = new Map<number, PensionStatement & { accountId: number }>();
  for (const st of pensionStatements(db)) if (st.asOf <= on) latest.set(st.accountId, st);
  for (const st of latest.values()) {
    const acc = { id: st.accountId, name: st.account };
    const contributions = D.parse(st.contributions);
    const earnings = D.parse(st.earnings);
    const later = db
      .prepare(
        `SELECT COALESCE(SUM(transfer_amount), 0) AS m FROM transactions
          WHERE to_account_id = ? AND bill_id IS NULL AND date > ? AND date <= ?`,
      )
      .get(acc.id, st.asOf, on) as { m: number };
    const since = D.fromMinor(later.m);
    out.push({
      accountId: acc.id,
      name: acc.name,
      statement: contributions + earnings,
      since,
      value: contributions + earnings + since,
      contributions,
      earnings,
      seniorityMonths: st.seniorityMonths,
      asOf: st.asOf,
      source: st.source,
    });
  }
  return out;
}

/** Same, keyed by account, for the balance-sheet consumers. */
export function pensionMarks(db: DB, asOf?: string): Map<number, D.Dec> {
  return new Map(pensionValues(db, asOf).map((p) => [p.accountId, p.value]));
}

export interface PensionCheck extends PensionValue {
  /** Contributions the ledger knows about up to the statement date. */
  ledgerContributions: D.Dec;
  /** ledger − statement. Should be zero where the ledger tracks contributions. */
  drift: D.Dec;
  /** The ledger has no monthly record of this side at all. */
  untracked: boolean;
  /** Cumulative return: earnings / contributions. */
  totalReturn: D.Dec;
}

/**
 * Reconcile the statements against the ledger.
 *
 * The self-contribution side is checkable to the dollar and must stay that way:
 * a drift there means a month was missed or double-entered. The employer side is
 * not -- nothing deducts it from a bank account the user can see, so the ledger has
 * at most a lump typed in once. That asymmetry is the point of reporting both.
 */
export function checkPension(db: DB): PensionCheck[] {
  return pensionValues(db).map((p) => {
    const led = db
      .prepare(
        `SELECT COALESCE(SUM(transfer_amount), 0) AS m, COUNT(*) AS n FROM transactions
          WHERE to_account_id = ? AND bill_id IS NULL AND date <= ?`,
      )
      .get(p.accountId, p.asOf) as { m: number; n: number };
    const ledgerContributions = D.fromMinor(led.m);
    return {
      ...p,
      ledgerContributions,
      drift: ledgerContributions - p.contributions,
      untracked: led.n === 0,
      totalReturn: p.contributions === D.ZERO ? D.ZERO : D.div(p.earnings, p.contributions),
    };
  });
}
