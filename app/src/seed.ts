/**
 * Build the app database from the faithful AceMoney import ($LEDGER_HOME/acemoney.sqlite).
 *
 * The interesting work here is recovering the two things AceMoney lost:
 *   1. asset class -- the AceMoney convention encodes it in account-name prefixes,
 *      so we decode it back into a real column (and 結構型商品 must win over
 *      股票_, because such accounts are named like `股票__結構型商品X001`).
 *   2. quote symbols -- TWD holdings often carry no symbol at all and were priced
 *      by hand. Matching their Chinese names against the TWSE/TPEx directory turns
 *      them back into auto-updating tickers.
 */
import { errorText, sourceEnabled } from './sources.js';
import type { DB } from './db.js';
import { existsSync } from 'node:fs';
import { LEGACY_DB, open, openLegacy } from './db.js';
import { upsertAssetClasses } from './init.js';
import { seedBondTerms } from './bonds.js';
import { importLedger } from './import-ledger.js';
import { seedLoans } from './loans.js';
import { seedManualPrices } from './manual-prices.js';
import { applyCorrections } from './corrections.js';
import { seedInsuranceValuations } from './insurance.js';
import { seedProperties } from './property.js';
import { seedPension } from './pension.js';
import { seedCardTerms } from './cards.js';
import { seedStructured, seedUnderlyings } from './structured.js';
import { loadSeed, record, str } from './seedfile.js';
import { fetchTpexListings, fetchTwseListings, type Board, type Listing, type Source } from './market.js';
import { t } from './i18n/index.js';

/**
 * Classify from the account name. Order is load-bearing:
 *   - 結構型 must beat 股票_, because those accounts are named like `股票__結構型商品X001`
 *   - 股票_ must beat 基金, because a financial-holding stock's name (…基金控)
 *     can contain the characters 基金
 *   - 債卷 is matched anywhere, not just as a `債卷_` prefix: names like
 *     `範例銀行債卷` carry it as a suffix
 *
 * Returns 'other' rather than guessing; `classifyWithHoldings` then settles the
 * remainder from what the account actually holds.
 */
export function classify(...names: Array<string | null | undefined>): string {
  const all = names.filter(Boolean).join(' ');
  if (/結構型/.test(all)) return 'structured';
  if (/債[卷券]/.test(all)) return 'bond';
  if (/跟會/.test(all)) return 'rosca';
  if (/勞退/.test(all)) return 'pension';
  if (/^股票_/.test(all)) return 'equity';
  if (/基金/.test(all)) return 'fund';
  if (/^保險_|儲蓄險|人壽|壽險|保單/.test(all)) return 'insurance';
  if (/股票|選擇權/.test(all)) return 'equity';
  return 'other';
}

/**
 * How a security is priced says what it is, independently of any naming
 * convention: an FT tearsheet means an offshore fund, an exchange feed means a
 * listed equity. This is what rescues accounts named only by a bare ticker or a
 * fund's brand name, which carry no usable signal.
 */
export function classFromQuoteSource(source: string): string | null {
  if (source === 'ft') return 'fund';
  if (source === 'twse' || source === 'tpex' || source === 'yahoo') return 'equity';
  return null;
}

const ISIN = /^([A-Z]{2}[A-Z0-9]{9}\d)(?::([A-Z]{3}))?$/;
const TW_TICKER = /^(\d{4,6})[.:](TW|TWO|TAI|TWSE)$/i;

interface Resolution {
  source: Source;
  symbol: string | null;
  isin: string | null;
  note: string | null;
}

export interface Lookups {
  /** Taiwan board a listing code trades on, or undefined if not listed. */
  byCode: (code: string) => Board | undefined;
  /** Chinese company name -> listing, for the holdings AceMoney had no symbol for. */
  byName: (chineseName: string) => { code: string; board: Board } | undefined;
}

/**
 * Names that identify a listing but carry no ticker in the export, from
 * `$LEDGER_HOME/seed/named-tickers.json` (`{ "<name>": "<Yahoo symbol>" }`).
 *
 * Keyed on `stripName` output, lower-cased. Each entry needs a reason to trust
 * it -- a name that merely looks similar is not enough, because a wrong ticker
 * prices a holding at some other company's price and says nothing.
 */
export function loadNamedTickers(): Record<string, string> {
  return loadSeed('named-tickers', record(str), {});
}

