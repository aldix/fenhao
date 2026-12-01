/**
 * First run on an empty database: the reference data every page and form
 * assumes, with no AceMoney import involved.
 *
 *   - asset classes (the fixed list the engine classifies by)
 *   - currencies (a common set; more can be added later)
 *   - a minimal category tree, only when there are no categories at all
 *   - whatever `$LEDGER_HOME/seed/*.json` declares (nothing, if there are none)
 *
 * Idempotent: running it again changes nothing that already exists, except the
 * seed files, which are re-applied exactly as `npm run seed` applies them.
 */
import type { DB } from './db.js';
import { APP_DB, open, setMeta } from './db.js';
import { seedBondTerms } from './bonds.js';
import { APP_CATEGORY_BASE } from './entry.js';
import { seedInsuranceValuations } from './insurance.js';
import { seedLoans } from './loans.js';
import { seedManualPrices } from './manual-prices.js';
import { seedProperties } from './property.js';
import { seedPension } from './pension.js';
import { ledgerHome } from './seedfile.js';
import { seedStructured, seedUnderlyings } from './structured.js';
import { applyStarterRoles } from './roles.js';
import { baseCurrency, setBaseCurrency } from './base-currency.js';
import { LOCALE_KEY, ledgerLocale } from './locale.js';
import { N_, isLocale, t, withLocale, type Locale } from './i18n/index.js';

export const ASSET_CLASSES: Array<[string, string, 'asset' | 'liability', number]> = [
  ['cash', N_('現金'), 'asset', 10],
  ['equity', N_('股票'), 'asset', 20],
  ['fund', N_('基金'), 'asset', 30],
  ['bond', N_('債券'), 'asset', 40],
  ['structured', N_('結構型商品'), 'asset', 50],
  ['insurance', N_('保險'), 'asset', 60],
  ['pension', N_('退休金'), 'asset', 70],
  ['rosca', N_('互助會'), 'asset', 80],
  ['real_estate', N_('不動產'), 'asset', 90],
  ['other', N_('其他'), 'asset', 100],
  ['credit', N_('信用卡'), 'liability', 200],
  ['loan', N_('貸款'), 'liability', 210],
];

/**
 * Asset class and currency names are stored in the ledger's UI language: the
 * Chinese above is the key, translated through the catalogue (i18n/en/init.json)
 * when the ledger is in another locale. Changing the locale renames the asset
 * classes (`setLedgerLocale`); currencies keep the name they were added with.
 */

/**
 * ISO 4217 codes offered on a fresh ledger. Amounts are stored in hundredths
 * for every currency (see decimal.ts), so `minor_units` is 2 throughout, as the
 * AceMoney import writes it. A base currency (`base-currency.ts`) must be one of these.
 */
export const CURRENCIES: Array<[code: string, name: string]> = [
  ['TWD', N_('新台幣')],
  ['USD', N_('美元')],
  ['EUR', N_('歐元')],
  ['JPY', N_('日圓')],
  ['CNY', N_('人民幣')],
  ['HKD', N_('港幣')],
  ['GBP', N_('英鎊')],
  ['AUD', N_('澳幣')],
  ['CAD', N_('加幣')],
  ['SGD', N_('新加坡幣')],
  ['CHF', N_('瑞士法郎')],
  ['KRW', N_('韓圓')],
];

/**
 * A small two-level tree for a ledger that starts from nothing.
 *
 * The engine does not read these names: it reads category roles
 * (`roles.ts`), and `STARTER_ROLES` there assigns them to this tree. Renaming
 * a category here means updating `STARTER_ROLES` too (`npm test` checks it).
 * Ledgers imported from AceMoney keep their own spellings (債卷, 證卷); the
 * import gives their categories the same roles by name.
 */
// i18n-ignore-start: data, not UI text
export const CATEGORY_TREE: Array<[parent: string, children: string[]]> = [
  ['工資與薪水', ['薪資', '獎金', '出差']],
  ['投資收入', ['紅利,股息', '利息', '債券', '結構型商品', '保險', '股票']],
  ['其他收入', ['禮金', '退款']],
  ['飲食', ['餐廳', '食材', '飲料']],
  ['居家', ['房租', '水電瓦斯', '網路電話', '日用品']],
  ['房子', ['貸款利息', '貸款本金', '增貸', '修繕']],
  ['交通', ['大眾運輸', '油資', '停車']],
  ['購物', ['服飾', '3C']],
  ['醫療', ['門診', '藥品']],
  ['休閒', ['旅遊', '娛樂']],
  ['教育', ['學費', '書籍']],
  ['保險', ['保費']],
  ['稅', ['所得稅', '房屋稅']],
  ['出差', ['機票', 'Hotel']],
  ['銀行手續費', ['手續費', '證券交易手續費']],
];
// i18n-ignore-end

