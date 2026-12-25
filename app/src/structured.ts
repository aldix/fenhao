/**
 * Structured products.
 *
 * Terms transcribed from the prospectuses in `export/`. The two things worth
 * getting right, because they are routinely conflated:
 *
 *   coupon_conditional  -- an FCN's "fixed coupon" is paid whatever the
 *                          underlyings do; only the *principal* is at risk. A
 *                          range accrual is the reverse: principal is protected
 *                          and the coupon is what varies.
 *   principal_protected -- whether 100% comes back at maturity.
 *
 * It is easy to expect a range accrual's coupon to be at risk because its
 * reference stocks fell. It is not: the payment formula references days, never
 * a price level.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { array, date, dec, int, loadSeed, nullable, object, optional, str, type Spec } from './seedfile.js';
import {
  adopt,
  adoptedIds,
  attempt,
  FormError,
  isDate,
  optionalDate,
  parseInteger,
  parseMinor,
  parsePercent,
  sourceOrDefault,
  trimDec,
  optionalDecimal,
} from './edits.js';
import { SOFR_CMS_10Y } from './rates.js';
import { INTRADAY } from './runlog.js';
import { listSep, t, tc, tn } from './i18n/index.js';
import { ledgerToday } from './today.js';

export interface StructuredProduct {
  account_id: number;
  code: string;
  name: string;
  kind: string;
  issuer: string | null;
  guarantor: string | null;
  distributor: string | null;
  isin: string | null;
  currency: string;
  notional: number;
  unit_size: number | null;
  coupon_rate: string | null;
  coupon_frequency: number | null;
  coupon_conditional: number;
  coupon_condition: string | null;
  /** Range accruals only: the rate series and the level a day must sit at or below. */
  accrual_series: string | null;
  accrual_strike: string | null;
  /** 提前出場觀察起日 = 第 1 個配息觀察期間結束日。 */
  observation_start: string | null;
  principal_protected: number;
  conversion_level: string | null;
  knockout_level: string | null;
  knockout_observation: string | null;
  underlyings: string | null;
  trade_date: string | null;
  issue_date: string | null;
  maturity_date: string | null;
  first_coupon_date: string | null;
  risk_rating: number | null;
  source_document: string | null;
  note: string | null;
}

export type StructuredSeed = Omit<StructuredProduct, 'account_id'> & { account: string };

export interface UnderlyingSeed {
  /** The product's `code`. */
  code: string;
  name: string;
  symbol: string;
  /** Close on the initial fixing date; null until it is known. */
  initial: string | null;
  date: string;
  /** Where `initial` came from (prospectus page, trade confirmation). Optional. */
  source?: string;
}

const PRODUCT_FIELDS = {
  code: str,
  name: str,
  kind: str,
  issuer: nullable(str),
  guarantor: nullable(str),
  distributor: nullable(str),
  isin: nullable(str),
  currency: str,
  notional: int,
  unit_size: nullable(int),
  coupon_rate: nullable(dec),
  coupon_frequency: nullable(int),
  coupon_conditional: int,
  coupon_condition: nullable(str),
  accrual_series: nullable(str),
  accrual_strike: nullable(dec),
  observation_start: nullable(date),
  principal_protected: int,
  conversion_level: nullable(dec),
  knockout_level: nullable(dec),
  knockout_observation: nullable(str),
  underlyings: nullable(str),
  trade_date: nullable(date),
  issue_date: nullable(date),
  maturity_date: nullable(date),
  first_coupon_date: nullable(date),
  risk_rating: nullable(int),
  source_document: nullable(str),
  note: nullable(str),
};

/** The `structured_products` columns the seed writes, besides `account_id`. */
const PRODUCT_COLUMNS = Object.keys(PRODUCT_FIELDS);