export function resolveSymbol(
  legacySymbol: string | null,
  name: string,
  currency: string,
  lk: Lookups,
): Resolution {
  const sym = (legacySymbol ?? '').trim();

  if (sym) {
    // Taiwan first: `2412:TAI` and `6488.TWO` both mean the bulk board feed,
    // which is free, unthrottled and more authoritative than Yahoo.
    const tw = TW_TICKER.exec(sym);
    if (tw) {
      const code = tw[1]!;
      const board = lk.byCode(code) ?? (/TWO/i.test(tw[2]!) ? 'TPEx' : 'TWSE');
      return { source: board === 'TPEx' ? 'tpex' : 'twse', symbol: code, isin: null, note: null };
    }
    const isin = ISIN.exec(sym);
    if (isin) return { source: 'ft', symbol: sym, isin: isin[1]!, note: null };
    // Anything else carrying an exchange suffix after a colon is an FT fund
    // ticker (`ABAIAAU:LX`, `AGHYUAA:TT`) -- Yahoo does not know these.
    if (sym.includes(':')) return { source: 'ft', symbol: sym, isin: null, note: null };
    return { source: 'yahoo', symbol: sym, isin: null, note: null };
  }

  // No symbol, but the name is enough to identify it. AceMoney's export carries
  // no ticker for these, so they fell through to `manual` and their prices went
  // stale silently. Some trade under a ticker nothing about the name suggests
  // (a single letter, say), so the map comes from the seed file rather than a
  // guess -- confirm each entry by matching a ledger price against that
  // ticker's close on the same day, to the cent.
  const tickers = loadNamedTickers();
  const key = stripName(name).toLowerCase();
  const named = Object.hasOwn(tickers, key) ? tickers[key] : undefined;
  if (named) return { source: 'yahoo', symbol: named, isin: null, note: t('代號由名稱人工對照') };

  // Only Taiwanese names are recoverable from the official directory.
  if (currency === 'TWD') {
    const hit = lk.byName(stripName(name));
    if (hit) {
      return {
        source: hit.board === 'TPEx' ? 'tpex' : 'twse',
        symbol: hit.code,
        isin: null,
        note: t('代號由{board}中文名對照自動補上', { board: hit.board }),
      };
    }
  }
  return { source: 'manual', symbol: null, isin: null, note: t('無可用報價來源，需手動輸入') };
}

/** `股票_範例金 1234` -> `範例金`. */
export function stripName(name: string): string {
  return name
    .replace(/^股票_+/, '')
    .replace(/^基金_+/, '')
    .replace(/\s*\(?\d{4,6}\)?$/, '')
    .replace(/股票$/, '')
    .trim();
}

export interface ListingsResult {
  count: number;
  failed: Array<{ board: Board; error: string }>;
}

/**
 * The two boards are independent directories, so they settle independently.
 *
 * `Promise.all` threw both away whenever either one dropped, and the one that
 * drops is TPEx -- 4.2 MB of daily quotes against TWSE's 0.3 MB. A hung-up
 * connection on the OTC board therefore also stopped the listed board's names
 * and closes from updating, for no reason at all.
 *
 * Whatever did arrive is still written, and the rows for the board that failed
 * keep the close and `quote_date` they already had. Stale and visibly dated
 * beats absent (CLAUDE.md rule 4) -- and this table feeds name lookups, so a
 * day-old close here is not a valuation.
 */
export async function refreshListings(db: DB, boards: Board[] = ['TWSE', 'TPEx']): Promise<ListingsResult> {
  const settled = await Promise.allSettled(boards.map((b) => (b === 'TWSE' ? fetchTwseListings() : fetchTpexListings())));
  const failed: ListingsResult['failed'] = [];
  const all: Listing[] = [];
  // Paired here rather than indexed by position, so the board label cannot drift
  // away from the fetch it describes.
  const pairs = boards.map((b, i) => [b, settled[i]!] as const);
  for (const [board, r] of pairs) {
    if (r.status === 'fulfilled') all.push(...r.value);
    else failed.push({ board, error: errorText(r.reason) });
  }
  const stmt = db.prepare(
    `INSERT INTO tw_listings (code, board, name, close, quote_date) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(code, board) DO UPDATE SET
       name = excluded.name, close = excluded.close, quote_date = excluded.quote_date`,
  );
  const claiming = db.prepare('SELECT code FROM tw_listings WHERE board = ? AND (quote_date >= ? OR quote_date IS NULL)');
  const dropped = db.prepare("UPDATE tw_listings SET quote_date = '' WHERE code = ? AND board = ?");
  db.transaction(() => {
    for (const l of all) stmt.run(l.code, l.board, l.name, l.close, l.quoteDate);
    // A code the new table no longer has keeps its row for the name, but not a place in
    // that session: an empty date, where null means a close that could not be read.
    for (const board of boards) {
      if (failed.some((f) => f.board === board)) continue;
      const rows = all.filter((l) => l.board === board);
      const session = rows.reduce((d, l) => (l.quoteDate && l.quoteDate > d ? l.quoteDate : d), '');
      const codes = new Set(rows.map((l) => l.code));
      for (const r of claiming.all(board, session) as Array<{ code: string }>) if (!codes.has(r.code)) dropped.run(r.code, board);
    }
  })();
  return { count: all.length, failed };
}

