import { esc } from './charts.js';
import { THEME_DARK, THEME_LIGHT } from './pwa.js';
import { assetUrl } from './assets.js';
import { N_, htmlLang, t, tc } from '../i18n/index.js';

/**
 * Free text (a payee, a comment, a bill name) in a slot that has room for one
 * short line.
 *
 * The whole text goes into the page and CSS cuts it at `em` wide with an
 * ellipsis; hovering shows all of it. Cutting the string instead
 * (`.slice(0, 14)`) chops by characters, not width, drops the ellipsis that says
 * something is missing, splits pairs (「薪資 (Demo Co.」) and, applied after
 * escaping, can split an HTML entity in half.
 */
export function clip(text: string, em: number): string {
  return `<span class="clip" style="max-width:${em}em" title="${esc(text)}">${esc(text)}</span>`;
}

export interface NavItem {
  href: string;
  label: string;
  /**
   * Where it sits in the header. `primary` items are tabs; the rest are under
   * 更多, in their group. Nineteen tabs did not fit a 1280px header (匯出 and
   * half of 報表 were cut off) and scrolled off a phone with no sign of it.
   */
  group: NavGroup;
}

export type NavGroup = 'primary' | 'record' | 'assets' | 'analysis';

export const NAV_GROUPS: Array<{ key: Exclude<NavGroup, 'primary'>; label: string }> = [
  { key: 'record', label: N_('記帳與資料') },
  { key: 'assets', label: N_('資產') },
  { key: 'analysis', label: N_('分析') },
];

export const NAV: NavItem[] = [
  { href: '/', label: N_('總覽'), group: 'primary' },
  { href: '/new', label: N_('記一筆'), group: 'primary' },
  { href: '/accounts', label: N_('帳戶'), group: 'primary' },
  { href: '/transactions', label: N_('交易'), group: 'primary' },
  { href: '/portfolio', label: N_('投資'), group: 'primary' },
  { href: '/recurring', label: N_('週期'), group: 'primary' },
  { href: '/spending', label: N_('收支'), group: 'primary' },
  { href: '/report', label: N_('報表'), group: 'primary' },
  { href: '/quick', label: N_('快速記帳'), group: 'record' },
  { href: '/cards', label: N_('信用卡'), group: 'record' },
  { href: '/import', label: N_('匯入'), group: 'record' },
  { href: '/export', label: N_('匯出'), group: 'record' },
  { href: '/agents', label: N_('AI 代理'), group: 'record' },
  { href: '/roles', label: N_('分類角色'), group: 'record' },
  { href: '/settings', label: N_('設定'), group: 'record' },
  { href: '/curve', label: N_('淨值'), group: 'assets' },
  { href: '/allocation', label: N_('配置'), group: 'assets' },
  { href: '/bonds', label: N_('債券'), group: 'assets' },
  { href: '/structured', label: N_('結構型'), group: 'assets' },
  { href: '/income', label: N_('配息'), group: 'assets' },
  { href: '/loans', label: N_('貸款'), group: 'assets' },
  { href: '/property', label: N_('不動產'), group: 'assets' },
  { href: '/insurance', label: N_('保單'), group: 'assets' },
  { href: '/pension', label: N_('退休金'), group: 'assets' },
  { href: '/prices', label: N_('人工報價'), group: 'assets' },
  { href: '/health', label: N_('帳本健康度'), group: 'analysis' },
  { href: '/xray', label: N_('體檢'), group: 'analysis' },
  { href: '/tax', label: N_('稅務'), group: 'analysis' },
];

/**
 * The header's tabs and the 更多 menu.
 *
 * The menu is a native `<details>`: it opens and closes with no script, by
 * keyboard too. A few lines in the page script only close it on an outside
 * click or Escape. It sits outside the scrolling tab strip, so on a phone it is
 * always on screen, and there its panel also lists the primary tabs -- every
 * destination is two taps away without scrolling the strip.
 */
function navHtml(path: string, due: number | undefined): string {
  const link = (n: NavItem) => {
    // Nothing posts on its own, so the only thing stopping a due payment from
    // being forgotten is seeing it from whatever page you happen to be on.
    const badge = n.href === '/recurring' && due ? `<span class="navdot">${due}</span>` : '';
    return `<a href="${n.href}"${n.href === path ? ' aria-current="page"' : ''}>${esc(t(n.label))}${badge}</a>`;
  };
  const primary = NAV.filter((n) => n.group === 'primary');
  const inMore = NAV.find((n) => n.group !== 'primary' && n.href === path);
  const section = (label: string, items: NavItem[], cls = '') =>
    `<div class="more-group${cls}"><div class="more-h">${esc(label)}</div>${items.map(link).join('')}</div>`;
  return `<nav aria-label="${t('主選單')}"><div class="tabs">${primary.map(link).join('')}</div>
  <details class="more" id="navmore">
    <summary${inMore ? ' class="here"' : ''}>${inMore ? esc(t(inMore.label)) : t('更多')}<span class="caret" aria-hidden="true">⌄</span></summary>
    <div class="more-panel">
      ${section(tc('nav', '常用'), primary, ' more-primary')}
      ${NAV_GROUPS.map((g) => section(t(g.label), NAV.filter((n) => n.group === g.key))).join('')}
    </div>
  </details></nav>`;
}