const STRUCTURED_SEED: Spec<{ products: StructuredSeed[]; underlyings: UnderlyingSeed[] }> = object({
  products: array(object({ account: str, ...PRODUCT_FIELDS })),
  underlyings: array(
    object({ code: str, name: str, symbol: str, initial: nullable(dec), date: date, source: optional(str) }),
  ),
});

/** Product terms and underlyings, from `$LEDGER_HOME/seed/structured.json`. */
export function loadStructuredSeed(): { products: StructuredSeed[]; underlyings: UnderlyingSeed[] } {
  return loadSeed('structured', STRUCTURED_SEED, { products: [], underlyings: [] });
}

export function seedStructured(db: DB): number {
  const ids = new Map(
    (db.prepare('SELECT id, name FROM accounts').all() as Array<{ id: number; name: string }>).map((a) => [
      a.name,
      a.id,
    ]),
  );
  const cols = PRODUCT_COLUMNS;
  const ins = db.prepare(
    `INSERT INTO structured_products (account_id, ${cols.join(', ')})
     VALUES (@account_id, ${cols.map((c) => `@${c}`).join(', ')})
     ON CONFLICT(account_id) DO UPDATE SET ${cols.map((c) => `${c} = excluded.${c}`).join(', ')}`,
  );
  // Notes edited or deleted in the app are left alone (edits.ts).
  const adopted = adoptedIds(db, 'structured');
  let n = 0;
  db.transaction(() => {
    for (const p of loadStructuredSeed().products) {
      const id = ids.get(p.account);
      if (!id || adopted.has(id)) continue;
      const { account, ...rest } = p;
      void account;
      ins.run({ account_id: id, ...rest });
      n++;
    }
  })();
  return n;
}

export interface Underlying {
  /** Where its closes are kept; null when no security has its symbol. */
  securityId: number | null;
  name: string;
  symbol: string;
  initialPrice: D.Dec | null;
  initialDate: string | null;
  initialSource: string | null;
  lastPrice: D.Dec | null;
  lastDate: string | null;
  /** Current close as a fraction of the initial. */
  ratio: D.Dec | null;
  koPrice: D.Dec | null;
  conversionPrice: D.Dec | null;
  /**
   * Closed at or above the knock-out level on an observation day -- permanent.
   * Null when that cannot be told: a day since the observation began has no close
   * (missingCloses), or there is no initial price. False is as of observedTo.
   */
  locked: boolean | null;
  lockedOn: string | null;
  /** The last close since the observation began; null before the first. */
  observedTo: string | null;
  /**
   * Weekdays from the observation start to that close that have none, save
   * those known as holidays (holidaysSeen). Empty once it is locked.
   */
  missingCloses: string[];
  /** Move needed from here to reach the knock-out level. */
  toKo: D.Dec | null;
  observationStarted: boolean;
}

/**
 * Underlyings need to be quotable even though none of them is held.
 *
 * They get a securities row so the existing price plumbing works, with no
 * legacy id and no trades -- which keeps them out of holdings, allocation and
 * performance, where they do not belong.
 */
function ensureUnderlyingSecurities(db: DB): void {
  // Adopted notes are skipped by seedUnderlyings; their underlyings need no
  // new rows from the file either (the editor makes its own, see saveStructured).
  const byCode = new Map(
    (db.prepare('SELECT account_id, code FROM structured_products').all() as Array<{ account_id: number; code: string }>).map(
      (r) => [r.code, r.account_id],
    ),
  );
  const adopted = adoptedIds(db, 'structured');
  const ins = db.prepare(
    `INSERT INTO securities (name, asset_class, currency, quote_symbol, quote_source, auto_quote, note)
     SELECT ?, 'equity', 'USD', ?, 'yahoo', 1, ?
      WHERE NOT EXISTS (SELECT 1 FROM securities WHERE quote_symbol = ?)`,
  );
  db.transaction(() => {
    for (const u of loadStructuredSeed().underlyings) {
      const id = byCode.get(u.code);
      if (id !== undefined && adopted.has(id)) continue;
      ins.run(u.name, u.symbol, t('結構型商品連結標的，非持有部位'), u.symbol);
    }
  })();
}