export async function seed(): Promise<void> {
  // The AceMoney import is optional: a ledger can start empty from `npm run init`.
  if (!existsSync(LEGACY_DB)) {
    throw new Error(
      t('找不到 AceMoney 匯入檔 {file}（由 tools/convert.py 產生）。不從 AceMoney 匯入的話，用 npm run init 建立空白帳本。', { file: LEGACY_DB }),
    );
  }
  const db = open();
  const legacy = openLegacy();

  // The directory first: what follows is one transaction, which cannot wait for
  // the network.
  const listings = await refreshListings(db);
  for (const f of listings.failed) console.log(`  ! 台股名錄 ${f.board}：${f.error}`); // i18n-ignore: terminal output

  // All of it or none. A later step puts back what an earlier one resets (the
  // class of a security, the category of a payout), so an import that stops
  // half way, on a mistake in a seed file say, would leave wrong figures.
  const { investments, prices, ledger, loans, bonds, manual, props, policies, pension, structured, unders, cards, corrected } =
    db.transaction(() => rebuild(db, legacy)).immediate();

  const auto = db.prepare("SELECT COUNT(*) n FROM securities WHERE quote_source != 'manual'").get() as { n: number };
  const fixed = db
    .prepare("SELECT COUNT(*) n FROM securities WHERE legacy_symbol IS NULL AND quote_source != 'manual'")
    .get() as { n: number };

  // i18n-ignore-start: terminal output of the AceMoney import
  console.log(`信用卡          ${cards} 張推出繳款日`);
  console.log(`台股名錄        ${listings.count} 檔`);
  console.log(`幣別            ${(db.prepare('SELECT COUNT(*) n FROM currencies').get() as { n: number }).n}`);
  console.log(`標的            ${investments}（可自動報價 ${auto.n}，其中 ${fixed.n} 檔是靠中文名補回代號）`);
  console.log(`歷史報價        ${prices}`);
  console.log(`貸款            ${loans} 筆`);
  console.log(`債券條件        ${bonds} 檔`);
  console.log(
    corrected.unmapped
      ? `分類修正        略過（${corrected.unmapped}）`
      : `分類修正        ${corrected.categorised} 筆補上分類、${corrected.recategorised} 筆改正` +
          `（${corrected.unchanged} 筆本來就對）`,
  );
  console.log(
    `人工估值        ${manual.inserted} 筆（${manual.securities} 檔未上市標的）` +
      (manual.removed ? ` · 清掉 ${manual.removed} 筆已被取代的舊報價` : ''),
  );
  console.log(`不動產          ${props} 筆`);
  console.log(`保單估值        ${policies} 筆`);
  console.log(`勞退對帳單      ${pension} 份`);
  console.log(`結構型商品      ${structured} 檔（連結標的 ${unders} 檔）`);
  console.log(
    `帳本            帳戶 ${ledger.accounts} · 分類 ${ledger.categories}${ledger.categoriesMerged ? `（另 ${ledger.categoriesMerged} 個併入既有分類）` : ''} · 交易 ${ledger.transactions} ` +
      `· 分類明細 ${ledger.splits} · 投資交易 ${ledger.trades} · 週期帳單 ${ledger.bills}`,
  );

  // Seeding alone leaves fx_rates empty, and an empty fx_rates values every
  // foreign holding at zero without erroring. Say so rather than let the next
  // page load quietly report a net worth tens of millions too low.
  const fx = db.prepare('SELECT COUNT(*) AS n FROM fx_rates').get() as { n: number };
  if (fx.n === 0) {
    console.log('\n⚠  匯率表是空的 — 非台幣資產目前會被算成 0。');
    console.log('   請接著執行：npm run backfill && npm run refresh（或直接 npm run setup）');
    if (!sourceEnabled('yahoo'))
      console.log('   匯率來自 Yahoo Finance（非官方來源，預設關閉）：先設定 FENHAO_UNOFFICIAL_QUOTES=yahoo');
  }
  // i18n-ignore-end

  db.close();
  legacy.close();
}

