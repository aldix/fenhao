/**
 * Server-rendered SVG charts.
 *
 * No chart library and no build step: every figure here is a string of SVG
 * generated from the same data the CLI uses. That keeps the app a single Node
 * process with one dependency, and means a chart can never disagree with the
 * table beside it.
 *
 * Colours come from the validated categorical palette and are referenced as CSS
 * custom properties, so light and dark swap in one place. Slot order is fixed --
 * a series keeps its hue when a filter changes the series count.
 */
import * as D from '../decimal.js';
import { locale, t } from '../i18n/index.js';

export const SERIES_SLOTS = 8;

export interface Point {
  x: string;
  y: number;
}

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const fmt = (n: number, dp = 0): string =>
  n.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });

export const fmtDec = (d: D.Dec, dp = 0): string => D.format(d, dp);

/**
 * Compact axis labels: 5,300,000 -> 530萬 in Chinese (萬 = 10^4, 億 = 10^8),
 * 5.3M in English (K, M, B). Display only; never fed back into a sum.
 */
export function compact(n: number): string {
  const a = Math.abs(n);
  const cut = (v: number, dp: number) => v.toFixed(dp).replace(/\.0$/, '');
  if (locale() === 'en') {
    if (a >= 1e9) return cut(n / 1e9, 1) + 'B';
    if (a >= 1e6) return cut(n / 1e6, a >= 1e8 ? 0 : 1) + 'M';
    if (a >= 1e4) return cut(n / 1e3, a >= 1e5 ? 0 : 1) + 'K';
    return fmt(n);
  }
  // i18n-ignore-start: the Chinese units, used only outside English (above)
  if (a >= 1e8) return cut(n / 1e8, 1) + '億';
  if (a >= 1e4) return cut(n / 1e4, a >= 1e6 ? 0 : 1) + '萬';
  // i18n-ignore-end
  return fmt(n);
}

function niceTicks(min: number, max: number, count = 5): number[] {
  if (min === max) return [min];
  const span = max - min;
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm >= 7.5 ? 10 : norm >= 3.5 ? 5 : norm >= 1.5 ? 2 : 1) * mag;
  const out: number[] = [];
  for (let t = Math.ceil(min / step) * step; t <= max + step * 0.001; t += step) out.push(t);
  return out;
}

export interface AreaSeries {
  name: string;
  points: Point[];
  slot?: number;
}

/**
 * Line/area chart with a crosshair tooltip.
 *
 * The hover layer is a set of invisible full-height columns rather than
 * per-point hit targets, so the pointer never has to find an 8px dot.
 */
