/**
 * GnuCash books: the XML file (gzip-compressed, as GnuCash saves it, or plain)
 * and the SQLite backend. Both are read into the same shape -- accounts,
 * commodities, transactions with their splits, the price database -- and then
 * decomposed into Fenhao rows (book-import.ts).
 *
 * How GnuCash maps onto Fenhao:
 *   INCOME / EXPENSE accounts   categories (two levels; deeper paths are joined)
 *   STOCK / MUTUAL accounts     a security held in the parent account, which
 *                               becomes the investment account (the container)
 *   EQUITY                      opening balances
 *   TRADING                     ignored: it only balances currency exchanges
 *   everything else             an account (BANK/CASH -> cash, CREDIT -> credit,
 *                               LIABILITY/PAYABLE -> loan, ASSET/RECEIVABLE -> other)
 *
 * A split has a `value` (in the transaction's currency) and a `quantity` (in
 * the account's commodity: its currency, or shares). Account amounts here are
 * quantities, so a USD -> EUR transfer keeps both real amounts, and a stock
 * split carries shares. A transaction touching several accounts and categories
 * becomes one income/expense row with category splits on the account that
 * moved most, plus transfers between the accounts for the rest -- every
 * account still gets exactly its quantity.
 */
import { gunzipSync } from 'node:zlib';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import * as D from './decimal.js';
import { child, childrenNamed, parseXml, textOf, type XmlNode } from './xml.js';
import {
  categoryName,
  MAX_BOOK_EXPANDED_BYTES,
  parseRational,
  type Book,
  type Effect,
  type Expected,
  type SkippedEntry,
  type SrcAccount,
  type SrcCategory,
  type SrcEntry,
  type SrcSecurity,
} from './book-import.js';
import { t, tc, tn } from './i18n/index.js';

interface GAccount {
  guid: string;
  name: string;
  type: string;
  space: string;
  commodity: string;
  parent: string | null;
}
interface GSplit {
  account: string;
  value: D.Dec;
  quantity: D.Dec;
  memo: string;
}
interface GTxn {
  guid: string;
  currency: string;
  date: string;
  num: string;
  description: string;
  splits: GSplit[];
}
interface GPrice {
  space: string;
  commodity: string;
  currency: string;
  date: string;
  value: D.Dec;
}
interface GCommodity {
  space: string;
  id: string;
  name: string;
}
interface Raw {
  accounts: GAccount[];
  commodities: GCommodity[];
  txns: GTxn[];
  prices: GPrice[];
  scheduled: number;
  templates: number;
  budgets: number;
}

const isCurrency = (space: string) => space === 'CURRENCY' || space === 'ISO4217';

// ---------------------------------------------------------------------------
// Readers

export function isSqlite(bytes: Uint8Array): boolean {
  return Buffer.from(bytes.subarray(0, 16)).toString('latin1') === 'SQLite format 3\0';
}

