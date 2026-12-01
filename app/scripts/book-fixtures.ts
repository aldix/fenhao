/**
 * Synthetic QIF and GnuCash books for the importer tests (check.ts).
 *
 *   npx tsx scripts/book-fixtures.ts     rewrites scripts/fixtures/household.{qif,gnucash}
 *
 * An invented household (Example Employer, Corner Grocer, Example Tech Co...)
 * covering what the importers must get right: opening balances, a paycheck
 * split across categories and a transfer, a multi-category card purchase,
 * transfers between imported accounts (in both registers, for QIF), a USD ->
 * EUR transfer and a EUR expense (GnuCash), and an investment account with
 * buys, sells, dividends, a reinvestment, share movements and a stock split.
 * A few records are deliberately unsupported, so the skipped list is tested.
 *
 * The GnuCash book is one data model written two ways: the XML file GnuCash
 * saves (gzip) and the SQLite backend (made at test time by `writeGnucashSqlite`;
 * check.ts compares the two imports). `npm test` also fails if the files here
 * drift from what this script writes.
 */
import { gzipSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

// ---------------------------------------------------------------------------
// QIF

type QRec = Array<[string, string]>;
const qd = (m: number, d: number) => `${m}/${d}'26`;

/** Amounts are written with thousands separators, as Quicken does. */
const qa = (cents: number) => {
  const neg = cents < 0;
  const s = (Math.abs(cents) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (neg ? '-' : '') + s;
};

export function qifFixture(): string {
  const checking: QRec[] = [
    [['D', qd(1, 1)], ['T', qa(500000)], ['P', 'Opening Balance'], ['L', '[Checking]']],
    [['D', qd(1, 5)], ['T', qa(-8240)], ['P', 'Corner Grocer'], ['L', 'Food:Groceries'], ['C', '*']],
    [
      ['D', qd(1, 15)], ['T', qa(320000)], ['P', 'Example Employer'], ['L', '--Split--'],
      ['S', 'Salary'], ['$', qa(400000)],
      ['S', 'Taxes:Income'], ['E', 'Withholding'], ['$', qa(-60000)],
      ['S', '[Savings]'], ['E', 'To savings'], ['$', qa(-20000)],
    ],
    [['D', qd(1, 20)], ['T', qa(-50000)], ['P', 'Transfer'], ['L', '[Savings]']],
    [['D', qd(1, 25)], ['T', qa(-30000)], ['P', 'Card payment'], ['L', '[Visa Card]']],
    [['D', qd(2, 2)], ['T', qa(-101000)], ['P', 'Fund purchase'], ['L', '[Brokerage]']],
    [['D', qd(2, 3)], ['T', qa(-200000)], ['P', 'To brokerage'], ['L', '[Brokerage]']],
    [['D', qd(2, 20)], ['T', qa(27500)], ['P', 'Sale proceeds'], ['L', '[Brokerage]']],
    [['D', qd(2, 25)], ['T', qa(10000)], ['P', 'From brokerage'], ['L', '[Brokerage]']],
    [['D', qd(2, 26)], ['T', qa(-1999)], ['P', 'Café Example'], ['L', 'Food:Dining/Business'], ['M', 'class and accent']],
  ];
  const savings: QRec[] = [
    [['D', qd(1, 1)], ['T', qa(100000)], ['P', 'Opening Balance'], ['L', '[Savings]']],
    [['D', qd(1, 15)], ['T', qa(20000)], ['P', 'Example Employer'], ['L', '[Checking]']],
    [['D', qd(1, 20)], ['T', qa(50000)], ['P', 'Transfer'], ['L', '[Checking]']],
    [['D', qd(1, 31)], ['T', qa(120)], ['P', 'Interest'], ['L', 'Interest Income']],
    [['D', qd(2, 18)], ['T', qa(800)], ['P', 'Dividend'], ['L', '[Brokerage]']],
  ];
  const visa: QRec[] = [
    [['D', qd(1, 10)], ['T', qa(-14510)], ['P', 'Example Diner & Fuel'], ['L', '--Split--'], ['S', 'Food:Dining'], ['$', qa(-4510)], ['S', 'Auto:Fuel:Premium'], ['$', qa(-10000)]],
    [['D', qd(1, 25)], ['T', qa(30000)], ['P', 'Payment'], ['L', '[Checking]']],
  ];
  const sec = (name: string) => ['Y', name] as [string, string];
  const brokerage: QRec[] = [
    [['D', qd(2, 2)], ['N', 'BuyX'], sec('Example Index Fund'), ['I', '100'], ['Q', '10'], ['O', '10.00'], ['T', qa(101000)], ['L', '[Checking]'], ['$', qa(101000)]],
    [['D', qd(2, 3)], ['N', 'XIn'], ['T', qa(200000)], ['L', '[Checking]']],
    [['D', qd(2, 4)], ['N', 'Buy'], sec('Example Tech Co'), ['I', '50'], ['Q', '20'], ['O', '5.00'], ['T', qa(100500)]],
    [['D', qd(2, 10)], ['N', 'Div'], sec('Example Tech Co'), ['T', qa(1250)]],
    [['D', qd(2, 12)], ['N', 'ReinvDiv'], sec('Example Index Fund'), ['I', '101'], ['Q', '0.25'], ['T', qa(2525)]],
    [['D', qd(2, 14)], ['N', 'Sell'], sec('Example Tech Co'), ['I', '55'], ['Q', '5'], ['O', '5.00'], ['T', qa(27000)]],
    [['D', qd(2, 18)], ['N', 'DivX'], sec('Example Index Fund'), ['T', qa(800)], ['L', '[Savings]'], ['$', qa(800)]],
    [['D', qd(2, 19)], ['N', 'IntInc'], ['T', qa(120)]],
    [['D', qd(2, 20)], ['N', 'SellX'], sec('Example Tech Co'), ['I', '56'], ['Q', '5'], ['O', '5.00'], ['T', qa(27500)], ['L', '[Checking]'], ['$', qa(27500)]],
    [['D', qd(2, 21)], ['N', 'MiscExp'], ['T', qa(1500)], ['L', 'Fees:Account'], ['M', 'Annual fee']],
    [['D', qd(2, 22)], ['N', 'ShrsIn'], sec('Example Gift Co'), ['I', '20'], ['Q', '3'], ['T', qa(6000)]],
    [['D', qd(2, 23)], ['N', 'ShrsOut'], sec('Example Gift Co'), ['Q', '1']],
    [['D', qd(2, 25)], ['N', 'XOut'], ['T', qa(10000)], ['L', '[Checking]']],
    [['D', qd(2, 27)], ['N', 'StkSplit'], sec('Example Tech Co'), ['Q', '20']],
  ];
  const sum = (rs: QRec[]) => rs.reduce((t, r) => t + Math.round(Number(r.find(([k]) => k === 'T')![1].replace(/,/g, '')) * 100), 0);
  const out: string[] = ['!Option:AutoSwitch', '!Account'];
  const list: Array<[string, string, QRec[] | null]> = [
    ['Checking', 'Bank', checking],
    ['Savings', 'Bank', savings],
    ['Visa Card', 'CCard', visa],
    ['Brokerage', 'Invst', null],
  ];
  for (const [n, t, rs] of list) out.push(`N${n}`, `T${t}`, ...(rs ? [`B${qa(sum(rs))}`] : []), '^');
  out.push('!Clear:AutoSwitch');
  out.push('!Type:Cat', 'NSalary', 'DWages', 'I', '^', 'NFood:Groceries', 'E', '^', 'NFood:Dining', 'E', '^', 'NAuto:Fuel:Premium', 'E', '^');
  out.push('!Type:Security', 'NExample Tech Co', 'SEXTC', 'TStock', '^', 'NExample Index Fund', 'SEXIF', 'TMutual Fund', '^', 'NExample Gift Co', 'SEXGC', 'TStock', '^');
  const reg = (name: string, type: string, rs: QRec[]) => {
    out.push('!Account', `N${name}`, `T${type}`, '^', `!Type:${type}`);
    for (const r of rs) out.push(...r.map(([k, v]) => k + v), '^');
  };
  reg('Checking', 'Bank', checking);
  reg('Savings', 'Bank', savings);
  reg('Visa Card', 'CCard', visa);
  reg('Brokerage', 'Invst', brokerage);
  out.push('!Type:Memorized', 'KE', 'T-50.00', 'PMonthly gym', '^');
  out.push('!Type:Prices', `"EXTC",57.25," 2/27'26"`, '^', `"EXIF",101 1/2," 2/27'26"`, '^');
  return out.join('\r\n') + '\r\n';
}

// ---------------------------------------------------------------------------
// GnuCash: one model, two writers

interface GA {
  id: string;
  name: string;
  type: string;
  space: string;
  cmdty: string;
  parent: string | null;
}
interface GS {
  acct: string;
  value: [number, number];
  qty: [number, number];
  memo?: string;
}
interface GT {
  id: string;
  date: string;
  currency: string;
  desc: string;
  splits: GS[];
}

const guid = (n: number) => n.toString(16).padStart(32, '0');
const usd = (cents: number): [number, number] => [cents, 100];
const sh = (n: number): [number, number] => [Math.round(n * 10000), 10000];

export function gnucashModel(): { accounts: GA[]; txns: GT[]; prices: Array<{ space: string; cmdty: string; currency: string; date: string; value: [number, number] }>; commodities: Array<{ space: string; id: string; name: string }> } {
  let n = 1;
  const A = (name: string, type: string, parent: string | null, cmdty = 'USD', space = 'CURRENCY'): GA => ({ id: guid(n++), name, type, space, cmdty, parent });
  const root = A('Root Account', 'ROOT', null);
  const assets = A('Assets', 'ASSET', root.id);
  const current = A('Current Assets', 'ASSET', assets.id);
  const checking = A('Checking Account', 'BANK', current.id);
  const savings = A('Savings Account', 'BANK', current.id);
  const euro = A('Euro Account', 'BANK', current.id, 'EUR');
  const inv = A('Investments', 'ASSET', assets.id);
  const extc = A('Example Tech Co', 'STOCK', inv.id, 'EXTC', 'NASDAQ');
  const exif = A('Example Index Fund', 'MUTUAL', inv.id, 'EXIF', 'FUND');
  const liab = A('Liabilities', 'LIABILITY', root.id);
  const card = A('Credit Card', 'CREDIT', liab.id);
  const income = A('Income', 'INCOME', root.id);
  const salary = A('Salary', 'INCOME', income.id);
  const divs = A('Dividends', 'INCOME', income.id);
  const interest = A('Interest', 'INCOME', income.id);
  const gains = A('Capital Gains', 'INCOME', income.id);
  const expenses = A('Expenses', 'EXPENSE', root.id);
  const groceries = A('Groceries', 'EXPENSE', expenses.id);
  const dining = A('Dining', 'EXPENSE', expenses.id);
  const taxes = A('Taxes', 'EXPENSE', expenses.id);
  const federal = A('Federal', 'EXPENSE', taxes.id);
  const auto = A('Auto', 'EXPENSE', expenses.id);
  const fuel = A('Fuel', 'EXPENSE', auto.id);
  const premium = A('Premium', 'EXPENSE', fuel.id);
  const commissions = A('Commissions', 'EXPENSE', expenses.id);
  const travel = A('Travel', 'EXPENSE', expenses.id);
  const equity = A('Equity', 'EQUITY', root.id);
  const opening = A('Opening Balances', 'EQUITY', equity.id);
  const accounts = [root, assets, current, checking, savings, euro, inv, extc, exif, liab, card, income, salary, divs, interest, gains, expenses, groceries, dining, taxes, federal, auto, fuel, premium, commissions, travel, equity, opening];
  let t = 1000;
  const T = (date: string, desc: string, splits: GS[], currency = 'USD'): GT => ({ id: guid(t++), date, currency, desc, splits });
  const S = (a: GA, cents: number, memo?: string): GS => ({ acct: a.id, value: usd(cents), qty: usd(cents), memo });
  const txns: GT[] = [
    T('2026-01-01', 'Opening Balance', [S(checking, 500000), S(savings, 100000), S(opening, -600000)]),
    T('2026-01-05', 'Corner Grocer', [S(checking, -8240), S(groceries, 8240)]),
    T('2026-01-15', 'Example Employer', [S(salary, -400000), S(federal, 60000, 'Withholding'), S(checking, 320000), S(savings, 20000, 'To savings')]),
    T('2026-01-10', 'Example Diner & Fuel', [S(card, -14510), S(dining, 4510), S(premium, 10000)]),
    T('2026-01-25', 'Card payment', [S(checking, -30000), S(card, 30000)]),
    T('2026-01-26', 'To euro account', [S(checking, -11000), { acct: euro.id, value: usd(11000), qty: usd(10000) }]),
    T('2026-01-27', 'Example Hotel', [S(euro, -4000), { acct: travel.id, value: usd(4000), qty: usd(4400) }], 'EUR'),
    T('2026-01-31', 'Interest', [S(savings, 120), S(interest, -120)]),
    T('2026-02-04', 'Buy Example Tech Co', [S(checking, -100500), { acct: extc.id, value: usd(100000), qty: sh(20) }, S(commissions, 500)]),
    T('2026-02-05', 'Fund the brokerage', [S(checking, -50000), S(inv, 50000)]),
    T('2026-02-06', 'Buy Example Index Fund', [S(inv, -40000), { acct: exif.id, value: usd(40000), qty: sh(4) }]),
    T('2026-02-10', 'Dividend', [S(divs, -1250), S(inv, 1250)]),
    T('2026-02-12', 'Reinvested dividend', [S(divs, -2525), { acct: exif.id, value: usd(2525), qty: sh(0.25) }]),
    T('2026-02-14', 'Sell Example Tech Co', [{ acct: extc.id, value: usd(-25000), qty: sh(-5) }, S(checking, 27000), S(commissions, 500), S(gains, -2500)]),
    T('2026-02-15', 'Realized gain', [{ acct: extc.id, value: usd(2500), qty: sh(0) }, S(gains, -2500)]),
    T('2026-02-16', 'Stock split 2:1', [{ acct: extc.id, value: usd(0), qty: sh(15) }]),
    T('2026-02-17', 'Exchange of shares', [{ acct: extc.id, value: usd(-10000), qty: sh(-2) }, { acct: exif.id, value: usd(10000), qty: sh(1) }]),
  ];
  return {
    accounts,
    txns,
    prices: [
      { space: 'NASDAQ', cmdty: 'EXTC', currency: 'USD', date: '2026-02-27', value: [5725, 100] },
      { space: 'FUND', cmdty: 'EXIF', currency: 'USD', date: '2026-02-27', value: [10150, 100] },
      { space: 'CURRENCY', cmdty: 'EUR', currency: 'USD', date: '2026-02-27', value: [110, 100] },
    ],
    commodities: [
      { space: 'CURRENCY', id: 'USD', name: 'US Dollar' },
      { space: 'CURRENCY', id: 'EUR', name: 'Euro' },
      { space: 'NASDAQ', id: 'EXTC', name: 'Example Tech Co' },
      { space: 'FUND', id: 'EXIF', name: 'Example Index Fund' },
    ],
  };
}

const x = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function gnucashXml(): string {
  const m = gnucashModel();
  const c = (space: string, id: string) => `<cmdty:space>${space}</cmdty:space><cmdty:id>${id}</cmdty:id>`;
  const out: string[] = [
    '<?xml version="1.0" encoding="utf-8" ?>',
    '<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:act="http://www.gnucash.org/XML/act" xmlns:book="http://www.gnucash.org/XML/book" xmlns:cmdty="http://www.gnucash.org/XML/cmdty" xmlns:price="http://www.gnucash.org/XML/price" xmlns:split="http://www.gnucash.org/XML/split" xmlns:trn="http://www.gnucash.org/XML/trn" xmlns:ts="http://www.gnucash.org/XML/ts" xmlns:sx="http://www.gnucash.org/XML/sx">',
    '<gnc:count-data cd:type="book">1</gnc:count-data>',
    '<gnc:book version="2.0.0">',
    `<book:id type="guid">${guid(99999)}</book:id>`,
  ];
  for (const k of m.commodities) out.push(`<gnc:commodity version="2.0.0">${c(k.space, k.id)}<cmdty:name>${x(k.name)}</cmdty:name></gnc:commodity>`);
  out.push('<gnc:pricedb version="1">');
  m.prices.forEach((p, i) =>
    out.push(
      `<price><price:id type="guid">${guid(50000 + i)}</price:id><price:commodity>${c(p.space, p.cmdty)}</price:commodity><price:currency>${c('CURRENCY', p.currency)}</price:currency><price:time><ts:date>${p.date} 10:59:00 +0000</ts:date></price:time><price:source>user:price</price:source><price:value>${p.value[0]}/${p.value[1]}</price:value></price>`,
    ),
  );
  out.push('</gnc:pricedb>');
  for (const a of m.accounts)
    out.push(
      `<gnc:account version="2.0.0"><act:name>${x(a.name)}</act:name><act:id type="guid">${a.id}</act:id><act:type>${a.type}</act:type>` +
        (a.type === 'ROOT' ? '' : `<act:commodity>${c(a.space, a.cmdty)}</act:commodity>`) +
        (a.parent ? `<act:parent type="guid">${a.parent}</act:parent>` : '') +
        '</gnc:account>',
    );
  for (const t of m.txns) {
    out.push(
      `<gnc:transaction version="2.0.0"><trn:id type="guid">${t.id}</trn:id><trn:currency>${c('CURRENCY', t.currency)}</trn:currency>` +
        `<trn:date-posted><ts:date>${t.date} 10:59:00 +0000</ts:date></trn:date-posted><trn:description>${x(t.desc)}</trn:description><trn:splits>` +
        t.splits
          .map(
            (s, i) =>
              `<trn:split><split:id type="guid">${guid(70000 + Number.parseInt(t.id, 16) * 10 + i)}</split:id>${s.memo ? `<split:memo>${x(s.memo)}</split:memo>` : ''}<split:reconciled-state>n</split:reconciled-state><split:value>${s.value[0]}/${s.value[1]}</split:value><split:quantity>${s.qty[0]}/${s.qty[1]}</split:quantity><split:account type="guid">${s.acct}</split:account></trn:split>`,
          )
          .join('') +
        '</trn:splits></gnc:transaction>',
    );
  }
  // A scheduled transaction and its template: listed as not imported.
  out.push(
    '<gnc:template-transactions><gnc:account version="2.0.0"><act:name>Template Root</act:name><act:id type="guid">' + guid(88888) + '</act:id><act:type>ROOT</act:type></gnc:account>' +
      `<gnc:transaction version="2.0.0"><trn:id type="guid">${guid(88889)}</trn:id><trn:currency>${c('CURRENCY', 'USD')}</trn:currency><trn:date-posted><ts:date>2026-03-01 10:59:00 +0000</ts:date></trn:date-posted><trn:description>Rent</trn:description><trn:splits></trn:splits></gnc:transaction></gnc:template-transactions>`,
    `<gnc:schedxaction version="2.0.0"><sx:id type="guid">${guid(88890)}</sx:id><sx:name>Rent</sx:name></gnc:schedxaction>`,
  );
  out.push('</gnc:book>', '</gnc-v2>');
  return out.join('\n') + '\n';
}

/** The same book as GnuCash's SQLite backend (the subset of its schema the importer reads). */
export function writeGnucashSqlite(path: string): void {
  const m = gnucashModel();
  const db = new Database(path);
  try {
    db.exec(`
      CREATE TABLE books (guid TEXT PRIMARY KEY, root_account_guid TEXT NOT NULL, root_template_guid TEXT NOT NULL);
      CREATE TABLE commodities (guid TEXT PRIMARY KEY, namespace TEXT NOT NULL, mnemonic TEXT NOT NULL, fullname TEXT, cusip TEXT, fraction INTEGER NOT NULL, quote_flag INTEGER NOT NULL, quote_source TEXT, quote_tz TEXT);
      CREATE TABLE accounts (guid TEXT PRIMARY KEY, name TEXT NOT NULL, account_type TEXT NOT NULL, commodity_guid TEXT, commodity_scu INTEGER NOT NULL, non_std_scu INTEGER NOT NULL, parent_guid TEXT, code TEXT, description TEXT, hidden INTEGER, placeholder INTEGER);
      CREATE TABLE transactions (guid TEXT PRIMARY KEY, currency_guid TEXT NOT NULL, num TEXT NOT NULL, post_date TEXT, enter_date TEXT, description TEXT);
      CREATE TABLE splits (guid TEXT PRIMARY KEY, tx_guid TEXT NOT NULL, account_guid TEXT NOT NULL, memo TEXT NOT NULL, action TEXT NOT NULL, reconcile_state TEXT NOT NULL, reconcile_date TEXT, value_num BIGINT NOT NULL, value_denom BIGINT NOT NULL, quantity_num BIGINT NOT NULL, quantity_denom BIGINT NOT NULL, lot_guid TEXT);
      CREATE TABLE prices (guid TEXT PRIMARY KEY, commodity_guid TEXT NOT NULL, currency_guid TEXT NOT NULL, date TEXT NOT NULL, source TEXT, type TEXT, value_num BIGINT NOT NULL, value_denom BIGINT NOT NULL);
      CREATE TABLE schedxactions (guid TEXT PRIMARY KEY, name TEXT);
    `);
    const cg = (space: string, id: string) => `c-${space}-${id}`;
    for (const k of m.commodities) db.prepare('INSERT INTO commodities VALUES (?, ?, ?, ?, NULL, 100, 0, NULL, NULL)').run(cg(k.space, k.id), k.space, k.id, k.name);
    const root = m.accounts.find((a) => a.type === 'ROOT')!;
    const tmpl = guid(88888);
    db.prepare('INSERT INTO books VALUES (?, ?, ?)').run(guid(99999), root.id, tmpl);
    for (const a of m.accounts)
      db.prepare('INSERT INTO accounts VALUES (?, ?, ?, ?, 100, 0, ?, NULL, NULL, 0, 0)').run(a.id, a.name, a.type, a.type === 'ROOT' ? null : cg(a.space, a.cmdty), a.parent);
    // The template tree and a template transaction, outside the book's root.
    db.prepare("INSERT INTO accounts VALUES (?, 'Template Root', 'ROOT', NULL, 100, 0, NULL, NULL, NULL, 0, 0)").run(tmpl);
    db.prepare("INSERT INTO accounts VALUES (?, 'tmpl', 'BANK', ?, 100, 0, ?, NULL, NULL, 0, 0)").run(guid(88887), cg('CURRENCY', 'USD'), tmpl);
    db.prepare("INSERT INTO transactions VALUES (?, ?, '', '2026-03-01 10:59:00', NULL, 'Rent')").run(guid(88889), cg('CURRENCY', 'USD'));
    db.prepare("INSERT INTO splits VALUES (?, ?, ?, '', '', 'n', NULL, -100000, 100, -100000, 100, NULL)").run(guid(88886), guid(88889), guid(88887));
    db.prepare("INSERT INTO schedxactions VALUES (?, 'Rent')").run(guid(88890));
    for (const t of m.txns) {
      db.prepare("INSERT INTO transactions VALUES (?, ?, '', ?, NULL, ?)").run(t.id, cg('CURRENCY', t.currency), `${t.date} 10:59:00`, t.desc);
      t.splits.forEach((s, i) =>
        db.prepare("INSERT INTO splits VALUES (?, ?, ?, ?, '', 'n', NULL, ?, ?, ?, ?, NULL)").run(`${t.id}-${i}`, t.id, s.acct, s.memo ?? '', s.value[0], s.value[1], s.qty[0], s.qty[1]),
      );
    }
    m.prices.forEach((p, i) =>
      db.prepare("INSERT INTO prices VALUES (?, ?, ?, ?, 'user:price', 'last', ?, ?)").run(`p${i}`, cg(p.space, p.cmdty), cg('CURRENCY', p.currency), `${p.date} 10:59:00`, p.value[0], p.value[1]),
    );
  } finally {
    db.close();
  }
}

export function fixtureFiles(): Record<string, Buffer> {
  return {
    'household.qif': Buffer.from(qifFixture(), 'utf8'),
    'household.gnucash': gzipSync(Buffer.from(gnucashXml(), 'utf8'), { level: 9 }),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  mkdirSync(FIXTURES, { recursive: true });
  for (const [name, bytes] of Object.entries(fixtureFiles())) {
    writeFileSync(join(FIXTURES, name), bytes);
    console.log(`wrote ${join(FIXTURES, name)} (${bytes.length} bytes)`);
  }
}
