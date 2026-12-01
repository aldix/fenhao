/**
 * Distributions that land in a bank account instead of the holding account.
 *
 * A monthly-distribution fund pays its NAV down as it distributes, so judging
 * one on NAV alone is guaranteed to make it look like a loser. The cash is in
 * the ledger -- booked on a bank account (say 銀行_Bank X USD) with no category
 * and no comment -- but until this module linked it back, such funds read as
 * losses or near-losses when they were in fact profits.
 *
 * **AceMoney already recorded which holding each one came from.** Every such row
 * carries a `trades` row of type `dividend` naming the security; the payment is
 * uncategorised, not unidentified. Reading that is exact and needs no rules.
 *
 * This replaced a set of hand-tuned amount bands with a per-month rank to split
 * two series paid into the same bank. Those bands were wrong in a way no amount
 * of tuning could fix, because they assumed each series belonged to one fund for
 * all time. In practice funds take turns: Fund A and Fund B pay into the same
 * account, then Fund A is switched into Fund C, then Fund B into Fund C as well.
 * A band keyed on the amount credits A's money to C and leaves the closed funds
 * showing no distributions at all. `npm run attribution` now reports what the
 * ledger says rather than what a band caught.
 *
 * `RULES` survives for holdings with no security row to hang a trade on: an
 * insurance policy's cash payout (現金撥回) is matched by account, category and
 * amount band. Holdings whose dividends name them in words (an unlisted share,
 * say) match on comment text (`manual-prices.ts`).
 *
 * `positionPerformance` consumes all of this. The distribution never crossed the
 * holding account's boundary, so it is in neither the market value nor the
 * withdrawals: it has to be added to the gain *and* entered as a flow, or the
 * return stays understated by exactly the amount that was paid out.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { array, bool, date, dec, loadSeed, object, optional, str, type Spec } from './seedfile.js';
import { DISTRIBUTION_ROLES, roleIds } from './roles.js';


/**
 * A distribution the ledger identifies only by where and how much.
 *
 * Only for holdings with no `trades` row to name them -- typically an insurance
 * policy that pays out cash. Anything with a security gets matched exactly instead, so
 * resist adding rules here: a band is a guess, and a wrong band is a silent one.
 */
export interface AttributionRule {
  /**
   * Substring of the name that owns this income. Resolved against `securities`
   * first, then `accounts` -- insurance policies and 跟會 have no security row
   * at all; their value *is* the account balance, so the distribution belongs to
   * the account.
   */
  holding: string;
  /** Bank account the distribution is paid into. */
  account: string;
  /** Sanity bound on the amount. */
  min: string;
  max: string;
  /** Only rows with no category at all -- a categorised row was classified on purpose. */
  uncategorisedOnly: boolean;
  /**
   * Categories that identify this holding's distributions. A policy payout
   * may well be categorised -- and under two different categories over the
   * years, if the user once filed it under 投資收入:紅利,股息 and later under
   * 投資收入:保險. Matching on the account alone would sweep in every other
   * dividend paid into that bank.
   */
  categories?: string[];
  /** Earliest date the rule applies from. */
  from: string;
  note: string;
}

/**
 * Categories that mean "a holding paid this out" are the ones carrying a
 * distribution role (`DISTRIBUTION_ROLES` in roles.ts: dividend, bond coupon,
 * structured-note coupon, policy payout).
 *
 * A positive list, because their siblings under 投資收入 are not distributions:
 * 利息 is bank interest, and a ledger may also file card cashback, fee rebates,
 * lottery wins or loans there. Without the list, hundreds of
 * such rows are reported as investment income purely because of where they
 * were filed.
 */
export const DISTRIBUTION_CATEGORY_IDS = roleIds(DISTRIBUTION_ROLES);

/**
 * Distributions whose only clue is the comment naming the holding.
 *
 * Matched only when the category is a distribution category too, so a row that
 * merely mentions the holding's name under a salary category stays out.
 */
export interface CommentRule {
  /** Substring of the security (or else account) name that owns the income. */
  holding: string;
  /** Comment substrings that identify its distributions. */
  comments: string[];
  note: string;
}

