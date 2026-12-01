/**
 * Creating and editing accounts.
 *
 * Two kinds live side by side. Imported accounts keep their AceMoney id so the
 * link back survives every re-import; editing one sets an override flag so the
 * import stops overwriting that field. Accounts created here get ids above
 * everything AceMoney will ever produce and the import never touches them.
 */
import { hasPastEntries, linkedLoan, openingMinor } from './opening.js';
import type { DB } from './db.js';
import { baseCurrency } from './base-currency.js';
import { N_, listSep, t, tn } from './i18n/index.js';

/** AceMoney account ids are in the low hundreds. */
export const APP_ACCOUNT_BASE = 900_000;

export interface AccountInput {
  id?: number | null;
  name: string;
  currency: string;
  assetClass: string;
  groupId?: number | null;
  bankId?: number | null;
  comment?: string | null;
  isClosed?: boolean;
  /**
   * A bank deposit account: counted per institution for deposit insurance and
   * offered as the destination of coupons. Only meaningful for cash accounts.
   * Left undefined, an edit keeps the current value and a new account gets 0.
   */
  deposit?: boolean;
  initialBalance?: string;
  originalInitialBalance?: string;
  confirmOpeningChange?: boolean;
}

export interface AccountResult {
  ok: boolean;
  id?: number;
  error?: string;
}

function validate(db: DB, input: AccountInput): string | null {
  const name = input.name.trim();
  if (!name) return t('請輸入帳戶名稱');
  if (name.length > 60) return t('名稱太長');
  const clash = db.prepare('SELECT id FROM accounts WHERE name = ? AND id != ?').get(name, input.id ?? -1) as
    | { id: number }
    | undefined;
  if (clash) return t('已經有一個叫「{name}」的帳戶', { name });
  if (!db.prepare('SELECT 1 FROM currencies WHERE code = ?').get(input.currency)) return t('幣別不正確');
  if (!db.prepare('SELECT 1 FROM asset_classes WHERE code = ?').get(input.assetClass)) return t('資產類別不正確');
  return null;
}

/** 1/0 for a cash account, 0 for any other class, null when the caller did not say. */
function depositFlag(input: AccountInput): number | null {
  if (input.deposit === undefined) return input.assetClass === 'cash' ? null : 0;
  return input.deposit && input.assetClass === 'cash' ? 1 : 0;
}

