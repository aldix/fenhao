/**
 * Valuations for securities no feed can price.
 *
 * Typical case: unlisted employee stock. There is no ticker and no exchange;
 * the company publishes an annual 分红后股价 (post-dividend share price) and that
 * is the only mark that exists. The user supplies it (seed/manual-prices.json),
 * with its provenance, rather than it being scraped from anywhere.
 *
 * Check a hand-typed series against what an imported ledger already recorded:
 * values that match confirm the series is annual and which year each belongs to.
 *
 * Dates: annual disclosures tend to land in March or April, so each year's value
 * is dated 1 April. That is an assumption about *when* each valuation took
 * effect, not about its value.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { array, date, dec, int, loadSeed, object, optional, str, type Spec } from './seedfile.js';
import { adopt, adoptedIds, attempt, FormError, parseDate, parseDecimal, sourceOrDefault, today, trimDec } from './edits.js';
import { t } from './i18n/index.js';

export interface AnnualValuation {
  year: number;
  /** Post-dividend share price, CNY. */
  price: string;
  /** Gross dividend per share for that year, CNY. */
  dividend?: string;
  /** Dividend per share after the 10% withholding. */
  dividendNet?: string;
}

/** A dated quote for a holding no feed reaches. `match` is a substring of the security name. */
export interface ManualQuote {
  match: string;
  date: string;
  price: string;
  note: string;
}

/** An annual valuation series (unlisted shares), dated 1 April of each year. */
export interface ValuationSeries {
  match: string;
  values: AnnualValuation[];
  note: string;
}

/**
 * What an insurer states for a fund held inside a policy, for checking the app
 * against. The insurer's own percentages use its own cost basis, so only the
 * units and market value are expected to agree.
 */
export interface PolicyFundMark {
  match: string;
  code: string;
  asOf: string;
  units: string;
  price: string;
  value: string;
  cost: string;
  avgPrice: string;
  /** The insurer's own cumulative return, distributions included. */
  totalReturn: string;
}

export interface ManualPriceSeed {
  series: ValuationSeries[];
  quotes: ManualQuote[];
  policyFundMarks: PolicyFundMark[];
}

const MANUAL_PRICE_SEED: Spec<ManualPriceSeed> = object({
  series: array(
    object({
      match: str,
      values: array(
        object({ year: int, price: dec, dividend: optional(dec), dividendNet: optional(dec) }),
      ),
      note: str,
    }),
  ),
  quotes: array(object({ match: str, date: date, price: dec, note: str })),
  policyFundMarks: array(
    object({
      match: str,
      code: str,
      asOf: date,
      units: dec,
      price: dec,
      value: dec,
      cost: dec,
      avgPrice: dec,
      totalReturn: dec,
    }),
  ),
});

/** Hand-supplied marks, from `$LEDGER_HOME/seed/manual-prices.json`. */
export function loadManualPriceSeed(): ManualPriceSeed {
  return loadSeed('manual-prices', MANUAL_PRICE_SEED, { series: [], quotes: [], policyFundMarks: [] });
}

