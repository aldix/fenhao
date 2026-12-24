/**
 * Is the price of a fund buy anywhere near what the fund was quoted at?
 *
 * Units and price are typed from a statement, and a buy takes whatever is typed.
 * With the two the wrong way round, or with another fund's figures, the total is
 * still right and so is every cash balance; only the holding is wrong, and no
 * page says so. A buy entered by hand is therefore compared with the fund's own
 * last quote, and one far from it is asked about before it is recorded.
 *
 *   - **What is compared is the buy as it is written**, inside the transaction
 *     that writes it, so there is no second idea of what a form meant. A
 *     question takes the whole write back: rows, schedule, new payee and all.
 *   - **A confirmation is for those figures and that quote** (`key`), and for
 *     one entry. With anything else the question is asked again, and with no
 *     fund buy left in the form there is nothing to confirm: it is refused.
 *   - **It is a heuristic**: below half or above twice the quote. Two funds with
 *     similar prices pass it. Where there is nothing to compare with, the buy is
 *     recorded and the page says that the price was not checked. Zero, a later
 *     quote and another fund's quote are nothing to compare with.
 *
 * The entry form, the posting of a recurring purchase and the agent tools ask.
 * Imports bring what a bank or a broker wrote, and do not.
 */
import { createHash } from 'node:crypto';
import type { DB } from './db.js';
import * as D from './decimal.js';
import { entryGroup } from './entry-group.js';
import { writeError } from './entry.js';
import type { PriceRow } from './manual-prices.js';
import { t } from './i18n/index.js';

export interface FundPrice {
  securityId: number;
  fund: string;
  date: string;
  units: D.Dec;
  price: D.Dec;
  /** What the price is in: the currency of the account the buy is on. */
  currency: string;
  /** What the fund is quoted in. */
  quotedIn: string;
  /** Its last quote above zero on or before that day. None when it is quoted in another currency. */
  quote: (Omit<PriceRow, 'price'> & { price: D.Dec }) | null;
  /** `far`: below half or above twice the quote. `no-quote` and `other-currency`: not compared. */
  verdict: 'near' | 'far' | 'no-quote' | 'other-currency';
  /** Other buys on record of the same units at the same price, on that day and account. */
  same: number[];
  /** The buy's own figures, which a corrected memo leaves as they were. */
  figures: string;
  /** Everything a confirmation is given for. */
  key: string;
}

function lastQuote(db: DB, securityId: number, date: string): FundPrice['quote'] {
  const rows = db.prepare('SELECT date, price, source, note FROM security_prices WHERE security_id = ? AND date <= ? ORDER BY date DESC');
  for (const q of rows.iterate(securityId, date) as Iterable<PriceRow>) if (D.parse(q.price) > 0n) return { ...q, price: D.parse(q.price) };
  return null;
}