export function saveAccount(db: DB, input: AccountInput): AccountResult {
  const err = validate(db, input);
  if (err) return { ok: false, error: err };
  const name = input.name.trim();

  try {
    return db.transaction((): AccountResult => {
      const opening = input.initialBalance === undefined ? undefined : openingMinor(input.initialBalance);
      if (input.id) {
        const cur = db.prepare('SELECT name, asset_class, is_closed, initial_balance, origin FROM accounts WHERE id = ?').get(
          input.id,
        ) as { name: string; asset_class: string; is_closed: number; initial_balance: number; origin: string } | undefined;
        if (!cur) return { ok: false, error: t('找不到這個帳戶') };
        if (opening !== undefined && opening !== cur.initial_balance) {
          if (cur.origin !== 'app') return { ok: false, error: t('AceMoney 匯入帳戶的期初餘額不可在此修改') };
          if (opening !== 0 && linkedLoan(db, input.id)) return { ok: false, error: t('貸款連結帳戶的期初必須為零，請在貸款設定填本金') };
          if (!input.confirmOpeningChange) return { ok: false, error: t('請確認修改期初會影響所有歷史餘額') };
        }
        if (input.originalInitialBalance !== undefined && opening !== cur.initial_balance && openingMinor(input.originalInitialBalance) !== cur.initial_balance)
          return { ok: false, error: t('期初餘額已被修改，請重新載入帳戶') };
        db.prepare(
          `UPDATE accounts SET initial_balance = ?, name = ?, asset_class = ?, group_id = ?, bank_id = ?, comment = ?, is_closed = ?,
             deposit = CASE WHEN ? IS NULL THEN deposit ELSE ? END,
             name_overridden = CASE WHEN ? THEN 1 ELSE name_overridden END,
             class_overridden = CASE WHEN ? THEN 1 ELSE class_overridden END,
             closed_overridden = CASE WHEN ? THEN 1 ELSE closed_overridden END
           WHERE id = ?`,
        ).run(
          opening ?? cur.initial_balance,
          name,
          input.assetClass,
          input.groupId ?? null,
          input.bankId ?? null,
          input.comment?.trim() || null,
          input.isClosed ? 1 : 0,
          depositFlag(input),
          depositFlag(input),
          name !== cur.name ? 1 : 0,
          input.assetClass !== cur.asset_class ? 1 : 0,
          (input.isClosed ? 1 : 0) !== cur.is_closed ? 1 : 0,
          input.id,
        );
        return { ok: true, id: input.id };
      }

      if (opening && hasPastEntries(db) && !input.confirmOpeningChange) return { ok: false, error: t('請確認修改期初會影響所有歷史餘額') };
      const next = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM accounts').get() as { m: number };
      const id = Math.max(APP_ACCOUNT_BASE, next.m + 1);
      db.prepare(
        `INSERT INTO accounts (id, uid, name, group_id, bank_id, currency, asset_class,
                               initial_balance, is_closed, comment, origin, name_overridden, class_overridden, deposit)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'app', 1, 1, ?)`,
      ).run(
        id,
        name,
        input.groupId ?? null,
        input.bankId ?? null,
        input.currency,
        input.assetClass,
        opening ?? 0,
        input.isClosed ? 1 : 0,
        input.comment?.trim() || null,
        depositFlag(input) ?? 0,
      );
      return { ok: true, id };
    })();
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Delete only an app-created account with nothing in it.
 *
 * An imported account would come straight back on the next import, and one with
 * transactions cannot go without taking history with it -- close it instead.
 */
export function deleteAccount(db: DB, id: number, expectedImportOpening?: number): AccountResult {
  const a = db.prepare('SELECT origin, name, initial_balance FROM accounts WHERE id = ?').get(id) as
    | { origin: string; name: string; initial_balance: number }
    | undefined;
  if (!a) return { ok: false, error: t('找不到這個帳戶') };
  if (a.origin !== 'app') return { ok: false, error: t('這是從 AceMoney 匯入的帳戶，只能關閉不能刪除') };
  if (a.initial_balance !== 0 && a.initial_balance !== expectedImportOpening) return { ok: false, error: t('帳戶有期初餘額，請先確認並清零或改成關閉') };
  const n = (
    db
      .prepare('SELECT COUNT(*) AS n FROM transactions WHERE account_id = ? OR to_account_id = ?')
      .get(id, id) as { n: number }
  ).n;
  if (n > 0) return { ok: false, error: tn('這個帳戶有 {n} 筆交易，請改成關閉', n) };
  // Configuration that hangs off the account: deleting the account under it
  // would fail on the foreign key with nothing but an error page to show for it.
  const held = (
    [
      ['pension_statements', N_('{n} 份退休金對帳單')],
      ['insurance_valuations', N_('{n} 筆保單價值')],
      ['bond_terms', N_('{n} 組債券條件')],
      ['structured_products', N_('{n} 組結構型商品條款')],
      ['balance_assertions', N_('{n} 筆餘額核對')],
      ['loans', N_('{n} 筆貸款連結（在貸款頁改成未連結）')],
    ] as const
  )
    .map(([t, label]) => [(db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE account_id = ?`).get(id) as { n: number }).n, label] as const)
    .filter(([c]) => c > 0);
  if (held.length) return { ok: false, error: t('這個帳戶還有 {list}，請先刪除它們', { list: held.map(([c, l]) => tn(l, c)).join(listSep()) }) };
  // A remembered statement mapping is a convenience, not configuration: it goes with the account.
  db.prepare('DELETE FROM card_statement_accounts WHERE account_id = ?').run(id);
  // As are the periods its coupons settled; the income rows themselves are already gone.
  db.prepare('DELETE FROM coupon_postings WHERE account_id = ?').run(id);
  db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
  return { ok: true, id };
}

export interface AccountFormData {
  groups: Array<{ id: number; name: string }>;
  banks: Array<{ id: number; name: string }>;
  currencies: Array<{ code: string; name: string; inUse: boolean }>;
  classes: Array<{ code: string; name: string }>;
}

export function formData(db: DB): AccountFormData {
  return {
    groups: db.prepare('SELECT id, name FROM account_groups ORDER BY id').all() as Array<{
      id: number;
      name: string;
    }>,
    // Only banks already in use: the imported list runs to 232 and picking from
    // all of them is worse than typing nothing.
    banks: db
      .prepare(
        `SELECT b.id, b.name FROM banks b
          WHERE EXISTS (SELECT 1 FROM accounts a WHERE a.bank_id = b.id) ORDER BY b.name`,
      )
      .all() as Array<{ id: number; name: string }>,
    // Every currency the ledger knows, so a first account in a new currency is
    // possible; the ones already in use (and the base currency) come first.
    currencies: (
      db
        .prepare(
          `SELECT code, name,
                  (EXISTS (SELECT 1 FROM accounts a WHERE a.currency = currencies.code) OR code = ?) AS in_use
             FROM currencies
            ORDER BY in_use DESC, code = ? DESC, code`,
        )
        .all(baseCurrency(db), baseCurrency(db)) as Array<{ code: string; name: string; in_use: number }>
    ).map((c) => ({ code: c.code, name: c.name, inUse: c.in_use === 1 })),
    classes: db.prepare('SELECT code, name FROM asset_classes ORDER BY sort').all() as Array<{
      code: string;
      name: string;
    }>,
  };
}