export function lineChart(
  series: AreaSeries[],
  opts: {
    height?: number;
    id: string;
    zeroBaseline?: boolean;
    format?: (n: number) => string;
    /** Horizontal reference, e.g. average cost against a price series. */
    refLine?: { value: number; label: string };
    /** More than one reference, e.g. a structured note's knock-out and strike. */
    refLines?: Array<{ value: number; label: string }>;
    /**
     * Vertical marks, e.g. where a holding was bought and sold.
     *
     * `at` is a fractional index into the x domain, so a trade that happened
     * between two quote points lands proportionally between them rather than
     * snapping to the nearest one. The caller owns that arithmetic because only
     * it knows the real dates behind the axis labels.
     */
    marks?: Array<{ at: number; kind: 'buy' | 'sell'; label: string }>;
  } = { id: 'c' },
): string {
  const h = opts.height ?? 260;
  const w = 1000;
  // Y labels sit inside the plot, just above their gridline, rather than in a
  // left gutter. The SVG scales to the container, so a fixed gutter that fits
  // "2500萬" on desktop cannot also fit it once the font is scaled up for
  // mobile -- putting the label inside removes the width constraint entirely.
  const pad = { t: 16, r: 8, b: 30, l: 8 };
  const xs = series[0]?.points.map((p) => p.x) ?? [];
  if (!xs.length) return `<p class="empty">${t('沒有資料')}</p>`;
  const all = series.flatMap((s) => s.points.map((p) => p.y));
  const refs = [...(opts.refLine ? [opts.refLine] : []), ...(opts.refLines ?? [])];
  for (const r of refs) all.push(r.value);
  let lo = Math.min(...all);
  let hi = Math.max(...all);
  if (opts.zeroBaseline !== false) lo = Math.min(lo, 0);
  if (lo === hi) hi = lo + 1;
  const ticks = niceTicks(lo, hi);
  lo = Math.min(lo, ticks[0] ?? lo);
  hi = Math.max(hi, ticks[ticks.length - 1] ?? hi);

  const px = (i: number) => pad.l + (i / Math.max(1, xs.length - 1)) * (w - pad.l - pad.r);
  const py = (v: number) => pad.t + (1 - (v - lo) / (hi - lo)) * (h - pad.t - pad.b);
  const f = opts.format ?? compact;

  const grid = ticks
    .map(
      (t) =>
        `<line x1="${pad.l}" x2="${w - pad.r}" y1="${py(t).toFixed(1)}" y2="${py(t).toFixed(1)}" class="grid"/>` +
        `<text x="${pad.l + 2}" y="${(py(t) - 5).toFixed(1)}" class="axis" text-anchor="start">${esc(f(t))}</text>`,
    )
    .join('');

  // Label every Nth tick plus the final one -- but drop the final label when it
  // would land on top of its neighbour, which is what happens whenever the
  // series length is not a clean multiple of the stride.
  const everyN = Math.max(1, Math.ceil(xs.length / 12));
  const lastI = xs.length - 1;
  const lastCollides = lastI % everyN !== 0 && lastI % everyN < everyN * 0.6;
  const xlabels = xs
    .map((x, i) => {
      const show = i === lastI ? !lastCollides || xs.length === 1 : i % everyN === 0 && !(lastCollides && lastI - i < everyN * 0.6);
      if (!show) return '';
      // Labels thin out in two steps as the screen narrows, because the viewBox
      // font has to grow to stay legible and twelve labels stop fitting. `sec`
      // drops every other one below 820px; `sec2` keeps only every fourth below
      // 560px. Without the second step a curve of many years still renders
      // "2009-072012-07" on a phone -- six labels in 375px, running together.
      // The first and last are never thinned: they are the range.
      const nth = Math.round(i / everyN);
      const edge = i === lastI || i === 0;
      const sec = edge ? '' : `${nth % 2 === 1 ? ' sec' : ''}${nth % 4 !== 0 ? ' sec2' : ''}`;
      return `<text x="${px(i).toFixed(1)}" y="${h - 8}" class="axis${sec}" text-anchor="${i === lastI ? 'end' : i === 0 ? 'start' : 'middle'}">${esc(x)}</text>`;
    })
    .join('');

  const paths = series
    .map((s, si) => {
      const slot = (s.slot ?? si) % SERIES_SLOTS;
      const d = s.points.map((p, i) => `${i ? 'L' : 'M'}${px(i).toFixed(1)},${py(p.y).toFixed(1)}`).join('');
      const area =
        `${d}L${px(s.points.length - 1).toFixed(1)},${py(Math.max(0, lo)).toFixed(1)}` +
        `L${px(0).toFixed(1)},${py(Math.max(0, lo)).toFixed(1)}Z`;
      return (
        (series.length === 1 ? `<path d="${area}" class="area s${slot}"/>` : '') +
        `<path d="${d}" class="line s${slot}"/>`
      );
    })
    .join('');

  const ref = refs
    .map(
      (r) =>
        `<line x1="${pad.l}" x2="${w - pad.r}" y1="${py(r.value).toFixed(1)}" ` +
        `y2="${py(r.value).toFixed(1)}" class="refline"/>` +
        `<text x="${w - pad.r - 4}" y="${(py(r.value) - 6).toFixed(1)}" class="axis reftext" ` +
        `text-anchor="end">${esc(r.label)}</text>`,
    )
    .join('');

  // Buys and sells. Shape carries the meaning and colour only reinforces it:
  // a triangle up for a buy, down for a sell, so the two stay distinguishable
  // in greyscale and to anyone who cannot separate the hues.
  const marks = (opts.marks ?? [])
    .map((m) => {
      const x = pad.l + (m.at / Math.max(1, xs.length - 1)) * (w - pad.l - pad.r);
      const top = pad.t;
      const bot = h - pad.b;
      const cls = m.kind === 'buy' ? 'mk-buy' : 'mk-sell';
      const tri =
        m.kind === 'buy'
          ? `${x.toFixed(1)},${(bot - 9).toFixed(1)} ${(x - 5).toFixed(1)},${bot.toFixed(1)} ${(x + 5).toFixed(1)},${bot.toFixed(1)}`
          : `${x.toFixed(1)},${bot.toFixed(1)} ${(x - 5).toFixed(1)},${(bot - 9).toFixed(1)} ${(x + 5).toFixed(1)},${(bot - 9).toFixed(1)}`;
      return (
        `<g class="mark ${cls}">` +
        `<line x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${top}" y2="${bot.toFixed(1)}"/>` +
        `<polygon points="${tri}"/>` +
        `<title>${esc(m.label)}</title></g>`
      );
    })
    .join('');

  const zero = lo < 0 && hi > 0 ? `<line x1="${pad.l}" x2="${w - pad.r}" y1="${py(0)}" y2="${py(0)}" class="zero"/>` : '';

  const cols = xs
    .map((x, i) => {
      const cw = (w - pad.l - pad.r) / Math.max(1, xs.length - 1);
      const vals = series.map((s) => `${esc(s.name)}: ${f(s.points[i]?.y ?? 0)}`).join(' · ');
      return (
        `<g class="hov"><rect x="${(px(i) - cw / 2).toFixed(1)}" y="${pad.t}" width="${cw.toFixed(1)}" ` +
        `height="${h - pad.t - pad.b}" fill="transparent"/>` +
        `<line x1="${px(i).toFixed(1)}" x2="${px(i).toFixed(1)}" y1="${pad.t}" y2="${h - pad.b}" class="cross"/>` +
        series
          .map((s, si) => `<circle cx="${px(i).toFixed(1)}" cy="${py(s.points[i]?.y ?? 0).toFixed(1)}" r="4" class="dot s${(s.slot ?? si) % SERIES_SLOTS}"/>`)
          .join('') +
        `<title>${esc(x)}\n${vals}</title></g>`
      );
    })
    .join('');

  return `<svg viewBox="0 0 ${w} ${h}" class="chart" preserveAspectRatio="none" role="img" id="${esc(opts.id)}">
    ${grid}${zero}${marks}${ref}${paths}${xlabels}${cols}</svg>`;
}

