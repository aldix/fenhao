/**
 * Performance: money-weighted return, realised and unrealised gains.
 *
 * XIRR rather than a simple percentage, because these positions were built with
 * irregular top-ups over years -- a "cost vs value" percentage would flatter a
 * position that was mostly funded last month and punish one funded a decade ago.
 *
 * Cost basis is average cost. Taiwan taxes offshore funds on realised gains and
 * brokers here report average cost, so matching that convention keeps the
 * numbers comparable to the statements rather than inventing a FIFO view of
 * lots that were never tracked as lots.
 */
import { disabledFeedFor, disabledReason } from './sources.js';
import { attributedRows } from './attribution.js';
import { NOT_DISTRIBUTION_ROLES, roleIds } from './roles.js';
import type { DB } from './db.js';
import { bondMarketValues } from './bonds.js';
import * as D from './decimal.js';
import { cashBalances, latestPrices, rateLookup, shareCounts } from './networth.js';
import { ledgerToday } from './today.js';


export interface Flow {
  date: string;
  /** Negative = money in to the position, positive = money out to the investor. */
  amount: D.Dec;
  kind: 'buy' | 'sell' | 'income' | 'transfer_in' | 'transfer_out' | 'terminal';
}

export interface PositionPerformance {
  accountId: number;
  account: string;
  assetClass: string;
  currency: string;
  invested: D.Dec;
  withdrawn: D.Dec;
  income: D.Dec;
  marketValue: D.Dec;
  realised: D.Dec;
  unrealised: D.Dec;
  totalGain: D.Dec;
  simpleReturn: D.Dec | null;
  xirr: number | null;
  /** Nothing was ever transferred in, so cost-based returns are meaningless. */
  noCostBasis: boolean;
  /**
   * The part of `income` that was paid somewhere else -- a bank account -- and
   * so is in neither `marketValue` nor `withdrawn`.
   */
  paidOut: D.Dec;
  /**
   * Distributions arrived before any recorded investment, so no rate of return
   * exists -- money came out before any went in, and every discount rate leaves
   * the NPV positive. Typical case: a fund that paid into a bank account monthly
   * for a year before its holding was ever recorded in the ledger.
   */
  incomeBeforeCost: boolean;
  /**
   * Last cash flow. For a closed position this is when it ended, and it is what
   * `holdingYears` measures to -- measuring to today told a stock sold years ago
   * that it had been held for over a decade, which turns any annualised figure into a
   * number about the calendar rather than about the trade.
   */
  lastFlow: string | null;
  /**
   * The position is finished.
   *
   * For an account that holds securities this means the share count is zero --
   * *not* that the market value is zero. Selling out of a fund usually leaves a
   * few dollars behind (say +58.70 or −9.26 of unswept FX and rounding), and
   * testing the value instead of the shares filed such funds as still held, so
   * they never reached the 已平倉 table.
   *
   * Accounts that never had a trade -- bonds carried as cash, structured
   * products, policies, the rosca -- have no shares to count, so for those the
   * value is the only available test.
   */
  closed: boolean;
  /**
   * Shares arrived as an employee grant. Such accounts may record grants as
   * zero-amount income rows whose share counts live only in the comment text
   * (「第一階段 1000股」). The trades table holds
   * a later reconciling entry that does not cover the full history, so no cost
   * basis can be computed -- and inventing one from the partial data would be
   * worse than admitting it. For tax the basis is market value at each grant.
   */
  employeeGrant: boolean;
  /**
   * Distributions left out of `income` because no rate converts them on their
   * date, as `USD→CNY`. Left out rather than counted at zero, and named so the
   * page can say its 配息 is incomplete.
   */
  unconvertedIncome: string[];
  /** Years from first inflow to `asOf`. XIRR under a year annualises noise. */
  holdingYears: number | null;
  firstFlow: string | null;
  flows: number;
}

