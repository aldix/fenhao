/**
 * Adding a new thing to invest in.
 *
 * Two rows are needed, not one, and that is the whole reason this module
 * exists. A holding is an **account** (the container the cash sits in and the
 * shares are counted against) plus a **security** (the instrument, which is
 * what carries the quote symbol). `saveAccount` only ever wrote the first, so
 * creating a new 股票_ account left the 標的 dropdown on the entry form with nothing to
 * pick -- the buy could not be recorded at all.
 *
 * Nearly every holding is one account to one security; the usual exception is
 * one stock carried twice under two symbols (say, two exchange listings). So the form
 * writes the pair together and keeps the two names in step by default.
 *
 * Securities created here get no `legacy_id`: the AceMoney import matches on
 * that column, so a NULL means re-importing can never collide with or clobber
 * one of these.
 */
import type { DB } from './db.js';
import { saveAccount, type AccountResult } from './accounts.js';
import { t } from './i18n/index.js';

/**
 * Where the daily refresh will look for a price.
 *
 * These are the exact strings `refresh.ts` branches on -- adding a value here
 * without teaching the refresh about it produces a security that silently never
 * gets a quote, which is rule 4 all over again.
 */
export const QUOTE_SOURCES: Array<{ code: string; label: string; hint: string }> = [
  // Getters, so the text follows the locale of the request that reads it.
  { code: 'twse', get label() { return t('上市（證交所）'); }, get hint() { return t('四位數字代號，例如 2330'); } },
  { code: 'tpex', get label() { return t('上櫃（櫃買中心）'); }, get hint() { return t('四位數字代號，例如 6274'); } },
  { code: 'yahoo', label: 'Yahoo Finance', get hint() { return t('美股直接寫代號 AAPL；港股寫 0700.HK'); } },
  { code: 'ft', get label() { return t('FT（基金）'); }, get hint() { return t('基金用 ISIN，例如 LU0079474960:USD'); } },
  { code: 'manual', get label() { return t('手動輸入報價'); }, get hint() { return t('沒有公開報價的標的，價格在「人工報價」頁（/prices）維護'); } },
];

/** Only these make sense as something you buy and sell shares of. */
export const SECURITY_CLASSES = ['equity', 'fund', 'bond'];

export interface SecurityInput {
  name: string;
  assetClass: string;
  currency: string;
  quoteSource: string;
  quoteSymbol?: string | null;
  note?: string | null;
  /** Create the matching holding account in the same submission. */
  createAccount?: boolean;
  accountName?: string | null;
}

export interface SecurityResult {
  ok: boolean;
  id?: number;
  accountId?: number;
  error?: string;
}

/**
 * Account-name prefixes by class. Names are only labels -- the engine reads
 * `asset_class` -- but a ledger keeps one spelling: one whose bond accounts are
 * already called 債卷_… (the AceMoney-era spelling) keeps getting that.
 */
export function accountPrefixes(db: DB): Record<'equity' | 'fund' | 'bond', string> {
  // A name written in the ledger's language (Stock_ in English); the AceMoney-era 債卷_ is the ledger's own.
  const legacyBond = !!db.prepare("SELECT 1 FROM accounts WHERE substr(name, 1, 3) = '債卷_' LIMIT 1").get(); // i18n-ignore
  return { equity: t('股票_'), fund: t('基金_'), bond: legacyBond ? '債卷_' /* i18n-ignore */ : t('債券_') };
}

/** The account name this app would pick for a holding, by class. */
export function suggestedAccountName(db: DB, name: string, assetClass: string): string {
  const p = accountPrefixes(db);
  const prefix = assetClass === 'fund' ? p.fund : assetClass === 'bond' ? p.bond : p.equity;
  return prefix + name.trim();
}

export function validateSecurity(db: DB, input: SecurityInput): string | null {
  const name = input.name.trim();
  if (!name) return t('請輸入標的名稱');
  if (name.length > 60) return t('名稱太長');
  if (db.prepare('SELECT 1 FROM securities WHERE name = ?').get(name)) return t('已經有一個叫「{name}」的標的', { name });
  if (!SECURITY_CLASSES.includes(input.assetClass)) return t('資產類別必須是股票、基金或債券');
  if (!db.prepare('SELECT 1 FROM currencies WHERE code = ?').get(input.currency)) return t('幣別不正確');
  if (!QUOTE_SOURCES.some((s) => s.code === input.quoteSource)) return t('報價來源不正確');

  const symbol = input.quoteSymbol?.trim() ?? '';
  // Manual is the only source that works without one; for the rest an empty
  // symbol produces a holding that quietly never gets priced.
  if (input.quoteSource !== 'manual' && !symbol) return t('這個報價來源需要填報價代號（選「手動輸入報價」才可以留空）');
  if (symbol && (input.quoteSource === 'twse' || input.quoteSource === 'tpex') && !/^\d{4,6}$/.test(symbol)) {
    return t('上市／上櫃的報價代號是 4 到 6 位數字，例如 2330');
  }
  if (symbol) {
    const clash = db.prepare('SELECT name FROM securities WHERE quote_symbol = ? AND quote_source = ?').get(
      symbol,
      input.quoteSource,
    ) as { name: string } | undefined;
    if (clash) return t('代號 {symbol} 已經被「{name}」用了', { symbol, name: clash.name });
  }
  return null;
}

export function saveSecurity(db: DB, input: SecurityInput): SecurityResult {
  const err = validateSecurity(db, input);
  if (err) return { ok: false, error: err };

  const name = input.name.trim();
  const symbol = input.quoteSymbol?.trim() || null;
  const manual = input.quoteSource === 'manual';

  try {
    let securityId = 0;
    let accountId: number | undefined;

    db.transaction(() => {
      const r = db
        .prepare(
          `INSERT INTO securities (name, asset_class, currency, quote_symbol, quote_source, auto_quote, legacy_id, note)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(name, input.assetClass, input.currency, symbol, input.quoteSource, manual ? 0 : 1, input.note?.trim() || null);
      securityId = Number(r.lastInsertRowid);

      if (input.createAccount) {
        const accName = input.accountName?.trim() || suggestedAccountName(db, name, input.assetClass);
        const a: AccountResult = saveAccount(db, {
          name: accName,
          currency: input.currency,
          assetClass: input.assetClass,
        });
        // Roll the security back too rather than leave a half-made pair: a
        // security with no account is exactly the state this module exists to
        // prevent, just from the other side.
        if (!a.ok) throw new Error(a.error ?? t('帳戶建立失敗'));
        accountId = a.id;
      }
    })();

    return { ok: true, id: securityId, accountId };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: msg };
  }
}