export interface Slice {
  label: string;
  value: number;
  slot?: number;
}

/**
 * Donut. Segments carry a 2px surface gap so adjacent fills never touch, and
 * every slice is labelled in the legend -- hue alone never carries identity.
 */
/** Ring size, centre, stroke and radius; the overview's script draws past months with the same. */
export function donutGeometry(size = 200): { size: number; r: number; stroke: number; rr: number } {
  const r = size / 2;
  const stroke = 26;
  return { size, r, stroke, rr: r - stroke / 2 - 2 };
}

export function donut(slices: Slice[], opts: { size?: number; centre?: string; sub?: string } = {}): string {
  const { size, r, stroke, rr } = donutGeometry(opts.size);
  const total = slices.reduce((a, s) => a + Math.max(0, s.value), 0);
  if (total <= 0) return `<p class="empty">${t('沒有資料')}</p>`;
  const circ = 2 * Math.PI * rr;
  let acc = 0;
  const arcs = slices
    .map((s, i) => {
      const frac = Math.max(0, s.value) / total;
      const len = Math.max(0, frac * circ - 2);
      const seg =
        `<circle cx="${r}" cy="${r}" r="${rr}" fill="none" stroke-width="${stroke}" ` +
        `class="arc s${(s.slot ?? i) % SERIES_SLOTS}" stroke-dasharray="${len.toFixed(2)} ${(circ - len).toFixed(2)}" ` +
        `stroke-dashoffset="${(-acc * circ).toFixed(2)}" transform="rotate(-90 ${r} ${r})">` +
        `<title>${esc(s.label)}: ${(frac * 100).toFixed(1)}%</title></circle>`;
      acc += frac;
      return seg;
    })
    .join('');
  const centre = opts.centre
    ? `<text x="${r}" y="${r - 2}" class="donut-value" text-anchor="middle">${esc(opts.centre)}</text>` +
      (opts.sub ? `<text x="${r}" y="${r + 16}" class="donut-sub" text-anchor="middle">${esc(opts.sub)}</text>` : '')
    : '';
  return `<svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" class="donut">${arcs}${centre}</svg>`;
}