/** Everything the AceMoney file and the seed files say. */
function rebuild(db: DB, legacy: DB) {
  // Nothing is rebuilt wholesale. Everything here is upserted on its legacy id
  // so that re-importing from AceMoney keeps the quotes and FX rates already
  // fetched -- a destructive re-seed would silently roll prices back to the
  // stale values AceMoney last wrote.

  upsertAssetClasses(db);
  db.transaction(() => {
    const cur = db.prepare(
      `INSERT INTO currencies (code, name, minor_units, legacy_id) VALUES (?, ?, 2, ?)
       ON CONFLICT(code) DO UPDATE SET name = excluded.name, legacy_id = excluded.legacy_id`,
    );
    for (const c of legacy.prepare('SELECT id, code, name FROM currencies').all() as Array<{
      id: number;
      code: string;
      name: string;
    }>) {
      cur.run(c.code, c.name, c.id);
    }
  })();

  const byName = new Map<string, { code: string; board: Board }>();
  const boardByCode = new Map<string, Board>();
  for (const r of db.prepare('SELECT code, board, name FROM tw_listings').all() as Array<{
    code: string;
    board: Board;
    name: string;
  }>) {
    if (!byName.has(r.name)) byName.set(r.name, { code: r.code, board: r.board });
    // TWSE wins ties: the TPEx feed also carries warrants sharing numeric codes.
    if (!boardByCode.has(r.code) || r.board === 'TWSE') boardByCode.set(r.code, r.board);
  }
  const lk: Lookups = {
    byCode: (code) => boardByCode.get(code),
    byName: (n) => {
      if (!n) return undefined;
      const exact = byName.get(n);
      if (exact) return exact;
      // Foreign-registered listings carry a suffix (`<name>-KY`) that a ledger name usually omits.
      for (const [listed, v] of byName) if (listed.startsWith(n) && listed.length <= n.length + 4) return v;
      return undefined;
    },
  };

  // The account holding a security names its asset class more reliably than the
  // security itself: `股票_範例` the account vs `範例` the investment.
  const holders = new Map<number, string>();
  for (const r of legacy
    .prepare(
      `SELECT it.investment_id AS iid, a.name AS account, COUNT(*) AS n
         FROM investment_transactions it
         JOIN transactions t ON t.id = it.transaction_id
         JOIN accounts a ON a.id = t.account_id
        GROUP BY 1, 2 ORDER BY n DESC`,
    )
    .all() as Array<{ iid: number; account: string }>) {
    if (!holders.has(r.iid)) holders.set(r.iid, r.account);
  }

  const investments = legacy
    .prepare(
      `SELECT i.id, i.name, i.symbol, i.auto_download, c.code AS currency
         FROM investments i JOIN currencies c ON c.id = i.currency_id ORDER BY i.id`,
    )
    .all() as Array<{ id: number; name: string; symbol: string | null; auto_download: number; currency: string }>;

  const insSec = db.prepare(
    `INSERT INTO securities
       (name, asset_class, currency, quote_symbol, quote_source, auto_quote, isin, legacy_id, legacy_symbol, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(legacy_id) WHERE legacy_id IS NOT NULL DO UPDATE SET
       name = excluded.name, asset_class = excluded.asset_class, currency = excluded.currency,
       quote_symbol = excluded.quote_symbol, quote_source = excluded.quote_source,
       auto_quote = excluded.auto_quote, isin = excluded.isin,
       legacy_symbol = excluded.legacy_symbol, note = excluded.note`,
  );
  db.transaction(() => {
    for (const inv of investments) {
      const r = resolveSymbol(inv.symbol, inv.name, inv.currency, lk);
      insSec.run(
        inv.name,
        classify(holders.get(inv.id), inv.name),
        inv.currency,
        r.symbol,
        r.source,
        r.source === 'manual' ? 0 : 1,
        r.isin,
        inv.id,
        inv.symbol,
        r.note,
      );
    }
  })();

  // Carry the historical quotes over -- they are the only long price
  // history that exists, and the net-worth curve needs them.
  const secByLegacy = new Map<number, number>();
  for (const s of db.prepare('SELECT id, legacy_id FROM securities WHERE legacy_id IS NOT NULL').all() as Array<{
    id: number;
    legacy_id: number;
  }>) {
    secByLegacy.set(s.legacy_id, s.id);
  }
  const insPrice = db.prepare(
    'INSERT OR IGNORE INTO security_prices (security_id, date, price, source) VALUES (?, ?, ?, ?)',
  );
  let prices = 0;
  const legacyPrices = legacy
    .prepare('SELECT investment_id, date, price FROM investment_prices WHERE CAST(price AS REAL) > 0')
    .all() as Array<{ investment_id: number; date: string; price: string }>;

  // AceMoney writes a placeholder when its quote lookup fails rather than
  // reporting the failure -- a stock can sit at exactly 1 for weeks
  // while it trades in the hundreds, or read a hundredth of its price on a few
  // days, which put a dent in the net-worth curve on each of them.
  //
  // Those rows are worse than missing data: `INSERT OR IGNORE` plus the same
  // conflict clause in `backfillPrices` means a junk price permanently blocks
  // the real one from Yahoo. So compare each price against the median of that
  // security's own AceMoney series and drop the ones that are nowhere near it.
  //
  // The factor has to clear stock splits, which are a real 10x or 20x cliff in
  // an unadjusted series -- a post-split 24 against a pre-split median of
  // 625 is a true price, and a 20x rule throws it away. 50x sits above any
  // plausible split and far below a placeholder (one seen in practice was ~500x off).
  // Dropping a good price by mistake costs little: backfillPrices fills that
  // date from Yahoo, which is split-adjusted anyway.
  const OUTLIER_FACTOR = 50;
  const seen = new Map<number, number[]>();
  for (const p of legacyPrices) {
    const vs = seen.get(p.investment_id);
    if (vs) vs.push(Number(p.price));
    else seen.set(p.investment_id, [Number(p.price)]);
  }
  const median = new Map<number, number>();
  for (const [inv, vs] of seen) {
    vs.sort((a, b) => a - b);
    median.set(inv, vs[Math.floor(vs.length / 2)] ?? 0);
  }
  const dropped: Array<{ investment_id: number; date: string; price: string }> = [];

  db.transaction(() => {
    for (const p of legacyPrices) {
      const sid = secByLegacy.get(p.investment_id);
      if (!sid) continue;
      const m = median.get(p.investment_id) ?? 0;
      if (m > 0 && Number(p.price) * OUTLIER_FACTOR < m) {
        dropped.push(p);
        continue;
      }
      insPrice.run(sid, p.date, p.price, 'acemoney');
      prices++;
    }
  })();

  // Never silently. A count that quietly changes is how the empty FX table went
  // unnoticed; see rule 4 in CLAUDE.md.
  if (dropped.length) {
    const names = new Map(
      (db.prepare('SELECT legacy_id, name FROM securities WHERE legacy_id IS NOT NULL').all() as Array<{
        legacy_id: number;
        name: string;
      }>).map((r) => [r.legacy_id, r.name]),
    );
    const byInv = new Map<number, number>();
    for (const d of dropped) byInv.set(d.investment_id, (byInv.get(d.investment_id) ?? 0) + 1);
    // i18n-ignore-start: terminal output
    console.log(`  ⚠ 跳過 ${dropped.length} 筆不像價格的 AceMoney 報價（抓不到報價時寫的佔位值）：`);
    for (const [inv, n] of byInv) {
      console.log(`      ${(names.get(inv) ?? '#' + inv).slice(0, 34).padEnd(36)} ${n} 筆，中位數 ${median.get(inv)}`);
    }
    // i18n-ignore-end
  }

  const ledger = importLedger(db);
  const loans = seedLoans(db);
  const bonds = seedBondTerms(db);
  const manual = seedManualPrices(db);
  const props = seedProperties(db);
  const policies = seedInsuranceValuations(db);
  const pension = seedPension(db);
  const structured = seedStructured(db);
  const unders = seedUnderlyings(db);
  // Must run after the ledger import: it reads payment history.
  const cards = seedCardTerms(db);

  return { investments: investments.length, prices, ledger, loans, bonds, manual, props, policies, pension, structured, unders, cards, corrected: applyCorrections(db) };
}