function readXml(bytes: Uint8Array): Raw {
  let buf = Buffer.from(bytes);
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      buf = gunzipSync(buf, { maxOutputLength: MAX_BOOK_EXPANDED_BYTES });
    } catch (e) {
      throw new Error(/maxOutputLength|buffer/i.test(String(e)) ? t('解壓縮後超過 {mb} MB', { mb: MAX_BOOK_EXPANDED_BYTES / 1024 / 1024 }) : t('解壓縮失敗：{msg}', { msg: String(e) }));
    }
  }
  const text = buf.toString('utf8');
  if (!/<gnc-v2[\s>]/.test(text.slice(0, 4096))) throw new Error(t('這不是 GnuCash 檔（找不到 <gnc-v2>）'));
  const root = parseXml(text);
  const book = child(root, 'gnc:book') ?? root;
  const cmdty = (n: XmlNode | undefined) => ({ space: textOf(n, 'cmdty:space'), id: textOf(n, 'cmdty:id') });
  const date = (n: XmlNode | undefined) => textOf(n, 'ts:date').slice(0, 10);
  const accounts: GAccount[] = childrenNamed(book, 'gnc:account').map((a) => {
    const c = cmdty(child(a, 'act:commodity'));
    return { guid: textOf(a, 'act:id'), name: textOf(a, 'act:name'), type: textOf(a, 'act:type'), space: c.space, commodity: c.id, parent: textOf(a, 'act:parent') || null };
  });
  const commodities = childrenNamed(book, 'gnc:commodity').map((c) => ({ space: textOf(c, 'cmdty:space'), id: textOf(c, 'cmdty:id'), name: textOf(c, 'cmdty:name') }));
  const txns: GTxn[] = childrenNamed(book, 'gnc:transaction').map((t) => ({
    guid: textOf(t, 'trn:id'),
    currency: cmdty(child(t, 'trn:currency')).id,
    date: date(child(t, 'trn:date-posted')),
    num: textOf(t, 'trn:num'),
    description: textOf(t, 'trn:description'),
    splits: childrenNamed(child(t, 'trn:splits'), 'trn:split').map((s) => ({
      account: textOf(s, 'split:account'),
      value: parseRational(textOf(s, 'split:value') || '0'),
      quantity: parseRational(textOf(s, 'split:quantity') || '0'),
      memo: textOf(s, 'split:memo'),
    })),
  }));
  const prices: GPrice[] = childrenNamed(child(book, 'gnc:pricedb'), 'price').map((p) => {
    const c = cmdty(child(p, 'price:commodity'));
    return { space: c.space, commodity: c.id, currency: cmdty(child(p, 'price:currency')).id, date: date(child(p, 'price:time')), value: parseRational(textOf(p, 'price:value') || '0') };
  });
  return {
    accounts,
    commodities,
    txns,
    prices,
    scheduled: childrenNamed(book, 'gnc:schedxaction').length,
    templates: childrenNamed(child(book, 'gnc:template-transactions'), 'gnc:transaction').length,
    budgets: childrenNamed(book, 'gnc:budget').length,
  };
}

/**
 * The SQLite backend, opened read-only from a private temporary copy, with
 * `trusted_schema` off and only SELECTs from the tables GnuCash defines (each
 * checked to be a table, not a view).
 */