export function legend(items: Array<{ label: string; detail?: string; slot: number; href?: string }>): string {
  return (
    '<ul class="legend">' +
    items
      .map(
        (i) =>
          `<li><span class="swatch s${i.slot % SERIES_SLOTS}"></span><span class="lg-label">` +
          (i.href ? `<a href="${esc(i.href)}">${esc(i.label)}</a>` : esc(i.label)) +
          '</span>' +
          (i.detail ? `<span class="lg-detail">${esc(i.detail)}</span>` : '') +
          '</li>',
      )
      .join('') +
    '</ul>'
  );
}

/** Horizontal bars: rounded data-end, anchored to the baseline. */
export function bars(
  rows: Array<{ label: string; value: number; note?: string; slot?: number; flag?: string; href?: string }>,
  opts: { format?: (n: number) => string; max?: number } = {},
): string {
  if (!rows.length) return `<p class="empty">${t('沒有資料')}</p>`;
  const f = opts.format ?? compact;
  const max = opts.max ?? Math.max(...rows.map((r) => Math.abs(r.value)), 1);
  return (
    '<div class="bars">' +
    rows
      .map((r) => {
        const pct = (Math.abs(r.value) / max) * 100;
        return (
          `<div class="bar-row"><div class="bar-label">` +
          (r.href ? `<a href="${esc(r.href)}">${esc(r.label)}</a>` : esc(r.label)) +
          '</div>' +
          `<div class="bar-track"><div class="bar-fill s${(r.slot ?? 0) % SERIES_SLOTS}${r.value < 0 ? ' down' : ''}" ` +
          `style="width:${pct.toFixed(2)}%"></div></div>` +
          `<div class="bar-value">${esc(f(r.value))}</div>` +
          `<div class="bar-note">${esc(r.note ?? '')}${r.flag ? `<span class="flag">${esc(r.flag)}</span>` : ''}</div></div>`
        );
      })
      .join('') +
    '</div>'
  );
}

/** Stacked columns for composition-over-time. */
export function stackedColumns(
  categories: string[],
  rows: Array<{ x: string; values: number[] }>,
  opts: { height?: number } = {},
): string {
  const h = opts.height ?? 220;
  const w = 1000;
  const pad = { t: 10, r: 8, b: 30, l: 8 };
  if (!rows.length) return `<p class="empty">${t('沒有資料')}</p>`;
  const cw = (w - pad.l - pad.r) / rows.length;
  const body = rows
    .map((row, ri) => {
      const total = row.values.reduce((a, b) => a + Math.max(0, b), 0) || 1;
      let y = pad.t;
      const x = pad.l + ri * cw + 2;
      const segs = row.values
        .map((v, ci) => {
          const sh = (Math.max(0, v) / total) * (h - pad.t - pad.b);
          if (sh <= 0) return '';
          const rect =
            `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${(cw - 4).toFixed(1)}" ` +
            `height="${Math.max(0, sh - 2).toFixed(1)}" class="seg s${ci % SERIES_SLOTS}">` +
            `<title>${esc(row.x)} ${esc(categories[ci] ?? '')}: ${((v / total) * 100).toFixed(0)}%</title></rect>`;
          y += sh;
          return rect;
        })
        .join('');
      const label = `<text x="${(x + cw / 2 - 2).toFixed(1)}" y="${h - 8}" class="axis${
        ri % 2 === 1 || rows.length > 20 ? ' sec' : ''
      }" text-anchor="middle">${esc(row.x)}</text>`;
      return segs + label;
    })
    .join('');
  return `<svg viewBox="0 0 ${w} ${h}" class="chart" preserveAspectRatio="none">${body}</svg>`;
}

/**
 * Pages carry no inline script (the CSP refuses it): a confirm dialog is a
 * `data-confirm="${esc(question)}"` attribute on the form, read by
 * /static/app.js. The text is only ever HTML-escaped into an attribute and read
 * back with getAttribute, so a quote or newline in user text never reaches a
 * JavaScript parser (the old onsubmit handlers needed a second, JS-level escape).
 */
export { esc };
