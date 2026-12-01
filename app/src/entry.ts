/**
 * Recording transactions.
 *
 * Rows written here carry `origin = 'app'`, which is what keeps them alive when
 * the AceMoney ledger is re-imported. Ids start above every id AceMoney will
 * ever produce so the two ranges can never collide.
 *
 * Amount sign convention matches the imported ledger exactly: expense negative,
 * income positive, transfer positive with the money leaving `account_id`. Any
 * other choice here would put a subtle bug into every balance.
 */
import type { DB } from './db.js';
import { unpostBill } from './recurring.js';
import * as D from './decimal.js';
import { N_, listSep, t, tn } from './i18n/index.js';

/** AceMoney ids are in the tens of thousands; nothing here can reach this. */
export const APP_ID_BASE = 1_000_000;

/**
 * How a trade maps onto a ledger transaction.
 *
 * Derived from the imported data, not assumed: all 324 buys are expenses whose
 * amount is exactly `qty x price + commission`, all 58 sells are income at
 * `qty x price - commission`, every `add_shares` is a zero-amount income row and
 * every `remove_shares` a zero-amount expense. A dividend is income whose amount
 * cannot be derived -- quantity is 0 and `price` on those rows is the market
 * price that day, not the rate -- so it is entered directly.
 */
export const TRADE_KINDS: Record<
  string,
  { label: string; txType: 'income' | 'expense'; needsQty: boolean; amountFromQty: boolean; sign: -1 | 1 | 0 }
> = {
  buy: { label: N_('買進'), txType: 'expense', needsQty: true, amountFromQty: true, sign: -1 },
  sell: { label: N_('賣出'), txType: 'income', needsQty: true, amountFromQty: true, sign: 1 },
  dividend: { label: N_('配息'), txType: 'income', needsQty: false, amountFromQty: false, sign: 1 },
  add_shares: { label: N_('增加股數（無成本）'), txType: 'income', needsQty: true, amountFromQty: false, sign: 0 },
  remove_shares: { label: N_('減少股數'), txType: 'expense', needsQty: true, amountFromQty: false, sign: 0 },
};

/**
 * Accounts that hold securities and can carry a trade: the entry form shows its
 * trade panel for these, and agents may only propose trades into them.
 */
export const TRADE_ACCOUNT_CLASSES = ['equity', 'fund', 'bond', 'structured'] as const;

export interface TradeInput {
  tradeType: string;
  securityId: number;
  quantity?: string | null;
  price?: string | null;
  commission?: string | null;
  /**
   * Where the cash comes from (a buy) or goes to (a sell or dividend).
   *
   * Set it and the funding transfer is written in the same submission, paired by
   * `pair_id`. AceMoney had no way to express this from its trade dialog, so
   * every purchase meant two hand-entered rows and a chance to forget one --
   * which is exactly how a position ends up with no cost basis.
   */
  fundingAccountId?: number | null;
}

export interface EntryInput {
  /** Set when editing an existing app-entered row. */
  id?: number | null;
  date: string;
  type: 'income' | 'expense' | 'transfer';
  accountId: number;
  amount: string;
  toAccountId?: number | null;
  transferAmount?: string | null;
  categoryId?: number | null;
  payeeId?: number | null;
  comment?: string | null;
  state?: 'uncleared' | 'cleared' | 'reconciled';
  /** Set for an investment transaction; drives the amount and the trades row. */
  trade?: TradeInput | null;
}

export interface EntryResult {
  ok: boolean;
  id?: number;
  error?: string;
}

function toMinor(v: string): bigint {
  const d = D.parse(v.replace(/[, ]/g, ''));
  return D.toMinor(d);
}

/** Amount implied by a trade, positive magnitude. Null when it must be typed. */
export function tradeAmount(t: TradeInput): D.Dec | null {
  const kind = TRADE_KINDS[t.tradeType];
  if (!kind) return null;
  if (kind.sign === 0) return D.ZERO;
  if (!kind.amountFromQty) return null;
  const qty = D.parse((t.quantity ?? '0').replace(/[, ]/g, ''));
  const px = D.parse((t.price ?? '0').replace(/[, ]/g, ''));
  const fee = D.parse((t.commission ?? '0').replace(/[, ]/g, ''));
  const gross = D.mul(qty, px);
  // A buy pays the commission on top; a sell has it deducted from the proceeds.
  return kind.txType === 'expense' ? gross + fee : gross - fee;
}

