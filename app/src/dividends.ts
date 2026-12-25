/**
 * When Taiwan holdings go ex-dividend, and when the cash actually lands.
 *
 * Two different questions, and only the first one is published:
 *
 *   除息日  -- announced by TWSE/TPEx ahead of time, and recorded by Yahoo
 *             afterwards. A fact.
 *   發放日  -- not in any of the open APIs. TWSE's 股利分派 table has the
 *             board and AGM dates but no payment date; TPEx's equivalent has
 *             been stale since 2021.
 *
 * So the payment date is derived from the owner's own ledger instead: every
 * recorded dividend receipt is matched to its ex-date to give an observed lag.
 * A large-cap that paid 29 days after the ex-date two years running will very
 * likely do so again; that is a better prediction than any rule of thumb, and
 * it is the owner's own data.
 *
 * Sources are layered because none covers everything:
 *
 *   Yahoo                 ex-date + amount, TWSE and TPEx, past events only
 *   TWT48U_ALL            上市 除權除息預告, the next ~two months
 *   tpex_exright_prepost  上櫃 除權除息預告, same window
 *   t187ap45_L            上市 股利分派, the declared amount before any date
 *                         is set -- the only source for "how much, eventually"
 */
import { errorText, fetchInTime, requireSource, sourceEnabled } from './sources.js';
import type { DB } from './db.js';
import type { RunLog } from './runlog.js';
import * as D from './decimal.js';
import { sleep } from './market.js';
import { APP_ID_BASE } from './entry.js';
import { postingCategory, unmappedMessage } from './roles.js';
import { t } from './i18n/index.js';
import { ledgerToday } from './today.js';

export interface DividendEvent {
  securityId: number;
  security: string;
  symbol: string;
  exDate: string;
  cashPerShare: D.Dec;
  stockPerShare: D.Dec;
  source: string;
}

/** `1150805` -> `2026-08-05`. Taiwan open data is all ROC years. */
export function fromRoc(d: string): string | null {
  const s = (d ?? '').trim();
  if (!/^\d{7}$/.test(s)) return null;
  return `${Number(s.slice(0, 3)) + 1911}-${s.slice(3, 5)}-${s.slice(5, 7)}`;
}

const num = (v: unknown): D.Dec => {
  const s = String(v ?? '').trim().replace(/,/g, '');
  return /^-?\d+(\.\d+)?$/.test(s) ? D.parse(s) : D.ZERO;
};

export interface Announced {
  code: string;
  exDate: string;
  cash: D.Dec;
  stock: D.Dec;
  source: string;
}

/**
 * What a forecast row says. Both tables also list the 除權 of a cash capital
 * increase -- the right to subscribe to new shares, with a subscription ratio
 * and price and no dividend at all -- and the calendar showed it as a dividend
 * of zero, already ex and still owed.
 *
 * - `event`: its type includes 息 (whose amount may not be announced yet), or
 *   it carries a cash or stock amount.
 * - `rights`: a 權 type without 息, no cash or stock, and a positive
 *   subscription ratio -- affirmative evidence of a capital increase.
 * - `unclear`: anything else. Neither stored nor used to delete a stored row.
 */
function classify(kind: string | undefined, cash: D.Dec, stock: D.Dec, subscription: D.Dec): 'event' | 'rights' | 'unclear' {
  const k = kind ?? '';
  // i18n-ignore: TWSE/TPEx field values
  if (k.includes('息') || cash > 0n || stock > 0n) return 'event';
  // i18n-ignore: TWSE/TPEx field values
  if (k.includes('權') && subscription > 0n) return 'rights';
  return 'unclear';
}

/** A 除權除息預告表 row that pays nothing: the 除權 of a cash capital increase. */
export interface RightsOnly {
  code: string;
  exDate: string;
  source: string;
}

export interface AnnouncedTables {
  /** Rows that distribute something, cash (possibly unannounced) or stock. */
  events: Announced[];
  /**
   * Rows positively identified as subscription rights. Kept so a refresh can
   * remove the zero forecast an older parser stored for exactly this board,
   * security and ex-date; nothing else identifies such a row as rights.
   */
  rights: RightsOnly[];
}