/** The buy of a fund that this entry is, or is a row of; null when there is none, or no price on it. */
export function fundPrice(db: DB, id: number): FundPrice | null {
  const g = entryGroup(db, id);
  if (!g) return null;
  const row = g.rows.find((r) => g.trades.get(r.id)?.type === 'buy');
  const buy = row && g.trades.get(row.id);
  if (!row || !buy?.price) return null;
  // A fund by its own class, or by the account's: imports know some funds only by the account they are in.
  const on = db
    .prepare(
      `SELECT s.name AS fund, s.currency AS quotedIn, a.currency, 'fund' IN (s.asset_class, a.asset_class) AS isFund
         FROM securities s, accounts a WHERE s.id = ? AND a.id = ?`,
    )
    .get(buy.security_id, row.account_id) as { fund: string; quotedIn: string; currency: string; isFund: number };
  if (!on.isFund) return null;

  const [units, price] = [D.parse(buy.quantity), D.parse(buy.price)];
  const quote = on.quotedIn === on.currency ? lastQuote(db, buy.security_id, row.date) : null;
  const verdict =
    on.quotedIn !== on.currency ? 'other-currency' : !quote ? 'no-quote' : price * 2n < quote.price || price > quote.price * 2n ? 'far' : 'near';
  const same = (
    db
      .prepare(
        `SELECT t.id, x.quantity, x.price FROM trades x JOIN transactions t ON t.id = x.transaction_id
          WHERE x.type = 'buy' AND x.security_id = ? AND t.account_id = ? AND t.date = ? AND t.bill_id IS NULL AND t.id != ? ORDER BY t.id`,
      )
      .all(buy.security_id, row.account_id, row.date, row.id) as Array<{ id: number; quantity: string | null; price: string | null }>
  )
    .filter((x) => D.parse(x.quantity) === units && D.parse(x.price) === price)
    .map((x) => x.id);

  const figures = JSON.stringify([buy.security_id, row.account_id, row.date, D.toString(units), D.toString(price), D.toString(D.parse(buy.commission))]);
  // The rows without their ids: the ones a question took back are written again under new ones.
  // `same` ends a confirmation with the entry it was given for: sent twice, the second finds the first.
  const asked = [
    figures,
    g.record ? [g.record.bill_id, g.record.period] : null,
    g.rows.map((r) => [r.type, r.date, r.account_id, r.to_account_id, r.amount, r.transfer_amount]),
    [on.currency, on.quotedIn, verdict, quote && [D.toString(quote.price), quote.date, quote.source, quote.note]],
    same,
  ];
  return {
    securityId: buy.security_id, fund: on.fund, date: row.date, units, price, currency: on.currency, quotedIn: on.quotedIn, quote, verdict, same, figures,
    key: createHash('sha256').update(JSON.stringify(asked)).digest('hex').slice(0, 16),
  };
}

/** The comparison a write calls for: none when it left the buy as it was. */
export const newFundPrice = (was: FundPrice | null, now: FundPrice | null): FundPrice | null => (now && now.figures !== was?.figures ? now : null);

/** Takes the write back that it is asked about, or that has no buy to confirm the price of (null). */
class Question extends Error {
  constructor(readonly price: FundPrice | null) {
    super('asked');
  }
}

/**
 * Do a write for someone at a form, and keep it only if the fund buy in it, if
 * there is one, has a price near the fund's quote or is the one they confirmed.
 * `seen` is the `key` of the question they were shown; `editing` the entry the
 * write corrects. Not kept: `ok` is false, with the comparison to ask about, or
 * `purchase` when they confirmed a price and the write has no fund buy.
 */
export function askingFundPrice<T extends { ok: boolean; id?: number; error?: string }>(
  db: DB,
  o: { seen: string | null; editing?: number | null },
  write: () => T,
): T & { price?: FundPrice; purchase?: true } {
  try {
    // Immediate: the quote it is compared with is the one there is when it is written.
    return db
      .transaction((): T & { price?: FundPrice } => {
        const was = o.editing ? fundPrice(db, o.editing) : null;
        const r = write();
        if (!r.ok || !r.id) return r;
        const now = fundPrice(db, r.id);
        if (o.seen && !now) throw new Question(null);
        const price = newFundPrice(was, now);
        if (!price) return r;
        if (price.verdict === 'far' && price.key !== o.seen) throw new Question(price);
        return { ...r, price };
      })
      .immediate();
  } catch (e) {
    if (!(e instanceof Question)) return { ok: false, error: writeError(e) } as T;
    const asked = e.price
      ? { error: t('單價和這檔基金的報價差很多，請先確認。這次沒有存檔。'), price: e.price }
      : { error: t('剛才按的是「單價沒有錯」，但現在填的內容裡已經沒有基金的買進，所以沒有存檔。請把買進的資料補回來；如果本來就不記買進，改按一般的按鈕。'), purchase: true };
    return { ok: false, ...asked } as T & { price?: FundPrice; purchase?: true };
  }
}
