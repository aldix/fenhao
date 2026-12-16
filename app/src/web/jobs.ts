/**
 * Background jobs for the UI.
 *
 * A quote refresh takes about a minute -- Yahoo and FT both need pacing -- so it
 * cannot run inside a request. The POST starts it and returns immediately; the
 * page polls with a meta refresh while it runs. Single user, single process, so
 * the state is just a module-level variable rather than a queue.
 */
import { open } from '../db.js';
import * as D from '../decimal.js';
import { refresh, type RefreshResult } from '../refresh.js';
import { REUSE_MINUTES } from '../runlog.js';
import { offline } from '../offline.js';
import { bucketLine } from '../movers.js';
import { changeTable } from './change.js';
import { clip } from './layout.js';
import { isH10 } from '../h10.js';
import { ENV_VAR } from '../sources.js';
import { listSep, t, tn } from '../i18n/index.js';

export interface JobState {
  running: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  progress: string;
  result: RefreshResult | null;
  error: string | null;
}

const state: JobState = {
  running: false,
  startedAt: null,
  finishedAt: null,
  progress: '',
  result: null,
  error: null,
};

export function jobState(): Readonly<JobState> {
  return state;
}

/**
 * Starts a refresh unless one is already running. Returns false if it was busy.
 * `force` also asks again for what arrived in the last few minutes.
 */
export function startRefresh(force = false): boolean {
  if (state.running) return false;
  if (offline()) {
    state.error = t('FENHAO_OFFLINE 已設定：不抓報價與匯率');
    state.finishedAt = Date.now();
    return false;
  }
  state.running = true;
  state.startedAt = Date.now();
  state.finishedAt = null;
  state.result = null;
  state.error = null;
  state.progress = t('抓取台股名錄與報價…');

  void (async () => {
    try {
      const r = await refresh({ force });
      state.result = r;
      state.progress = '';
    } catch (e) {
      state.error = e instanceof Error ? e.message : String(e);
    } finally {
      state.running = false;
      state.finishedAt = Date.now();
    }
  })();
  return true;
}

/** Human summary of the last run, for the header. */
export function lastRefreshLabel(): string {
  const db = open();
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'last_refresh'").get() as
      | { value: string }
      | undefined;
    if (!row) return t('尚未更新過報價');
    const then = Date.parse(row.value);
    const mins = Math.floor((Date.now() - then) / 60000);
    if (mins < 1) return t('報價 剛剛更新');
    if (mins < 60) return tn('報價 {n} 分鐘前', mins);
    const hours = Math.floor(mins / 60);
    if (hours < 24) return tn('報價 {n} 小時前', hours);
    return t('報價 {date}', { date: row.value.slice(0, 10) });
  } finally {
    db.close();
  }
}

/**
 * What a dropped connection looks like, in every word the runtime has for it.
 * `terminated` is undici's for a response stream cut off mid-flight; the rest
 * are the same event caught a layer lower.
 *
 * On its own 「terminated」 reads like a bug in the ledger, so it never travels
 * without the sentence below. Both the whole-run failure and the per-source list
 * use these -- the list did not, which is how a routine TPEx hang-up got
 * reported as a bare English word.
 */
const DROPPED = /terminated|fetch failed|ECONNRESET|ETIMEDOUT|socket hang up/i;
const droppedHint = () => t('對方網站中途斷線 —— 不是帳本的問題。已經抓到的都寫進去了，重跑一次通常就好。');

