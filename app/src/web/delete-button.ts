/**
 * The delete button of a list of entries, and the words of its question.
 *
 * An entry is often not alone: a posting from a recurring bill is up to three
 * rows and may move its schedule back, a trade goes with the cash that paid for
 * it. The question asked before deleting says what goes, worked out by the same
 * functions that do it.
 */
import type { DB } from '../db.js';
import { entryGroup, fromBill, groupKey } from '../entry-group.js';
import { undoPlan, type Standing, type Stays, type UndoPlan } from '../recurring.js';
import { t, tn } from '../i18n/index.js';
import { esc } from './charts.js';
import { rowIcon } from './layout.js';

/** 「2026-11-05，剩 2 期」: where a schedule stands. */
export const standingWords = (s: Standing): string => (s.left === null ? s.date : tn('{date}，剩 {n} 期', s.left, { date: s.date }));

/** Why a schedule stays as it is. */
function staysWords(why: Stays): string {
  switch (why) {
    case 'newer': return t('之後的期數已經過帳過，排程維持不變。');
    case 'skipped': return t('之後跳過了一期，排程維持不變。');
    case 'edited': return t('過帳之後排程改過，維持現在的樣子。');
    case 'replacement': return t('這是補過的一期，本來就沒有動到排程，排程維持不變。');
    case 'deleted': return t('這個排程已刪除，不會因此回來。');
    case 'unrecorded': return t('過帳時還沒有記下排程原本的狀態，只能刪帳目，排程維持不變。');
  }
}

/** What taking a posting back does to its schedule. */
export function scheduleNote(p: UndoPlan): string {
  if (p.backTo) return t('排程會退回過帳前的樣子：下次 {at}。', { at: standingWords(p.backTo) });
  return staysWords(p.stays!) + (p.again ? t('這一期之後可以補過帳，不會多用一期。') : '');
}

/** The same in a few words, for a list of postings. The question asked before deleting has the whole of it. */
export function scheduleShort(p: UndoPlan): string {
  if (p.backTo) return t('排程退回 {at}', { at: standingWords(p.backTo) });
  switch (p.stays!) {
    case 'newer': return t('排程不動：之後還有過帳');
    case 'skipped': return t('排程不動：之後跳過了一期');
    case 'edited': return t('排程不動：之後改過');
    case 'replacement': return t('排程不動：這一期是補過帳的');
    case 'deleted': return t('排程已刪除');
    case 'unrecorded': return t('只刪帳目，排程不動');
  }
}

/** What taking a posting back does, after the sentence that asks whether to. */
export function undoWords(p: UndoPlan): string {
  return (p.rows.length > 1 ? tn('會一併刪掉 {n} 筆。', p.rows.length) : '') + scheduleNote(p);
}

/**
 * The button, as a form of its own. `back`: the page to return to, 記一筆 when
 * absent. A posting of which only the entries can go has no such button: that
 * is a choice of its own, on its edit page, and this leads there.
 */
export function deleteForm(db: DB, r: { id: number; date: string; comment: string | null }, back?: string): string {
  const group = entryGroup(db, r.id)!;
  const plan = fromBill(group) ? undoPlan(db, r.id) : null;
  if (plan?.entriesOnly && !plan.problem) return `<a href="/new?edit=${r.id}#undo" class="rowact" title="${esc(staysWords('unrecorded'))}">${rowIcon('delete')}</a>`;
  // Nothing is said of what goes along when the delete will be refused.
  const along = plan ? (plan.problem ? '' : t('這筆是週期收支過帳的。') + undoWords(plan)) : group.rows.length > 1 ? tn('它是一起記的 {n} 筆之一，會整組刪掉。', group.rows.length) : '';
  const ask =
    t('確定刪除這筆？\n\n{date}　{memo}\n\n刪除無法復原，除非另有備份。', { date: r.date, memo: (r.comment ?? '').slice(0, 30) }) + (along ? `\n\n${along}` : '');
  return (
    `<form method="post" action="/delete" style="display:inline" data-confirm="${esc(ask)}">` +
    `<input type="hidden" name="id" value="${r.id}">` +
    `<input type="hidden" name="key" value="${plan?.key ?? groupKey(group)}">` +
    (back ? `<input type="hidden" name="back" value="${esc(back)}">` : '') +
    `<button type="submit" class="rowact">${rowIcon('delete')}</button></form>`
  );
}
