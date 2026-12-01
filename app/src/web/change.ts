/**
 * 「這次刷新為什麼變了」 -- the net-worth change of the last refresh, split into
 * FX and per-market price moves (movers.ts does the arithmetic).
 *
 * Shown twice: inside the refresh banner, and on the dashboard from `meta`, so
 * the answer is still there an hour later when the question gets asked.
 */
import type { DB } from '../db.js';
import { getMeta } from '../db.js';
import * as D from '../decimal.js';
import { bucketLabel, bucketLine, type ChangeSummary } from '../movers.js';
import { esc } from './charts.js';
import { t, tc } from '../i18n/index.js';

export function lastChange(db: DB): ChangeSummary | null {
  const raw = getMeta(db, 'last_refresh_change');
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ChangeSummary;
  } catch {
    return null;
  }
}

function signed(v: D.Dec): string {
  if (v === D.ZERO) return '<span class="dim">—</span>';
  return `<span class="${v > D.ZERO ? 'up' : 'down'}">${v > D.ZERO ? '+' : ''}${D.format(v, 0)}</span>`;
}

/** The split as a table. `when` labels the run for the dashboard copy. */
export function changeTable(s: ChangeSummary): string {
  const total = D.parse(s.after) - D.parse(s.before);
  const fx = s.buckets.filter((b) => b.kind === 'fx');
  const mkt = s.buckets.filter((b) => b.kind === 'market');
  const fxTotal = D.sum(fx.map((b) => D.parse(b.amount)));
  const rows: string[] = [];
  if (fx.length) {
    rows.push(`<tr><td><b>${t('匯率')}</b></td><td class="num">${signed(fxTotal)}</td></tr>`);
    for (const b of fx)
      rows.push(`<tr class="tiny"><td class="dim">${tc('indent', '　')}${esc(bucketLabel(b.label))}</td><td class="num">${signed(D.parse(b.amount))}</td></tr>`);
  }
  for (const b of mkt) rows.push(`<tr><td>${esc(bucketLabel(b.label))}</td><td class="num">${signed(D.parse(b.amount))}</td></tr>`);
  rows.push(`<tr><td><b>${t('淨資產合計')}</b></td><td class="num"><b>${signed(total)}</b></td></tr>`);
  const movers = s.movers.length
    ? `<div class="tiny dim" style="margin-top:6px">${t('價格變動最大：')}` +
      s.movers
        .slice(0, 6)
        .map((m) => `${esc(m.name.replace(/^(股票|基金|債卷|債券)_+/, ''))} ${signed(D.parse(m.amount))}`)
        .join(t('　')) +
      '</div>'
    : '';
  const notes = s.notes.map((n) => `<div class="tiny warnish">⚠ ${esc(n)}</div>`).join('');
  return `<table class="rft"><tbody>${rows.join('')}</tbody></table>${movers}${notes}`;
}

/** Dashboard card: one line, the table folded underneath. */
export function changeCard(db: DB): string {
  const s = lastChange(db);
  if (!s) return '';
  const total = D.parse(s.after) - D.parse(s.before);
  const when = new Date(Date.parse(s.at) + 8 * 3600_000).toISOString().replace('T', ' ').slice(5, 16);
  return (
    `<section class="card"><details><summary>` +
    `<b>${t('最近一次刷新')}</b> <span class="dim tiny">${esc(when)}</span>${t('　')}${t('淨資產')} ${signed(total)}` +
    `<span class="dim">${t('　')}${esc(bucketLine(s))}</span>` +
    (s.notes.length ? ' <span class="warnish tiny">⚠</span>' : '') +
    `</summary><div style="margin-top:8px">${changeTable(s)}</div></details></section>`
  );
}