function readSqlite(bytes: Uint8Array): Raw {
  const dir = mkdtempSync(join(tmpdir(), 'fenhao-gnucash-'));
  const file = join(dir, 'book.gnucash');
  writeFileSync(file, bytes, { mode: 0o600 });
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    db.pragma('trusted_schema = OFF');
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name));
    for (const name of ['accounts', 'commodities', 'transactions', 'splits', 'books'])
      if (!tables.has(name)) throw new Error(t('這不是 GnuCash 的 SQLite 檔（沒有 {table} 表）', { table: name }));
    const rat = (n: number | bigint, d: number | bigint) => parseRational(`${n}/${d}`);
    const com = new Map(
      (db.prepare('SELECT guid, namespace, mnemonic, fullname FROM commodities').all() as Array<{ guid: string; namespace: string; mnemonic: string; fullname: string | null }>).map((c) => [c.guid, c]),
    );
    const book = db.prepare('SELECT root_account_guid AS root FROM books LIMIT 1').get() as { root: string } | undefined;
    const all = db.prepare('SELECT guid, name, account_type, commodity_guid, parent_guid FROM accounts').all() as Array<{
      guid: string;
      name: string;
      account_type: string;
      commodity_guid: string | null;
      parent_guid: string | null;
    }>;
    // Only the book's own tree: scheduled-transaction templates hang off another root.
    const kids = new Map<string, typeof all>();
    for (const a of all) if (a.parent_guid) kids.set(a.parent_guid, [...(kids.get(a.parent_guid) ?? []), a]);
    const inBook = new Set<string>();
    const walk = (g: string) => {
      inBook.add(g);
      for (const k of kids.get(g) ?? []) walk(k.guid);
    };
    if (book?.root) walk(book.root);
    const accounts: GAccount[] = all
      .filter((a) => inBook.has(a.guid))
      .map((a) => {
        const c = a.commodity_guid ? com.get(a.commodity_guid) : undefined;
        return { guid: a.guid, name: a.name, type: a.account_type, space: c?.namespace ?? '', commodity: c?.mnemonic ?? '', parent: a.parent_guid };
      });
    const splitRows = db
      .prepare('SELECT tx_guid, account_guid, memo, value_num, value_denom, quantity_num, quantity_denom FROM splits')
      .safeIntegers(true)
      .all() as Array<{ tx_guid: string; account_guid: string; memo: string | null; value_num: bigint; value_denom: bigint; quantity_num: bigint; quantity_denom: bigint }>;
    const byTx = new Map<string, GSplit[]>();
    for (const s of splitRows)
      byTx.set(s.tx_guid, [
        ...(byTx.get(s.tx_guid) ?? []),
        { account: s.account_guid, value: rat(s.value_num, s.value_denom), quantity: rat(s.quantity_num, s.quantity_denom), memo: s.memo ?? '' },
      ]);
    const txRows = db.prepare('SELECT guid, currency_guid, num, post_date, description FROM transactions').all() as Array<{
      guid: string;
      currency_guid: string;
      num: string | null;
      post_date: string | null;
      description: string | null;
    }>;
    const isTemplate = (t: GTxn) => t.splits.some((s) => !inBook.has(s.account));
    const txns: GTxn[] = [];
    let templates = 0;
    for (const t of txRows) {
      const g: GTxn = {
        guid: t.guid,
        currency: com.get(t.currency_guid)?.mnemonic ?? '',
        date: (t.post_date ?? '').slice(0, 10),
        num: t.num ?? '',
        description: t.description ?? '',
        splits: byTx.get(t.guid) ?? [],
      };
      if (isTemplate(g)) templates++;
      else txns.push(g);
    }
    const prices: GPrice[] = tables.has('prices')
      ? (db.prepare('SELECT commodity_guid, currency_guid, date, value_num, value_denom FROM prices').safeIntegers(true).all() as Array<{
          commodity_guid: string;
          currency_guid: string;
          date: string;
          value_num: bigint;
          value_denom: bigint;
        }>).map((p) => ({
          space: com.get(p.commodity_guid)?.namespace ?? '',
          commodity: com.get(p.commodity_guid)?.mnemonic ?? '',
          currency: com.get(p.currency_guid)?.mnemonic ?? '',
          date: String(p.date).slice(0, 10),
          value: rat(p.value_num, p.value_denom),
        }))
      : [];
    const count = (t: string) => (tables.has(t) ? (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n : 0);
    return {
      accounts,
      commodities: [...com.values()].map((c) => ({ space: c.namespace, id: c.mnemonic, name: c.fullname ?? '' })),
      txns,
      prices,
      scheduled: count('schedxactions'),
      templates,
      budgets: count('budgets'),
    };
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Decomposition

const ACCOUNT_CLASS: Record<string, { cls: string; deposit: boolean }> = {
  BANK: { cls: 'cash', deposit: true },
  CASH: { cls: 'cash', deposit: false },
  ASSET: { cls: 'other', deposit: false },
  RECEIVABLE: { cls: 'other', deposit: false },
  CREDIT: { cls: 'credit', deposit: false },
  LIABILITY: { cls: 'loan', deposit: false },
  PAYABLE: { cls: 'loan', deposit: false },
};

const two = (d: D.Dec) => D.fromMinor(D.toMinor(d));

export function parseGnucash(bytes: Uint8Array): Book {
  const raw = isSqlite(bytes) ? readSqlite(bytes) : readXml(bytes);
  const acc = new Map(raw.accounts.map((a) => [a.guid, a]));
  const pathOf = (a: GAccount): string[] => {
    const parts: string[] = [];
    for (let cur: GAccount | undefined = a; cur && cur.type !== 'ROOT'; cur = cur.parent ? acc.get(cur.parent) : undefined) parts.unshift(cur.name);
    return parts;
  };
  const isSecurityAcc = (a: GAccount) => a.type === 'STOCK' || a.type === 'MUTUAL' || (!!a.space && !isCurrency(a.space) && a.type !== 'ROOT' && a.type !== 'TRADING');
  const kind = (a: GAccount | undefined): 'cat' | 'equity' | 'trading' | 'security' | 'account' | 'root' | 'unknown' => {
    if (!a) return 'unknown';
    if (a.type === 'ROOT') return 'root';
    if (a.type === 'INCOME' || a.type === 'EXPENSE') return 'cat';
    if (a.type === 'EQUITY') return 'equity';
    if (a.type === 'TRADING') return 'trading';
    if (isSecurityAcc(a)) return 'security';
    return 'account';
  };
  const containerOf = (a: GAccount) => (a.parent && acc.get(a.parent)?.type !== 'ROOT' ? a.parent : null);

  const expected = new Map<string, Expected>();
  const exp = (k: string): Expected => {
    if (!expected.has(k)) expected.set(k, { cash: D.ZERO, shares: new Map(), unknownShares: new Set() });
    return expected.get(k)!;
  };
  const secKey = (a: GAccount) => `${a.space}:${a.commodity}`;
  const usedAccounts = new Set<string>();
  const usedCats = new Set<string>();
  const usedSecs = new Map<string, { acc: GAccount; currency: string | null }>();
  const notes: string[] = [];
  const skipped: SkippedEntry[] = [];
  const entries: SrcEntry[] = [];
  let valueOnly = 0;
  let gainsAbsorbed = 0;
  let noCash = 0;

  // Raw expected: every split's quantity in its account (shares for securities), independent of the rest.
  for (const t of raw.txns)
    for (const s of t.splits) {
      const a = acc.get(s.account);
      const k = kind(a);
      if (k === 'account') exp(a!.guid).cash += s.quantity;
      else if (k === 'security') {
        const c = containerOf(a!);
        if (c) {
          const sh = exp(c).shares;
          sh.set(secKey(a!), (sh.get(secKey(a!)) ?? D.ZERO) + s.quantity);
        }
      }
    }

  for (const tx of raw.txns) {
    const ref = `${tx.date} ${tx.description || t('（無說明）')}`;
    const uid = `gnucash:${tx.guid}`;
    const effectsOf = (): Effect[] => {
      const out: Effect[] = [];
      for (const s of tx.splits) {
        const a = acc.get(s.account);
        const k = kind(a);
        if (k === 'account') out.push({ account: a!.guid, cash: s.quantity });
        else if (k === 'security' && containerOf(a!)) out.push({ account: containerOf(a!)!, cash: D.ZERO, security: secKey(a!), shares: s.quantity });
      }
      return out;
    };
    const skip = (reason: string) => {
      for (const e of effectsOf()) {
        usedAccounts.add(e.account);
        if (e.security) usedSecs.set(e.security, { acc: raw.accounts.find((a) => secKey(a) === e.security && containerOf(a) === e.account)!, currency: tx.currency });
      }
      skipped.push({ ref, date: tx.date || null, reason, effects: effectsOf() });
    };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(tx.date)) {
      skip(t('沒有交易日期'));
      continue;
    }
    if (tx.splits.some((s) => kind(acc.get(s.account)) === 'unknown')) {
      skip(t('分錄指到不存在的科目'));
      continue;
    }
    if (tx.splits.some((s) => kind(acc.get(s.account)) === 'security' && !containerOf(acc.get(s.account)!))) {
      skip(t('股票科目直接放在最上層，沒有上層帳戶可以當投資帳戶'));
      continue;
    }
    type F = { key: string; value: D.Dec; qty: D.Dec; memo: string };
    const F = new Map<string, F>();
    const C: Array<{ key: string; value: D.Dec; memo: string }> = [];
    const E: Array<{ value: D.Dec; memo: string }> = [];
    const S: Array<{ a: GAccount; value: D.Dec; qty: D.Dec }> = [];
    for (const s of tx.splits) {
      const a = acc.get(s.account)!;
      switch (kind(a)) {
        case 'account': {
          const f = F.get(a.guid) ?? { key: a.guid, value: D.ZERO, qty: D.ZERO, memo: '' };
          f.value += s.value;
          f.qty += s.quantity;
          f.memo ||= s.memo;
          F.set(a.guid, f);
          break;
        }
        case 'cat':
          C.push({ key: a.guid, value: s.value, memo: s.memo });
          break;
        case 'equity':
          E.push({ value: s.value, memo: s.memo });
          break;
        case 'security':
          if (s.quantity === D.ZERO) {
            if (s.value !== D.ZERO) valueOnly++;
          } else S.push({ a, value: s.value, qty: s.quantity });
          break;
      }
    }
    for (const f of [...F.values()]) if (f.qty === D.ZERO && f.value === D.ZERO) F.delete(f.key);
    const memo = [...F.values()].map((f) => f.memo).find(Boolean) || null;
    const entry: SrcEntry = { ref, uid, date: tx.date, payee: tx.description || null, memo, rows: [], pair: false };
    const ratio = (f: F) => (f.value === D.ZERO ? D.parse('1') : D.div(f.qty, f.value));

    if (S.length) {
      if (S.length > 1) {
        skip(t('一筆交易裡有不只一檔標的的股數變動（換股、合併）：請匯入後手動記'));
        continue;
      }
      const s = S[0]!;
      const K = containerOf(s.a)!;
      const sec = secKey(s.a);
      const kAcc = acc.get(K)!;
      if (kAcc.commodity !== tx.currency && isCurrency(kAcc.space)) {
        skip(t('交易幣別 {currency} 與投資帳戶「{name}」的幣別 {commodity} 不同', { currency: tx.currency, name: kAcc.name, commodity: kAcc.commodity }));
        continue;
      }
      usedAccounts.add(K);
      usedSecs.set(sec, { acc: s.a, currency: tx.currency });
      const fees = D.sum(C.filter((c) => c.value > 0n).map((c) => c.value));
      const incomes = C.filter((c) => c.value < 0n);
      const income = -D.sum(incomes.map((c) => c.value));
      const cashF = [...F.values()];
      const sumF = D.sum(cashF.map((f) => f.value));
      const q = s.qty;
      const abs = q < 0n ? -q : q;
      const price = (gross: D.Dec) => (abs === D.ZERO ? D.ZERO : D.div(gross < 0n ? -gross : gross, abs));
      if (!cashF.length) {
        if (incomes.length && q > 0n && !E.length) {
          // Reinvested distribution.
          for (const c of incomes) usedCats.add(c.key);
          entry.rows.push({ kind: 'trade', account: K, security: sec, type: 'dividend', quantity: D.ZERO, price: D.ZERO, commission: D.ZERO, amount: two(income), category: incomes[0]!.key });
          entry.rows.push({ kind: 'trade', account: K, security: sec, type: 'buy', quantity: q, price: price(s.value), commission: two(fees), amount: -two(s.value + fees), category: null });
        } else if (!C.length) {
          // Opening shares (equity) or a stock split (nothing else): shares with no cost.
          entry.rows.push({ kind: 'trade', account: K, security: sec, type: q > 0n ? 'add_shares' : 'remove_shares', quantity: abs, price: price(s.value), commission: D.ZERO, amount: D.ZERO, category: null });
          if (E.length) notes.push(t('{ref}：期初股數記成「增加股數」，成本為 0（分毫的 add_shares 沒有成本）', { ref }));
        } else {
          skip(t('標的股數變動但沒有現金，也不是配息再投入'));
          continue;
        }
      } else {
        if (E.length) {
          skip(t('買賣交易裡有權益科目分錄'));
          continue;
        }
        if (q > 0n && incomes.length) {
          skip(t('買進交易裡有收入分錄'));
          continue;
        }
        const out = q > 0n;
        const paid = two(s.value + fees); // buy: cash out of the container
        const received = two(sumF); // sell: cash into the cash accounts
        if (!out && incomes.length) gainsAbsorbed++;
        const tradeAmount = out ? -paid : received;
        entry.rows.push({
          kind: 'trade',
          account: K,
          security: sec,
          type: out ? 'buy' : 'sell',
          quantity: abs,
          price: out ? price(s.value) : price(received + fees),
          commission: two(fees),
          amount: tradeAmount,
          category: null,
        });
        for (const f of cashF) {
          usedAccounts.add(f.key);
          if (f.key === K) continue;
          // Funding into the container (buy) or proceeds out of it (sell): the cash account moves its own quantity.
          if (f.qty < 0n) entry.rows.push({ kind: 'transfer', from: f.key, to: K, amount: two(-f.qty), toAmount: two(-f.value), memo: null });
          else entry.rows.push({ kind: 'transfer', from: K, to: f.key, amount: two(f.value), toAmount: two(f.qty), memo: null });
        }
      }
      for (const c of C) usedCats.add(c.key);
      entry.pair = true;
      entries.push(entry);
      continue;
    }

    const cashF = [...F.values()];
    if (!cashF.length) {
      if (C.length || E.length) noCash++;
      continue;
    }
    for (const f of cashF) usedAccounts.add(f.key);
    if (!C.length && E.length) {
      // Opening balances: each account gets its own quantity.
      for (const f of cashF) entry.rows.push({ kind: 'opening', account: f.key, amount: two(f.qty) });
      entries.push(entry);
      continue;
    }
    // Category part on the account that moved most; transfers for the rest.
    const cats = [...C.map((c) => ({ key: c.key as string | null, value: c.value, memo: c.memo })), ...E.map((e) => ({ key: null, value: e.value, memo: e.memo || t('權益科目') }))];
    for (const c of C) usedCats.add(c.key);
    const residual = new Map<string, { value: D.Dec; qty: D.Dec; f: F }>();
    for (const f of cashF) residual.set(f.key, { value: f.value, qty: f.qty, f });
    if (cats.length) {
      const p = cashF.reduce((a, b) => ((b.value < 0n ? -b.value : b.value) > (a.value < 0n ? -a.value : a.value) ? b : a));
      const catValue = -D.sum(cats.map((c) => c.value)); // effect on p, in the transaction currency
      const r = residual.get(p.key)!;
      const qty = r.value === catValue ? r.qty : two(D.mul(catValue, ratio(p)));
      const splits = cats.map((c) => ({ category: c.key, amount: two(D.mul(-c.value, ratio(p))), memo: c.memo || null }));
      const drift = qty - D.sum(splits.map((x) => x.amount));
      if (drift !== D.ZERO && splits.length) splits[splits.length - 1]!.amount += drift;
      entry.rows.push({ kind: 'cat', account: p.key, amount: qty, splits });
      r.value -= catValue;
      r.qty -= qty;
    }
    // Transfers: pay the negatives into the positives, in transaction value; the last piece of an account takes its exact remainder.
    const neg = [...residual.values()].filter((r) => r.value < 0n);
    const pos = [...residual.values()].filter((r) => r.value > 0n);
    let ok = true;
    for (const n of neg) {
      while (n.value < 0n) {
        const p = pos.find((x) => x.value > 0n);
        if (!p) {
          ok = false;
          break;
        }
        const x = -n.value < p.value ? -n.value : p.value;
        const nLast = x === -n.value;
        const pLast = x === p.value;
        const out = nLast ? -n.qty : two(D.mul(x, ratio(n.f)));
        const inn = pLast ? p.qty : two(D.mul(x, ratio(p.f)));
        entry.rows.push({ kind: 'transfer', from: n.f.key, to: p.f.key, amount: out, toAmount: inn, memo: null });
        n.value += x;
        n.qty += out;
        p.value -= x;
        p.qty -= inn;
      }
    }
    if (!ok || [...residual.values()].some((r) => r.value !== D.ZERO)) {
      skip(t('分錄借貸不平衡（GnuCash 檔本身的問題），沒有匯入'));
      continue;
    }
    entries.push(entry);
  }

  // Accounts, with names that stay unique.
  const containers = new Set<string>();
  for (const a of raw.accounts) if (kind(a) === 'security' && containerOf(a)) containers.add(containerOf(a)!);
  const accountKeys = [...new Set([...usedAccounts, ...containers])].filter((k) => acc.has(k));
  const leaf = new Map<string, number>();
  for (const k of accountKeys) leaf.set(acc.get(k)!.name, (leaf.get(acc.get(k)!.name) ?? 0) + 1);
  const accounts: SrcAccount[] = accountKeys.map((k) => {
    const a = acc.get(k)!;
    const path = pathOf(a);
    const kids = raw.accounts.filter((x) => x.parent === k && kind(x) === 'security');
    const container = containers.has(k);
    const m = ACCOUNT_CLASS[a.type] ?? { cls: 'other', deposit: false };
    exp(k);
    return {
      key: k,
      name: ((leaf.get(a.name) ?? 0) > 1 ? path.slice(-2).join(':') : a.name).slice(0, 60),
      path: path.join(':'),
      type: a.type,
      assetClass: container ? (kids.length && kids.every((x) => x.type === 'MUTUAL') ? 'fund' : 'equity') : m.cls,
      currency: isCurrency(a.space) ? a.commodity : null,
      deposit: !container && m.deposit,
      stated: null,
    };
  });

  const categories: SrcCategory[] = [...usedCats].map((k) => {
    const a = acc.get(k)!;
    const path = pathOf(a);
    const income = a.type === 'INCOME';
    const rest = path.slice(1);
    return { key: k, path: path.join(':'), proposed: rest.length ? categoryName(rest, path[0]!) : categoryName([path[0]!], income ? tc('root', '收入') : tc('root', '支出')), income };
  });

  const comName = new Map(raw.commodities.map((c) => [`${c.space}:${c.id}`, c.name]));
  const securities: SrcSecurity[] = [...usedSecs].map(([key, u]) => {
    const px = raw.prices.find((p) => `${p.space}:${p.commodity}` === key);
    return {
      key,
      name: comName.get(key) || u.acc?.commodity || key,
      symbol: u.acc?.commodity || key.split(':')[1] || null,
      exchange: key.split(':')[0] || null,
      currency: px?.currency ?? u.currency,
      fund: u.acc?.type === 'MUTUAL' || /^FUND$/i.test(key.split(':')[0] ?? ''),
    };
  });
  const prices: Book['prices'] = [];
  const fx: Book['fx'] = [];
  let otherPrices = 0;
  for (const p of raw.prices) {
    const key = `${p.space}:${p.commodity}`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(p.date) || p.value <= 0n) {
      otherPrices++;
      continue;
    }
    if (isCurrency(p.space)) fx.push({ date: p.date, base: p.commodity, quote: p.currency, rate: p.value });
    else if (usedSecs.has(key) && securities.find((s) => s.key === key)?.currency === p.currency) prices.push({ security: key, date: p.date, price: p.value });
    else otherPrices++;
  }
  if (otherPrices) notes.push(tn('{n} 筆價格不是帳上標的、幣別不同或看不懂，沒有匯入（價格不影響餘額）', otherPrices));
  if (valueOnly) notes.push(tn('{n} 個只有金額沒有股數的股票分錄（GnuCash 的已實現損益調整）沒有匯入：分毫從買賣自己算損益', valueOnly));
  if (gainsAbsorbed) notes.push(tn('{n} 筆賣出交易裡的資本利得分錄併入賣出價金（分毫從成本自己算已實現損益）', gainsAbsorbed));
  if (noCash) notes.push(tn('{n} 筆交易只在收入／支出／權益科目之間移動，沒有動到任何帳戶，沒有匯入（不影響餘額）', noCash));
  if (raw.scheduled) notes.push(tn('{n} 筆排程交易（Scheduled Transactions）沒有匯入：請在「週期」頁重建', raw.scheduled));
  if (raw.templates) notes.push(tn('{n} 筆排程範本交易不是帳，沒有匯入', raw.templates));
  if (raw.budgets) notes.push(tn('{n} 份預算沒有匯入', raw.budgets));
  const tradingUsed = raw.txns.some((t) => t.splits.some((s) => kind(acc.get(s.account)) === 'trading'));
  if (tradingUsed) notes.push(t('交易科目（Trading accounts）只用來平衡換匯，沒有匯入；各帳戶仍收到自己的實際金額'));

  return {
    format: 'gnucash',
    accounts,
    categories,
    securities,
    prices,
    fx,
    entries,
    skipped,
    notes,
    expected: new Map([...expected].filter(([k]) => accounts.some((a) => a.key === k))),
    detected: { encoding: 'utf-8' },
  };
}

/** The format of a book file, from its first bytes. */
export function sniffBook(bytes: Uint8Array): 'gnucash' | 'qif' | null {
  if (isSqlite(bytes)) return 'gnucash';
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return 'gnucash';
  const head = Buffer.from(bytes.subarray(0, 2048)).toString('latin1');
  if (/<gnc-v2[\s>]/.test(head) || /^\s*<\?xml/.test(head)) return 'gnucash';
  if (/^\s*(﻿|ï»¿)?!/.test(head) || /^!(Type|Account|Option)/im.test(head)) return 'qif';
  return null;
}