/**
 * Internal rate of return on irregularly dated flows, by bisection.
 *
 * Newton's method is the usual choice but diverges on the shapes that show up
 * here -- a position funded, drained to nothing, then refunded. Bisection over
 * a bounded rate is slower and always converges.
 */
export function xirr(flows: Array<{ date: string; amount: number }>): number | null {
  if (flows.length < 2) return null;
  const sorted = [...flows].sort((a, b) => (a.date < b.date ? -1 : 1));
  const t0 = Date.parse(sorted[0]!.date);
  const hasIn = sorted.some((f) => f.amount < 0);
  const hasOut = sorted.some((f) => f.amount > 0);
  if (!hasIn || !hasOut) return null;

  const npv = (rate: number): number => {
    let sum = 0;
    for (const f of sorted) {
      const years = (Date.parse(f.date) - t0) / (365.2425 * 86400_000);
      sum += f.amount / (1 + rate) ** years;
    }
    return sum;
  };

  let lo = -0.9999;
  // 10 (1,000%/yr) is not a ceiling a real rate cannot exceed -- it is one a
  // *short* position exceeds routinely. A stock that made 45% in one month
  // annualises to about 5,700%; NPV never changed sign inside [-0.9999, 10], so
  // xirr returned null and the trade showed no rate at all. Many closed
  // positions were blank for this reason, most of them the best ones.
  // Bisection over the wider bracket costs nothing: 300 halvings resolve any
  // interval to machine precision, and (1+hi)**years stays finite at both ends.
  let hi = 1e12;
  const nlo = npv(lo);
  const nhi = npv(hi);
  if (!Number.isFinite(nlo) || !Number.isFinite(nhi) || nlo * nhi > 0) return null;
  for (let i = 0; i < 300; i++) {
    const mid = (lo + hi) / 2;
    if (npv(mid) * nlo > 0) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Flows per investment account, in the account's own currency.
 *
 * Only transfers count. An investment account is a container, and buying a
 * stock inside it is two ledger rows: cash transfers in from the bank, then an
 * expense inside the account converts that cash into shares. Counting both as
 * "invested" doubles every purchase -- an ETF came out at 200,000 invested
 * against 100,000 actually spent.
 *
 * So the investor's cash flow is what crosses the account boundary; everything
 * inside (buys, sells, dividends received) is a conversion that shows up in the
 * terminal value instead. Dividends are still summed separately for reporting,
 * but they are not a flow in their own right: once swept out they are already
 * counted as a transfer out, and once retained they are already in the balance.
 */
export function positionFlows(db: DB, asOf?: string): Map<number, Flow[]> {
  const out = new Map<number, Flow[]>();
  const push = (id: number, f: Flow) => {
    const list = out.get(id) ?? [];
    list.push(f);
    out.set(id, list);
  };

  for (const t of db
    .prepare(
      `SELECT date, type, amount, transfer_amount, account_id, to_account_id
         FROM transactions WHERE bill_id IS NULL AND (? IS NULL OR date <= ?) ORDER BY date, id`,
    )
    .all(asOf ?? null, asOf ?? null) as Array<{
    date: string;
    type: string;
    amount: number;
    transfer_amount: number | null;
    account_id: number;
    to_account_id: number | null;
  }>) {
    if (t.type === 'transfer') {
      push(t.account_id, { date: t.date, amount: D.fromMinor(t.amount), kind: 'transfer_out' });
      if (t.to_account_id !== null) {
        push(t.to_account_id, {
          date: t.date,
          amount: -D.fromMinor(t.transfer_amount ?? 0),
          kind: 'transfer_in',
        });
      }
    } else if (t.type === 'income') {
      push(t.account_id, { date: t.date, amount: D.fromMinor(t.amount), kind: 'income' });
    }
  }
  return out;
}

/**
 * Classes with a position worth computing a return for.
 *
 * `pension` is excluded. 勞退 is statutory: the employer's 6% is not money
 * the user chose to invest, it cannot be added to, sold, or touched before 60,
 * and there is no decision a return figure would inform. Listing it beside a
 * stock and a bond invites exactly the wrong reading -- that it is part of the
 * portfolio.
 *
 * It keeps its own `pension` asset class rather than being folded into
 * `insurance`: a policy can be surrendered, borrowed against, and has a
 * meaningful XIRR against premiums paid (see `insurance.ts`); 勞退 has none of
 * those properties. It still appears on the accounts page, the allocation
 * page, and its own class page -- just not as a position to be judged.
 */
const INVESTMENT_CLASSES = new Set(['equity', 'fund', 'bond', 'structured', 'insurance', 'rosca']);

/**
 * Share count below which a position counts as sold out.
 *
 * A fund that was fully redeemed still carried 0.0000171 units: ten
 * monthly `remove_shares` rows recorded to nine decimal places do not sum back
 * to the purchase exactly. Fund units are quoted to four decimals, so anything
 * under that is arithmetic dust rather than a holding -- and testing for exact
 * zero left the position filed as live.
 */
const SHARE_DUST = D.parse('0.0001');

/**
 * Average cost of shares still held, per account.
 *
 * `positionPerformance` used to split gain by treating every withdrawal as
 * return of capital first, which is fine for a bond or a policy but wrong the
 * moment part of a holding is sold. Buy 3,000 shares for 300,000 and sell 2,000
 * for 350,000: because the proceeds exceed everything ever paid in, the
 * remaining 1,000 shares were carried at zero cost and the page showed 市值
 * 150,000 alongside 未實現 150,000 -- identical, and read as a coincidence rather
 * than the bug it was. The true split is realised 150,000 and unrealised 50,000
 * against a 100.00 average cost.
 *
 * `free` marks employee grants, where a zero basis is the honest answer rather
 * than an artefact -- see `HoldingDetail.hasFreeShares`.
 */
export function heldCost(db: DB, asOf?: string): Map<number, { cost: D.Dec; free: boolean }> {
  const out = new Map<number, { cost: D.Dec; free: boolean }>();
  const rows = db
    .prepare(
      `SELECT t.account_id AS aid, tr.security_id AS sid, tr.type, tr.quantity, tr.price, tr.commission
         FROM trades tr JOIN transactions t ON t.id = tr.transaction_id
        WHERE t.bill_id IS NULL AND (? IS NULL OR t.date <= ?)
        ORDER BY t.date, t.id`,
    )
    .all(asOf ?? null, asOf ?? null) as Array<{
    aid: number;
    sid: number;
    type: string;
    quantity: string | null;
    price: string | null;
    commission: string | null;
  }>;
  const book = new Map<string, { qty: D.Dec; cost: D.Dec; free: boolean }>();
  for (const t of rows) {
    const key = `${t.aid}:${t.sid}`;
    const a = book.get(key) ?? { qty: D.ZERO, cost: D.ZERO, free: false };
    const q = D.parse(t.quantity);
    const px = D.parse(t.price);
    const fee = D.parse(t.commission);
    if (t.type === 'buy') {
      a.qty += q;
      a.cost += D.mul(q, px) + fee;
    } else if (t.type === 'add_shares') {
      // Shares that appeared without a payment, so their cost is zero -- the
      // `price` on the row is a mark, not what was paid. Such rows sit on
      // transactions of amount 0; had cash changed hands it would be a `buy`.
      //
      // Reading that mark as a cost invented a basis out of a valuation note:
      // a grant of 500 shares recorded at 50.00 with the comment
      // 「Total 500股 * 50 = 25,000」 made the page report a large unrealised
      // loss on a holding that was never paid a dollar for.
      a.qty += q;
      a.free = true;
    } else if (t.type === 'sell' || t.type === 'remove_shares') {
      const avg = a.qty > 0n ? D.div(a.cost, a.qty) : D.ZERO;
      a.qty -= q;
      a.cost -= D.mul(q, avg);
      if (a.qty <= 0n) {
        a.qty = D.ZERO;
        a.cost = D.ZERO;
      }
    }
    book.set(key, a);
  }
  for (const [key, a] of book) {
    const aid = Number(key.split(':')[0]);
    const e = out.get(aid) ?? { cost: D.ZERO, free: false };
    e.cost += a.cost;
    e.free ||= a.free;
    out.set(aid, e);
  }
  return out;
}

export interface DistributionRow {
  transactionId: number;
  date: string;
  /** In the holding account's currency; null when no rate exists for that date. */
  amount: D.Dec | null;
  /** As booked, in the currency of the account it was booked on. */
  original: D.Dec;
  currency: string;
  /** The account the money arrived in: the holding itself, or a bank. */
  account: string;
  /** Paid into another account and claimed by `attribution.ts`. */
  paidOut: boolean;
}

/**
 * Every distribution of every investment account, one row per payment.
 *
 * Two sources. Income booked on the holding account itself, minus the rows that
 * are not distributions: AceMoney books a disposal as income there too, so a
 * `sell` trade attached, 賣 in the comment, or a NOT_DISTRIBUTION role (salary,
 * trading income -- same rule and reasons as investmentIncomeSql() in income.ts).
 *
 * And distributions paid out to a *bank* account. A monthly-distribution fund
 * pays its NAV down as it distributes, so a fund judged on NAV alone is
 * guaranteed to look worse than it was -- two of the three read as losses and
 * were in fact profits. The cash is in the ledger, just booked on a bank account
 * with no category and no comment; `attribution.ts` claims those rows by account
 * and amount band. Unlike income booked on the holding account, this money never
 * crossed the account boundary, so it is *not* already inside `marketValue` or
 * `withdrawn`.
 *
 * The paying account's currency need not be the holding's. A holding priced in
 * CNY can have its dividends arrive in a USD bank account: 10,000 USD added as if
 * it were yuan reports 配息 10,000 instead of roughly 70,000. Converted through
 * TWD at each payment's own date, because a 2021 dividend is not worth its 2026
 * exchange rate. No rate is not zero: such a row keeps `amount: null` and the
 * caller says it could not be converted.
 */
export function positionDistributions(db: DB, asOf?: string): Map<number, DistributionRow[]> {
  const out = new Map<number, DistributionRow[]>();
  const push = (aid: number, r: DistributionRow) => {
    const list = out.get(aid) ?? [];
    list.push(r);
    out.set(aid, list);
  };
  const classes = [...INVESTMENT_CLASSES].map((c) => `'${c}'`).join(', ');
  for (const r of db
    .prepare(
      `SELECT t.id, t.date, t.amount, t.account_id AS aid, a.name AS account, a.currency
         FROM transactions t JOIN accounts a ON a.id = t.account_id
        WHERE t.type = 'income' AND t.bill_id IS NULL AND t.amount > 0
          AND a.asset_class IN (${classes})
          AND (? IS NULL OR t.date <= ?)
          AND NOT EXISTS (SELECT 1 FROM trades s WHERE s.transaction_id = t.id AND s.type = 'sell')
          AND COALESCE(t.comment, '') NOT LIKE '%賣%' -- i18n-ignore: imported AceMoney sale memos
          AND NOT EXISTS (
            SELECT 1 FROM transaction_splits xps
             WHERE xps.transaction_id = t.id
               AND xps.category_id IN ${roleIds(NOT_DISTRIBUTION_ROLES)}
          )
        ORDER BY t.date, t.id`,
    )
    .all(asOf ?? null, asOf ?? null) as Array<{
    id: number;
    date: string;
    amount: number;
    aid: number;
    account: string;
    currency: string;
  }>) {
    const v = D.fromMinor(r.amount);
    push(r.aid, { transactionId: r.id, date: r.date, amount: v, original: v, currency: r.currency, account: r.account, paidOut: false });
  }

  const attributionAccount = new Map<number, number>();
  for (const r of db
    .prepare(
      `SELECT DISTINCT tr.security_id AS sid, t.account_id AS aid
         FROM trades tr
         JOIN transactions t ON t.id = tr.transaction_id
         JOIN accounts a ON a.id = t.account_id
        WHERE a.asset_class IN ('equity', 'fund', 'bond', 'structured')`,
    )
    .all() as Array<{ sid: number; aid: number }>) {
    attributionAccount.set(r.sid, r.aid);
  }
  const accountCurrency = new Map(
    (db.prepare('SELECT id, currency FROM accounts').all() as Array<{ id: number; currency: string }>).map((a) => [
      a.id,
      a.currency,
    ]),
  );
  const rate = rateLookup(db);
  const cross = (v: D.Dec, from: string, to: string, date: string): D.Dec | null => {
    if (from === to) return v;
    const f = rate(from, date);
    const t = rate(to, date);
    if (f === null || t === null || t === D.ZERO) return null;
    return D.div(D.mul(v, f), t);
  };
  for (const r of attributedRows(db)) {
    if (asOf && r.date > asOf) continue;
    const aid = r.holdingAccountId ?? (r.securityId !== null ? attributionAccount.get(r.securityId) : undefined);
    if (aid === undefined) continue;
    const target = accountCurrency.get(aid);
    push(aid, {
      transactionId: r.transactionId,
      date: r.date,
      amount: target ? cross(r.amount, r.currency, target, r.date) : null,
      original: r.amount,
      currency: r.currency,
      account: r.account,
      paidOut: true,
    });
  }
  for (const list of out.values()) list.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : x.transactionId - y.transactionId));
  return out;
}