export function seedManualPrices(db: DB): { inserted: number; securities: number; removed: number } {
  const put = db.prepare(
    `INSERT INTO security_prices (security_id, date, price, source, note) VALUES (?, ?, ?, 'user', ?)
     ON CONFLICT(security_id, date) DO UPDATE SET price = excluded.price, note = excluded.note`,
  );
  // Securities whose prices were edited in the app: the file no longer writes
  // or sweeps them (edits.ts).
  const adopted = adoptedIds(db, 'manual-prices');
  let inserted = 0;
  let securities = 0;
  let removed = 0;
  db.transaction(() => {
    // What this file declares, so anything else hand-entered can be cleared.
    const declared = new Map<number, Set<string>>();
    const claim = (id: number, date: string) => {
      if (!declared.has(id)) declared.set(id, new Set());
      declared.get(id)!.add(date);
    };
    for (const s of loadManualPriceSeed().series) {
      const rows = db.prepare('SELECT id FROM securities WHERE name LIKE ?').all(`%${s.match}%`) as Array<{
        id: number;
      }>;
      for (const r of rows) {
        if (adopted.has(r.id)) continue;
        securities++;
        for (const v of s.values) {
          claim(r.id, `${v.year}-04-01`);
          inserted += put.run(r.id, `${v.year}-04-01`, v.price, seriesNote(s.note, v.year)).changes;
        }
      }
    }
    for (const q of loadManualPriceSeed().quotes) {
      const rows = db.prepare('SELECT id FROM securities WHERE name LIKE ?').all(`%${q.match}%`) as Array<{
        id: number;
      }>;
      for (const r of rows) {
        if (adopted.has(r.id)) continue;
        securities++;
        claim(r.id, q.date);
        inserted += put.run(r.id, q.date, q.price, q.note).changes;
      }
    }
    // Correcting a mark here has to actually take effect. With
    // `DO NOTHING` and no sweep, a superseded quote stayed in the table and --
    // being the later date -- kept winning: a corrected 9.28 @ 07/31 lost to
    // the 9.29 @ 08/03 it was meant to replace, and the balance sheet
    // went on quoting a number no longer written down anywhere.
    for (const [id, dates] of declared) {
      const keep = [...dates];
      removed += db
        .prepare(
          `DELETE FROM security_prices WHERE security_id = ? AND source = 'user'
             AND date NOT IN (${keep.map(() => '?').join(', ')})`,
        )
        .run(id, ...keep).changes;
    }
  })();
  return { inserted, securities, removed };
}

/** An annual valuation's provenance: the series note, and that 1 April is an assumed date. */
function seriesNote(note: string, year: number): string {
  return t('{note}（{year} 年度估值，日期假設為 4 月 1 日）', { note, year });
}

// ------------------------------------------------------------------ editing in the app

export interface PriceRow {
  date: string;
  price: string;
  source: string;
  note: string | null;
}

/** Where a price came from: the feed's name, or what was noted with one entered by hand. */
export const priceSource = (r: Pick<PriceRow, 'source' | 'note'>): string => (r.source === 'user' ? (r.note ?? t('手動')) : r.source);

/** Every stored price of a security, newest first (feed prices too, so a mark can be read against them). */
export function priceRows(db: DB, securityId: number, limit = 400): PriceRow[] {
  return db
    .prepare('SELECT date, price, source, note FROM security_prices WHERE security_id = ? ORDER BY date DESC LIMIT ?')
    .all(securityId, limit) as PriceRow[];
}

export interface ManualPriceInput {
  securityId: number;
  date?: string | null;
  price?: string | null;
  /** Where the figure came from: the statement, the company's notice. Blank = 使用者輸入 <today>. */
  source?: string | null;
}

/**
 * Record a dated price for a security by hand (`source = 'user'`, provenance in
 * `note`). Replaces whatever that date held, feed price included: a statement
 * NAV is the figure the user vouches for. Adopts the security, so
 * `seed/manual-prices.json` no longer rewrites or sweeps its prices.
 */
export function saveManualPrice(db: DB, input: ManualPriceInput): { ok: true } | { ok: false; error: string } {
  return attempt(() => {
    const sec = db.prepare('SELECT id, name FROM securities WHERE id = ?').get(input.securityId) as
      | { id: number; name: string }
      | undefined;
    if (!sec) throw new FormError(t('找不到這個標的'));
    const date = parseDate(input.date, t('日期'));
    if (date > today()) throw new FormError(t('日期不能在未來：價格是某一天已經公布的數字'));
    const price = parseDecimal(input.price, t('價格'), { positive: true });
    db.transaction(() => {
      db.prepare(
        `INSERT INTO security_prices (security_id, date, price, source, note) VALUES (?, ?, ?, 'user', ?)
         ON CONFLICT(security_id, date) DO UPDATE SET price = excluded.price, source = 'user', note = excluded.note`,
      ).run(sec.id, date, trimDec(price), sourceOrDefault(input.source));
      adopt(db, 'manual-prices', sec.id);
    })();
    return {};
  });
}