/**
 * The starter tree in English, by Chinese full name: each value is that node's
 * own English name (a child's full name is its parent's English name, a colon
 * and its own). `npm test` checks that every node of CATEGORY_TREE has one.
 * The last two are not in the tree: the demo creates them.
 */
// i18n-ignore-start: data, not UI text
export const CATEGORY_EN: Record<string, string> = {
  '工資與薪水': 'Salary & Wages',
  '工資與薪水:薪資': 'Salary',
  '工資與薪水:獎金': 'Bonus',
  '工資與薪水:出差': 'Reimbursements',
  '投資收入': 'Investment Income',
  '投資收入:紅利,股息': 'Dividends',
  '投資收入:利息': 'Interest',
  '投資收入:債券': 'Bond Coupons',
  '投資收入:結構型商品': 'Structured Notes',
  '投資收入:保險': 'Insurance',
  '投資收入:股票': 'Trading Gains',
  '其他收入': 'Other Income',
  '其他收入:禮金': 'Gifts',
  '其他收入:退款': 'Refunds',
  '飲食': 'Food',
  '飲食:餐廳': 'Restaurants',
  '飲食:食材': 'Groceries',
  '飲食:飲料': 'Drinks',
  '居家': 'Home',
  '居家:房租': 'Rent',
  '居家:水電瓦斯': 'Utilities',
  '居家:網路電話': 'Phone & Internet',
  '居家:日用品': 'Household Supplies',
  '房子': 'House',
  '房子:貸款利息': 'Mortgage Interest',
  '房子:貸款本金': 'Mortgage Principal',
  '房子:增貸': 'Loan Drawdown',
  '房子:修繕': 'Repairs',
  '交通': 'Transport',
  '交通:大眾運輸': 'Public Transit',
  '交通:油資': 'Fuel',
  '交通:停車': 'Parking',
  '購物': 'Shopping',
  '購物:服飾': 'Clothing',
  '購物:3C': 'Electronics',
  '醫療': 'Medical',
  '醫療:門診': 'Doctor Visits',
  '醫療:藥品': 'Pharmacy',
  '休閒': 'Leisure',
  '休閒:旅遊': 'Travel',
  '休閒:娛樂': 'Entertainment',
  '教育': 'Education',
  '教育:學費': 'Tuition',
  '教育:書籍': 'Books',
  '保險': 'Insurance',
  '保險:保費': 'Premiums',
  '稅': 'Taxes',
  '稅:所得稅': 'Income Tax',
  '稅:房屋稅': 'Property Tax',
  '出差': 'Business Travel',
  '出差:機票': 'Airfare',
  '出差:Hotel': 'Hotel',
  '銀行手續費': 'Bank Fees',
  '銀行手續費:手續費': 'Fees',
  '銀行手續費:證券交易手續費': 'Brokerage Fees',
  '房子:頭期款': 'Down Payment',
  '房子:購屋雜費': 'Closing Costs',
};
// i18n-ignore-end

/**
 * A starter-tree full name in a locale: unchanged in zh-TW; in English each
 * level is looked up in CATEGORY_EN (a level it lacks keeps its Chinese name).
 */
export function starterName(zhFull: string, l: Locale): string {
  if (l === 'zh-TW') return zhFull;
  const parts = zhFull.split(':');
  return parts.map((p, i) => CATEGORY_EN[parts.slice(0, i + 1).join(':')] ?? p).join(':');
}

/** Names in the ledger's locale (the class list is fixed; its names follow the UI language). */
export function upsertAssetClasses(db: DB): number {
  const ac = db.prepare(
    `INSERT INTO asset_classes (code, name, kind, sort) VALUES (?, ?, ?, ?)
     ON CONFLICT(code) DO UPDATE SET name = excluded.name, kind = excluded.kind, sort = excluded.sort`,
  );
  withLocale(ledgerLocale(db), () =>
    db.transaction(() => {
      for (const [code, name, kind, sort] of ASSET_CLASSES) ac.run(code, t(name), kind, sort);
    })(),
  );
  return ASSET_CLASSES.length;
}