/**
 * Page shell.
 *
 * The stylesheet and the page script are same-origin files (/static/app.css,
 * /static/app.js, served by assets.ts with a content hash in the URL), so the
 * CSP can refuse inline script and inline <style>. Colours are the validated data-viz palette exposed as roles, with the
 * dark values declared under both the OS media query and the `data-theme` stamp
 * so the toggle wins in both directions.
 */
export function page(opts: {
  /** Prefills the header search box so a result page keeps its own query. */
  q?: string;
  title: string;
  path: string;
  body: string;
  asOf?: string;
  banner?: string;
  polling?: boolean;
  /** Count for the 週期 tab: bills that have come due and are not posted yet. */
  due?: number;
}): string {
  // i18n-ignore: the Chinese in this literal is an HTML comment; the visible text below is wrapped
  return `<!doctype html>
<html lang="${htmlLang()}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<!-- 算盤，墨黑紙白，跟頁面同一組顏色。內嵌而非另開 /favicon.svg 路由，跟整份
     CSS 一樣直接寫在 head 裡；深色模式時黑白對調，否則黑底在深色分頁列上看不見。 -->
<link rel="icon" href="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2032%2032'%3E%3Cstyle%3E.b{fill:%230b0b0b}.f{fill:%23f9f9f7}@media(prefers-color-scheme:dark){.b{fill:%23f9f9f7}.f{fill:%230b0b0b}}%3C/style%3E%3Crect%20class='b'%20width='32'%20height='32'%20rx='7'/%3E%3Cg%20class='f'%3E%3Crect%20x='7'%20y='6'%20width='2'%20height='20'%20rx='1'/%3E%3Crect%20x='15'%20y='6'%20width='2'%20height='20'%20rx='1'/%3E%3Crect%20x='23'%20y='6'%20width='2'%20height='20'%20rx='1'/%3E%3Crect%20x='5'%20y='14.5'%20width='22'%20height='2.4'%20rx='1.2'/%3E%3Crect%20x='4.6'%20y='8'%20width='6.8'%20height='3.4'%20rx='1.7'/%3E%3Crect%20x='20.6'%20y='8'%20width='6.8'%20height='3.4'%20rx='1.7'/%3E%3Crect%20x='12.6'%20y='19.4'%20width='6.8'%20height='3.4'%20rx='1.7'/%3E%3Crect%20x='20.6'%20y='19.4'%20width='6.8'%20height='3.4'%20rx='1.7'/%3E%3C/g%3E%3C/svg%3E">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<meta name="theme-color" content="${THEME_LIGHT}" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="${THEME_DARK}" media="(prefers-color-scheme: dark)">
<meta name="apple-mobile-web-app-title" content="${t('分毫')}">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<title>${esc(t(opts.title))} · ${t('分毫')}</title>
${opts.polling ? '<meta http-equiv="refresh" content="4">' : ''}
<link rel="stylesheet" href="${assetUrl('/static/app.css')}">
</head>
<body>
<header class="top"><div class="top-in">
  <a href="/" class="brand" title="Fenhao">${t('分毫')}</a>
  <form method="post" action="/refresh" class="refresh-form">
    <button type="submit" title="${t('更新報價與匯率')}"${opts.polling ? ' disabled' : ''}>
      <span class="rf-icon">↻</span><span class="rf-label">${esc(opts.asOf ?? '')}</span>
    </button>
  </form>
  <form method="get" action="/search" class="topsearch" role="search">
    <input type="search" name="q" placeholder="${t('搜尋')}" aria-label="${t('搜尋整本帳')}"
      value="${esc(opts.q ?? '')}">
  </form>
  ${navHtml(opts.path, opts.due)}
  <button class="theme" id="tt" title="${t('切換深淺色')}">◐</button>
</div></header>
<main>${opts.banner ?? ''}${opts.body}</main>
<script src="${assetUrl('/static/app.js')}"></script>
</body></html>`;
}