/**
 * Both boards' 除權除息預告表 rows, split into distributions and rights-only
 * rows; a row that is neither (no type, no amount, no subscription) is left out.
 */
export function parseAnnounced(twse: Array<Record<string, string>>, tpex: Array<Record<string, string>>): AnnouncedTables {
  const events: Announced[] = [];
  const rights: RightsOnly[] = [];
  const add = (code: string, exDate: string, kind: string | undefined, cash: D.Dec, stock: D.Dec, subscription: D.Dec, source: string) => {
    const c = classify(kind, cash, stock, subscription);
    if (c === 'event') events.push({ code, exDate, cash, stock, source });
    else if (c === 'rights') rights.push({ code, exDate, source });
  };
  for (const r of twse) {
    const exDate = fromRoc(r.Date ?? '');
    if (!exDate) continue;
    // The board tables quote the stock dividend as shares per share, while
    // 股利分派 quotes it as 元/股 of a 10-dollar par. Normalise to 元/股.
    const stock = D.mul(num(r.StockDividendRatio), D.parse('10'));
    add((r.Code ?? '').trim(), exDate, r.Exdividend, num(r.CashDividend), stock, num(r.SubscriptionRatio), 'twse-forecast');
  }
  for (const r of tpex) {
    const exDate = fromRoc(r.ExRrightsExDividendDate ?? '');
    if (!exDate) continue;
    const stock = D.mul(num(r.StockDividendRatio), D.parse('10'));
    add(
      (r.SecuritiesCompanyCode ?? '').trim(), exDate, r.ExRrightsExDividend,
      num(r.CashDividend), stock, num(r.SubscriptionRatioToNewSharesIssued), 'tpex-forecast',
    );
  }
  return { events, rights };
}