export function positionPerformance(db: DB, asOf?: string): PositionPerformance[] {
  const on = asOf ?? ledgerToday();
  const flowsByAccount = positionFlows(db, asOf);
  const cash = cashBalances(db, asOf);
  const shares = shareCounts(db, asOf);
  const prices = latestPrices(db, asOf);
  const bondMarks = bondMarketValues(db, asOf);
  const held = heldCost(db, asOf);
  const tradedAccounts = new Set(
    (
      db
        .prepare(
          `SELECT DISTINCT t.account_id AS aid FROM trades tr
             JOIN transactions t ON t.id = tr.transaction_id WHERE t.bill_id IS NULL`,
        )
        .all() as Array<{ aid: number }>
    ).map((r) => r.aid),
  );
  // What each holding paid: booked on itself, or paid to a bank and claimed
  // back by attribution.ts. Shared with the account page's yearly table, so the
  // 配息 figure and the rows under it can never be two different numbers.
  const distributions = positionDistributions(db, asOf);
  const accounts = db
    .prepare('SELECT id, name, currency, asset_class, is_closed, initial_balance FROM accounts')
    .all() as Array<{
    id: number;
    name: string;
    currency: string;
    asset_class: string;
    is_closed: number;
    initial_balance: number;
  }>;

  const grantAccounts = new Set(
    (
      db
        .prepare(
          `SELECT DISTINCT account_id FROM transactions
            WHERE type = 'income' AND amount = 0 AND comment IS NOT NULL AND bill_id IS NULL`,
        )
        .all() as Array<{ account_id: number }>
    ).map((r) => r.account_id),
  );

  const results: PositionPerformance[] = [];
  for (const a of accounts) {
    if (!INVESTMENT_CLASSES.has(a.asset_class)) continue;
    const flows = flowsByAccount.get(a.id) ?? [];
    if (!flows.length) continue;

    let marketValue = bondMarks.get(a.id) ?? cash.get(a.id) ?? D.ZERO;
    const perSecurity = shares.get(a.id) ?? new Map<number, D.Dec>();
    const sharesHeld = D.sum([...perSecurity.values()]);
    const hasTrades = tradedAccounts.has(a.id);
    if (!bondMarks.has(a.id)) {
      for (const [sid, qty] of perSecurity) {
        if (qty === D.ZERO) continue;
        const px = prices.get(sid);
        if (px) marketValue += D.mul(qty, px.price);
      }
    }

    // An opening balance is a position that already existed when the ledger
    // started, so it is money invested -- just before the first recorded flow.
    //
    // A 跟會 (rosca) account can open with a balance: the cycle was already running
    // when the ledger started. Leaving it out counted the payouts against only the
    // contributions made after that date and reported an XIRR ten times the real
    // one. Investment accounts with a zero opening balance are unaffected.
    const opening = D.fromMinor(a.initial_balance);
    const invested = D.sum(flows.filter((f) => f.kind === 'transfer_in').map((f) => -f.amount)) + (opening > 0n ? opening : D.ZERO);
    const withdrawn = D.sum(flows.filter((f) => f.kind === 'transfer_out').map((f) => f.amount));
    // Distributions only -- see positionDistributions for what is not one.
    const dist = distributions.get(a.id) ?? [];
    const paidOut: Flow[] = dist
      .filter((r) => r.paidOut && r.amount !== null)
      .map((r) => ({ date: r.date, amount: r.amount!, kind: 'income' }));
    const paidOutTotal = D.sum(paidOut.map((f) => f.amount));
    const income = D.sum(dist.filter((r) => !r.paidOut).map((r) => r.amount!)) + paidOutTotal;
    const unconvertedIncome = [...new Set(dist.filter((r) => r.amount === null).map((r) => `${r.currency}→${a.currency}`))];

    // Everything taken back out plus what is still there, against what went in
    // -- plus anything the holding paid straight into a bank, which by
    // definition is not in any of those three.
    const totalGain = withdrawn + marketValue - invested + paidOutTotal;

    // Where the account holds securities, the basis of what is still held comes
    // from the average-cost book, so unrealised is market value against real
    // cost and realised is whatever is left of the total. Accounts with no
    // trades -- policies, the rosca, bonds held as cash -- fall back to
    // treating withdrawals as return of capital first, which is right for them
    // because there are no lots to track.
    const basis = held.get(a.id);
    // Two different accounts, two different decompositions.
    //
    // Where the account holds securities there are lots, so the basis of what
    // is still held is real and `unrealised` is market value against it;
    // whatever is left over is realised.
    //
    // Where it does not -- a bond carried as cash, a policy, the rosca -- there
    // are no disposals, so realised is zero by definition and everything that
    // is not identified income is price. Deriving it the other way round, by
    // netting withdrawals off the cost, treated a coupon swept to the bank as
    // capital coming back: a bond bought at 50,000, now worth 45,000, having paid
    // 6,000 of coupons, reported +1,000 of price movement and no income at all
    // rather than −5,000 and +6,000.
    const splitIncome = basis !== undefined || income !== D.ZERO;
    const unrealised = basis ? marketValue - basis.cost : totalGain - income;
    // Kept as a residual so the decomposition stays exact:
    // realised + income + unrealised === totalGain, always.
    const realised = basis ? totalGain - unrealised - (splitIncome ? income : D.ZERO) : D.ZERO;
    const closedNow = hasTrades ? (sharesHeld < 0n ? -sharesHeld : sharesHeld) < SHARE_DUST : marketValue === D.ZERO;
    const all = flows
      .filter((f) => f.kind === 'transfer_in' || f.kind === 'transfer_out')
      .concat(paidOut)
      .sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
    if (opening > 0n) {
      const firstDate = all.reduce<string | null>((d, f) => (!d || f.date < d ? f.date : d), null);
      if (firstDate) all.unshift({ date: firstDate, amount: -opening, kind: 'transfer_in' });
    }
    // Taken by comparison rather than by position: the opening balance is
    // unshifted, so the array's ends only happen to be the extremes today.
    const firstDate = all.reduce<string | null>((d, f) => (!d || f.date < d ? f.date : d), null);
    const lastDate = all.reduce<string | null>((d, f) => (!d || f.date > d ? f.date : d), null);
    // Value what is left over -- but for a finished position, date it when the
    // position finished rather than today.
    //
    // Selling out of a fund leaves a few dollars of unswept FX behind (+91.06,
    // −9.26). Dating those today stretched a four-month trade into a five-year
    // one, and a *negative* nine dollars, discounted over
    // five extra years, dominated the NPV at both ends of the bracket so
    // thoroughly that xirr found no sign change and returned nothing at all.
    if (marketValue !== D.ZERO) {
      all.push({ date: closedNow ? (lastDate ?? on) : on, amount: marketValue, kind: 'terminal' });
    }

    results.push({
      accountId: a.id,
      account: a.name,
      assetClass: a.asset_class,
      currency: a.currency,
      invested,
      withdrawn,
      income: splitIncome ? income : D.ZERO,
      paidOut: paidOutTotal,
      marketValue,
      realised,
      unrealised,
      totalGain,
      // With nothing ever paid in -- shares booked via add_shares, or employer
      // pension contributions -- return is undefined rather than infinite.
      simpleReturn: invested !== 0n ? D.div(totalGain, invested) : null,
      xirr: invested !== 0n ? xirr(all.map((f) => ({ date: f.date, amount: Number(D.toString(f.amount, 4)) }))) : null,
      noCostBasis: invested === 0n,
      incomeBeforeCost: (() => {
        const firstIn = all.find((f) => f.amount < 0n);
        const firstOut = all.find((f) => f.amount > 0n);
        return !!firstIn && !!firstOut && firstOut.date < firstIn.date;
      })(),
      closed: closedNow,
      employeeGrant: grantAccounts.has(a.id),
      unconvertedIncome,
      // Never negative. Taiwan settles T+2, so a stock bought today has its
      // funding transfer dated two days out and the first cash flow sits in the
      // future -- which made this read -0.0055 years. A position that has not
      // started yet has been held for no time, not for minus two days.
      holdingYears: firstDate
        ? Math.max(0, (Date.parse(closedNow ? (lastDate ?? on) : on) - Date.parse(firstDate)) / (365.2425 * 86400_000))
        : null,
      lastFlow: lastDate,
      firstFlow: firstDate ?? flows[0]?.date ?? null,
      flows: all.length,
    });
  }

  return results.sort((x, y) => (y.marketValue > x.marketValue ? 1 : y.marketValue < x.marketValue ? -1 : 0));
}