export function validate(input: EntryInput): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) return t('日期格式須為 YYYY-MM-DD');
  if (!['income', 'expense', 'transfer'].includes(input.type)) return t('類型不正確');
  if (!input.accountId) return t('請選擇帳戶');
  if (input.trade) {
    const kind = TRADE_KINDS[input.trade.tradeType];
    if (!kind) return t('投資交易類型不正確');
    if (!input.trade.securityId) return t('請選擇標的');
    const num = (v: string | null | undefined) => /^\d+(\.\d+)?$/.test((v ?? '').replace(/[, ]/g, ''));
    if (kind.needsQty && !num(input.trade.quantity)) return t('股數必須是數字');
    if (kind.amountFromQty && !num(input.trade.price)) return t('單價必須是數字');
    if (input.trade.commission && !num(input.trade.commission)) return t('手續費必須是數字');
    if (input.type !== kind.txType) return kind.txType === 'expense' ? t('{kind}必須記成支出', { kind: t(kind.label) }) : t('{kind}必須記成收入', { kind: t(kind.label) });
    // Zero-amount share movements are legitimate; everything else needs a value.
    if (kind.sign !== 0 && tradeAmount(input.trade) === D.ZERO) return t('股數與單價不可都是 0');
    return null;
  }
  const raw = (input.amount ?? '').replace(/[, ]/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(raw)) return t('金額必須是數字');
  if (Number(raw) <= 0) return t('金額必須大於 0');
  if (input.type === 'transfer') {
    if (!input.toAccountId) return t('轉帳需要選擇轉入帳戶');
    if (input.toAccountId === input.accountId) return t('轉出與轉入不能是同一個帳戶');
  }
  return null;
}

/**
 * Resolve a typed category name to its id.
 *
 * Validate the name from the datalist so typos do not create new categories.
 */
export function resolveCategory(db: DB, name: string | null | undefined): { id: number | null; error?: string } {
  const n = (name ?? '').trim();
  if (!n) return { id: null };
  const exact = db.prepare('SELECT id FROM categories WHERE full_name = ?').get(n) as { id: number } | undefined;
  if (exact) return { id: exact.id };
  const near = (
    db.prepare('SELECT full_name FROM categories WHERE full_name LIKE ? LIMIT 4').all(`%${n}%`) as Array<{
      full_name: string;
    }>
  ).map((r) => r.full_name);
  return {
    id: null,
    error: t('找不到分類「{name}」', { name: n }) + (near.length ? t('，最接近的是：{list}', { list: near.join(listSep()) }) : ''),
  };
}

/** The category a resolveCategory refusal names, or null when `error` is another refusal. */
export function missingCategoryName(error: string): string | null {
  const [pre = '', post = ''] = t('找不到分類「{name}」', { name: '\u0000' }).split('\u0000');
  if (!error.startsWith(pre)) return null;
  const end = error.indexOf(post, pre.length);
  return end < 0 ? null : error.slice(pre.length, end);
}

/** Which way the cash moves for a trade with a funding account. */
function fundingLeg(
  tradeType: string,
): { from: 'funding' | 'holding'; to: 'funding' | 'holding' } | null {
  const kind = TRADE_KINDS[tradeType];
  // Share movements with no cash have nothing to fund.
  if (!kind || kind.sign === 0) return null;
  return kind.txType === 'expense'
    ? { from: 'funding', to: 'holding' }   // buy: cash in first
    : { from: 'holding', to: 'funding' };  // sell or dividend: proceeds out
}

