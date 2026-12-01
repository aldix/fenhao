/** Undated opening balances and linked-loan pass-through checks. */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { BALANCE_AT_SQL } from './baseline.js';
import { t } from './i18n/index.js';

export function openingMinor(raw: string): number {
  const s = raw.trim().replace(/[, ]/g, '');
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(s)) throw new Error(t('期初餘額必須是數字，最多兩位小數'));
  const n = D.toMinor(D.parse(s));
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < -BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(t('期初餘額太大了'));
  return Number(n);
}
export function linkedLoan(db: DB, id: number): boolean {
  return !!db.prepare('SELECT 1 FROM loans WHERE account_id = ?').get(id);
}
export function loanAccountBalances(db: DB, date: string) {
  return (db.prepare(`SELECT a.id, a.name, a.currency, a.initial_balance, ${BALANCE_AT_SQL} AS minor
    FROM accounts a WHERE EXISTS (SELECT 1 FROM loans l WHERE l.account_id = a.id) ORDER BY a.id`)
    .all(date, date) as Array<{ id: number; name: string; currency: string; initial_balance: number; minor: number }>);
}
/** Match the UTC ledger day used by valuations and health. */
export function ledgerToday(now = new Date()): string { return now.toISOString().slice(0, 10); }
export function hasPastEntries(db: DB, today = ledgerToday()): boolean {
  return !!db.prepare('SELECT 1 FROM transactions WHERE bill_id IS NULL AND date < ? LIMIT 1').get(today);
}

/** Shared by interactive loan linking and seed imports. */
export function loanOpeningError(db: DB, accountId: number): string | null {
  const account = db.prepare('SELECT initial_balance FROM accounts WHERE id = ?').get(accountId) as { initial_balance: number } | undefined;
  return account && account.initial_balance !== 0 ? t('貸款連結帳戶的期初必須為零，請在貸款設定填本金') : null;
}

/** Importers cannot infer which old rows are already included in an undated opening. */
export function openingImportWarning(db: DB, ids: Array<number | null>): string | null {
  const nonzero = ids.some(id => id !== null && !!db.prepare('SELECT 1 FROM accounts WHERE id = ? AND initial_balance != 0').get(id));
  return nonzero ? t('此帳戶已有期初餘額。匯入前請逐筆確認：更早的交易可能已包含在期初中，系統無法自動判斷；請勿重複匯入。') : null;
}