/** Both boards' 除權除息預告表 -- what is coming but has not happened yet. */
export async function fetchAnnounced(): Promise<AnnouncedTables> {
  const table = async (url: string): Promise<Array<Record<string, string>>> => {
    const res = await fetchInTime(url, { headers: { accept: 'application/json' } });
    // An error page can be valid JSON, and an empty list would read as "nothing announced".
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${new URL(url).host}`);
    const rows = (await res.json()) as unknown;
    if (!Array.isArray(rows)) throw new Error(`unexpected answer from ${new URL(url).host}`);
    return rows as Array<Record<string, string>>;
  };
  const twse = await table('https://openapi.twse.com.tw/v1/exchangeReport/TWT48U_ALL');
  await sleep(400);
  const tpex = await table('https://www.tpex.org.tw/openapi/v1/tpex_exright_prepost');
  return parseAnnounced(twse, tpex);
}

/** Ex-dates Yahoo has already recorded, for one symbol. */
export async function fetchYahooDividends(
  symbol: string,
  fromEpoch: number,
): Promise<Array<{ exDate: string; cash: D.Dec }>> {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?interval=1d&period1=${Math.floor(fromEpoch)}&period2=${Math.floor(Date.now() / 1000)}&events=div`;
  requireSource('yahoo');
  const res = await fetchInTime(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${symbol}`);
  const body = (await res.json()) as {
    chart?: { result?: Array<{ events?: { dividends?: Record<string, { date: number; amount: number }> } }> };
  };
  const ev = body.chart?.result?.[0]?.events?.dividends ?? {};
  return Object.values(ev).map((v) => ({
    exDate: new Date(v.date * 1000).toISOString().slice(0, 10),
    cash: D.parse(String(v.amount)),
  }));
}

export interface DividendRefresh {
  yahoo: number;
  /** TW holdings whose past ex-dates were not read because Yahoo is not enabled. */
  yahooDisabled: number;
  announced: number;
  failed: Array<{ subject: string; error: string }>;
}

/** The quote_runs source of these requests; the forecast tables are one item, ANNOUNCED. */
const DIV_SOURCE = 'yahoo-div';
const ANNOUNCED = 'announced';

/** Taiwan holdings worth asking about: quoted on a local board and still held. */
function twHoldings(db: DB): Array<{ id: number; name: string; symbol: string; source: string }> {
  return db
    .prepare(
      `SELECT s.id, s.name, s.quote_symbol AS symbol, s.quote_source AS source
         FROM securities s
        WHERE s.quote_source IN ('twse', 'tpex')
          -- No symbol, nothing to look up (a demo holding labelled twse has none).
          AND s.quote_symbol IS NOT NULL
          AND EXISTS (SELECT 1 FROM trades t WHERE t.security_id = s.id)
        ORDER BY s.id`,
    )
    .all() as Array<{ id: number; name: string; symbol: string; source: string }>;
}

const holdingsKey = (held: Array<{ id: number; symbol: string; source: string }>) => held.map((h) => `${h.id}:${h.source}:${h.symbol}`).join(',');

/**
 * `announced` is the parsed forecast tables, or null when they could not be
 * fetched -- then the stored forecast rows are left as they are.
 */
export async function refreshDividends(
  db: DB,
  opts: { verbose?: boolean; from?: string; announced?: AnnouncedTables | null; log?: RunLog } = {},
): Promise<DividendRefresh> {
  const from = Date.parse(opts.from ?? '2019-01-01') / 1000;
  const failed: DividendRefresh['failed'] = [];
  const put = db.prepare(
    `INSERT INTO dividend_events (security_id, ex_date, cash_per_share, stock_per_share, source)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(security_id, ex_date) DO UPDATE SET
       -- A forecast never overwrites an observed payment: the announcement is
       -- indicative, the ex-date that actually happened is not.
       cash_per_share = CASE WHEN excluded.source LIKE '%forecast' AND dividend_events.source = 'yahoo'
                             THEN dividend_events.cash_per_share ELSE excluded.cash_per_share END,
       -- Yahoo reports cash only, so its 0 is "not said", and the announced shares stand.
       stock_per_share = CASE WHEN excluded.source = 'yahoo'
                              THEN dividend_events.stock_per_share ELSE excluded.stock_per_share END,
       source = CASE WHEN excluded.source LIKE '%forecast' AND dividend_events.source = 'yahoo'
                     THEN dividend_events.source ELSE excluded.source END`,
  );

  const held = twHoldings(db);
  let yahoo = 0;
  // Past ex-dates come from Yahoo (opt-in); the official announcement tables
  // below still run without it.
  const yahooOn = sourceEnabled('yahoo');
  for (const s of yahooOn ? held : []) {
    const sym = s.source === 'twse' ? `${s.symbol}.TW` : `${s.symbol}.TWO`;
    const subject = `${s.id}:${sym}`;
    if (opts.log?.recent(DIV_SOURCE, subject)) {
      opts.log.reuse();
      continue;
    }
    try {
      const rows = await fetchYahooDividends(sym, from);
      db.transaction(() => {
        for (const r of rows) put.run(s.id, r.exDate, D.toString(r.cash, 6), '0', 'yahoo');
      })();
      yahoo += rows.length;
      opts.log?.ok(DIV_SOURCE, subject);
      // i18n-ignore (terminal output)
      if (opts.verbose && rows.length) console.log(`  ✓ ${s.name.slice(0, 20).padEnd(22)} ${sym.padEnd(10)} ${rows.length} 次除息`);
    } catch (e) {
      const msg = errorText(e);
      opts.log?.fail(DIV_SOURCE, subject, msg);
      failed.push({ subject: `${s.name} (${sym})`, error: msg });
      if (opts.verbose) console.log(`  ✗ ${s.name.slice(0, 20).padEnd(22)} ${sym.padEnd(10)} ${msg}`);
    }
    await sleep(900);
  }

  // Announcements last, so an upcoming ex-date lands even where Yahoo is silent.
  let announced = 0;
  try {
    // By code alone, so a stock that moved boards is still found; its own board decides
    // only when the ledger has the code on both.
    const holding = (code: string, source: string) => {
      const same = held.filter((s) => s.symbol === code);
      return same.find((s) => source === `${s.source}-forecast`) ?? same[0];
    };
    // A zero forecast that an older parser stored for a capital-increase 除權
    // goes only when the current table names it as rights, on the same board,
    // security and ex-date. A zero row is otherwise indistinguishable from a 息
    // whose amount is not announced yet, and a forecast table dropping a row
    // says nothing about which one it was, so anything else stays.
    const dropRights = db.prepare(
      `DELETE FROM dividend_events WHERE security_id = ? AND ex_date = ? AND source = ?
          AND CAST(cash_per_share AS REAL) = 0 AND CAST(stock_per_share AS REAL) = 0`,
    );
    announced = db.transaction(() => {
      let n = 0;
      for (const r of opts.announced?.rights ?? []) {
        const s = holding(r.code, r.source);
        if (s) dropRights.run(s.id, r.exDate, r.source);
      }
      for (const a of opts.announced?.events ?? []) {
        const s = holding(a.code, a.source);
        if (!s) continue;
        put.run(s.id, a.exDate, D.toString(a.cash, 6), D.toString(a.stock, 6), a.source);
        n++;
      }
      return n;
    })();
    // Only now is it done: read but not stored has to be asked for again.
    if (opts.announced) opts.log?.ok(DIV_SOURCE, ANNOUNCED, holdingsKey(held));
  } catch (e) {
    opts.log?.fail(DIV_SOURCE, ANNOUNCED, errorText(e));
    failed.push({ subject: t('除權除息預告表'), error: errorText(e) });
  }
  return { yahoo, yahooDisabled: yahooOn ? 0 : held.length, announced, failed };
}

/** Fetch the two forecast tables once, then run the full refresh. */
export async function refreshDividendsAll(db: DB, opts: { verbose?: boolean; log?: RunLog } = {}): Promise<DividendRefresh> {
  // Only the rows of holdings are kept, so a holding bought since needs the tables again.
  if (opts.log && opts.log.recent(DIV_SOURCE, ANNOUNCED)?.detail === holdingsKey(twHoldings(db))) {
    opts.log.reuse();
    return refreshDividends(db, opts);
  }
  let announced: AnnouncedTables | null = null;
  let error: string | null = null;
  try {
    announced = await fetchAnnounced();
    // i18n-ignore (terminal output)
    if (opts.verbose) console.log(`  ✓ 除權除息預告表 ${announced.events.length} 筆`);
  } catch (e) {
    error = errorText(e);
    opts.log?.fail(DIV_SOURCE, ANNOUNCED, error);
    // i18n-ignore (terminal output)
    if (opts.verbose) console.log(`  ✗ 除權除息預告表 ${error}`);
  }
  const r = await refreshDividends(db, { ...opts, announced });
  if (error) r.failed.push({ subject: t('除權除息預告表'), error });
  return r;
}

const dayGap = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86400_000);

/**
 * Dividends as they are actually recorded, which is mostly *not* as trades.
 *
 * Only 14 of the 44 Taiwan holdings have a `dividend` trade row; the rest are
 * plain income on the holding account. Matching on trades alone found 8
 * receipts out of 307 ex-dates and made a decade of paid dividends look
 * outstanding. The exclusions mirror `income.ts`: a sale is recorded as income
 * on the holding account too, and must not be read as a distribution.
 */
export function dividendReceipts(db: DB): Array<{ securityId: number; date: string; amount: D.Dec }> {
  return (
    db
      .prepare(
        `SELECT sec.id AS sid, t.date, t.amount
           FROM transactions t
           JOIN accounts a ON a.id = t.account_id
           JOIN (SELECT DISTINCT tr.security_id AS id, tx.account_id
                   FROM trades tr JOIN transactions tx ON tx.id = tr.transaction_id) sec
             ON sec.account_id = t.account_id
          WHERE t.type = 'income' AND t.bill_id IS NULL AND t.amount > 0
            AND NOT EXISTS (SELECT 1 FROM trades s WHERE s.transaction_id = t.id AND s.type = 'sell')
            AND COALESCE(t.comment, '') NOT LIKE '%賣%' -- i18n-ignore: imported AceMoney sale memos
          ORDER BY t.date`,
      )
      .all() as Array<{ sid: number; date: string; amount: number }>
  ).map((r) => ({ securityId: r.sid, date: r.date, amount: D.fromMinor(r.amount) }));
}

export interface PayLag {
  securityId: number;
  /** Median observed gap from ex-date to the money arriving, in days. */
  days: number;
  samples: number;
}

/**
 * How long each holding actually takes to pay, measured on the ledger.
 *
 * A recorded dividend within 90 days after an ex-date is that ex-date's
 * payment. Ninety days is wide enough for the slowest Taiwan payer and narrow
 * enough that two ex-dates in the same year (banks, ETFs) do not collide.
 */
export function payLags(db: DB): { perSecurity: Map<number, PayLag>; overall: number | null } {
  const events = db
    .prepare('SELECT security_id, ex_date FROM dividend_events ORDER BY security_id, ex_date')
    .all() as Array<{ security_id: number; ex_date: string }>;
  const receipts = dividendReceipts(db).map((r) => ({ security_id: r.securityId, date: r.date }));

  const byId = new Map<number, string[]>();
  for (const r of receipts) {
    if (!byId.has(r.security_id)) byId.set(r.security_id, []);
    byId.get(r.security_id)!.push(r.date);
  }

  const gaps = new Map<number, number[]>();
  const all: number[] = [];
  for (const e of events) {
    const dates = byId.get(e.security_id);
    if (!dates) continue;
    const hit = dates.find((d) => d >= e.ex_date && dayGap(e.ex_date, d) <= 90);
    if (!hit) continue;
    const g = dayGap(e.ex_date, hit);
    if (!gaps.has(e.security_id)) gaps.set(e.security_id, []);
    gaps.get(e.security_id)!.push(g);
    all.push(g);
  }

  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
  };
  const perSecurity = new Map<number, PayLag>();
  for (const [id, xs] of gaps) perSecurity.set(id, { securityId: id, days: median(xs), samples: xs.length });
  return { perSecurity, overall: all.length ? median(all) : null };
}

export interface CalendarRow {
  securityId: number;
  security: string;
  symbol: string;
  accountId: number | null;
  account: string | null;
  exDate: string;
  shares: D.Dec;
  cashPerShare: D.Dec;
  stockPerShare: D.Dec;
  /** Shares held on the last trading day before the ex-date. */
  cash: D.Dec;
  /** Shares issued as a stock dividend, at the 10-dollar par Taiwan uses. */
  bonusShares: D.Dec;
  source: string;
  /** Ex-date + this holding's own observed lag, or the portfolio median. */
  estimatedPayDate: string | null;
  lagDays: number | null;
  lagSamples: number;
  /** The ledger already has this one. */
  received: { date: string; amount: D.Dec } | null;
  /**
   * `unmatched` is not `in_flight`: an ex-date from 2025 with nothing against
   * it is far more likely to be recorded somewhere this query cannot see than
   * to be money the registrar still owes.
   */
  status: 'received' | 'in_flight' | 'upcoming' | 'unmatched';
}

/**
 * Every dividend for a currently-held Taiwan stock in the window.
 *
 * `in_flight` is the row worth looking at: already ex-dividend, nothing in the
 * ledger yet, so the cash is still owed. `received` rows are kept because
 * seeing last year's actual date next to this year's estimate is what makes
 * the estimate believable.
 */
export function dividendCalendar(db: DB, opts: { from?: string; to?: string; today?: string } = {}): CalendarRow[] {
  const today = opts.today ?? ledgerToday();
  const from = opts.from ?? `${Number(today.slice(0, 4)) - 1}-01-01`;
  const to = opts.to ?? `${Number(today.slice(0, 4)) + 1}-06-30`;
  const { perSecurity, overall } = payLags(db);

  // Shares as they stood on the ex-date, not today.
  //
  // Using the current holding credited the owner with a March dividend of a
  // stock first bought the following year, and produced a string of phantom
  // "unpaid" dividends. Taiwan requires ownership at the close of the last
  // trading day *before* the ex-date, so a trade dated on the ex-date itself
  // does not count.
  const moves = db
    .prepare(
      `SELECT tr.security_id AS sid, tr.type, tr.quantity, t.date, t.account_id, a.name
         FROM trades tr JOIN transactions t ON t.id = tr.transaction_id
         JOIN accounts a ON a.id = t.account_id
        WHERE t.bill_id IS NULL ORDER BY t.date, t.id`,
    )
    .all() as Array<{
    sid: number;
    type: string;
    quantity: string | null;
    date: string;
    account_id: number;
    name: string;
  }>;
  const account = new Map<number, { id: number; name: string }>();
  for (const r of moves) account.set(r.sid, { id: r.account_id, name: r.name });

  const sharesOn = (sid: number, before: string): D.Dec => {
    let q = D.ZERO;
    for (const r of moves) {
      if (r.sid !== sid || r.date >= before) continue;
      const sign =
        r.type === 'buy' || r.type === 'add_shares' ? 1n : r.type === 'sell' || r.type === 'remove_shares' ? -1n : 0n;
      if (sign) q += sign * D.parse(r.quantity ?? '0');
    }
    return q;
  };

  const receipts = dividendReceipts(db).map((r) => ({ sid: r.securityId, date: r.date, amount: r.amount }));

  const rows = db
    .prepare(
      `SELECT e.security_id AS sid, e.ex_date, e.cash_per_share, e.stock_per_share, e.source,
              s.name, s.quote_symbol AS symbol
         FROM dividend_events e JOIN securities s ON s.id = e.security_id
        WHERE e.ex_date >= ? AND e.ex_date <= ?
        ORDER BY e.ex_date, s.id`,
    )
    .all(from, to) as Array<{
    sid: number;
    ex_date: string;
    cash_per_share: string;
    stock_per_share: string;
    source: string;
    name: string;
    symbol: string;
  }>;

  return rows
    .map((r): CalendarRow => {
      const held = sharesOn(r.sid, r.ex_date);
      const cashPerShare = D.parse(r.cash_per_share);
      const stockPerShare = D.parse(r.stock_per_share);
      const lag = perSecurity.get(r.sid);
      const days = lag?.days ?? overall;
      const received =
        receipts.find((x) => x.sid === r.sid && x.date >= r.ex_date && dayGap(r.ex_date, x.date) <= 90) ?? null;
      return {
        securityId: r.sid,
        security: r.name,
        symbol: r.symbol,
        accountId: account.get(r.sid)?.id ?? null,
        account: account.get(r.sid)?.name ?? null,
        exDate: r.ex_date,
        shares: held,
        cashPerShare,
        stockPerShare,
        cash: D.mul(held, cashPerShare),
        // Taiwan quotes the stock dividend in dollars against a 10-dollar par,
        // so 1.1 元/股 means 110 new shares per 1,000 held.
        bonusShares: D.div(D.mul(held, stockPerShare), D.parse('10')),
        source: r.source,
        estimatedPayDate:
          days === null ? null : new Date(Date.parse(r.ex_date) + days * 86400_000).toISOString().slice(0, 10),
        lagDays: days,
        lagSamples: lag?.samples ?? 0,
        received: received ? { date: received.date, amount: D.fromMinor(received.amount) } : null,
        status: received
          ? 'received'
          : r.ex_date > today
            ? 'upcoming'
            : dayGap(r.ex_date, today) <= 120
              ? 'in_flight'
              : 'unmatched',
      };
    })
    .filter((r) => r.shares > 0n);
}


export interface PostDividendInput {
  securityId: number;
  /** Identifies which announcement is being settled; only used for the comment. */
  exDate: string;
  /** The day the money actually arrived. */
  date: string;
  /** Gross cash, before the fee. Editable: the announced rate rounds per broker. */
  gross: string;
  /** Deducted at source. 10 for the usual remittance charge, more with 二代健保. */
  fee: string;
  /** Bank the net is swept to. */
  toAccountId: number;
  /** New shares from a stock dividend, if any. */
  bonusShares: string;
}

export interface PostDividendResult {
  ok: boolean;
  error?: string;
  /** Ids written, so a caller can show or undo them. */
  ids?: number[];
}

/**
 * Record a dividend that has actually arrived.
 *
 * The calendar can say what is owed; only the owner knows what turned up,
 * because the fee is deducted at source and is not in any feed. So this is the
 * same shape as posting a recurring bill: the app proposes, the user confirms,
 * and nothing reaches the ledger until the button is pressed.
 *
 * ## What it writes
 *
 * Three rows for cash, in the container shape every other holding already uses
 * -- income on the holding, then a transfer out, because an investment account
 * is where the payment lands before it becomes spendable:
 *
 *   income   gross          on the holding, the `dividend` role's category, dividend trade
 *   expense  -fee           on the holding, the `investment_fee` role's category
 *   transfer gross - fee    holding -> bank
 *
 * The fee gets its own row rather than being netted into the income. Both
 * conventions exist in the ledger -- the bond accounts itemise it, the older
 * Taiwan dividends do not (say 1,000 gross recorded as a net 990) -- and
 * itemising is the one that survives 二代健保補充保費, which is 2.11% and would
 * otherwise vanish into a understated dividend figure.
 *
 * A stock dividend adds a fourth row: an add_shares trade at zero cost, because
 * no money was paid for those shares.
 *
 * ## Not posting twice
 *
 * There is no flag to set. `dividendReceipts` reads income rows on the holding
 * account, so the income written here *is* the receipt -- the calendar sees it
 * on the next render and the row moves from 已除息、還沒入帳 to 已入帳 on its
 * own. Same self-clearing idea as `next_date`, without a second source of truth.
 */
export function postDividend(db: DB, input: PostDividendInput): PostDividendResult {
  const money = (s: string, what: string): D.Dec | string => {
    const raw = (s ?? '').replace(/[, ]/g, '').trim();
    if (!raw) return D.ZERO;
    if (!/^\d+(\.\d+)?$/.test(raw)) return t('{what}只能是數字', { what });
    return D.parse(raw);
  };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) return { ok: false, error: t('日期格式須為 YYYY-MM-DD') };
  const gross = money(input.gross, t('配息金額'));
  if (typeof gross === 'string') return { ok: false, error: gross };
  const fee = money(input.fee, t('手續費'));
  if (typeof fee === 'string') return { ok: false, error: fee };
  const bonus = money(input.bonusShares, t('配股股數'));
  if (typeof bonus === 'string') return { ok: false, error: bonus };
  if (gross === D.ZERO && bonus === D.ZERO) return { ok: false, error: t('配息與配股都是 0，沒有東西可以記') };
  if (fee > gross) return { ok: false, error: t('手續費比配息還多，請確認金額') };

  const holding = db
    .prepare(
      `SELECT a.id, a.name, a.currency FROM accounts a
        WHERE a.id = (SELECT tx.account_id FROM trades tr JOIN transactions tx ON tx.id = tr.transaction_id
                       WHERE tr.security_id = ? ORDER BY tx.date DESC LIMIT 1)`,
    )
    .get(input.securityId) as { id: number; name: string; currency: string } | undefined;
  if (!holding) return { ok: false, error: t('找不到這檔證券的持有帳戶') };

  const bank = db.prepare('SELECT id, name, currency FROM accounts WHERE id = ?').get(input.toAccountId) as
    | { id: number; name: string; currency: string }
    | undefined;
  if (!bank) return { ok: false, error: t('找不到要匯入的銀行帳戶') };
  // The payment is written with one amount on both sides. Into another currency
  // that would be an exchange rate of 1, which nobody gave (as for a coupon).
  if (gross > fee && bank.currency !== holding.currency)
    return { ok: false, error: t('配息是 {a}，匯入帳戶是 {b} —— 請選同幣別的帳戶', { a: holding.currency, b: bank.currency }) };

  // Missing data is not zero: an uncategorised dividend would be counted as
  // income nowhere, so posting without the role is refused.
  const incomeCat = postingCategory(db, 'dividend')?.id ?? null;
  if (gross > D.ZERO && incomeCat === null) return { ok: false, error: unmappedMessage('dividend') };
  const feeCat = postingCategory(db, 'investment_fee')?.id ?? null;
  if (gross > D.ZERO && fee > D.ZERO && feeCat === null) return { ok: false, error: unmappedMessage('investment_fee') };
  const sec = db.prepare('SELECT name FROM securities WHERE id = ?').get(input.securityId) as
    | { name: string }
    | undefined;
  const note = t('{name} {date} 除息', { name: sec?.name ?? '', date: input.exDate }).trim();
  const net = gross - fee;

  try {
    const ids: number[] = [];
    db.transaction(() => {
      const next = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM transactions').get() as { m: number };
      let id = Math.max(APP_ID_BASE, next.m + 1) - 1;
      const tx = (
        type: 'income' | 'expense' | 'transfer',
        amount: D.Dec,
        opts: { to?: number; transfer?: D.Dec; categoryId?: number | null } = {},
      ) => {
        const rowId = ++id;
        db.prepare(
          `INSERT INTO transactions
             (id, uid, date, type, amount, transfer_amount, comment, account_id, state,
              to_account_id, to_state, payee_id, bill_id, origin, from_bill)
           VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 'uncleared', ?, ?, NULL, NULL, 'app', NULL)`,
        ).run(
          rowId,
          input.date,
          type,
          Number(D.toMinor(amount)),
          opts.transfer !== undefined ? Number(D.toMinor(opts.transfer)) : null,
          note,
          holding.id,
          opts.to ?? null,
          opts.to ? 'uncleared' : null,
        );
        if (opts.categoryId) {
          db.prepare(
            'INSERT INTO transaction_splits (transaction_id, category_id, amount, comment) VALUES (?, ?, ?, NULL)',
          ).run(rowId, opts.categoryId, Number(D.toMinor(amount)));
        }
        ids.push(rowId);
        return rowId;
      };

      if (gross > D.ZERO) {
        // The dividend trade is what ties the row to the security. Quantity 0:
        // cash changed hands, the position did not.
        const incomeId = tx('income', gross, { categoryId: incomeCat });
        db.prepare(
          `INSERT INTO trades (transaction_id, security_id, type, quantity, price, commission, dividend)
           VALUES (?, ?, 'dividend', '0', '0', '0', ?)`,
        ).run(incomeId, input.securityId, D.toString(gross, 4));

        if (fee > D.ZERO) tx('expense', -fee, { categoryId: feeCat });
        if (net > D.ZERO) tx('transfer', net, { to: bank.id, transfer: net });
      }

      if (bonus > D.ZERO) {
        // Zero cost, because nothing was paid -- the same reason add_shares
        // elsewhere carries no basis. A price here would read as a purchase.
        const bonusId = tx('expense', D.ZERO, {});
        db.prepare(
          `INSERT INTO trades (transaction_id, security_id, type, quantity, price, commission, dividend)
           VALUES (?, ?, 'add_shares', ?, '0', '0', '0')`,
        ).run(bonusId, input.securityId, D.toString(bonus, 4));
      }

      // One dividend is up to four rows (income, fee, the sweep to the bank, and
      // the bonus shares). pair_id ties them together so deleteEntry removes the
      // whole posting -- deleting the income row alone would leave the sweep
      // behind and invent cash in the holding account.
      const pair = ids[0];
      if (pair !== undefined) for (const i of ids) db.prepare('UPDATE transactions SET pair_id = ? WHERE id = ?').run(pair, i);
    })();
    return { ok: true, ids };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