export function addEntry(db: DB, input: EntryInput): EntryResult {
  const err = validate(input);
  if (err) return { ok: false, error: err };

  // "Blank = same amount" is a convenience that becomes data loss the moment the
  // two sides are in different currencies. The edit form used to arrive here with
  // an empty box on every cross-currency transfer, so re-saving one unchanged
  // rewrote 850 CNY as 1,000 CNY. The form now prefills it; this refuses the
  // shape outright so no other caller can reintroduce the same silent rewrite.
  if (input.type === 'transfer' && input.toAccountId && !input.trade) {
    const cur = db
      .prepare('SELECT (SELECT currency FROM accounts WHERE id = ?) AS a, (SELECT currency FROM accounts WHERE id = ?) AS b')
      .get(input.accountId, input.toAccountId) as { a: string | null; b: string | null };
    if (cur.a && cur.b && cur.a !== cur.b) {
      const raw = (input.transferAmount ?? '').replace(/[, ]/g, '');
      if (!/^\d+(\.\d+)?$/.test(raw) || Number(raw) <= 0) {
        return { ok: false, error: t('{a} 轉到 {b} 是跨幣別，「轉入金額」必須填實際入帳的 {b} 金額，不能留空', { a: cur.a, b: cur.b }) };
      }
    }
  }

  // A trade's amount is arithmetic, not something to type twice and get wrong.
  const derived = input.trade ? tradeAmount(input.trade) : null;
  const magnitude = derived !== null ? D.toMinor(derived) : toMinor(input.amount);
  // Expense is stored negative; income and the outgoing leg of a transfer are
  // stored positive, exactly as the AceMoney import writes them.
  const amount = input.type === 'expense' ? -magnitude : magnitude;
  const transferAmount =
    input.type === 'transfer'
      ? input.transferAmount && input.transferAmount.trim()
        ? toMinor(input.transferAmount)
        : magnitude
      : null;

  let id: number;
  // Editing an imported row *adopts* it: origin flips to 'app' so the next
  // import leaves it alone, but the AceMoney `uid` is kept so the import can
  // recognise the row it must skip, and `adopted` keeps it inside `verify`'s
  // reconciliation. Refusing the edit outright, as the first version did, meant
  // a mis-categorised 2019 entry could only be fixed in AceMoney.
  let uid: string | null = null;
  let adopted = 0;
  let importBatch: number | null = null;
  if (input.id) {
    const row = db
      .prepare('SELECT origin, uid, adopted, bill_id, import_batch FROM transactions WHERE id = ?')
      .get(input.id) as
      | { origin: string; uid: string | null; adopted: number; bill_id: number | null; import_batch: number | null }
      | undefined;
    if (!row) return { ok: false, error: t('找不到這筆交易') };
    if (row.bill_id !== null) return { ok: false, error: t('這是週期收支的樣板，請到「週期收支」頁修改') };
    uid = row.uid;
    // Editing a CSV-imported row keeps it in its batch, so undoing the import
    // still removes it rather than leaving one corrected straggler behind.
    importBatch = row.import_batch;
    adopted = row.origin === 'app' ? row.adopted : 1;
    id = input.id;
  } else {
    const next = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM transactions').get() as { m: number };
    id = Math.max(APP_ID_BASE, next.m + 1);
  }

  try {
    db.transaction(() => {
      if (input.id) {
        db.prepare('DELETE FROM transaction_splits WHERE transaction_id = ?').run(id);
        // trades and tags reference this row, and foreign_keys is ON, so they have
        // to go before it does. The trades delete used to sit after the re-insert
        // -- which meant editing any transaction with a trade attached died on
        // 'FOREIGN KEY constraint failed' and the form just showed the error.
        // Correcting a stock or fund purchase was impossible; the only way through
        // was to enter a second one, which is how a 定期定額 ended up funded twice.
        db.prepare('DELETE FROM trades WHERE transaction_id = ?').run(id);
        db.prepare('DELETE FROM transaction_tags WHERE transaction_id = ?').run(id);
        db.prepare('DELETE FROM transactions WHERE id = ?').run(id);
      }
      db.prepare(
        `INSERT INTO transactions
           (id, uid, date, type, amount, transfer_amount, comment, account_id, state,
            to_account_id, to_state, payee_id, bill_id, origin, adopted, import_batch)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'app', ?, ?)`,
      ).run(
        id,
        uid,
        input.date,
        input.type,
        Number(amount),
        transferAmount === null ? null : Number(transferAmount),
        input.comment?.trim() || null,
        input.accountId,
        input.state ?? 'uncleared',
        input.toAccountId ?? null,
        input.type === 'transfer' ? 'uncleared' : null,
        input.payeeId ?? null,
        adopted,
        importBatch,
      );
      if (input.type !== 'transfer' && input.categoryId) {
        db.prepare(
          'INSERT INTO transaction_splits (transaction_id, category_id, amount, comment) VALUES (?, ?, ?, NULL)',
        ).run(id, input.categoryId, Number(amount));
      }
      // The trades row is what every cost-basis figure reads -- average cost,
      // holdings, XIRR. Without it a stock purchase is just a number leaving a
      // bank account and the position never appears.
      db.prepare('DELETE FROM trades WHERE transaction_id = ?').run(id);
      // Any previous funding leg goes with the rewrite -- amounts change.
      for (const r of db.prepare('SELECT id FROM transactions WHERE pair_id = ? AND id != ?').all(id, id) as Array<{
        id: number;
      }>) {
        db.prepare('DELETE FROM transaction_splits WHERE transaction_id = ?').run(r.id);
        db.prepare('DELETE FROM transactions WHERE id = ?').run(r.id);
      }
      if (input.trade) {
        const clean = (v: string | null | undefined) => (v ?? '').replace(/[, ]/g, '') || '0';
        db.prepare(
          `INSERT INTO trades (transaction_id, security_id, type, quantity, price, commission, dividend)
           VALUES (?, ?, ?, ?, ?, ?, NULL)`,
        ).run(
          id,
          input.trade.securityId,
          input.trade.tradeType,
          clean(input.trade.quantity),
          clean(input.trade.price),
          clean(input.trade.commission),
        );

        const leg = fundingLeg(input.trade.tradeType);
        if (leg && input.trade.fundingAccountId && magnitude !== 0n) {
          const holding = input.accountId;
          const funding = input.trade.fundingAccountId;
          const nextId = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM transactions').get() as { m: number };
          const legId = Math.max(APP_ID_BASE, nextId.m + 1);
          db.prepare(
            `INSERT INTO transactions
               (id, uid, date, type, amount, transfer_amount, comment, account_id, state,
                to_account_id, to_state, payee_id, bill_id, origin, pair_id)
             VALUES (?, NULL, ?, 'transfer', ?, ?, ?, ?, 'uncleared', ?, 'uncleared', NULL, NULL, 'app', ?)`,
          ).run(
            legId,
            input.date,
            Number(magnitude),
            Number(magnitude),
            leg.from === 'funding' ? t('買進撥款') : t('賣出/配息入帳'),
            leg.from === 'funding' ? funding : holding,
            leg.to === 'funding' ? funding : holding,
            id,
          );
          // The trade row points at itself so both legs share one pair id.
          db.prepare('UPDATE transactions SET pair_id = ? WHERE id = ?').run(id, id);
        }
      }
    })();
    return { ok: true, id };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export interface PostedGroup {
  /** Hand this to deleteEntry -- it removes every row sharing the pair. */
  id: number;
  /** Earliest date in the group; a posting can span two (see below). */
  date: string;
  dates: string[];
  accountId: number;
  account: string;
  currency: string;
  label: string;
  /** Income less any fee or withholding, i.e. what reached the bank. */
  net: D.Dec;
  rows: number;
}

/**
 * Coupon and dividend postings, newest first, grouped the way deleteEntry
 * deletes them.
 *
 * Grouped on `pair_id` alone and nothing else. The tempting fallbacks are both
 * wrong: (account, date) welds a cash dividend to a separate stock dividend
 * recorded on the same day, and any key involving the date splits a dividend
 * whose sweep to the bank is dated a few days before its own income row.
 * Rows written before pair_id existed have no group; anything unpaired is a
 * single row and needs no group treatment.
 */
export function postedGroups(db: DB, classes: string[], limit = 20, month?: string): PostedGroup[] {
  if (!classes.length) return [];
  const marks = classes.map(() => '?').join(', ');
  return (
    db
      .prepare(
        // i18n-ignore (a SQL comment)
        `SELECT t.pair_id AS pid, MIN(t.date) AS date, GROUP_CONCAT(DISTINCT t.date) AS dates,
                COUNT(*) AS rows, a.id AS accountId, a.name AS account, a.currency,
                COALESCE(MIN(t.comment), a.name) AS label,
                SUM(CASE WHEN t.type IN ('income', 'expense') THEN t.amount ELSE 0 END) AS net
           FROM transactions t JOIN accounts a ON a.id = t.account_id
          WHERE t.pair_id IS NOT NULL AND t.bill_id IS NULL AND t.from_bill IS NULL
            AND a.asset_class IN (${marks})
          GROUP BY t.pair_id
          -- pair_id is not a dividend marker: a buy or sell entered with a funding
          -- account is paired the same way, so a stock purchase and another
          -- holding's sale proceeds were listed as 「最近入帳的配息」. A posting
          -- has income in it and moves no shares.
          HAVING SUM(t.type = 'income') > 0
             AND SUM(EXISTS (SELECT 1 FROM trades tr WHERE tr.transaction_id = t.id
                              AND tr.type IN ('buy', 'sell', 'add_shares', 'remove_shares'))) = 0
             -- A month picked on the dashboard narrows this to that month's postings.
             AND (? IS NULL OR substr(MIN(t.date), 1, 7) = ?)
          ORDER BY date DESC, t.pair_id DESC
          LIMIT ?`,
      )
      .all(...classes, month ?? null, month ?? null, limit) as Array<{
      pid: number;
      date: string;
      dates: string;
      rows: number;
      accountId: number;
      account: string;
      currency: string;
      label: string;
      net: number;
    }>
  ).map((r) => ({
    id: r.pid,
    date: r.date,
    dates: (r.dates ?? '').split(',').sort(),
    rows: r.rows,
    accountId: r.accountId,
    account: r.account,
    currency: r.currency,
    label: (r.label ?? '').trim() || r.account,
    net: D.fromMinor(r.net),
  }));
}

export function deleteEntry(db: DB, id: number): EntryResult {
  const row = db.prepare('SELECT origin, uid, from_bill FROM transactions WHERE id = ?').get(id) as
    | { origin: string; uid: string | null; from_bill: number | null }
    | undefined;
  if (!row) return { ok: false, error: t('找不到這筆交易') };
  // A posted bill is not one row: the mortgage writes principal and interest
  // alongside the transfer, and its schedule has already moved on. Deleting the
  // transfer on its own would strand the other legs and skip a month.
  if (row.from_bill) return unpostBill(db, id);
  // An imported row can be deleted, but only if the deletion can outlive the
  // next import. Editing one is recorded on the row itself (`adopted`); a
  // deleted row has nothing left to carry a flag, so its uid goes to
  // `deleted_imports` and `import-ledger` skips it from then on. Without that
  // the row would come back on the next `npm run seed` and the deletion would
  // look like it had silently undone itself.
  const imported = row.origin !== 'app';
  if (imported && !row.uid) {
    return { ok: false, error: t('這筆是匯入的但沒有 uid，無法記錄刪除 —— 請改在 AceMoney 刪') };
  }
  db.transaction(() => {
    if (imported) {
      const meta = db
        .prepare(
          `SELECT a.name AS account, t.date, t.amount, t.comment
             FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.id = ?`,
        )
        .get(id) as { account: string; date: string; amount: number; comment: string | null };
      db.prepare(
        `INSERT INTO deleted_imports (uid, deleted_at, account, date, amount, note)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(uid) DO NOTHING`,
      ).run(row.uid, new Date().toISOString(), meta.account, meta.date, meta.amount, meta.comment);
    }
    // The funding leg is part of the same act of buying; leaving it behind would
    // strand cash inside a holding account with nothing to explain it.
    const pair = (db.prepare('SELECT pair_id AS p FROM transactions WHERE id = ?').get(id) as { p: number | null }).p;
    const ids = pair
      ? (db.prepare('SELECT id FROM transactions WHERE pair_id = ?').all(pair) as Array<{ id: number }>).map((r) => r.id)
      : [id];
    for (const x of ids) {
      db.prepare('DELETE FROM transaction_splits WHERE transaction_id = ?').run(x);
      db.prepare('DELETE FROM transaction_tags WHERE transaction_id = ?').run(x);
      db.prepare('DELETE FROM trades WHERE transaction_id = ?').run(x);
      // A deleted coupon posting puts its period back on the 待入帳 list.
      db.prepare('DELETE FROM coupon_postings WHERE transaction_id = ?').run(x);
      db.prepare('DELETE FROM transactions WHERE id = ?').run(x);
    }
  })();
  return { ok: true, id };
}

export interface Template {
  id: number;
  date: string;
  account: string;
  accountId: number;
  category: string | null;
  payee: string | null;
  comment: string | null;
  amount: number;
  currency: string;
  uses: number;
}

/**
 * The transactions worth repeating.
 *
 * The usual habit is to find a past entry, copy it, change the date and maybe
 * the amount. Almost nothing is genuinely new. So rather than hunting through
 * the register every time, the (category, description) pairs repeated most
 * often are surfaced as one-click templates, carrying the most
 * recent amount as the starting figure.
 */
export function repeatTemplates(db: DB, opts: { accountId?: number; limit?: number } = {}): Template[] {
  const limit = opts.limit ?? 12;
  return db
    .prepare(
      `WITH recent AS (
         SELECT t.id, t.date, t.amount, t.comment, t.account_id,
                a.name AS account, a.currency,
                c.full_name AS category, p.name AS payee,
                COUNT(*) OVER (PARTITION BY t.account_id, s.category_id, COALESCE(t.comment, '')) AS uses,
                ROW_NUMBER() OVER (
                  PARTITION BY t.account_id, s.category_id, COALESCE(t.comment, '')
                  ORDER BY t.date DESC, t.id DESC) AS rn
           FROM transactions t
           JOIN accounts a ON a.id = t.account_id
           LEFT JOIN transaction_splits s ON s.transaction_id = t.id
           LEFT JOIN categories c ON c.id = s.category_id
           LEFT JOIN payees p ON p.id = t.payee_id
          WHERE t.type = 'expense' AND t.bill_id IS NULL AND a.is_closed = 0
            AND t.date >= date('now', '-24 months')
            AND (? IS NULL OR t.account_id = ?)
       )
       SELECT id, date, account, account_id AS accountId, category, payee, comment, amount, currency, uses
         FROM recent WHERE rn = 1 AND uses >= 2
        ORDER BY uses DESC, date DESC LIMIT ?`,
    )
    .all(opts.accountId ?? null, opts.accountId ?? null, limit) as Template[];
}

/** AceMoney payee ids are small; app-made ones start here, like categories. */
export const APP_PAYEE_BASE = 900_000;

/**
 * The payee with this exact name (the oldest if there are several), created
 * when there is none; null for a blank name. Payees are free text on a
 * statement, unlike categories, so a new name is a new payee rather than an
 * error. Used by the CSV import and the quick-entry page.
 */
export function payeeIdFor(db: DB, name: string | null | undefined): number | null {
  const n = (name ?? '').trim();
  if (!n) return null;
  const hit = db.prepare('SELECT id FROM payees WHERE name = ? ORDER BY id LIMIT 1').get(n) as { id: number } | undefined;
  if (hit) return hit.id;
  const next = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM payees').get() as { m: number };
  const id = Math.max(APP_PAYEE_BASE, next.m + 1);
  db.prepare('INSERT INTO payees (id, uid, name) VALUES (?, NULL, ?)').run(id, n);
  return id;
}

/** Categories ranked by how often they were used recently -- the entry form's shortlist. */
export function frequentCategories(db: DB, limit = 12): Array<{ id: number; name: string; n: number }> {
  return db
    .prepare(
      `SELECT c.id, c.full_name AS name, COUNT(*) AS n
         FROM transaction_splits s
         JOIN categories c ON c.id = s.category_id
         JOIN transactions t ON t.id = s.transaction_id
        WHERE t.type = 'expense' AND t.date >= date('now', '-18 months')
        GROUP BY c.id ORDER BY n DESC LIMIT ?`,
    )
    .all(limit) as Array<{ id: number; name: string; n: number }>;
}

/**
 * Categories created here, kept clear of AceMoney's own ids.
 *
 * Import upserts categories `ON CONFLICT(id)` and never deletes any, so a
 * category made in the app survives a re-import untouched -- as long as its id
 * cannot collide with one AceMoney might allocate. A ledger kept for nearly two
 * decades reaches a few hundred AceMoney category ids; 900,000 leaves room it will never need.
 */
export const APP_CATEGORY_BASE = 900_000;

export interface CreateCategoryResult {
  ok: boolean;
  error?: string;
  id?: number;
  fullName?: string;
}

/**
 * Add a category, because until now there was no way to.
 *
 * Creating a category requires an explicit request.
 *
 * Two levels only, matching AceMoney's own tree: 「休閒:電影」. Naming a
 * parent that does not exist creates it too, since 「x:y」 with no x is almost
 * always a new pair rather than a mistake.
 */
export function createCategory(db: DB, input: string | null | undefined): CreateCategoryResult {
  const full = (input ?? '').trim().replace(/\s*:\s*/g, ':');
  if (!full) return { ok: false, error: t('請輸入分類名稱') };
  if (full.length > 60) return { ok: false, error: t('分類名稱太長') };
  const parts = full.split(':');
  // Exactly two levels, always. The first version allowed one, and the first
  // thing typed into it was a bare leaf name, meant as 休閒:<leaf>, and landed as a
  // top-level category sitting alongside 休閒 and 帳單. A new top-level is
  // almost never what you want, and when it is, naming a child creates it.
  if (parts.length === 1) {
    return { ok: false, error: t('分類要有冒號分兩層，例如「休閒:{name}」 —— 你打的「{name}」會變成跟「休閒」同層的大分類', { name: full }) };
  }
  if (parts.length > 2) return { ok: false, error: t('分類最多兩層，例如「休閒:電影」') };
  if (parts.some((p) => !p.trim())) return { ok: false, error: t('分類名稱不能有空的一層') };

  const exists = db.prepare('SELECT id, full_name FROM categories WHERE full_name = ?').get(full) as
    | { id: number; full_name: string }
    | undefined;
  if (exists) return { ok: false, error: t('分類「{name}」已經存在了', { name: full }) };

  try {
    let id = 0;
    db.transaction(() => {
      const nextId = () => {
        const m = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM categories').get() as { m: number };
        return Math.max(APP_CATEGORY_BASE, m.m + 1);
      };
      // uid stays NULL: uids are AceMoney's, and inventing one would make an
      // app-made category look imported to anything matching on it.
      const ins = db.prepare(
        'INSERT INTO categories (id, uid, name, full_name, parent_id, budget_period) VALUES (?, NULL, ?, ?, ?, NULL)',
      );
      let parentId: number | null = null;
      if (parts.length === 2) {
        const parentName = parts[0]!;
        const parent = db.prepare('SELECT id FROM categories WHERE full_name = ?').get(parentName) as
          | { id: number }
          | undefined;
        if (parent) parentId = parent.id;
        else {
          parentId = nextId();
          ins.run(parentId, parentName, parentName, null);
        }
      }
      id = nextId();
      ins.run(id, parts[parts.length - 1]!, full, parentId);
    })();
    return { ok: true, id, fullName: full };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export interface CategoryUsage {
  id: number;
  fullName: string;
  uses: number;
  lastUsed: string | null;
  hidden: boolean;
  /** A parent node. Not selectable, so hiding it would say nothing. */
  isParent: boolean;
}

/**
 * Every category with how much it has actually been used.
 *
 * Imported category trees may include unused defaults.
 */
export function categoryUsage(db: DB): CategoryUsage[] {
  return (
    db
      .prepare(
        `SELECT c.id, c.full_name, c.hidden,
                (SELECT COUNT(*) FROM transaction_splits s WHERE s.category_id = c.id) AS uses,
                (SELECT MAX(t.date) FROM transaction_splits s JOIN transactions t ON t.id = s.transaction_id
                  WHERE s.category_id = c.id) AS last_used,
                (SELECT COUNT(*) FROM categories k WHERE k.parent_id = c.id) AS kids
           FROM categories c ORDER BY c.full_name`,
      )
      .all() as Array<{ id: number; full_name: string; hidden: number; uses: number; last_used: string | null; kids: number }>
  ).map((r) => ({
    id: r.id,
    fullName: r.full_name,
    uses: r.uses,
    lastUsed: r.last_used,
    hidden: r.hidden === 1,
    isParent: r.kids > 0,
  }));
}

/**
 * Hide every leaf not used since `before`, and every leaf never used at all.
 *
 * Deleting was the obvious idea and it does not work: `import-ledger` reinserts
 * all 442 of AceMoney's categories on every run, so a delete survives exactly
 * until the next `npm run seed`. Tested -- five deleted, re-imported, five back.
 *
 * Hiding is safe to be aggressive with because it only removes the name from
 * the datalist. `resolveCategory` still matches it on an exact `full_name`, so
 * typing the whole thing works and nothing can become unrecordable.
 *
 * Parents are never hidden: they are not selectable anyway, and hiding one
 * would not remove its children from the list.
 *
 * Neither are categories made in this app. A brand-new one has by definition
 * never been used, so every sweep would bury it the moment it was created --
 * a category added a minute earlier was offered up as "unused for 5 years".
 * Creating one is an explicit statement that you want it.
 */
export function hideStaleCategories(db: DB, before: string): { hidden: number } {
  const r = db
    .prepare(
      `UPDATE categories SET hidden = 1
        WHERE hidden = 0
          AND id < ?
          AND (SELECT COUNT(*) FROM categories k WHERE k.parent_id = categories.id) = 0
          AND COALESCE((SELECT MAX(t.date) FROM transaction_splits s
                          JOIN transactions t ON t.id = s.transaction_id
                         WHERE s.category_id = categories.id), '0000-00-00') < ?`,
    )
    .run(APP_CATEGORY_BASE, before);
  return { hidden: r.changes };
}

export function setCategoryHidden(db: DB, id: number, hidden: boolean): { ok: boolean; error?: string } {
  const row = db.prepare('SELECT id FROM categories WHERE id = ?').get(id);
  if (!row) return { ok: false, error: t('找不到這個分類') };
  db.prepare('UPDATE categories SET hidden = ? WHERE id = ?').run(hidden ? 1 : 0, id);
  return { ok: true };
}

export function unhideAllCategories(db: DB): { shown: number } {
  const r = db.prepare('UPDATE categories SET hidden = 0 WHERE hidden = 1').run();
  return { shown: r.changes };
}

/**
 * Delete a category made in this app.
 *
 * Only ids at or above `APP_CATEGORY_BASE`. AceMoney's own 442 are refused
 * outright: `import-ledger` reinserts every one of them on each run, so a delete
 * would survive until the next `npm run seed` and then quietly undo itself.
 * Those get `hidden` instead.
 *
 * Refuses anything still in use or with children. A category referenced by a
 * split cannot go without taking the split's meaning with it, and orphaning a
 * child would leave it pointing at a parent id that no longer exists.
 */
export function deleteCategory(db: DB, id: number): { ok: boolean; error?: string; fullName?: string } {
  const row = db.prepare('SELECT id, full_name FROM categories WHERE id = ?').get(id) as
    | { id: number; full_name: string }
    | undefined;
  if (!row) return { ok: false, error: t('找不到這個分類') };
  if (id < APP_CATEGORY_BASE) {
    return {
      ok: false,
      error: t('「{name}」是 AceMoney 帶進來的，刪掉下次匯入會再長回來 —— 請改用隱藏', { name: row.full_name }),
    };
  }
  const uses = (
    db.prepare('SELECT COUNT(*) AS c FROM transaction_splits WHERE category_id = ?').get(id) as { c: number }
  ).c;
  if (uses > 0) return { ok: false, error: tn('「{name}」還有 {n} 筆交易在用，不能刪', uses, { name: row.full_name }) };
  const kids = (db.prepare('SELECT COUNT(*) AS c FROM categories WHERE parent_id = ?').get(id) as { c: number }).c;
  if (kids > 0) return { ok: false, error: tn('「{name}」底下還有 {n} 個子分類，不能刪', kids, { name: row.full_name }) };
  // Its roles go with it (an unused category carries no history); a role left
  // with no category shows up as 未對應 on the health page.
  db.transaction(() => {
    db.prepare('DELETE FROM category_roles WHERE category_id = ?').run(id);
    db.prepare('DELETE FROM categories WHERE id = ?').run(id);
  })();
  return { ok: true, fullName: row.full_name };
}