export function seedUnderlyings(db: DB): number {
  ensureUnderlyingSecurities(db);
  const byCode = new Map(
    (db.prepare('SELECT account_id, code FROM structured_products').all() as Array<{
      account_id: number;
      code: string;
    }>).map((r) => [r.code, r.account_id]),
  );
  const ins = db.prepare(
    `INSERT INTO structured_underlyings (account_id, name, symbol, initial_price, initial_date, initial_source)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id, symbol) DO UPDATE SET name = excluded.name,
       initial_price = excluded.initial_price, initial_date = excluded.initial_date,
       initial_source = excluded.initial_source`,
  );
  const adopted = adoptedIds(db, 'structured');
  let n = 0;
  db.transaction(() => {
    for (const u of loadStructuredSeed().underlyings) {
      const id = byCode.get(u.code);
      if (!id || adopted.has(id)) continue;
      const source = u.initial
        ? t('期初訂價日 {date} 收盤價（{source}）', { date: u.date, source: u.source ?? t('推定值，待交易確認書核對') })
        : t('期初訂價日 {date} 收盤價，尚未取得 —— 待收盤或交易確認書補上', { date: u.date });
      ins.run(id, u.name, u.symbol, u.initial, u.date, source);
      n++;
    }
  })();
  return n;
}

const addDays = (iso: string, n: number): string => new Date(Date.parse(iso) + n * 86400_000).toISOString().slice(0, 10);

function weekdays(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) if (new Date(d).getUTCDay() % 6) out.push(d);
  return out;
}

/**
 * Weekdays the exchange of a symbol was closed on: the price history, asked for
 * a missing close, had none that day (fillUnderlyingCloses in history.ts).
 */
function holidaysSeen(db: DB): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const { detail } of db
    .prepare("SELECT detail FROM quote_runs WHERE source = 'yahoo' AND ok = 1 AND subject LIKE 'closes:%'")
    .all() as Array<{ detail: string }>) {
    const [symbol, , ...days] = JSON.parse(detail) as string[];
    out.set(symbol!, new Set([...(out.get(symbol!) ?? []), ...days]));
  }
  return out;
}

/**
 * Underlyings with their current standing.
 *
 * Prices come from `underlying_prices`, refreshed alongside everything else.
 * Lock status is computed by scanning observation-day closes rather than being
 * recorded, because that makes it impossible for the flag to go stale.
 *
 * The observation opens at the end of a note's first coupon period, which differs
 * per note: one start for all of them had a note locked a month before its first
 * observation day.
 */