export function jobBanner(): string {
  const s = state;
  if (s.running) {
    const secs = Math.round((Date.now() - (s.startedAt ?? Date.now())) / 1000);
    return (
      `<div class="job running"><span class="spin"></span>` +
      `${t('正在更新報價與匯率…')} <span class="dim">${tn('{n} 秒', secs)}</span>` +
      `<span class="dim tiny">${t('頁面會自動重新整理，可以先去做別的事')}</span></div>`
    );
  }
  if (s.error) {
    return (
      `<div class="job bad">${t('更新失敗：{error}', { error: esc(s.error) })}` +
      (DROPPED.test(s.error) ? `<br><span class="tiny">${droppedHint()}</span>` : '') +
      '</div>'
    );
  }
  // Ten minutes, not one. A count can be read at a glance and dismissed; a list
  // of forty holdings cannot, and the banner is the only place it exists.
  if (s.result && s.finishedAt && Date.now() - s.finishedAt < 600_000) {
    const r = s.result;
    const failed = r.failed.length ? ` · <span class="warnish">${tn('{n} 檔失敗', r.failed.length)}</span>` : '';
    const line =
      t('已更新：報價 {quoted} 檔 · 匯率 {fx} 組 · 債券 {bonds} 檔', { quoted: r.quoted, fx: r.fx, bonds: r.bonds.updated }) +
      (r.rates?.invented ? t(' · 參考利率是示範資料，不更新') : r.rates ? tn(' · 參考利率 {n} 天', r.rates.observed + r.rates.estimated) : '') +
      failed +
      (r.change ? `<br><span class="tiny">${t('淨資產變化：{line}', { line: esc(bucketLine(r.change)) })}</span>` : '');
    return (
      `<div class="job good jobfold"><details class="rf"><summary>${line}</summary>` +
      refreshDetail(r) +
      `</details></div>` +
      (r.reused
        ? `<form method="post" action="/refresh" class="job tiny"><input type="hidden" name="force" value="1">` +
          `${tn('{n} 項在 {minutes} 分鐘內剛抓過，這次沒有重抓。', r.reused, { minutes: REUSE_MINUTES })} <button type="submit">${t('全部重抓')}</button></form>`
        : '') +
      (r.untraded.length
        ? `<div class="job tiny">${t('當天沒有成交，沿用上次的收盤價：{list}', { list: r.untraded.map((u) => `${esc(u.name)}${u.date ? t('（{date}）', { date: esc(u.date) }) : ''}`).join(listSep()) })}</div>`
        : '') +
      (r.change ? `<div class="job tiny"><b>${t('為什麼變了')}</b>${changeTable(r.change)}</div>` : '') +
      // The CLI always said this; the page did not, so the day both feeds lagged
      // looked like an ordinary successful refresh.
      r.lagging
        .map(
          (l) =>
            `<div class="job tiny">${t('{board} 名錄還停在 {feed}，最近交易日是 {expected}', { board: esc(l.board), feed: esc(l.feedDate), expected: esc(l.expected) })}` +
            (l.yahooOff ? `${t('，Yahoo 未啟用，沿用名錄收盤')}</div>` : `${tn('，{n} 檔改用 Yahoo 取當日收盤', l.fellBack)}</div>`),
        )
        .join('') +
      // Not failures -- nothing was requested -- so not in the red list. Still
      // said every time: a price that silently stops moving is the thing to avoid.
      (r.disabled.length
        ? `<div class="job tiny">${t('<b>價格來源未啟用</b>（非官方來源預設關閉，價格停在最後一次取得的日期）：')}` +
          r.disabled
            .map(
              (d) =>
                `${esc(d.label)} ${tn('{n} 項', d.subjects.length)}` +
                `<span class="dim">${t('（{list}）', { list: esc(d.subjects.slice(0, 3).join(listSep())) + (d.subjects.length > 3 ? t(' 等') : '') })}</span>`,
            )
            .join(t('；')) +
          `<br>${t('要啟用，設定 <code>{env}={codes}</code>（或 <code>all</code>）後重新啟動。', { env: ENV_VAR, codes: esc(r.disabled.map((d) => d.source).join(',')) })}</div>`
        : '') +
      // The hint goes under the list once, not once per row: four throttled bonds
      // would otherwise say the same sentence four times. This branch used to say
      // nothing at all, which is why 「台股名錄：terminated」 arrived bare -- the
      // explanation existed, but only on the whole-run error path above.
      (r.failed.length
        ? `<div class="job bad tiny">${r.failed.map((f) => t('{name}：{error}', { name: esc(f.name), error: esc(f.error) })).join(t('　'))}` +
          (r.failed.some((f) => DROPPED.test(f.error)) ? `<br>${droppedHint()}` : '') +
          '</div>'
        : '')
    );
  }
  return '';
}

/** Signed percentage move, or null when there is nothing to compare against. */
function move(now: string, was: string | null): D.Dec | null {
  if (was === null) return null;
  const a = D.parse(now);
  const b = D.parse(was);
  if (b === D.ZERO) return null;
  return D.div(D.mul(a - b, D.parse('100')), b);
}

function pct(v: D.Dec | null): string {
  if (v === null) return `<span class="dim">${t('新')}</span>`;
  if (v === D.ZERO) return '<span class="dim">—</span>';
  const cls = v > D.ZERO ? 'up' : 'down';
  // A -400 move on 12,345,678 formats to "-0.00%", which reads as zero wearing a
  // minus sign. Say it is below the resolution instead of printing a rounded lie.
  const rounded = D.format(v, 2);
  if (rounded === '0.00' || rounded === '-0.00')
    return `<span class="${cls}">${v > D.ZERO ? '+' : '−'}&lt;0.01%</span>`;
  return `<span class="${cls}">${v > D.ZERO ? '+' : ''}${rounded}%</span>`;
}