const ATTRIBUTION_SEED: Spec<{ commentRules: CommentRule[]; rules: AttributionRule[] }> = object({
  commentRules: array(object({ holding: str, comments: array(str), note: str })),
  rules: array(
    object({
      holding: str,
      account: str,
      min: dec,
      max: dec,
      uncategorisedOnly: bool,
      categories: optional(array(str)),
      from: date,
      note: str,
    }),
  ),
});

/** Comment and band rules, from `$LEDGER_HOME/seed/attribution.json`. */
export function loadAttributionSeed(): { commentRules: CommentRule[]; rules: AttributionRule[] } {
  return loadSeed('attribution', ATTRIBUTION_SEED, { commentRules: [], rules: [] });
}

export interface AttributedRow {
  transactionId: number;
  date: string;
  account: string;
  currency: string;
  amount: D.Dec;
  /** Set when the owner is a security. */
  securityId: number | null;
  /** Set when the owner is an account (insurance, 跟會). */
  holdingAccountId: number | null;
  holding: string;
  rule: string;
}

/**
 * Rows the rules claim, with the security each belongs to.
 *
 * A row matching more than one rule is a bug in the bands, not something to
 * resolve silently -- `checkAttribution` reports those.
 */
export function attributedRows(db: DB): AttributedRow[] {
  const out: AttributedRow[] = [];

  // What AceMoney itself says. A `dividend` trade on a *cash* account is a
  // distribution paid out to the bank, tagged with the security that produced
  // it. Restricted to cash accounts on purpose: the same tag on a holding
  // account is money that never left, and `positionPerformance` already counts
  // that inside the market value.
  for (const r of db
    .prepare(
      `SELECT t.id, t.date, t.amount, a.name AS account, a.currency, tr.security_id AS sid, s.name AS holding
         FROM transactions t
         JOIN trades tr ON tr.transaction_id = t.id
         JOIN securities s ON s.id = tr.security_id
         JOIN accounts a ON a.id = t.account_id
        WHERE tr.type = 'dividend' AND t.type = 'income' AND t.amount > 0
          AND t.bill_id IS NULL AND a.asset_class = 'cash'
        ORDER BY t.date, t.id`,
    )
    .all() as Array<{
    id: number;
    date: string;
    amount: number;
    account: string;
    currency: string;
    sid: number;
    holding: string;
  }>) {
    out.push({
      transactionId: r.id,
      date: r.date,
      account: r.account,
      currency: r.currency,
      amount: D.fromMinor(r.amount),
      securityId: r.sid,
      holdingAccountId: null,
      holding: r.holding,
      rule: r.holding,
    });
  }

  // Then the ones identified by what the comment says.
  const claimed = new Set(out.map((r) => r.transactionId));
  for (const rule of loadAttributionSeed().commentRules) {
    const sec = db.prepare('SELECT id, name FROM securities WHERE name LIKE ? ORDER BY id').get(`%${rule.holding}%`) as
      | { id: number; name: string }
      | undefined;
    const acc = sec
      ? undefined
      : (db.prepare('SELECT id, name FROM accounts WHERE name LIKE ? ORDER BY id').get(`%${rule.holding}%`) as
          | { id: number; name: string }
          | undefined);
    const owner = sec ?? acc;
    if (!owner) continue;
    const like = rule.comments.map(() => 't.comment LIKE ?').join(' OR ');
    for (const r of db
      .prepare(
        `SELECT t.id, t.date, t.amount, a.name AS account, a.currency
           FROM transactions t JOIN accounts a ON a.id = t.account_id
          WHERE t.type = 'income' AND t.amount > 0 AND t.bill_id IS NULL
            AND a.asset_class = 'cash' AND (${like})
            AND EXISTS (
              SELECT 1 FROM transaction_splits cs
               WHERE cs.transaction_id = t.id AND cs.category_id IN ${DISTRIBUTION_CATEGORY_IDS}
            )
          ORDER BY t.date`,
      )
      .all(...rule.comments.map((c) => `%${c}%`)) as Array<{
      id: number;
      date: string;
      amount: number;
      account: string;
      currency: string;
    }>) {
      if (claimed.has(r.id)) continue;
      claimed.add(r.id);
      out.push({
        transactionId: r.id,
        date: r.date,
        account: r.account,
        currency: r.currency,
        amount: D.fromMinor(r.amount),
        securityId: sec?.id ?? null,
        holdingAccountId: acc?.id ?? null,
        holding: owner.name,
        rule: owner.name,
      });
    }
  }

  // Then the holdings with no security to tag: matched by account, category and
  // amount band.
  const findSec = db.prepare('SELECT id, name FROM securities WHERE name LIKE ? ORDER BY id');
  const findAcc = db.prepare('SELECT id, name FROM accounts WHERE name LIKE ? ORDER BY id');
  const fetch = db.prepare(
    `SELECT t.id, t.date, t.amount, a.name AS account, a.currency
       FROM transactions t
       JOIN accounts a ON a.id = t.account_id
       LEFT JOIN transaction_splits s ON s.transaction_id = t.id
       LEFT JOIN categories c ON c.id = s.category_id
      WHERE t.type = 'income' AND t.bill_id IS NULL AND a.name = ?
        AND t.date >= ?
        AND (? = 0 OR s.id IS NULL)
        AND t.amount >= ? AND t.amount <= ?
        AND (?  = '' OR c.full_name IN (SELECT value FROM json_each(?)))
      ORDER BY t.date`,
  );
  for (const r of loadAttributionSeed().rules) {
    const sec = findSec.get(`%${r.holding}%`) as { id: number; name: string } | undefined;
    const acc = sec ? undefined : (findAcc.get(`%${r.holding}%`) as { id: number; name: string } | undefined);
    const owner = sec ?? acc;
    if (!owner) continue;
    const cats = r.categories?.length ? JSON.stringify(r.categories) : '';
    const rows = fetch.all(
      r.account,
      r.from,
      r.uncategorisedOnly ? 1 : 0,
      Number(D.toMinor(D.parse(r.min))),
      Number(D.toMinor(D.parse(r.max))),
      cats,
      cats || '[]',
    ) as Array<{ id: number; date: string; amount: number; account: string; currency: string }>;
    for (const t of rows) {
      // A row AceMoney already tagged wins: the tag is a record, the band a guess.
      if (claimed.has(t.id)) continue;
      out.push({
        transactionId: t.id,
        date: t.date,
        account: t.account,
        currency: t.currency,
        amount: D.fromMinor(t.amount),
        securityId: sec?.id ?? null,
        holdingAccountId: acc?.id ?? null,
        holding: owner.name,
        rule: r.holding,
      });
    }
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}

/** Total attributed distribution per security, in the security's own currency. */
export function distributionsBySecurity(db: DB): Map<number, { total: D.Dec; count: number; first: string; last: string }> {
  const m = new Map<number, { total: D.Dec; count: number; first: string; last: string }>();
  for (const r of attributedRows(db)) {
    if (r.securityId === null) continue;
    const e = m.get(r.securityId) ?? { total: D.ZERO, count: 0, first: r.date, last: r.date };
    e.total += r.amount;
    e.count++;
    if (r.date < e.first) e.first = r.date;
    if (r.date > e.last) e.last = r.date;
    m.set(r.securityId, e);
  }
  return m;
}

/** Same, for holdings that are accounts rather than securities. */
export function distributionsByAccount(db: DB): Map<number, { total: D.Dec; count: number; first: string; last: string }> {
  const m = new Map<number, { total: D.Dec; count: number; first: string; last: string }>();
  for (const r of attributedRows(db)) {
    if (r.holdingAccountId === null) continue;
    const e = m.get(r.holdingAccountId) ?? { total: D.ZERO, count: 0, first: r.date, last: r.date };
    e.total += r.amount;
    e.count++;
    if (r.date < e.first) e.first = r.date;
    if (r.date > e.last) e.last = r.date;
    m.set(r.holdingAccountId, e);
  }
  return m;
}

/** SQL fragment: bank income these rules claim, for the investment-income filter. */
export function attributedIncomeSql(db: DB): string {
  // Built from `attributedRows`, not from a second copy of the rules.
  //
  // The copy drifted, as copies do: it reproduced the account and the amount band
  // but not `categories`, so a policy's amount band on its bank account also
  // swept up a recurring government subsidy of similar size paid into the same
  // account -- years of it counted as investment income on the 配息 page.
  // There is one authority for which rows are distributions, and this asks it.
  const ids = attributedRows(db).map((r) => r.transactionId);
  return ids.length ? `t.id IN (${ids.join(',')})` : '0';
}

export interface AttributionCheck {
  rule: string;
  /** `trades` = AceMoney tagged it; `rule` = matched by account and amount band. */
  source: 'trades' | 'rule';
  security: string | null;
  matched: number;
  total: D.Dec;
  currency: string;
  first: string | null;
  last: string | null;
  /** Months in the span with no matching row -- a band that is too tight. */
  missingMonths: string[];
  /** Rows claimed by more than one rule -- bands that overlap. */
  ambiguous: number;
}

/**
 * Sanity-check the bands against the ledger.
 *
 * Two failure modes matter: a band so wide it swallows unrelated income, and a
 * band so tight it drops a month when the payout changes. Gaps in an otherwise
 * monthly series catch the second; duplicate transaction ids catch the first.
 */
/** Months since year 0, for measuring gaps between payments. */
function monthIndex(ym: string): number {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  return y * 12 + m - 1;
}

export function checkAttribution(db: DB): AttributionCheck[] {
  const all = attributedRows(db);
  const seen = new Map<number, number>();
  for (const r of all) seen.set(r.transactionId, (seen.get(r.transactionId) ?? 0) + 1);

  // Grouped by what the rows say, not by what RULES declares: most holdings are
  // now matched from their `dividend` tag and have no rule to iterate over.
  const groups = new Map<string, typeof all>();
  for (const r of all) {
    if (!groups.has(r.rule)) groups.set(r.rule, []);
    groups.get(r.rule)!.push(r);
  }
  const ruleNames = new Set(loadAttributionSeed().rules.map((r) => r.holding));

  return [...groups].map(([rule, mine]) => {
    const months = new Set(mine.map((r) => r.date.slice(0, 7)));
    // What a normal gap looks like for *this* holding, from its own history.
    //
    // A fixed monthly yardstick reported almost every quarter of a quarterly
    // payer as a missing payment. A median one then reported dozens of months
    // missing for a holding that pays once or twice a year: its median gap is
    // six months, so every annual cycle looked like a hole. The 90th percentile
    // tolerates a holding's own rhythm while still catching a gap longer than
    // anything it has done before -- and the floor of 1 keeps a monthly payer
    // whose payout date drifts from flagging every month it lands a day early.
    const ordered = [...months].sort();
    const gaps = ordered.slice(1).map((m, i) => monthIndex(m) - monthIndex(ordered[i]!)).sort((x, y) => x - y);
    const p90 = gaps.length ? gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * 0.9))]! : 1;
    // The tolerance is the p90 gap itself, not one less than it. An annual payer
    // has twelve empty months as its normal rhythm, and `p90 - 1` flagged the
    // first one every time. A monthly payer's p90 is 1, so a two-month hole
    // still gets reported.
    const tolerated = Math.max(1, p90);
    const runs: string[][] = [];
    if (mine.length > 1) {
      const [fy, fm] = mine[0]!.date.slice(0, 7).split('-').map(Number) as [number, number];
      const [ly, lm] = mine.at(-1)!.date.slice(0, 7).split('-').map(Number) as [number, number];
      let run: string[] = [];
      for (let t = fy * 12 + fm - 1; t <= ly * 12 + lm - 1; t++) {
        const ym = `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
        if (months.has(ym)) {
          if (run.length > tolerated) runs.push(run);
          run = [];
        } else run.push(ym);
      }
      if (run.length > tolerated) runs.push(run);
    }
    return {
      rule,
      source: ruleNames.has(rule) ? ('rule' as const) : ('trades' as const),
      security: mine[0]?.holding ?? null,
      matched: mine.length,
      total: D.sum(mine.map((r) => r.amount)),
      currency: mine[0]?.currency ?? '',
      first: mine[0]?.date ?? null,
      last: mine.at(-1)?.date ?? null,
      missingMonths: runs.flat(),
      ambiguous: mine.filter((r) => (seen.get(r.transactionId) ?? 0) > 1).length,
    };
  }).sort((x, y) => (y.total > x.total ? 1 : y.total < x.total ? -1 : 0));
}