/** Adds the missing ones only: an imported currency keeps its name and legacy id. */
export function ensureCurrencies(db: DB): number {
  const ins = db.prepare('INSERT INTO currencies (code, name, minor_units) VALUES (?, ?, 2) ON CONFLICT(code) DO NOTHING');
  let added = 0;
  withLocale(ledgerLocale(db), () =>
    db.transaction(() => {
      for (const [code, name] of CURRENCIES) added += ins.run(code, t(name)).changes;
    })(),
  );
  return added;
}

/**
 * Set the ledger's UI language (/settings, `init --locale`). The fixed asset
 * classes are renamed to match; categories, accounts and everything else the
 * user named stay as they are.
 */
export function setLedgerLocale(db: DB, l: string): Locale {
  if (!isLocale(l)) throw new Error(`unknown locale ${l}: use zh-TW or en`);
  db.transaction(() => {
    setMeta(db, LOCALE_KEY, l);
    upsertAssetClasses(db);
  })();
  return l;
}

/**
 * Writes the starter tree, in the app's id range, only into an empty table --
 * never next to a tree that already exists, imported or hand-made -- and gives
 * it its category roles.
 */
export function ensureCategories(db: DB): number {
  const n = (db.prepare('SELECT COUNT(*) AS n FROM categories').get() as { n: number }).n;
  if (n > 0) return 0;
  const ins = db.prepare(
    'INSERT INTO categories (id, uid, name, full_name, parent_id, budget_period) VALUES (?, NULL, ?, ?, ?, NULL)',
  );
  let id = APP_CATEGORY_BASE;
  let added = 0;
  const l = ledgerLocale(db);
  const name = (zhFull: string) => starterName(zhFull, l);
  db.transaction(() => {
    for (const [parent, children] of CATEGORY_TREE) {
      const pid = id++;
      const p = name(parent);
      ins.run(pid, p, p, null);
      added++;
      for (const c of children) {
        const full = name(`${parent}:${c}`);
        ins.run(id++, full.slice(full.lastIndexOf(':') + 1), full, pid);
        added++;
      }
    }
    applyStarterRoles(db, name);
  })();
  return added;
}

export interface InitResult {
  path: string;
  home: string;
  /** The ledger's base currency after init. */
  base: string;
  locale: Locale;
  assetClasses: number;
  currenciesAdded: number;
  categoriesAdded: number;
  seeded: { loans: number; bonds: number; properties: number; policies: number; pension: number; structured: number; underlyings: number; manualPrices: number };
}

export interface InitOptions {
  /**
   * Base (reporting) currency, ISO 4217. Set on a new ledger; on one that
   * already has accounts or transactions a different base is refused here
   * (changing it is `npm run base -- <code> --confirm`, base-currency.ts).
   * Omitted: left as it is (TWD on a new ledger).
   */
  base?: string;
  /**
   * UI language of a new ledger ('zh-TW' or 'en'): the starter category tree
   * and the asset class names are written in it. Omitted: left as it is.
   */
  locale?: string;
}

export function initDatabase(db: DB, opts: InitOptions = {}): Omit<InitResult, 'path' | 'home' | 'base' | 'locale'> {
  if (opts.locale) {
    if (!isLocale(opts.locale)) throw new Error(`unknown locale ${opts.locale}: use zh-TW or en`);
    setMeta(db, LOCALE_KEY, opts.locale);
  }
  const assetClasses = upsertAssetClasses(db);
  const currenciesAdded = ensureCurrencies(db);
  if (opts.base) setBaseCurrency(db, opts.base);
  const categoriesAdded = ensureCategories(db);
  const seeded = {
    loans: seedLoans(db),
    bonds: seedBondTerms(db),
    properties: seedProperties(db),
    policies: seedInsuranceValuations(db),
    pension: seedPension(db),
    structured: seedStructured(db),
    underlyings: seedUnderlyings(db),
    manualPrices: seedManualPrices(db).inserted,
  };
  setMeta(db, 'initialised_at', new Date().toISOString());
  return { assetClasses, currenciesAdded, categoriesAdded, seeded };
}

export function init(path: string = APP_DB, opts: InitOptions = {}): InitResult {
  const db = open(path);
  try {
    return { path, home: ledgerHome(), ...initDatabase(db, opts), base: baseCurrency(db), locale: ledgerLocale(db) };
  } finally {
    db.close();
  }
}