export function underlyings(db: DB, p: StructuredProduct): Underlying[] {
  const observationStart = p.observation_start ?? p.issue_date ?? '2100-01-01';
  const rows = db
    .prepare('SELECT * FROM structured_underlyings WHERE account_id = ? ORDER BY rowid')
    .all(p.account_id) as Array<{
    name: string;
    symbol: string;
    initial_price: string | null;
    initial_date: string | null;
    initial_source: string | null;
  }>;
  const today = ledgerToday();
  const started = today >= observationStart;
  const holidays = holidaysSeen(db);

  return rows.map((r) => {
    const init = r.initial_price ? D.parse(r.initial_price) : null;
    const ko = init && p.knockout_level ? D.mul(init, D.parse(p.knockout_level)) : null;
    const conv = init && p.conversion_level ? D.mul(init, D.parse(p.conversion_level)) : null;
    const { id = null } = (db.prepare('SELECT id FROM securities WHERE quote_symbol = ? LIMIT 1').get(r.symbol) ?? {}) as { id?: number };
    const series = db
      .prepare('SELECT date, price, note FROM security_prices WHERE security_id = ? AND CAST(price AS REAL) > 0 ORDER BY date')
      .all(id) as Array<{ date: string; price: string; note: string | null }>;
    const last = series[series.length - 1];
    // A price from an open session is not that day's close.
    const closes = series.filter((x) => x.date >= observationStart && x.note !== INTRADAY);
    const hit = ko ? closes.find((x) => D.parse(x.price) >= ko) : undefined;
    const observedTo = closes[closes.length - 1]?.date ?? null;
    // Without a close yet, every day before today counts as missing.
    const end = observedTo ?? addDays(today, -1);
    const have = new Set(closes.map((x) => x.date));
    const missing =
      hit || !ko
        ? []
        : weekdays(observationStart, p.maturity_date && p.maturity_date < end ? p.maturity_date : end).filter(
            (d) => !have.has(d) && !holidays.get(r.symbol)?.has(d),
          );
    const lastPrice = last ? D.parse(last.price) : null;
    return {
      securityId: id,
      name: r.name,
      symbol: r.symbol,
      initialPrice: init,
      initialDate: r.initial_date,
      initialSource: r.initial_source,
      lastPrice,
      lastDate: last?.date ?? null,
      ratio: init && lastPrice && init !== 0n ? D.div(lastPrice, init) : null,
      koPrice: ko,
      conversionPrice: conv,
      locked: hit ? true : missing.length || (started && !ko && p.knockout_level) ? null : false,
      lockedOn: hit?.date ?? null,
      observedTo,
      missingCloses: missing,
      toKo: ko && lastPrice && lastPrice !== 0n ? D.div(ko - lastPrice, lastPrice) : null,
      observationStarted: started,
    };
  });
}

/** Whether an underlying has locked, in the same words on every page. For one whose observation has begun. */
export function lockText(u: Underlying): string {
  if (u.locked) return t('已鎖定 {date}', { date: u.lockedOn! });
  if (u.locked === null) {
    const days = u.missingCloses.map((d) => d.slice(5));
    if (!days.length) return t('無法判斷：缺期初價');
    return days.length > 3
      ? tn('無法判斷：{first} 起有 {n} 天沒有收盤價', days.length, { first: days[0]! })
      : t('無法判斷：缺 {days} 的收盤價', { days: days.join(listSep()) });
  }
  // Closes that have not been fetched yet are not said to be below the level.
  return u.observedTo && weekdays(addDays(u.observedTo, 1), addDays(ledgerToday(), -1)).length
    ? t('到 {date} 為止未鎖定', { date: u.observedTo.slice(5) })
    : t('未鎖定');
}

export function allStructured(db: DB): StructuredProduct[] {
  return db.prepare('SELECT * FROM structured_products ORDER BY account_id').all() as StructuredProduct[];
}

/** Coupon per period at the headline rate, in the product's own currency. */
export function periodCoupon(p: StructuredProduct): D.Dec | null {
  if (!p.coupon_rate || !p.coupon_frequency) return null;
  return D.div(D.mul(D.fromMinor(p.notional), D.parse(p.coupon_rate)), D.parse(String(p.coupon_frequency)));
}

// ------------------------------------------------------------------ editing in the app

/** What a note is: the engine treats `fcn` as worst-of with conversion, `range_accrual` as a day count. */
// Getters, so each read is in the request's language.
export const STRUCTURED_KINDS: Record<string, string> = {
  get fcn() {
    return t('FCN（固定配息、本金看標的）');
  },
  get range_accrual() {
    return t('區間計息（保本、配息看利率天數）');
  },
  get other() {
    return t('其他（只記條款，不做風險計算）');
  },
};

/** Reference rate series the range-accrual engine (rates.ts) tracks. */
export const ACCRUAL_SERIES: Record<string, string> = { [SOFR_CMS_10Y]: 'USD SOFR CMS 10Y' };

export interface UnderlyingInput {
  name?: string | null;
  symbol?: string | null;
  initial?: string | null;
  date?: string | null;
  source?: string | null;
}