/** Sort key: biggest mover first, unmoved and unknown last. */
function magnitude(v: D.Dec | null): bigint {
  if (v === null) return -1n;
  return v < D.ZERO ? -v : v;
}

/**
 * What the whole run added up to.
 *
 * The per-security list says which holding moved; it does not say whether the
 * book went up or down, and adding 50 rows in four currencies by eye is not a
 * thing anyone does. Assets and liabilities are shown separately because they
 * move for different reasons -- a repriced bond is not a mortgage mark arriving.
 */
function netWorthDelta(r: RefreshResult): string {
  const { before, after } = r.netWorth;
  const line = (label: string, b: D.Dec, a: D.Dec): string => {
    const d = a - b;
    // Against the magnitude, so a liability growing more negative reads as a
    // rise in debt rather than as a fall.
    const mag = b < D.ZERO ? -b : b;
    const pc = mag === D.ZERO ? null : D.div(D.mul(d, D.parse('100')), mag);
    return (
      `<tr><td>${label}</td>` +
      `<td class="num dim tiny">${D.format(b, 0)}</td>` +
      `<td class="num">${D.format(a, 0)}</td>` +
      `<td class="num">${d === D.ZERO ? '<span class="dim">—</span>' : `<span class="${d > D.ZERO ? 'up' : 'down'}">${d > D.ZERO ? '+' : ''}${D.format(d, 0)}</span>`}</td>` +
      `<td class="num">${pct(pc)}</td></tr>`
    );
  };
  // Rule 4 of CLAUDE.md: if a currency lost its rate during this run, the totals
  // either side are not comparable and saying "net worth fell" would be a lie.
  const broke = r.netWorth.unconvertedAfter > r.netWorth.unconvertedBefore;
  return (
    `<tr><th colspan="5">${t('總資產變化')}</th></tr>` +
    `<tr class="dim tiny"><td></td><td class="num">${t('刷新前')}</td><td class="num">${t('刷新後')}</td>` +
    `<td class="num">${t('差額')}</td><td class="num">%</td></tr>` +
    line(t('資產'), before.assets, after.assets) +
    line(t('負債'), before.liabilities, after.liabilities) +
    line(`<b>${t('淨資產')}</b>`, before.total, after.total) +
    (broke
      ? `<tr><td colspan="5" class="neg tiny">${t('⚠ 這次有幣別掉了匯率（{before} → {after} 種），上面的差額不完整，不要當成真的漲跌。', { before: r.netWorth.unconvertedBefore, after: r.netWorth.unconvertedAfter })}</td></tr>`
      : '')
  );
}

function refreshDetail(r: RefreshResult): string {
  const rows: string[] = [netWorthDelta(r)];

  const quotes = r.quotes
    .map((q) => ({ ...q, m: move(q.price, q.previous) }))
    .sort((a, b) => (magnitude(b.m) > magnitude(a.m) ? 1 : magnitude(b.m) < magnitude(a.m) ? -1 : 0));
  if (quotes.length) {
    rows.push(
      `<tr><th colspan="4">${tn('報價 {n} 檔', quotes.length)}</th></tr>` +
        quotes
          .map(
            (q) =>
              `<tr><td>${clip(q.name, 16)}</td>` +
              `<td class="dim tiny sym">${esc(q.symbol)}</td>` +
              `<td class="num">${esc(q.price)} <span class="dim tiny">${esc(q.currency)}</span></td>` +
              `<td class="num">${pct(q.m)}</td></tr>`,
          )
          .join(''),
    );
  }

  const fx = r.fxQuotes
    .map((f) => ({ ...f, m: move(f.rate, f.previous) }))
    .sort((a, b) => (magnitude(b.m) > magnitude(a.m) ? 1 : magnitude(b.m) < magnitude(a.m) ? -1 : 0));
  if (fx.length) {
    rows.push(
      `<tr><th colspan="4">${tn('匯率 {n} 組', fx.length)}</th></tr>` +
        fx
          .map(
            (f) =>
              `<tr><td>${esc(f.currency)} / ${esc(r.baseCurrency ?? 'TWD')}</td>` +
              `<td class="dim tiny sym" title="${esc(f.source)}">${esc(f.date)}${isH10(f.source) ? ' H.10' : ''}</td>` +
              `<td class="num">${esc(f.rate)}</td>` +
              `<td class="num">${pct(f.m)}</td></tr>`,
          )
          .join(''),
    );
  }

  if (rows.length === 1) rows.push(`<tr><td colspan="5" class="dim tiny">${t('這次沒有抓到任何報價。')}</td></tr>`);
  return `<div class="rfwrap"><table class="rft">${rows.join('')}</table></div>`;
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