/** Remove one hand-entered price. Feed prices are not deleted here (the next refresh would bring them back). */
export function deleteManualPrice(db: DB, securityId: number, date: string): { ok: boolean; error?: string } {
  const r = db.transaction(() => {
    const n = db.prepare("DELETE FROM security_prices WHERE security_id = ? AND date = ? AND source = 'user'").run(securityId, date).changes;
    if (n) adopt(db, 'manual-prices', securityId);
    return n;
  })();
  return r ? { ok: true } : { ok: false, error: t('這一天沒有手動輸入的價格') };
}

/**
 * Securities a manual price is for: those set to 手動輸入報價 and anything that
 * already has a hand-entered price, with the latest price and whether it is held.
 */
export function manualPriceSecurities(db: DB): Array<{
  id: number;
  name: string;
  currency: string;
  quoteSource: string;
  held: boolean;
  last: PriceRow | null;
  userMarks: number;
  adopted: boolean;
}> {
  const rows = db
    .prepare(
      `SELECT s.id, s.name, s.currency, s.quote_source AS quoteSource,
              EXISTS (SELECT 1 FROM trades t WHERE t.security_id = s.id) AS held,
              (SELECT COUNT(*) FROM security_prices p WHERE p.security_id = s.id AND p.source = 'user') AS userMarks,
              EXISTS (SELECT 1 FROM seed_adopted a WHERE a.module = 'manual-prices' AND a.entity_id = s.id) AS adopted
         FROM securities s
        WHERE s.quote_source = 'manual'
           OR EXISTS (SELECT 1 FROM security_prices p WHERE p.security_id = s.id AND p.source = 'user')
        ORDER BY held DESC, s.name`,
    )
    .all() as Array<{ id: number; name: string; currency: string; quoteSource: string; held: number; userMarks: number; adopted: number }>;
  const last = db.prepare('SELECT date, price, source, note FROM security_prices WHERE security_id = ? ORDER BY date DESC LIMIT 1');
  return rows.map((r) => ({
    ...r,
    held: !!r.held,
    adopted: !!r.adopted,
    last: (last.get(r.id) as PriceRow | undefined) ?? null,
  }));
}

/**
 * Cross-check: dividends implied by the per-share figures against what the
 * ledger actually received.
 *
 * Such dividends are often recorded in a bank account, under a comment that
 * names the holding -- sometimes misspelt. Searching the security's own name
 * finds nothing, which is how they first look missing. Payment can arrive
 * already converted to another currency than the share price's, so the
 * comparison is approximate on FX alone.
 */
export interface ExpectedDividend {
  security: string;
  year: number;
  shares: string;
  perShareNet: string;
  expected: string;
  recorded: string;
  currency: string;
}

export function expectedDividends(db: DB): ExpectedDividend[] {
  const out: ExpectedDividend[] = [];
  // Decimal throughout (rule 1): share counts run to 9 dp and a float sum of
  // them, times a per-share amount, is how a 0.01 ends up in a money column.
  const SIGN: Record<string, bigint> = { buy: 1n, sell: -1n, add_shares: 1n, remove_shares: -1n, dividend: 0n };
  for (const s of loadManualPriceSeed().series) {
    const sec = db.prepare('SELECT id, name, currency FROM securities WHERE name LIKE ?').get(`%${s.match}%`) as
      | { id: number; name: string; currency: string }
      | undefined;
    if (!sec) continue;
    const trades = db
      .prepare(
        `SELECT t.date, tr.type, tr.quantity FROM trades tr
           JOIN transactions t ON t.id = tr.transaction_id
          WHERE tr.security_id = ? AND t.bill_id IS NULL ORDER BY t.date`,
      )
      .all(sec.id) as Array<{ date: string; type: string; quantity: string | null }>;

    for (const v of s.values) {
      if (!v.dividendNet) continue;
      const on = `${v.year}-04-01`;
      let shares = D.ZERO;
      for (const t of trades) {
        if (t.date > on) break;
        shares += (SIGN[t.type] ?? 0n) * D.parse(t.quantity ?? '0');
      }
      if (shares <= D.ZERO) continue;
      const recorded = db
        .prepare(
          `SELECT COALESCE(SUM(t.amount), 0) AS minor FROM transactions t
             JOIN accounts a ON a.id = t.account_id
            WHERE t.type = 'income' AND t.bill_id IS NULL AND a.name LIKE ?
              AND substr(t.date, 1, 4) = ?
              AND NOT EXISTS (SELECT 1 FROM trades tr WHERE tr.transaction_id = t.id AND tr.type = 'sell')`,
        )
        .get(`%${s.match}%`, String(v.year)) as { minor: number };
      out.push({
        security: sec.name,
        year: v.year,
        shares: D.toString(shares, 0),
        perShareNet: v.dividendNet,
        expected: D.toString(D.mul(shares, D.parse(v.dividendNet)), 0),
        recorded: D.toString(D.fromMinor(recorded.minor), 0),
        currency: sec.currency,
      });
    }
  }
  return out;
}

