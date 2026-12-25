// i18n-ignore-file: the demo writes its Chinese and English names through L(zh, en)
/**
 * A fully synthetic demo ledger.
 *
 * Ten years of a fictional Taipei household, invented from a seeded PRNG: no
 * row, name or amount is taken from or scaled from a real ledger. Institutions
 * are "Bank A" and "Card A"; securities, payees and the issuer are made-up
 * names; prices and exchange rates are random walks. Nothing is fetched.
 *
 * It writes through the app's own functions wherever one exists -- saveAccount,
 * saveSecurity, addEntry, saveBill/postBill, postCoupon, postDividend, saveCard,
 * and for configuration saveLoan, saveProperty/saveValuation, saveBondTerms,
 * saveStructured and savePolicyMark (what the web forms call); it writes no seed files
 * -- so the data obeys the same invariants as anything a user enters: the sign
 * convention, bill templates carrying `bill_id`, posted entries carrying
 * `from_bill`, the mortgage posted as three legs, and trades on every purchase.
 * Direct SQL is used only where there is no write function: opening balances,
 * payees, price and FX history.
 *
 * Deterministic for a given seed and end date. The end date defaults to today
 * so that "due", "upcoming" and "last 12 months" mean something when the demo
 * is opened; pin it with `DEMO_TODAY=YYYY-MM-DD` for reproducible output.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { DB } from './db.js';
import * as D from './decimal.js';
import { saveAccount } from './accounts.js';
import { saveSecurity } from './securities.js';
import { addEntry, createCategory, resolveCategory, type EntryInput } from './entry.js';
import { listBills, postBill, saveBill, skipBill, type BillInput } from './recurring.js';
import { postCoupon } from './coupons.js';
import { postDividend } from './dividends.js';
import { saveCard } from './cards.js';
import { getLoan, saveLoan } from './loans.js';
import { saveBondTerms } from './bonds.js';
import { saveStructured, type StructuredInput } from './structured.js';
import { accrual, SOFR_CMS_10Y } from './rates.js';
import { saveProperty, saveValuation } from './property.js';
import { savePolicyMark } from './insurance.js';
import { balanceOn, saveAssertion } from './assertions.js';
import { setMeta } from './db.js';
import { baseCurrency, setBaseCurrency } from './base-currency.js';
import { ledgerHome } from './seedfile.js';
import { ledgerLocale } from './locale.js';
import { isLocale, withLocale } from './i18n/index.js';
import { starterName } from './init.js';
import { ledgerToday } from './today.js';

export interface DemoOptions {
  /** Last day of data (exclusive for scheduled posts). Default: today. */
  today?: string;
  seed?: number;
  years?: number;
  /**
   * Base currency to set before writing: TWD (default) or USD, the two the
   * demo has a rate series for. The household is the same either way. A blank
   * one is refused, not read as omitted.
   */
  base?: string;
  /** Only checked here: `init` sets the language of a new ledger. */
  locale?: string;
}

export interface DemoSummary {
  from: string;
  to: string;
  accounts: number;
  securities: number;
  transactions: number;
  bills: number;
  prices: number;
  fxRates: number;
  seedFiles: string[];
}

// ------------------------------------------------------------------ PRNG

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ------------------------------------------------------------------ dates

const DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => iso(Date.parse(d) + n * DAY);
const isWeekday = (d: string) => {
  const w = new Date(Date.parse(d)).getUTCDay();
  return w !== 0 && w !== 6;
};
function ymd(y: number, m: number, d: number): string {
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${y}-${String(m).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

// ------------------------------------------------------------------ money
//
// Amounts are generated as integer minor units (bigint) and handed to the
// write functions as decimal strings. Random draws are only ever used to pick
// an integer; nothing is added up in floating point (rule 1).

const minorOf = (d: D.Dec) => D.toMinor(d);
/** Whole units, rounded down (the values here are positive). */
const floorWhole = (d: D.Dec): bigint => d / 10n ** BigInt(D.SCALE);
/** Rounded to whole units. */
const whole = (d: D.Dec): D.Dec => D.fromMinor(D.toMinor(d, 0), 0);

/**
 * The seed files next to this ledger. The demo writes none, and `init` would mix
 * theirs into the household, so any of them stops it. It never removes one.
 * In any case: macOS and Windows open `structured.JSON` as structured.json.
 */
function seedFilesHere(): string[] {
  const dir = join(ledgerHome(), 'seed');
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.json')).sort().map((f) => join(dir, f)) : [];
}

const isDate = (d: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;

/**
 * Every reason not to write the demo here, checked without writing anything.
 * `db` is null when there is no ledger yet.
 *
 * Loans and properties can be there without an account, from seed files `init` read.
 * So can securities and reference rates: saveStructured
 * reuses a security by symbol, and the demo writes prices and switches quotes
 * off, so it may only run where every security and rate is its own.
 */
function assertDemoTarget(db: DB | null, opts: DemoOptions): void {
  if (opts.today !== undefined && !isDate(opts.today)) throw new Error(`DEMO_TODAY must be a date, YYYY-MM-DD, got ${opts.today}`);
  if (opts.locale !== undefined && !isLocale(opts.locale)) throw new Error(`unknown locale "${opts.locale}": use zh-TW or en`);
  const has = (table: string) => db!.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
  if (db)
    for (const [table, what] of [['transactions', 'transactions'], ['accounts', 'accounts'], ['securities', 'securities'], ['reference_rates', 'reference rates'], ['loans', 'loans'], ['properties', 'properties']] as const) {
      const n = has(table) ? (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n : 0;
      if (n > 0) throw new Error(`refusing to write demo data: this database already has ${n} ${what}`);
    }
  const base = opts.base?.trim().toUpperCase() ?? (db && has('meta') ? baseCurrency(db) : 'TWD');
  if (base !== 'TWD' && base !== 'USD') throw new Error(`the demo has rates for TWD and USD only, not "${base}": use --base TWD or --base USD`);
  const [seedFile] = seedFilesHere();
  if (seedFile) throw new Error(`refusing to write demo data next to ${seedFile}: move your seed files away, or use another LEDGER_HOME`);
}

/**
 * The same checks on the ledger file at `path`, for a caller that runs `init`
 * first: init writes settings and seeds, so a refusal after it is too late.
 * Read-only, so not even a migration runs on a ledger the demo will refuse.
 */
export function assertDemoTargetAt(path: string, opts: DemoOptions = {}): void {
  if (!existsSync(path)) return assertDemoTarget(null, opts);
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    assertDemoTarget(db, opts);
  } finally {
    db.close();
  }
}

/** Written in the ledger's UI language: text the engine writes (posting memos) follows it too. */
export function generateDemo(db: DB, opts: DemoOptions = {}): DemoSummary {
  return withLocale(ledgerLocale(db), () => writeDemo(db, opts));
}

function writeDemo(db: DB, opts: DemoOptions): DemoSummary {
  assertDemoTarget(db, opts);
  const today = opts.today ?? ledgerToday();
  const years = opts.years ?? 10;
  const Y0 = Number(today.slice(0, 4)) - years;
  const START = `${Y0}-01-01`;
  const rnd = mulberry32(opts.seed ?? 20_160_101);
  const uniform = (lo: number, hi: number) => lo + (hi - lo) * rnd();
  const int = (lo: number, hi: number) => Math.floor(uniform(lo, hi + 1));
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const normal = () => {
    const u = Math.max(rnd(), 1e-12);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
  };

  if (opts.base) setBaseCurrency(db, opts.base);
  const base = baseCurrency(db);

  // Configuration goes through the app's save functions, not seed files.
  const must = <T extends { ok: boolean; error?: string }>(what: string, r: T): T => {
    if (!r.ok) throw new Error(`demo: ${what}: ${r.error}`);
    return r;
  };
  // The same household in the ledger's UI language: names, memos and the
  // category paths (the starter tree's English names, init.ts CATEGORY_EN).
  const locale = ledgerLocale(db);
  const L = (zh: string, en: string) => (locale === 'en' ? en : zh);
  const cat = (zhFull: string): number => {
    const full = starterName(zhFull, locale);
    const r = resolveCategory(db, full);
    if (r.id !== null) return r.id;
    return must(`category ${full}`, createCategory(db, full)).id!;
  };

  // ---------------------------------------------------------------- accounts
  const account = (name: string, currency: string, assetClass: string, deposit = false) =>
    must(`account ${name}`, saveAccount(db, { name, currency, assetClass, deposit })).id!;
  const bankA = account(L('Bank A 活存', 'Bank A Checking'), 'TWD', 'cash', true);
  const bankB = account(L('Bank B 定存', 'Bank B Time Deposit'), 'TWD', 'cash', true);
  const bankUsd = account(L('Bank A 外幣 USD', 'Bank A USD'), 'USD', 'cash', true);
  const wallet = account(L('現金', 'Cash'), 'TWD', 'cash');
  const card = account(L('Card A 信用卡', 'Card A'), 'TWD', 'credit');
  const mortgageAcct = account(L('房貸_Bank A', 'Mortgage_Bank A'), 'TWD', 'loan');
  const policy = account(L('保險_Demo Life 美元儲蓄險', 'Insurance_Demo Life USD Savings'), 'USD', 'insurance');
  const bondName = L('債券_Fictional Utility 4.5% 2034', 'Bond_Fictional Utility 4.5% 2034');
  const bond = account(bondName, 'USD', 'bond');

  // Opening balances: there is no write function for these (saveAccount always
  // starts at zero), and an opening balance is not income.
  const opening = db.prepare('UPDATE accounts SET initial_balance = ? WHERE id = ?');
  opening.run(Number(D.toMinor(D.parse('320000'))), bankA);
  opening.run(Number(D.toMinor(D.parse('4800000'))), bankB);
  opening.run(Number(D.toMinor(D.parse('3000'))), wallet);

  must('card terms', saveCard(db, { accountId: card, closingDay: 5, dueDay: 20, payFromId: bankA, autopay: true }));

  // Payees: no write function either; a handful of invented names.
  const payeeNames = [
    'Corner Market', 'Lucky Noodle House', 'Sunrise Bakery', 'Teapot Stand', 'Metro Card Top-up',
    'Fuel Stop', 'Fashion Lane', 'Gadget Hut', 'Northside Clinic', 'Bookworm Books', 'Movie Palace',
    'Skyway Travel', 'City Power & Water', 'Island Telecom', 'Riverside Pharmacy',
  ] as const;
  const payee = new Map<string, number>();
  const insPayee = db.prepare('INSERT INTO payees (uid, name) VALUES (NULL, ?)');
  for (const n of payeeNames) payee.set(n, Number(insPayee.run(n).lastInsertRowid));

  // ---------------------------------------------------------------- price & FX history
  //
  // Weekday closes from a geometric random walk. Floats are fine here: these are
  // invented market data, rounded to a decimal string the moment they exist.
  type Series = Map<string, string>;
  const days: string[] = [];
  for (let d = addDays(START, -10); d <= today; d = addDays(d, 1)) if (isWeekday(d)) days.push(d);
  const walk = (start: number, drift: number, vol: number, dp: number, floor: number): Series => {
    const s: Series = new Map();
    let p = start;
    const dt = 1 / 252;
    for (const d of days) {
      p = Math.max(floor, p * Math.exp((drift - (vol * vol) / 2) * dt + vol * Math.sqrt(dt) * normal()));
      s.set(d, p.toFixed(dp));
    }
    return s;
  };
  const at = (s: Series, d: string): string => {
    for (let x = d; x >= addDays(START, -10); x = addDays(x, -1)) {
      const v = s.get(x);
      if (v) return v;
    }
    throw new Error(`no price on or before ${d}`);
  };

  // USD/TWD: mean-reverting around 30.5, kept inside a plausible band.
  const usdtwd: Series = new Map();
  {
    let r = 31.8;
    for (const d of days) {
      r += 0.02 * (30.5 - r) + 0.08 * normal();
      r = Math.min(33.2, Math.max(27.6, r));
      usdtwd.set(d, r.toFixed(4));
    }
  }
  // Stored as rates into the base currency: USD -> TWD on a TWD ledger, its
  // inverse TWD -> USD on a USD one.
  const insFx = db.prepare('INSERT INTO fx_rates (date, base, quote, rate, source) VALUES (?, ?, ?, ?, \'demo\')');
  db.transaction(() => {
    for (const [d, r] of usdtwd)
      if (base === 'TWD') insFx.run(d, 'USD', 'TWD', r);
      else insFx.run(d, 'TWD', 'USD', D.toString(D.div(D.parse('1'), D.parse(r)), 9));
  })();

  interface Sec {
    id: number;
    accountId: number;
    name: string;
    currency: string;
    prices: Series;
    shares: D.Dec;
  }
  /**
   * `market` says where the instrument would trade, for the allocation page.
   * The security is created as manual (saveSecurity needs a real symbol for any
   * other source) and then labelled twse/yahoo with no symbol and auto_quote off:
   * the refresh only fetches `auto_quote = 1 AND quote_symbol IS NOT NULL`, so a
   * demo holding can never pick up a real ticker's price.
   */
  const security = (
    name: string,
    assetClass: 'equity' | 'fund',
    currency: string,
    prices: Series,
    accountName: string,
    note: string,
    market: 'twse' | 'yahoo' | 'manual' = 'manual',
  ): Sec => {
    const r = must(
      `security ${name}`,
      saveSecurity(db, {
        name,
        assetClass,
        currency,
        quoteSource: 'manual',
        note,
        createAccount: true,
        accountName,
      }),
    );
    if (market !== 'manual')
      db.prepare('UPDATE securities SET quote_source = ?, quote_symbol = NULL, auto_quote = 0 WHERE id = ?').run(market, r.id!);
    const ins = db.prepare("INSERT INTO security_prices (security_id, date, price, source) VALUES (?, ?, ?, 'demo')");
    db.transaction(() => {
      for (const [d, p] of prices) ins.run(r.id!, d, p);
    })();
    return { id: r.id!, accountId: r.accountId!, name, currency, prices, shares: D.ZERO };
  };
  const synthetic = L('虛構標的，價格為隨機漫步（demo）', 'Fictional security, prices are a random walk (demo)');
  const semi = security('Demo Island Semiconductor', 'equity', 'TWD', walk(180, 0.12, 0.3, 2, 20), L('股票_Demo Island Semiconductor', 'Stock_Demo Island Semiconductor'), synthetic, 'twse');
  const tw50 = security('Demo Island 50 ETF', 'equity', 'TWD', walk(70, 0.08, 0.18, 2, 10), L('股票_Demo Island 50 ETF', 'Stock_Demo Island 50 ETF'), synthetic, 'twse');
  const harbor = security('Demo Harbor Financial', 'equity', 'TWD', walk(22, 0.04, 0.16, 2, 5), L('股票_Demo Harbor Financial', 'Stock_Demo Harbor Financial'), synthetic, 'twse');
  const northwind = security('Demo Northwind Software', 'equity', 'USD', walk(48, 0.11, 0.32, 2, 5), L('股票_Demo Northwind Software', 'Stock_Demo Northwind Software'), synthetic, 'yahoo');
  const acme = security('Demo Acme World Index ETF', 'equity', 'USD', walk(105, 0.08, 0.16, 2, 20), L('股票_Demo Acme World Index ETF', 'Stock_Demo Acme World Index ETF'), synthetic, 'yahoo');
  const fund = security('Demo Asia Growth Fund', 'fund', 'TWD', walk(10, 0.06, 0.15, 4, 2), L('基金_Demo Asia Growth Fund', 'Fund_Demo Asia Growth Fund'), synthetic);
  // A bond trades near par: mean-reverting around 98 rather than a free walk.
  const bondPx: Series = new Map();
  {
    let p = 99.2;
    for (const d of days) {
      p += 0.01 * (98 - p) + 0.12 * normal();
      bondPx.set(d, Math.min(106, Math.max(88, p)).toFixed(2));
    }
  }

  // ---------------------------------------------------------------- structured notes
  //
  // Two FCNs, one with plenty of room above its conversion price and one close to
  // it, sharing an underlying, and a range accrual. Dates count back from `today`,
  // so the notes are live whenever the demo is built. Their own PRNG: drawing from
  // the household's would move every figure after this point.
  const rndNotes = mulberry32((opts.seed ?? 20_160_101) ^ 0x5eed);
  const normalNotes = () => {
    const u = Math.max(rndNotes(), 1e-12);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rndNotes());
  };
  /** Day `day` of the month `back` months before today's (negative: after). */
  const monthsBack = (back: number, day: number): string => {
    const [ty, tm] = today.split('-').map(Number) as [number, number];
    const k = ty * 12 + (tm - 1) - back;
    return ymd(Math.floor(k / 12), (k % 12) + 1, day);
  };
  const weekdayFrom = (d: string): string => (isWeekday(d) ? d : weekdayFrom(addDays(d, 1)));
  const lastDay = days[days.length - 1]!;
  /** A noisy path through fixed points, so where each underlying stands today is chosen, not drawn. */
  const path = (points: Array<[string, number]>, vol: number, cap = Infinity): Series => {
    const out: Series = new Map([[points[0]![0], points[0]![1].toFixed(2)]]);
    for (let i = 1; i < points.length; i++) {
      const [d0, p0] = points[i - 1]!;
      const [d1, p1] = points[i]!;
      const span = days.filter((d) => d > d0 && d <= d1);
      let w = 0;
      const ws = span.map(() => (w += normalNotes()));
      span.forEach((d, j) => {
        const f = (j + 1) / span.length;
        const x = Math.log(p0) + (Math.log(p1) - Math.log(p0)) * f + vol * Math.sqrt(1 / 252) * (ws[j]! - f * w);
        out.set(d, Math.min(cap, Math.exp(x)).toFixed(2));
      });
    }
    return out;
  };
  const tradeB = weekdayFrom(monthsBack(8, 8));
  const tradeA = weekdayFrom(monthsBack(4, 8));
  const underlying = {
    summit: { name: 'Demo Summit Robotics', symbol: 'DEMO-SMT', prices: path([[tradeB, 120], [tradeA, 112], [lastDay, 116]], 0.22) },
    // Below 100% of its initial price all along, so note B is never called early.
    orchard: { name: 'Demo Orchard Devices', symbol: 'DEMO-ORC', prices: path([[tradeB, 80], [lastDay, 57.6]], 0.25, 79.6) },
    // Below 105% of its initial price all along, for note A.
    lakeside: { name: 'Demo Lakeside Optics', symbol: 'DEMO-LKS', prices: path([[tradeA, 64], [lastDay, 62.1]], 0.2, 66.9) },
  };
  interface Note {
    accountId: number;
    principal: string;
    issue: string;
    coupons: string[];
    gross: (due: string) => string;
  }
  const notes: Note[] = [];
  const noteName = (x: string) => L(`結構型_${x}`, `Note_${x}`);
  const invented = L('虛構條款（demo）', 'Invented terms (demo)');
  const addNote = (
    name: string,
    terms: Omit<StructuredInput, 'accountId' | 'name'>,
    legs: Array<{ name: string; symbol: string; prices: Series }>,
    fixing: string,
    step: number,
    gross: Note['gross'],
  ): void => {
    const accountId = account(noteName(name), 'USD', 'structured');
    must(`structured ${name}`, saveStructured(db, {
      ...terms,
      accountId,
      name,
      issuer: 'Fictional Notes Issuer plc',
      distributor: 'Bank A',
      sourceDocument: invented,
      underlyings: legs.map((u) => ({ name: u.name, symbol: u.symbol, initial: u.prices.get(fixing)!, date: fixing, source: invented })),
    }));
    const coupons: string[] = [];
    for (let back = monthsIn(terms.firstCouponDate!); back >= 0; back -= step) coupons.push(monthsBack(back, Number(terms.firstCouponDate!.slice(8))));
    notes.push({ accountId, principal: terms.notional!, issue: terms.issueDate!, coupons, gross });
  };
  /** Whole months from a date's month to today's. */
  const monthsIn = (d: string) => Number(today.slice(0, 4)) * 12 + Number(today.slice(5, 7)) - Number(d.slice(0, 4)) * 12 - Number(d.slice(5, 7));
  addNote('Demo FCN A', {
    code: 'DEMO-FCN-A', kind: 'fcn', notional: '15000', unitSize: '1000', couponRate: '8.4', couponFrequency: '12',
    couponCondition: L('固定配息，與標的漲跌無關', 'Fixed coupon, whatever the underlyings do'),
    conversionLevel: '60', knockoutLevel: '105', knockoutObservation: L('每日觀察、記憶式', 'Daily, memory'),
    tradeDate: tradeA, issueDate: monthsBack(4, 17), firstCouponDate: monthsBack(3, 17), observationStart: monthsBack(3, 17),
    maturityDate: monthsBack(-8, 17), riskRating: '5',
  }, [underlying.summit, underlying.lakeside], tradeA, 1, () => '105');
  addNote('Demo FCN B', {
    code: 'DEMO-FCN-B', kind: 'fcn', notional: '10000', unitSize: '1000', couponRate: '12', couponFrequency: '12',
    couponCondition: L('固定配息，與標的漲跌無關', 'Fixed coupon, whatever the underlyings do'),
    conversionLevel: '68', knockoutLevel: '100', knockoutObservation: L('每日觀察、記憶式', 'Daily, memory'),
    tradeDate: tradeB, issueDate: monthsBack(8, 17), firstCouponDate: monthsBack(7, 17), observationStart: monthsBack(7, 17),
    maturityDate: monthsBack(-4, 17), riskRating: '5',
  }, [underlying.summit, underlying.orchard], tradeB, 1, () => '100');
  // The range accrual: 6% a year for the days the (invented) rate closes at or below 4%.
  const issueR = monthsBack(16, 10);
  {
    const put = db.prepare("INSERT INTO reference_rates (series, date, rate, source) VALUES (?, ?, ?, 'demo')");
    let r = 3.86;
    db.transaction(() => {
      for (const d of days) {
        if (d < addDays(issueR, -10)) continue;
        r += 0.04 * (3.86 - r) + 0.035 * normalNotes();
        put.run(SOFR_CMS_10Y, d, (r / 100).toFixed(6));
      }
    })();
  }
  const firstR = monthsBack(13, 10);
  addNote('Demo Range Accrual', {
    code: 'DEMO-RA-1', kind: 'range_accrual', notional: '10000', unitSize: '1000', couponRate: '6', couponFrequency: '4',
    couponConditional: true, principalProtected: true, accrualStrike: '4',
    couponCondition: L('6% × 參考利率在 4% 以下的天數比例', '6% x share of days the rate is at or below 4%'),
    tradeDate: weekdayFrom(monthsBack(16, 3)), issueDate: issueR, firstCouponDate: firstR, maturityDate: monthsBack(-20, 10), riskRating: '2',
    note: L('參考利率是虛構的隨機走勢，不是真實的市場利率', 'The reference rate is an invented random path, not a market rate'),
  }, [], issueR, 3, (due) => {
    const a = accrual(db, { strike: '0.04', firstCoupon: firstR, frequency: 4, today: addDays(due, -1) });
    return D.toString(D.mul(D.parse('150'), a.minFraction), 2);
  });

  {
    const ins = db.prepare("INSERT INTO security_prices (security_id, date, price, source) SELECT id, ?, ?, 'demo' FROM securities WHERE quote_symbol = ?");
    db.transaction(() => {
      for (const u of Object.values(underlying)) for (const [d, p] of u.prices) ins.run(d, p, u.symbol);
    })();
  }

  // ---------------------------------------------------------------- write helpers
  const entry = (e: EntryInput) => must(`entry ${e.date} ${e.comment ?? ''}`, addEntry(db, e)).id!;
  const balance = (accountId: number, on: string): D.Dec => balanceOn(db, accountId, on);
  const twFee = (gross: D.Dec) => {
    const f = whole(D.mul(gross, D.parse('0.001425')));
    return f < D.parse('20') ? D.parse('20') : f;
  };
  const buy = (s: Sec, date: string, qty: D.Dec, from: number, commission: D.Dec) => {
    entry({
      date,
      type: 'expense',
      accountId: s.accountId,
      amount: '0',
      comment: L(`買進 ${s.name}`, `Buy ${s.name}`),
      trade: {
        tradeType: 'buy',
        securityId: s.id,
        quantity: D.toString(qty, 4),
        price: at(s.prices, date),
        commission: D.toString(commission, 2),
        fundingAccountId: from,
      },
    });
    s.shares += qty;
  };
  const sell = (s: Sec, date: string, qty: D.Dec, to: number, commission: D.Dec) => {
    entry({
      date,
      type: 'income',
      accountId: s.accountId,
      amount: '0',
      comment: L(`賣出 ${s.name}`, `Sell ${s.name}`),
      trade: {
        tradeType: 'sell',
        securityId: s.id,
        quantity: D.toString(qty, 4),
        price: at(s.prices, date),
        commission: D.toString(commission, 2),
        fundingAccountId: to,
      },
    });
    s.shares -= qty;
  };
  const value = (s: Sec, date: string) => D.mul(s.shares, D.parse(at(s.prices, date)));
  const fxAt = (d: string) => D.parse(at(usdtwd, d));

  // ---------------------------------------------------------------- property and mortgage
  const purchase = `${Y0 + 2}-06-15`;
  const loanPrincipal = D.parse('12000000');
  const loanRate = D.parse('0.0195');
  const term = 360;
  const firstPayment = `${Y0 + 2}-07-15`;
  // The loan and the flat go in through the same save functions as the 貸款 and
  // 不動產 forms, so the demo exercises their validation and provenance too.
  const loanId = (must(
    'loan',
    saveLoan(db, {
      name: 'Demo mortgage',
      lender: 'Bank A',
      currency: 'TWD',
      principal: D.toString(loanPrincipal, 0),
      termMonths: String(term),
      annualRate: D.toString(D.mul(loanRate, D.parse('100')), 2),
      drawnDate: purchase,
      firstPaymentDate: firstPayment,
      monthlyPayment: '', // level payment computed from principal, rate and term
      account: L('房貸_Bank A', 'Mortgage_Bank A'),
      note: 'Demo data: level payment computed from principal, rate and term',
    }),
  ) as { id: number }).id;
  const payment = D.fromMinor(getLoan(db, loanId)!.monthly_payment);

  const price0 = D.parse('16000000');
  const propertyId = (must(
    'property',
    saveProperty(db, {
      name: 'Demo flat, Taipei (fictional)',
      currency: 'TWD',
      acquiredDate: purchase,
      purchasePrice: D.toString(price0, 0),
      note: 'Demo data',
      loanIds: [loanId],
    }),
  ) as { id: number }).id;
  {
    let v = price0;
    for (let y = Y0 + 3; `${y}-06-30` <= today; y++) {
      const grown = D.toMinor(D.mul(v, D.parse((1 + uniform(0.005, 0.055)).toFixed(4))), 0);
      v = D.fromMinor(((grown + 500n) / 1000n) * 1000n, 0);
      must(`valuation ${y}`, saveValuation(db, { propertyId, date: `${y}-06-30`, value: D.toString(v, 0), source: 'Demo estimate (synthetic)' }));
    }
  }

  // ---------------------------------------------------------------- recurring bills
  const bill = (b: BillInput) => must(`bill ${b.comment}`, saveBill(db, b)).id!;
  let salary = 128_000n;
  const salaryBill = bill({
    type: 'income', accountId: bankA, amount: String(salary), categoryId: cat('工資與薪水:薪資'),
    comment: L('薪資 (Demo Co.)', 'Salary (Demo Co.)'), nextDate: `${Y0}-01-05`, frequency: 'monthly',
  });
  const savingsBill = bill({
    type: 'transfer', accountId: bankA, toAccountId: bankB, amount: '15000',
    comment: L('每月儲蓄', 'Monthly savings'), nextDate: `${Y0}-01-06`, frequency: 'monthly',
  });
  const utilBill = bill({
    type: 'expense', accountId: bankA, amount: '2200', categoryId: cat('居家:水電瓦斯'),
    payeeId: payee.get('City Power & Water')!, comment: L('水電瓦斯', 'Utilities'), nextDate: `${Y0}-01-22`, frequency: 'monthly',
  });
  const phoneBill = bill({
    type: 'expense', accountId: card, amount: '1399', categoryId: cat('居家:網路電話'),
    payeeId: payee.get('Island Telecom')!, comment: L('手機與網路', 'Phone and internet'), nextDate: `${Y0}-01-12`, frequency: 'monthly',
  });
  const lifeBill = bill({
    type: 'expense', accountId: bankA, amount: '18600', categoryId: cat('保險:保費'),
    comment: L('定期壽險保費', 'Term life premium'), nextDate: `${Y0}-03-01`, frequency: 'yearly',
  });
  // No amount on purpose: the statement decides it each month.
  const cardBill = bill({
    type: 'transfer', accountId: bankA, toAccountId: card, amount: '0',
    comment: L('Card A 繳款', 'Card A payment'), nextDate: `${Y0}-01-20`, frequency: 'monthly',
  });
  const mortgageBill = bill({
    type: 'transfer', accountId: bankA, toAccountId: mortgageAcct, amount: D.toString(payment, 2),
    comment: L('房貸月付', 'Mortgage payment'), nextDate: firstPayment, frequency: 'monthly',
  });
  const premium = 6000n;
  const policyStart = `${Y0 + 1}-04-01`;
  const premiumBill = bill({
    type: 'transfer', accountId: bankUsd, toAccountId: policy, amount: String(premium),
    comment: L('儲蓄險年繳保費', 'Savings policy annual premium'), nextDate: policyStart, frequency: 'yearly', numberOfPayments: 6,
  });
  const dcaStart = `${Y0 + 1}-01-08`;
  let dcaBill = 0;

  const post = (id: number, date: string, extra: { amount?: string; quantity?: string; price?: string; commission?: string } = {}) => {
    const b = listBills(db).find((x) => x.id === id)!;
    if (b.numberOfPayments === 0) return;
    if (b.nextDate !== date) throw new Error(`demo: bill ${id} is due ${b.nextDate}, asked to post ${date}`);
    must(`post bill ${id} ${date}`, postBill(db, id, { date, ...extra }));
  };

  // ---------------------------------------------------------------- the month loop
  const cardSpend: Array<[string, number, number, string, readonly string[]]> = [
    // category, min, max, comment, payees
    ['飲食:食材', 300, 2600, L('超市', 'Groceries'), ['Corner Market']],
    ['飲食:餐廳', 180, 2400, L('外食', 'Eating out'), ['Lucky Noodle House', 'Sunrise Bakery']],
    ['飲食:飲料', 50, 180, L('飲料', 'Drinks'), ['Teapot Stand']],
    ['交通:大眾運輸', 500, 1500, L('儲值', 'Top-up'), ['Metro Card Top-up']],
    ['交通:油資', 600, 1500, L('加油', 'Fuel'), ['Fuel Stop']],
    ['購物:服飾', 600, 4800, L('衣服', 'Clothes'), ['Fashion Lane']],
    ['購物:3C', 400, 9000, L('3C', 'Electronics'), ['Gadget Hut']],
    ['休閒:娛樂', 300, 1600, L('電影', 'Movies'), ['Movie Palace']],
    ['教育:書籍', 250, 1200, L('書', 'Books'), ['Bookworm Books']],
    ['醫療:藥品', 120, 900, L('藥局', 'Pharmacy'), ['Riverside Pharmacy']],
  ];
  const weights = [8, 7, 5, 1, 1, 1, 0.4, 1, 0.6, 0.6];
  const wsum = weights.reduce((a, b) => a + b, 0);
  const drawSpend = () => {
    let x = rnd() * wsum;
    for (let i = 0; i < weights.length; i++) {
      x -= weights[i]!;
      if (x <= 0) return cardSpend[i]!;
    }
    return cardSpend[0]!;
  };

  let lastYearPay = 0n;
  let thisYearPay = 0n;
  const cash: Array<{ d: string; amt: number }> = [];
  for (let y = Y0; y <= Number(today.slice(0, 4)); y++) {
    for (let m = 1; m <= 12; m++) {
      const ev: Array<{ date: string; order: number; run: () => void }> = [];
      const on = (date: string, order: number, run: () => void) => {
        if (date < today) ev.push({ date, order, run });
      };

      if (m === 1 && y > Y0) {
        salary = (salary * BigInt(1000 + int(25, 45))) / 1000n / 100n * 100n;
        lastYearPay = thisYearPay;
        thisYearPay = 0n;
        const b = listBills(db).find((x) => x.id === salaryBill)!;
        must('salary raise', saveBill(db, {
          id: salaryBill, type: 'income', accountId: bankA, amount: String(salary),
          categoryId: cat('工資與薪水:薪資'), comment: L('薪資 (Demo Co.)', 'Salary (Demo Co.)'), nextDate: b.nextDate, frequency: 'monthly',
        }));
      }
      on(ymd(y, m, 5), 0, () => {
        post(salaryBill, ymd(y, m, 5), { amount: String(salary) });
        thisYearPay += salary;
      });
      on(ymd(y, m, 6), 1, () => post(savingsBill, ymd(y, m, 6)));
      on(ymd(y, m, 22), 1, () => post(utilBill, ymd(y, m, 22), { amount: String(m >= 6 && m <= 9 ? int(2800, 4600) : int(1300, 2400)) }));
      on(ymd(y, m, 12), 1, () => post(phoneBill, ymd(y, m, 12)));
      if (m === 3) on(ymd(y, 3, 1), 1, () => post(lifeBill, ymd(y, 3, 1)));
      if (m === 2) {
        const bonus = salary * BigInt(int(18, 30)) / 10n;
        on(ymd(y, 2, 10), 0, () => {
          entry({ date: ymd(y, 2, 10), type: 'income', accountId: bankA, amount: String(bonus), categoryId: cat('工資與薪水:獎金'), comment: L('年終獎金', 'Year-end bonus') });
          thisYearPay += bonus;
        });
      }

      // Everyday spending on the card, and cash from the wallet.
      const n = int(16, 26);
      for (let i = 0; i < n; i++) {
        const [c, lo, hi, note, ps] = drawSpend();
        const d = ymd(y, m, int(1, 28));
        const amt = int(lo, hi);
        on(d, 2, () => entry({ date: d, type: 'expense', accountId: card, amount: String(amt), categoryId: cat(c), payeeId: payee.get(pick(ps))!, comment: note }));
      }
      on(ymd(y, m, 1), 1, () => {
        // Top the wallet up to about 8,000 rather than a fixed sum, or it piles up.
        const short = D.parse('8000') - balance(wallet, ymd(y, m, 1));
        const amt = (floorWhole(short) / 1000n) * 1000n;
        if (amt > 0n) entry({ date: ymd(y, m, 1), type: 'transfer', accountId: bankA, toAccountId: wallet, amount: String(amt), comment: L('ATM 提款', 'ATM withdrawal') });
      });
      for (let i = 0; i < 8; i++) {
        const d = ymd(y, m, int(1, 28));
        let amt = int(60, 180) * 5;
        // Two identical "現金" amounts within three days are what 可能重複記帳
        // looks for, and with eight a month the end date sometimes lands on such
        // a pair. Nudge the amount instead of drawing again, so the PRNG
        // sequence -- and everything after it -- is unchanged.
        while (cash.some((c) => c.amt === amt && Math.abs(Date.parse(c.d) - Date.parse(d)) <= 3 * 86400_000)) amt += 5;
        cash.push({ d, amt });
        on(d, 3, () => entry({ date: d, type: 'expense', accountId: wallet, amount: String(amt), categoryId: cat(pick(['飲食:餐廳', '飲食:飲料', '飲食:食材'])), comment: L('現金', 'Cash') }));
      }
      if (rnd() < 0.15) {
        const d = ymd(y, m, int(1, 28));
        on(d, 2, () => entry({ date: d, type: 'expense', accountId: card, amount: String(int(200, 1800)), categoryId: cat('醫療:門診'), payeeId: payee.get('Northside Clinic')!, comment: L('看診', 'Doctor visit') }));
      }
      if (m === 7 || (m === 8 && rnd() < 0.3)) {
        const d = ymd(y, m, int(1, 25));
        on(d, 2, () => entry({ date: d, type: 'expense', accountId: card, amount: String(int(45, 120) * 1000), categoryId: cat('休閒:旅遊'), payeeId: payee.get('Skyway Travel')!, comment: L('旅遊', 'Trip') }));
      }

      // Card A: pay the statement closed on the 5th, on the 20th.
      on(ymd(y, m, 20), 4, () => {
        const owed = -balance(card, ymd(y, m, 5));
        if (owed > D.ZERO) post(cardBill, ymd(y, m, 20), { amount: D.toString(owed, 0) });
        else must('skip card bill', skipBill(db, cardBill));
      });

      // Taxes in May.
      if (m === 5 && y > Y0) {
        on(ymd(y, 5, 31), 1, () => {
          const tax = lastYearPay * BigInt(int(40, 65)) / 1000n;
          entry({ date: ymd(y, 5, 31), type: 'expense', accountId: bankA, amount: String(tax), categoryId: cat('稅:所得稅'), comment: L('綜合所得稅', 'Income tax') });
          if (ymd(y, 5, 31) > purchase)
            entry({ date: ymd(y, 5, 31), type: 'expense', accountId: bankA, amount: String(int(4600, 5800)), categoryId: cat('稅:房屋稅'), comment: L('房屋稅', 'Property tax') });
        });
      }

      // Savings interest, twice a year.
      if (m === 6 || m === 12) {
        on(ymd(y, m, 21), 1, () => {
          const bal = balance(bankB, ymd(y, m, 20));
          const interest = D.mul(bal, D.parse('0.0042'));
          if (interest > D.ZERO)
            entry({ date: ymd(y, m, 21), type: 'income', accountId: bankB, amount: D.toString(interest, 0), categoryId: cat('投資收入:利息'), comment: L('定存利息', 'Time deposit interest') });
        });
      }

      // The flat: down payment and fees out of savings; the loan itself is configured with saveLoan above.
      if (ymd(y, m, 15) === purchase) {
        on(purchase, 0, () => {
          entry({ date: purchase, type: 'expense', accountId: bankB, amount: D.toString(price0 - loanPrincipal, 0), categoryId: cat('房子:頭期款'), comment: L('購屋頭期款', 'Down payment') });
          entry({ date: purchase, type: 'expense', accountId: bankB, amount: '186000', categoryId: cat('房子:購屋雜費'), comment: L('代書、規費、仲介', 'Conveyancer, fees, agent') });
        });
      }
      if (ymd(y, m, 15) >= firstPayment) on(ymd(y, m, 15), 1, () => post(mortgageBill, ymd(y, m, 15)));

      // TWD -> USD twice a year, when Bank A can spare it.
      if (m === 1 || m === 7) {
        const d = ymd(y, m, 16);
        on(d, 5, () => {
          const spare = balance(bankA, d) - D.parse('380000');
          if (spare < D.parse('150000')) return;
          const thousands = floorWhole(spare) / 1000n;
          const twd = D.fromMinor((thousands < 600n ? thousands : 600n) * 1000n, 0);
          const usd = D.div(twd, fxAt(d));
          entry({ date: d, type: 'transfer', accountId: bankA, toAccountId: bankUsd, amount: D.toString(twd, 0), transferAmount: D.toString(usd, 2), comment: L('換匯', 'FX exchange') });
        });
        // US equities with what is left over above a reserve for the premium.
        on(ymd(y, m, 20), 6, () => {
          const dd = ymd(y, m, 20);
          let spare = balance(bankUsd, dd) - D.parse('9000');
          if (spare < D.parse('2000')) return;
          for (const [s, share] of [[acme, '0.6'], [northwind, '0.4']] as const) {
            const budget = D.mul(spare, D.parse(share));
            const px = D.parse(at(s.prices, dd));
            const qty = D.fromMinor(floorWhole(D.div(budget, px)), 0);
            if (qty > D.ZERO) buy(s, dd, qty, bankUsd, D.ZERO);
          }
        });
      }

      // Taiwan equities.
      if (y === Y0 && m === 1) on(ymd(y, 1, 12), 6, () => buy(semi, ymd(y, 1, 12), D.parse('1000'), bankA, twFee(D.mul(D.parse('1000'), D.parse(at(semi.prices, ymd(y, 1, 12)))))));
      if (y === Y0 + 1 && m === 4) on(ymd(y, 4, 14), 6, () => buy(harbor, ymd(y, 4, 14), D.parse('8000'), bankA, twFee(D.mul(D.parse('8000'), D.parse(at(harbor.prices, ymd(y, 4, 14)))))));
      if (m === 3) {
        const d = ymd(y, 3, 11);
        on(d, 6, () => {
          if (balance(bankA, d) < D.parse('450000')) return;
          const qty = D.parse('2000');
          buy(tw50, d, qty, bankA, twFee(D.mul(qty, D.parse(at(tw50.prices, d)))));
        });
      }
      if (m === 10 && (y - Y0) % 3 === 0 && y > Y0) {
        const d = ymd(y, 10, 8);
        on(d, 6, () => {
          if (balance(bankA, d) < D.parse('550000')) return;
          const qty = D.parse('500');
          buy(semi, d, qty, bankA, twFee(D.mul(qty, D.parse(at(semi.prices, d)))));
        });
      }
      if (y === Y0 + 7 && m === 9) {
        const d = ymd(y, 9, 9);
        on(d, 6, () => {
          const qty = D.parse('3000');
          const gross = D.mul(qty, D.parse(at(harbor.prices, d)));
          sell(harbor, d, qty, bankA, twFee(gross) + D.mul(gross, D.parse('0.003')));
        });
      }

      // Dividends. Taiwan ones go through postDividend (income, fee row, sweep).
      const twDiv = (s: Sec, exDay: string, payDay: string, rate: string, bonusPer1000 = 0) =>
        on(payDay, 7, () => {
          if (s.shares <= D.ZERO) return;
          const px = D.parse(at(s.prices, exDay));
          const gross = whole(D.mul(D.mul(s.shares, px), D.parse(rate)));
          const bonus = bonusPer1000 ? D.div(D.mul(s.shares, D.parse(String(bonusPer1000))), D.parse('1000')) : D.ZERO;
          const bonusWhole = D.parse(D.toString(bonus, 0));
          must(`dividend ${s.name} ${payDay}`, postDividend(db, {
            securityId: s.id, exDate: exDay, date: payDay, gross: D.toString(gross, 0), fee: '10',
            toAccountId: bankA, bonusShares: D.toString(bonusWhole, 0),
          }));
          s.shares += bonusWhole;
        });
      if (m === 8) twDiv(semi, ymd(y, 7, 14), ymd(y, 8, 12), '0.022');
      if (m === 8) twDiv(harbor, ymd(y, 7, 21), ymd(y, 8, 19), '0.045', y % 2 === 0 ? 20 : 0);
      if (m === 2 || m === 8) twDiv(tw50, ymd(y, m - 1, 18), ymd(y, m, 15), '0.016');

      // US dividends, net of withholding, swept to the USD account.
      if (m % 3 === 0) {
        for (const [s, rate] of [[acme, '0.0042'], [northwind, '0.0015']] as const) {
          const d = ymd(y, m, 26);
          on(d, 7, () => {
            if (s.shares <= D.ZERO) return;
            const net = D.mul(D.mul(value(s, d), D.parse(rate)), D.parse('0.7'));
            if (net < D.parse('0.01')) return;
            entry({
              date: d, type: 'income', accountId: s.accountId, amount: D.toString(net, 2),
              categoryId: cat('投資收入:紅利,股息'), comment: L(`${s.name} 股利（已扣 30% 預扣稅）`, `${s.name} dividend (30% withholding deducted)`),
              trade: { tradeType: 'dividend', securityId: s.id, fundingAccountId: bankUsd },
            });
          });
        }
      }

      // Fund 定期定額: first purchase by hand, then the bill writes both legs.
      if (`${y}-${String(m).padStart(2, '0')}` === dcaStart.slice(0, 7)) {
        on(dcaStart, 6, () => {
          const nav = D.parse(at(fund.prices, dcaStart));
          // Truncated, not rounded: a half-up 4 dp quantity overspends the 5,000
          // debit on any day whose NAV puts a 5 or more in the fifth decimal.
          const qty = D.divDown(D.parse('5000'), nav, 4);
          entry({ date: dcaStart, type: 'transfer', accountId: bankA, toAccountId: fund.accountId, amount: '5000', comment: L('定期定額扣款', 'Monthly investment debit') });
          entry({
            date: dcaStart, type: 'expense', accountId: fund.accountId, amount: '0', comment: L('定期定額買進', 'Monthly investment purchase'),
            trade: { tradeType: 'buy', securityId: fund.id, quantity: D.toString(qty, 4), price: D.toString(nav, 4), commission: '0' },
          });
          fund.shares += qty;
          dcaBill = bill({
            type: 'transfer', accountId: bankA, toAccountId: fund.accountId, amount: '5000',
            comment: L('定期定額 Demo Asia Growth Fund', 'Monthly investment Demo Asia Growth Fund'), nextDate: ymd(y, m + 1, 8), frequency: 'monthly',
          });
        });
      } else if (ymd(y, m, 8) > dcaStart) {
        const d = ymd(y, m, 8);
        on(d, 6, () => {
          const nav = D.parse(at(fund.prices, d));
          // Truncate to 4 dp so the buy never exceeds the debit; the rest stays as cash in the account.
          const qty = D.divDown(D.parse('5000'), nav, 4);
          post(dcaBill, d, { quantity: D.toString(qty, 4), price: D.toString(nav, 4), commission: '0' });
          fund.shares += qty;
        });
      }

      // Savings policy: premium once a year for six years, 2.25% credited inside the policy.
      if (m === 4) {
        const d = ymd(y, 4, 1);
        if (d > policyStart) {
          on(d, 0, () => {
            const bal = balance(policy, addDays(d, -1));
            if (bal <= D.ZERO) return;
            entry({ date: d, type: 'income', accountId: policy, amount: D.toString(D.mul(bal, D.parse('0.0225')), 2), categoryId: cat('投資收入:保險'), comment: L('保單年度增值（複利，不出金）', 'Policy annual accrual (compounding, not paid out)') });
          });
        }
        if (d >= policyStart) on(d, 1, () => post(premiumBill, d));
      }

      // The bond: bought once, coupons every March and September.
      if (y === Y0 + 3 && m === 3) {
        const d = ymd(y, 3, 20);
        on(d, 6, () => {
          const cost = D.div(D.mul(D.parse('30000'), D.parse(at(bondPx, d))), D.parse('100'));
          // Funded by its own conversion out of savings, so the USD account never dips.
          const twd = whole(D.mul(cost, fxAt(d)));
          entry({ date: d, type: 'transfer', accountId: bankB, toAccountId: bankUsd, amount: D.toString(twd, 0), transferAmount: D.toString(D.div(twd, fxAt(d)), 2), comment: L('換匯（買債券）', 'FX exchange (bond purchase)') });
          entry({ date: d, type: 'transfer', accountId: bankUsd, toAccountId: bond, amount: D.toString(cost, 2), comment: L('買進 Fictional Utility 4.5% 2034（面額 30,000）', 'Buy Fictional Utility 4.5% 2034 (face 30,000)') });
        });
      }
      if ((m === 3 || m === 9) && (y > Y0 + 3 || (y === Y0 + 3 && m === 9))) {
        const due = ymd(y, m, 15);
        const landed = addDays(due, 4);
        on(landed, 7, () => must(`coupon ${due}`, postCoupon(db, { accountId: bond, couponDate: due, date: landed, gross: '675', fee: '0', toAccountId: bankUsd })));
      }

      // Structured notes: bought out of savings through their own conversion, like the
      // bond; coupons swept to the USD account two days after they are due.
      const thisMonth = `${y}-${String(m).padStart(2, '0')}`;
      for (const n of notes) {
        if (n.issue.startsWith(thisMonth))
          on(n.issue, 6, () => {
            const usd = D.parse(n.principal);
            entry({ date: n.issue, type: 'transfer', accountId: bankB, toAccountId: bankUsd, amount: D.toString(whole(D.mul(usd, fxAt(n.issue))), 0), transferAmount: n.principal, comment: L('換匯（申購結構型商品）', 'FX exchange (structured note)') });
            entry({ date: n.issue, type: 'transfer', accountId: bankUsd, toAccountId: n.accountId, amount: n.principal, comment: L('申購結構型商品', 'Subscribe to structured note') });
          });
        for (const due of n.coupons)
          if (due.startsWith(thisMonth))
            on(addDays(due, 2), 7, () => must(`note coupon ${due}`, postCoupon(db, { accountId: n.accountId, couponDate: due, date: addDays(due, 2), gross: n.gross(due), fee: '0', toAccountId: bankUsd })));
      }

      ev.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.order - b.order));
      db.transaction(() => {
        for (const e of ev) e.run();
      })();
    }
  }

  // ---------------------------------------------------------------- configuration that needs the ledger
  must(
    'bond terms',
    saveBondTerms(db, {
      accountId: bond,
      issuer: 'Fictional Utility Co.',
      faceValue: '30000',
      couponRate: '4.5',
      couponFrequency: '2',
      maturityDate: '2034-09-15',
      marketPrice: at(bondPx, addDays(today, -1)),
      marketPriceDate: addDays(today, -1),
      source: 'Demo data: terms invented for the demo',
    }),
  );

  // Policy statements: the ledger balance on each anniversary, so marks and ledger agree.
  for (let y = Y0 + 2; `${y}-04-02` < today; y++) {
    const d = `${y}-04-02`;
    must(`policy mark ${d}`, savePolicyMark(db, { accountId: policy, date: d, value: D.toString(balance(policy, d), 2), source: 'Demo insurer statement (synthetic)' }));
  }

  // Balance assertions: the last three monthly statements of the main bank
  // account and the card, and the last one of the USD account -- copied from
  // the (synthetic) statements, so they hold. `npm test` adds a failing one of
  // its own to see it reported.
  {
    const monthEnd = (back: number) => {
      const [y, m] = today.split('-').map(Number) as [number, number];
      const d = new Date(Date.UTC(y, m - 1 - back + 1, 0));
      return d.toISOString().slice(0, 10);
    };
    for (const [acct, months, src] of [
      [bankA, 3, L('Bank A 對帳單（demo）', 'Bank A statement (demo)')],
      [card, 3, L('Card A 帳單（demo）', 'Card A statement (demo)')],
      [bankUsd, 1, L('Bank A 外幣對帳單（demo）', 'Bank A USD statement (demo)')],
    ] as const)
      for (let k = months; k >= 1; k--) {
        const d = monthEnd(k);
        must(`assertion ${d}`, saveAssertion(db, { accountId: acct, date: d, balance: D.toString(balance(acct, d), 2), source: src }));
      }
  }

  // Same reason as `security` above: a refresh must never look these symbols up.
  // Every security here is the demo's own (checked before the first write).
  db.prepare("UPDATE securities SET auto_quote = 0 WHERE quote_symbol LIKE 'DEMO-%'").run();

  setMeta(db, 'demo_generated_at', new Date().toISOString());
  setMeta(db, 'demo_today', today);

  const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  return {
    from: START,
    to: today,
    accounts: count('SELECT COUNT(*) AS n FROM accounts'),
    securities: count('SELECT COUNT(*) AS n FROM securities'),
    transactions: count('SELECT COUNT(*) AS n FROM transactions WHERE bill_id IS NULL'),
    bills: count('SELECT COUNT(*) AS n FROM bills'),
    prices: count('SELECT COUNT(*) AS n FROM security_prices'),
    fxRates: count('SELECT COUNT(*) AS n FROM fx_rates'),
    seedFiles: [],
  };
}