/**
 * The form's fields, as typed. Rates and levels are percentages ("8", "70");
 * money is in the note's currency. `underlyings` (the summary text) is filled
 * from the underlying names when left blank.
 */
export interface StructuredInput {
  accountId: number;
  code?: string | null;
  name?: string | null;
  kind?: string | null;
  issuer?: string | null;
  guarantor?: string | null;
  distributor?: string | null;
  isin?: string | null;
  currency?: string | null;
  notional?: string | null;
  unitSize?: string | null;
  couponRate?: string | null;
  couponFrequency?: string | null;
  couponConditional?: boolean;
  couponCondition?: string | null;
  accrualSeries?: string | null;
  accrualStrike?: string | null;
  observationStart?: string | null;
  principalProtected?: boolean;
  conversionLevel?: string | null;
  knockoutLevel?: string | null;
  knockoutObservation?: string | null;
  underlyingsText?: string | null;
  tradeDate?: string | null;
  issueDate?: string | null;
  maturityDate?: string | null;
  firstCouponDate?: string | null;
  riskRating?: string | null;
  sourceDocument?: string | null;
  note?: string | null;
  underlyings?: UnderlyingInput[];
}

export interface StoredUnderlying {
  name: string;
  symbol: string;
  initial_price: string | null;
  initial_date: string | null;
  initial_source: string | null;
}

/** One note's terms as stored, with its underlyings; undefined when the account has none. */
export function structuredProduct(db: DB, accountId: number): (StructuredProduct & { legs: StoredUnderlying[] }) | undefined {
  const p = db.prepare('SELECT * FROM structured_products WHERE account_id = ?').get(accountId) as StructuredProduct | undefined;
  if (!p) return undefined;
  const legs = db
    .prepare(
      'SELECT name, symbol, initial_price, initial_date, initial_source FROM structured_underlyings WHERE account_id = ? ORDER BY rowid',
    )
    .all(accountId) as StoredUnderlying[];
  return { ...p, legs };
}

const text = (v: string | null | undefined): string | null => (v ?? '').trim() || null;

/**
 * Create or replace a note's terms and underlyings from the form, and adopt
 * the account so `seed/structured.json` no longer overwrites it. Each
 * underlying gets a quotable securities row when none has its symbol (the
 * same row the seed path makes: no trades, so it never shows as a holding).
 */