export interface HoldingDetail {
  securityId: number;
  name: string;
  symbol: string | null;
  currency: string;
  quantity: D.Dec;
  /** Average cost per unit, in the security's currency. */
  averageCost: D.Dec | null;
  costBasis: D.Dec | null;
  price: D.Dec | null;
  priceDate: string | null;
  priceSource: string | null;
  /**
   * Set when the security is auto-quoted from an unofficial source that is not
   * enabled: the reason, for the UI. The price (if any) is the last one stored.
   */
  sourceDisabled: string | null;
  marketValue: D.Dec | null;
  unrealised: D.Dec | null;
  returnPct: D.Dec | null;
  /** Shares that arrived with no purchase price attached to them. */
  hasFreeShares: boolean;
  /** Held once, held no longer. Kept apart so the two do not read as one list. */
  closed: boolean;
  /** Cash gain realised on disposals, net of the average cost relieved. */
  realised: D.Dec;
  lastActivity: string;
}

/**
 * Per-security cost basis inside one account, on a running average.
 *
 * Buys add cash cost plus commission; sells relieve cost at the average then
 * prevailing, which is the convention Taiwanese brokers report and the one the
 * tax treatment of offshore funds follows.
 *
 * `add_shares` carries a price on employee grants (500 @ 50) and zero on
 * corporate actions like a stock split. Only the priced ones contribute cost;
 * the rest are flagged so a return is never quoted against a basis that is
 * missing the shares it is measuring.
 */
