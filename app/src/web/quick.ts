/**
 * 快速記帳 (/quick): one expense or income, from a phone, in a few taps.
 *
 * The full 記一筆 form covers transfers, trades, funding legs and editing; on a
 * phone at the till that is a page of fields to scroll past. This page keeps
 * the six that a purchase needs -- amount, account, category, payee, date,
 * memo -- with the account and category lists ordered by recent use, and saves
 * through the same `addEntry` as everything else, so every rule (sign
 * convention, validation, `origin = 'app'`) applies unchanged.
 *
 * After saving it comes straight back here with the same account and type
 * selected and a toast for what was written, ready for the next one.
 */
import type { DB } from '../db.js';
import * as D from '../decimal.js';
import { addEntry, payeeIdFor, resolveCategory, type EntryInput } from '../entry.js';
import { esc } from './charts.js';
import { note } from './layout.js';
import { t, tc } from '../i18n/index.js';

type QuickType = 'expense' | 'income';

/** The server's local date. The page script swaps in the phone's own date. */
function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

interface QuickAccount {
  id: number;
  name: string;
  currency: string;
  className: string;
  lastUsed: string | null;
}

function accounts(db: DB): QuickAccount[] {
  return db
    .prepare(
      `SELECT a.id, a.name, a.currency, ac.name AS className,
              (SELECT MAX(t.date) FROM transactions t
                WHERE t.account_id = a.id AND t.bill_id IS NULL AND t.type IN ('expense', 'income')) AS lastUsed
         FROM accounts a JOIN asset_classes ac ON ac.code = a.asset_class
        WHERE a.is_closed = 0
        ORDER BY ac.sort, a.name`,
    )
    .all() as QuickAccount[];
}

/** Categories of one type, most recently used first. */
function recentCategories(db: DB, type: QuickType, limit: number): string[] {
  return (
    db
      .prepare(
        `SELECT c.full_name AS name
           FROM transaction_splits s
           JOIN categories c ON c.id = s.category_id
           JOIN transactions t ON t.id = s.transaction_id
          WHERE t.type = ? AND t.bill_id IS NULL AND c.hidden = 0
          GROUP BY c.id ORDER BY MAX(t.date) DESC, MAX(t.id) DESC LIMIT ?`,
      )
      .all(type, limit) as Array<{ name: string }>
  ).map((r) => r.name);
}

/** Payee names, most recently used first, then the never-used ones by name. */
function payeeNames(db: DB): string[] {
  return (
    db
      .prepare(
        `SELECT p.name, MAX(t.date) AS last
           FROM payees p LEFT JOIN transactions t ON t.payee_id = p.id AND t.bill_id IS NULL
          GROUP BY p.name ORDER BY last IS NULL, last DESC, p.name LIMIT 400`,
      )
      .all() as Array<{ name: string }>
  ).map((r) => r.name);
}

export interface QuickResult {
  ok: boolean;
  id?: number;
  error?: string;
  /** What to put back in the form: the next entry keeps account and type. */
  params: URLSearchParams;
}

/**
 * Save one quick entry. The payee is created only if the entry is written:
 * both happen in one transaction, rolled back on any refusal.
 */
export function saveQuick(db: DB, form: URLSearchParams): QuickResult {
  const type: QuickType = form.get('type') === 'income' ? 'income' : 'expense';
  const accountId = Number(form.get('accountId') ?? 0);
  const keep = new URLSearchParams({ t: type, a: String(accountId || '') });
  const categoryName = (form.get('categoryText') || form.get('category') || '').trim();
  const back = (error: string): QuickResult => {
    const p = new URLSearchParams(keep);
    p.set('error', error);
    for (const [k, v] of [
      ['amount', form.get('amount')],
      ['category', categoryName],
      ['payee', form.get('payee')],
      ['date', form.get('date')],
      ['comment', form.get('comment')],
    ] as const)
      if (v) p.set(k, v);
    return { ok: false, error, params: p };
  };
  const cat = resolveCategory(db, categoryName);
  if (cat.error) return back(cat.error);
  let id: number | undefined;
  let error: string | undefined;
  try {
    db.transaction(() => {
      const input: EntryInput = {
        date: form.get('date') || localToday(),
        type,
        accountId,
        amount: form.get('amount') ?? '',
        categoryId: cat.id,
        payeeId: payeeIdFor(db, form.get('payee')),
        comment: form.get('comment') || null,
      };
      const r = addEntry(db, input);
      if (!r.ok) {
        error = r.error ?? t('未知錯誤');
        throw new Error(error);
      }
      id = r.id;
    })();
  } catch (e) {
    return back(error ?? (e instanceof Error ? e.message : String(e)));
  }
  const p = new URLSearchParams(keep);
  if (id) p.set('saved', String(id));
  return { ok: true, id, params: p };
}