export function saveStructured(db: DB, input: StructuredInput): { ok: true } | { ok: false; error: string } {
  return attempt(() => {
    const acc = db.prepare('SELECT id, name, currency, asset_class FROM accounts WHERE id = ?').get(input.accountId) as
      | { id: number; name: string; currency: string; asset_class: string }
      | undefined;
    if (!acc) throw new FormError(t('找不到這個帳戶'));
    if (acc.asset_class !== 'structured') throw new FormError(t('「{name}」不是結構型商品類帳戶', { name: acc.name }));
    const code = (input.code ?? '').trim();
    if (!code) throw new FormError(t('請填商品代碼'));
    if (code.length > 40) throw new FormError(t('商品代碼太長'));
    const clash = db.prepare('SELECT account_id FROM structured_products WHERE code = ? AND account_id != ?').get(code, acc.id) as
      | { account_id: number }
      | undefined;
    if (clash) throw new FormError(t('商品代碼「{code}」已經用在另一個帳戶', { code }));
    const name = (input.name ?? '').trim();
    if (!name) throw new FormError(t('請填商品名稱'));
    const kind = (input.kind ?? '').trim();
    if (!STRUCTURED_KINDS[kind]) throw new FormError(t('請選商品類型'));
    const currency = (input.currency ?? '').trim() || acc.currency;
    // The principal at risk is the account balance, in the account's currency.
    if (currency !== acc.currency) throw new FormError(t('商品幣別必須與帳戶幣別 {currency} 相同', { currency: acc.currency }));
    const notional = parseMinor(input.notional, tc('label', '名目本金'), { positive: true });
    const unitSize = (input.unitSize ?? '').trim() ? parseMinor(input.unitSize, tc('label', '每單位金額'), { positive: true }) : null;
    const couponRate = (input.couponRate ?? '').trim() ? parsePercent(input.couponRate, tc('label', '年化配息率'), D.parse('100')) : null;
    const freqRaw = (input.couponFrequency ?? '').trim();
    const couponFrequency = freqRaw ? parseInteger(freqRaw, tc('label', '配息頻率'), 1, 12) : null;
    if (couponFrequency !== null && ![1, 2, 4, 12].includes(couponFrequency)) throw new FormError(t('配息頻率只能是每年、半年、每季或每月'));
    const level = (raw: string | null | undefined, label: string) =>
      (raw ?? '').trim() ? parsePercent(raw, label, D.parse('1000')) : null;
    const conversion = level(input.conversionLevel, tc('label', '轉換價（% 期初）'));
    const knockout = level(input.knockoutLevel, tc('label', '出場價（% 期初）'));
    const series = (input.accrualSeries ?? '').trim() || null;
    if (series && !ACCRUAL_SERIES[series]) throw new FormError(t('參考利率只能選清單裡的序列'));
    const strike = (input.accrualStrike ?? '').trim() ? parsePercent(input.accrualStrike, tc('label', '計息上限利率'), D.parse('50')) : null;
    const tradeDate = optionalDate(input.tradeDate, tc('label', '交易日'));
    const issueDate = optionalDate(input.issueDate, tc('label', '發行日'));
    const maturity = optionalDate(input.maturityDate, tc('label', '到期日'));
    const firstCoupon = optionalDate(input.firstCouponDate, tc('label', '第一次配息日'));
    const observationStart = optionalDate(input.observationStart, tc('label', '提前出場觀察起日'));
    if (issueDate && maturity && maturity <= issueDate) throw new FormError(t('到期日必須晚於發行日'));
    if (tradeDate && issueDate && issueDate < tradeDate) throw new FormError(t('發行日不能早於交易日'));
    const riskRaw = (input.riskRating ?? '').trim();
    const riskRating = riskRaw ? parseInteger(riskRaw, tc('label', '風險等級'), 1, 5) : null;

    if (kind === 'fcn') {
      if (!conversion) throw new FormError(t('FCN 要填轉換價（% 期初），風險計算靠它'));
      if (!couponRate || !couponFrequency) throw new FormError(t('FCN 要填年化配息率與配息頻率'));
    }
    if (kind === 'range_accrual') {
      if (!strike) throw new FormError(t('區間計息要填計息上限利率'));
      if (!firstCoupon || !couponFrequency || !couponRate) throw new FormError(t('區間計息要填配息率、配息頻率與第一次配息日，才算得出本期天數'));
    }

    const legs: Array<{ name: string; symbol: string; initial: string | null; date: string | null; source: string }> = [];
    for (const [i, u] of (input.underlyings ?? []).entries()) {
      if (![u.name, u.symbol, u.initial, u.date, u.source].some((x) => (x ?? '').trim())) continue;
      const n = i + 1;
      const symbol = (u.symbol ?? '').trim().toUpperCase();
      if (!symbol) throw new FormError(t('第 {n} 檔標的要填報價代號', { n }));
      if (!/^[A-Z0-9.^=\-]{1,20}$/.test(symbol)) throw new FormError(t('第 {n} 檔標的的報價代號「{symbol}」不正確', { n, symbol }));
      if (legs.some((x) => x.symbol === symbol)) throw new FormError(t('標的 {symbol} 重複了', { symbol }));
      const initial = optionalDecimal(u.initial, t('第 {n} 檔標的的期初價', { n }), { positive: true });
      const d = (u.date ?? '').trim() || tradeDate;
      if (d && !isDate(d)) throw new FormError(t('第 {n} 檔標的的期初訂價日「{date}」不是有效的日期', { n, date: d }));
      legs.push({
        name: (u.name ?? '').trim() || symbol,
        symbol,
        initial: initial === null ? null : trimDec(initial),
        date: d,
        source: initial === null ? text(u.source) ?? t('期初價尚未取得') : sourceOrDefault(u.source),
      });
    }
    if (kind === 'fcn' && !legs.length) throw new FormError(t('FCN 至少要有一檔連結標的'));

    const row = {
      account_id: acc.id,
      code,
      name,
      kind,
      issuer: text(input.issuer),
      guarantor: text(input.guarantor),
      distributor: text(input.distributor),
      isin: text(input.isin),
      currency,
      notional,
      unit_size: unitSize,
      coupon_rate: couponRate,
      coupon_frequency: couponFrequency,
      coupon_conditional: input.couponConditional ? 1 : 0,
      coupon_condition: text(input.couponCondition),
      accrual_series: kind === 'range_accrual' ? (series ?? SOFR_CMS_10Y) : series,
      accrual_strike: strike,
      observation_start: observationStart,
      principal_protected: input.principalProtected ? 1 : 0,
      conversion_level: conversion,
      knockout_level: knockout,
      knockout_observation: text(input.knockoutObservation),
      underlyings: text(input.underlyingsText) ?? (legs.length ? legs.map((l) => l.name).join(', ') : null),
      trade_date: tradeDate,
      issue_date: issueDate,
      maturity_date: maturity,
      first_coupon_date: firstCoupon,
      risk_rating: riskRating,
      // The prospectus or term sheet: the provenance of every term above (rule 9).
      source_document: sourceOrDefault(input.sourceDocument),
      note: text(input.note),
    };
    const cols = ['account_id', ...PRODUCT_COLUMNS];
    const underlyingNote = t('結構型商品連結標的，非持有部位');
    db.transaction(() => {
      db.prepare('DELETE FROM structured_underlyings WHERE account_id = ?').run(acc.id);
      db.prepare(
        `INSERT INTO structured_products (${cols.join(', ')}) VALUES (${cols.map((c) => `@${c}`).join(', ')})
         ON CONFLICT(account_id) DO UPDATE SET ${PRODUCT_COLUMNS.map((c) => `${c} = excluded.${c}`).join(', ')}`,
      ).run(row);
      const sec = db.prepare(
        `INSERT INTO securities (name, asset_class, currency, quote_symbol, quote_source, auto_quote, note)
         SELECT ?, 'equity', ?, ?, 'yahoo', 1, ?
          WHERE NOT EXISTS (SELECT 1 FROM securities WHERE quote_symbol = ?)`,
      );
      const ins = db.prepare(
        `INSERT INTO structured_underlyings (account_id, name, symbol, initial_price, initial_date, initial_source)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const l of legs) {
        sec.run(l.name, currency, l.symbol, underlyingNote, l.symbol);
        ins.run(acc.id, l.name, l.symbol, l.initial, l.date, l.source);
      }
      adopt(db, 'structured', acc.id);
    })();
    return {};
  });
}

/**
 * Remove a note's terms and underlyings (the account and its transactions
 * stay; so do the underlyings' price rows). Adopts the account, so a seeded
 * note stays deleted.
 */
export function deleteStructured(db: DB, accountId: number): { ok: boolean; error?: string } {
  if (!db.prepare('SELECT 1 FROM structured_products WHERE account_id = ?').get(accountId))
    return { ok: false, error: t('這個帳戶沒有結構型商品條款') };
  db.transaction(() => {
    db.prepare('DELETE FROM structured_underlyings WHERE account_id = ?').run(accountId);
    db.prepare('DELETE FROM structured_products WHERE account_id = ?').run(accountId);
    adopt(db, 'structured', accountId);
  })();
  return { ok: true };
}