export function holdingDetails(db: DB, accountId: number, asOf?: string): HoldingDetail[] {
  const trades = db
    .prepare(
      `SELECT t.date, tr.security_id AS sid, tr.type, tr.quantity, tr.price, tr.commission,
              s.name, s.quote_symbol AS symbol, s.currency
         FROM trades tr
         JOIN transactions t ON t.id = tr.transaction_id
         JOIN securities s ON s.id = tr.security_id
        WHERE t.account_id = ? AND t.bill_id IS NULL AND (? IS NULL OR t.date <= ?)
        ORDER BY t.date, t.id`,
    )
    .all(accountId, asOf ?? null, asOf ?? null) as Array<{
    date: string;
    sid: number;
    type: string;
    quantity: string | null;
    price: string | null;
    commission: string | null;
    name: string;
    symbol: string | null;
    currency: string;
  }>;

  interface Acc {
    name: string;
    symbol: string | null;
    currency: string;
    qty: D.Dec;
    cost: D.Dec;
    free: boolean;
    realised: D.Dec;
    last: string;
  }
  const book = new Map<number, Acc>();

  for (const t of trades) {
    const a =
      book.get(t.sid) ??
      ({
        name: t.name,
        symbol: t.symbol,
        currency: t.currency,
        qty: D.ZERO,
        cost: D.ZERO,
        free: false,
        realised: D.ZERO,
        last: t.date,
      } as Acc);
    a.last = t.date;
    const q = D.parse(t.quantity);
    const px = D.parse(t.price);
    const fee = D.parse(t.commission);

    if (t.type === 'buy') {
      a.qty += q;
      a.cost += D.mul(q, px) + fee;
    } else if (t.type === 'add_shares') {
      // Shares that appeared without a payment, so their cost is zero -- the
      // `price` on the row is a mark, not what was paid. Such rows sit on
      // transactions of amount 0; had cash changed hands it would be a `buy`.
      //
      // Reading that mark as a cost invented a basis out of a valuation note:
      // a grant of 500 shares recorded at 50.00 with the comment
      // 「Total 500股 * 50 = 25,000」 made the page report a large unrealised
      // loss on a holding that was never paid a dollar for.
      a.qty += q;
      a.free = true;
    } else if (t.type === 'sell' || t.type === 'remove_shares') {
      const avg = a.qty > 0n ? D.div(a.cost, a.qty) : D.ZERO;
      if (t.type === 'sell') a.realised += D.mul(q, px) - D.mul(q, avg) - fee;
      a.qty -= q;
      a.cost -= D.mul(q, avg);
      if (a.qty <= 0n) {
        a.qty = D.ZERO;
        a.cost = D.ZERO;
      }
    }
    book.set(t.sid, a);
  }

  const prices = latestPrices(db, asOf);
  const secs = new Map(
    (
      db.prepare('SELECT id, quote_source, quote_symbol, auto_quote FROM securities').all() as Array<{
        id: number;
        quote_source: string;
        quote_symbol: string | null;
        auto_quote: number;
      }>
    ).map((r) => [r.id, r]),
  );

  return [...book]
    .map(([sid, a]) => {
      const px = prices.get(sid);
      const mv = px ? D.mul(a.qty, px.price) : null;
      const basis = a.cost > 0n ? a.cost : null;
      return {
        securityId: sid,
        name: a.name,
        symbol: a.symbol,
        currency: a.currency,
        quantity: a.qty,
        averageCost: basis ? D.div(basis, a.qty) : null,
        costBasis: basis,
        price: px?.price ?? null,
        priceDate: px?.date ?? null,
        priceSource: secs.get(sid)?.quote_source ?? null,
        sourceDisabled: (() => {
          const sec = secs.get(sid);
          const f = sec ? disabledFeedFor(sec) : null;
          return f ? disabledReason(f) : null;
        })(),
        marketValue: mv,
        unrealised: mv && basis ? mv - basis : null,
        returnPct: mv && basis && basis !== 0n ? D.div(mv - basis, basis) : null,
        hasFreeShares: a.free,
        closed: a.qty === D.ZERO,
        realised: a.realised,
        lastActivity: a.last,
      };
    })
    .sort((x, y) => ((y.marketValue ?? 0n) > (x.marketValue ?? 0n) ? 1 : -1));
}