/**
 * `id` makes the card an anchor target, so a summary tile can link to it.
 *
 * Passing `collapsed` makes the card foldable and sets its starting state. It is
 * a native `<details>`, so folding costs no JavaScript and keyboard and screen
 * readers get it for free. Nothing is remembered between page loads on purpose:
 * the caller decides from the data how big the card is about to be, which is a
 * better answer than a stale preference (「全部」 can be hundreds of months,
 * 「近三個月」 is three, and you want opposite defaults for those).
 *
 * The hint span is always emitted in the folded variant, even when empty, so the
 * chevron sits hard right whether or not there is a hint to push it there.
 */
export function card(title: string, body: string, hint?: string, id?: string, collapsed?: boolean, actionHint = ''): string {
  // actionHint: the start of the hint that is about a control the static demo removes; it goes, the rest stays.
  const head = `<h2>${esc(title)}</h2>${
    actionHint ? `<span class="hint"><span data-static-omit>${esc(actionHint)}</span>${esc(hint ?? '')}</span>` : hint ? `<span class="hint">${esc(hint)}</span>` : ''
  }`;
  const open = `<section class="card"${id ? ` id="${esc(id)}"` : ''}>`;
  if (collapsed === undefined) return `${open}<header>${head}</header>${body}</section>`;
  return (
    `${open}<details class="fold"${collapsed ? '' : ' open'}>` +
    `<summary><h2>${esc(title)}</h2><span class="hint">${hint ? esc(hint) : ''}</span></summary>` +
    `${body}</details></section>`
  );
}

export function note(html: string): string {
  return `<div class="note">${html}</div>`;
}

/**
 * Link an account name to its register.
 *
 * Every page that names an account should get there in one click -- that is the
 * question a name usually raises ("what actually went through this?").
 */
export function accountLink(id: number | null | undefined, label: string, extra = ''): string {
  const text = esc(label) + extra;
  return id ? `<a href="/account?id=${id}">${text}</a>` : text;
}

export function signClass(n: bigint | number): string {
  const v = typeof n === 'bigint' ? (n > 0n ? 1 : n < 0n ? -1 : 0) : Math.sign(n);
  return v > 0 ? 'up' : v < 0 ? 'down' : '';
}


/* Inline SVG rather than glyphs (✎ ⧉ ✕): no font dependency, so nothing can
   fall back to a tofu box on a machine where the glyph is missing. The <title>
   supplies both the hover tooltip and the accessible name, so call sites only
   have to swap their label text for rowIcon(...). */
type RowIconKind = 'edit' | 'copy' | 'delete' | 'settings' | 'post' | 'skip';
const ROW_ICONS: Record<RowIconKind, [string, string]> = {
  edit: [N_('修改'), '<path d="M11.6 2.4a1.2 1.2 0 0 1 1.7 0l.3.3a1.2 1.2 0 0 1 0 1.7L5.4 12.6l-3 1 1-3z"/>'],
  copy: [N_('複製'), '<rect x="5.8" y="5.8" width="7.7" height="7.7" rx="1.4"/>' +
                 '<path d="M10.4 3.6v-1a1.1 1.1 0 0 0-1.1-1.1H3.6a1.1 1.1 0 0 0-1.1 1.1v5.7a1.1 1.1 0 0 0 1.1 1.1h1"/>'],
  delete: [N_('刪除'), '<path d="M2.6 4.4h10.8M6 4.4V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.4"/>' +
                   '<path d="M4.1 4.4l.6 8.1a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9l.6-8.1"/>'],
  settings: [N_('設定'), '<path d="M2.5 5.2h11M2.5 10.8h11"/>' +
                     '<circle cx="6" cy="5.2" r="1.7"/><circle cx="10" cy="10.8" r="1.7"/>'],
  post: [N_('過帳'), '<path d="M8 2.6v8.2"/><path d="M4.9 7.7L8 10.8l3.1-3.1"/><path d="M2.8 13.4h10.4"/>'],
  // Skip-forward: two chevrons and a bar, the transport glyph. Deliberately not
  // an X -- skipping a period is not cancelling the schedule, and the row next
  // to it is the one that does cancel it.
  skip: [N_('跳過'), '<path d="M2.8 3.9l4.6 4.1-4.6 4.1z"/><path d="M7.8 3.9l4.6 4.1-4.6 4.1z"/>' +
                 '<path d="M13.4 3.4v9.2"/>'],
};

export function rowIcon(kind: RowIconKind, label?: string): string {
  const [fallback, body] = ROW_ICONS[kind];
  const name = label ?? t(fallback);
  return `<svg class="ric ric-${kind}" viewBox="0 0 16 16" role="img" aria-label="${name}"` +
    ` fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"` +
    ` stroke-linejoin="round"><title>${name}</title>${body}</svg>`;
}