export function quickPage(db: DB, q: URLSearchParams): string {
  const accs = accounts(db);
  const type: QuickType = q.get('t') === 'income' ? 'income' : 'expense';
  const recentAccs = accs
    .filter((a) => a.lastUsed)
    .sort((a, b) => (b.lastUsed ?? '').localeCompare(a.lastUsed ?? ''))
    .slice(0, 6);
  const selectedId = Number(q.get('a') ?? 0) || recentAccs[0]?.id || accs[0]?.id || 0;
  const selected = accs.find((a) => a.id === selectedId);
  const option = (a: QuickAccount) =>
    `<option value="${a.id}" data-cur="${esc(a.currency)}"${a.id === selectedId ? ' selected' : ''}>${t('{name}（{cur}）', { name: esc(a.name), cur: esc(a.currency) })}</option>`;
  const recentIds = new Set(recentAccs.map((a) => a.id));
  const rest = accs.filter((a) => !recentIds.has(a.id));
  const groups = [...new Set(rest.map((a) => a.className))];
  const accOptions =
    (recentAccs.length ? `<optgroup label="${t('最近用過')}">${recentAccs.map(option).join('')}</optgroup>` : '') +
    groups.map((g) => `<optgroup label="${esc(g)}">${rest.filter((a) => a.className === g).map(option).join('')}</optgroup>`).join('');

  const chips = (kind: QuickType) => {
    const names = recentCategories(db, kind, 8);
    if (!names.length) return '';
    return `<div class="q-chips q-only-${kind}" role="radiogroup" aria-label="${t('最近用過的分類')}">${names
      .map(
        (n) =>
          `<label class="q-chip"><input type="radio" name="category" value="${esc(n)}"${n === q.get('category') ? ' checked' : ''}>` +
          `<span>${esc(n.includes(':') ? n.slice(n.lastIndexOf(':') + 1) : n)}</span></label>`,
      )
      .join('')}</div>`;
  };
  const allCats = db.prepare('SELECT full_name FROM categories WHERE hidden = 0 ORDER BY full_name').all() as Array<{ full_name: string }>;
  const typedCategory = q.get('category') ?? '';
  const chipNames = new Set([...recentCategories(db, 'expense', 8), ...recentCategories(db, 'income', 8)]);

  let toast = '';
  const savedId = Number(q.get('saved') ?? 0);
  if (savedId) {
    const row = db
      .prepare(
        `SELECT t.type, t.amount, a.currency, a.name AS account, c.full_name AS category, p.name AS payee
           FROM transactions t JOIN accounts a ON a.id = t.account_id
           LEFT JOIN transaction_splits s ON s.transaction_id = t.id
           LEFT JOIN categories c ON c.id = s.category_id
           LEFT JOIN payees p ON p.id = t.payee_id
          WHERE t.id = ? AND t.origin = 'app'`,
      )
      .get(savedId) as
      | { type: string; amount: number; currency: string; account: string; category: string | null; payee: string | null }
      | undefined;
    if (row) {
      const amt = D.format(D.fromMinor(Math.abs(row.amount)), 2);
      toast =
        `<div class="q-toast" role="status"><b>${t('已記下')}</b> ${row.type === 'income' ? t('收入') : t('支出')} ${esc(amt)} ${esc(row.currency)}` +
        `${row.category ? ` · ${esc(row.category)}` : ''}${row.payee ? ` · ${esc(row.payee)}` : ''}` +
        ` <a href="/new?edit=${savedId}">${t('修改')}</a></div>`;
    }
  }
  const error = q.get('error');

  return `

<div class="quick-wrap">
<h1>${t('快速記帳')} <a href="/new">${t('完整表單（轉帳、投資）')}</a></h1>
<p class="sub">${t('一筆支出或收入。存了之後留在這頁，帳戶和類型不變，可以接著記下一筆。')}</p>
${error ? note(`<b>${t('沒有存檔')}</b>${t('：')}${esc(error)}`) : ''}
${
  accs.length
    ? `<form method="post" action="/quick" class="quick" autocomplete="off">
  <div class="q-seg" role="radiogroup" aria-label="${t('類型')}">
    <label><input type="radio" name="type" value="expense"${type === 'expense' ? ' checked' : ''}><span>${t('支出')}</span></label>
    <label><input type="radio" name="type" value="income"${type === 'income' ? ' checked' : ''}><span>${t('收入')}</span></label>
  </div>
  <label class="q-amount" aria-label="${t('金額')}">
    <input type="text" name="amount" inputmode="decimal" enterkeyhint="next" placeholder="0" required
      value="${esc(q.get('amount') ?? '')}"${q.get('saved') || !q.get('amount') ? ' autofocus' : ''}>
    <span class="q-cur" id="q-cur">${esc(selected?.currency ?? '')}</span>
  </label>
  <label class="f">${tc('field', '帳戶')}<select name="accountId" id="q-acc" required>${accOptions}</select></label>
  <div class="f">${t('分類')}
    ${chips('expense')}${chips('income')}
    <input type="text" name="categoryText" list="q-cats" placeholder="${t('其他分類，例如「飲食:午餐」')}" aria-label="${t('其他分類')}"
      value="${esc(chipNames.has(typedCategory) ? '' : typedCategory)}">
  </div>
  <label class="f">${t('收付款人')}<input type="text" name="payee" list="q-payees" placeholder="${t('選填，可以打新的名字')}"
    value="${esc(q.get('payee') ?? '')}"></label>
  <div class="q-row">
    <label class="f">${t('日期')}<input type="date" name="date" id="q-date" value="${esc(q.get('date') ?? localToday())}"${q.get('date') ? ' data-keep' : ''} required></label>
    <label class="f">${t('備註')}<input type="text" name="comment" placeholder="${t('選填')}" value="${esc(q.get('comment') ?? '')}"></label>
  </div>
  <button type="submit" class="primary q-save">${t('記下來')}</button>
  <datalist id="q-cats">${allCats.map((c) => `<option value="${esc(c.full_name)}">`).join('')}</datalist>
  <datalist id="q-payees">${payeeNames(db).map((n) => `<option value="${esc(n)}">`).join('')}</datalist>
</form>`
    : note(t('還沒有帳戶。先到 <a href="/accounts">帳戶</a> 建一個，再回來記帳。'))
}
</div>
${toast}
`;
}