/**
 * Check the app against the insurer's own statement for these two.
 *
 * The market values should agree to a few dollars; the *percentages* will not,
 * and that is not a bug. An insurer may divide the gain by 持有成本 -- units still held
 * times the original average price -- so the cost of units already redeemed to
 * fund the monthly payout drops out of the denominator. The app divides by cash
 * actually paid in, which is what the bank statement shows. Same money,
 * different question; docs/insurance-returns.md describes a similar gap.
 */
/** CLI report lines, in the ledger's language. */
export function checkPolicyFunds(db: DB): string[] {
  const out: string[] = [];
  for (const m of loadManualPriceSeed().policyFundMarks) {
    const sec = db.prepare('SELECT id, name FROM securities WHERE name LIKE ?').get(`%${m.match}%`) as
      | { id: number; name: string }
      | undefined;
    if (!sec) {
      out.push('✗ ' + t('{code} 找不到對應的證券（{match}）', { code: m.code, match: m.match }));
      continue;
    }
    // Summed per row in decimal: SQL SUM over the text column is a float and can come back
    // as "-1.26e-14", which D.parse rightly refuses.
    const rows = db
      .prepare(
        `SELECT tr.type, tr.quantity
           FROM trades tr JOIN transactions t ON t.id = tr.transaction_id
          WHERE tr.security_id = ? AND t.bill_id IS NULL`,
      )
      .all(sec.id) as Array<{ type: string; quantity: string | number }>;
    let ledgerUnits = D.ZERO;
    for (const r of rows) {
      const q = D.parse(String(r.quantity));
      ledgerUnits = r.type === 'buy' || r.type === 'add_shares' ? ledgerUnits + q : ledgerUnits - q;
    }
    const statedUnits = D.parse(m.units);
    const drift = ledgerUnits - statedUnits;
    const priced = db
      .prepare('SELECT price, date FROM security_prices WHERE security_id = ? ORDER BY date DESC LIMIT 1')
      .get(sec.id) as { price: string; date: string } | undefined;
    out.push(
      `${m.code}  ${sec.name}`,
      '   ' + t('單位數  帳本 {ledger}  保險公司 {insurer}  差 {drift}', { ledger: D.format(ledgerUnits, 6), insurer: D.format(statedUnits, 6), drift: D.format(drift, 6) }),
      '   ' + t('報價    {ours}  保險公司 {price} @ {date}', { ours: priced ? `${priced.price} @ ${priced.date}` : t('(無)'), price: m.price, date: m.asOf }),
    );
    // One month of redemptions is about 4-6 units. More than that means the
    // ledger is missing months, not rounding.
    if ((drift < 0n ? -drift : drift) > D.parse('12'))
      out.push('   ' + t('⚠ 單位數差超過 12 —— 帳本可能漏了幾個月的贖回，不是四捨五入'));
  }
  return out;
}
