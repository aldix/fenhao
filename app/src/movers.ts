/**
 * Why net worth moved across a quote refresh.
 *
 * The answer to 「股票跌了，資產怎麼反而變多」 is often currency: when much of
 * net worth is foreign, a small move in USD/TWD outweighs a bad day on the
 * Taiwan board. The banner showed the total and a list of quotes, and every time
 * the split had to be worked out by hand.
 *
 * The split is exact, not estimated. For each position, between two snapshots:
 *
 *   Δbase = native_before × (rate_after − rate_before)     ← 匯率
 *         + (native_after − native_before) × rate_after     ← 價格
 *
 * which sums back to after.base − before.base with nothing left over, so the
 * buckets always add up to the change in the total. A refresh writes no
 * transactions, so native only moves with prices and marks.
 */
import * as D from './decimal.js';
import type { NetWorth, Position } from './networth.js';
import { locale, N_, t } from './i18n/index.js';

export interface ChangeBucket {
  label: string;
  kind: 'fx' | 'market';
  /** Base currency, as a decimal string so the summary survives JSON in `meta`. */
  amount: string;
}

export interface ChangeMover {
  name: string;
  label: string;
  amount: string;
}

export interface ChangeSummary {
  at: string;
  before: string;
  after: string;
  buckets: ChangeBucket[];
  /** Biggest price moves by position, either sign. FX moves are not listed per account. */
  movers: ChangeMover[];
  /** Caveats a reader needs before trusting the split: intraday quotes, lagging feeds. */
  notes: string[];
}

/**
 * Which market a price move belongs to. Currency stands in for exchange on equity accounts.
 *
 * The label is the Chinese key, in every locale: it is stored in
 * `meta.last_refresh_change`, and `bucketLabel` translates it when rendered, so a
 * stored summary reads in the language of the page that shows it.
 */
export function marketLabel(assetClass: string, currency: string): string {
  switch (assetClass) {
    case 'equity':
      return currency === 'TWD' ? N_('台股') : currency === 'USD' ? N_('美股') : currency === 'HKD' ? N_('港股') : N_('其他股票');
    case 'fund':
      return N_('基金');
    case 'bond':
      return N_('債券');
    case 'structured':
      return N_('結構型商品');
    case 'insurance':
      return N_('保險');
    case 'pension':
      return N_('退休金');
    case 'loan':
      return N_('貸款');
    case 'real_estate':
      return N_('不動產');
    default:
      return N_('其他');
  }
}

/** A stored bucket label (a market key or 「USD 匯率」) in the current locale. */
export function bucketLabel(label: string): string {
  const fx = /^([A-Z]{3}) 匯率$/.exec(label);
  return fx ? t('{currency} 匯率', { currency: fx[1]! }) : t(label);
}

const key = (p: Position): string => `${p.accountId ?? ''}|${p.account}`;

export function summarizeChange(
  before: NetWorth,
  after: NetWorth,
  fxBefore: Map<string, D.Dec>,
  fxAfter: Map<string, D.Dec>,
  notes: string[] = [],
): ChangeSummary {
  const buckets = new Map<string, { kind: 'fx' | 'market'; amount: D.Dec }>();
  const add = (label: string, kind: 'fx' | 'market', v: D.Dec) => {
    if (v === D.ZERO) return;
    const b = buckets.get(label) ?? { kind, amount: D.ZERO };
    b.amount += v;
    buckets.set(label, b);
  };
  const movers: Array<{ name: string; label: string; amount: D.Dec }> = [];
  const prior = new Map(before.positions.map((p) => [key(p), p]));
  const seen = new Set<string>();

  for (const p of after.positions) {
    const k = key(p);
    seen.add(k);
    const b = prior.get(k);
    const ra = fxAfter.get(p.currency);
    const rb = fxBefore.get(p.currency);
    const label = marketLabel(p.assetClass, p.currency);
    // A rate missing on either side cannot be split; the whole move goes to the
    // market bucket rather than being dropped, so the buckets still add up.
    if (!ra || !rb) {
      add(label, 'market', p.base - (b?.base ?? D.ZERO));
      continue;
    }
    const nb = b?.native ?? D.ZERO;
    const fxPart = D.mul(nb, ra - rb);
    const mkt = p.base - (b?.base ?? D.ZERO) - fxPart;
    // Zero for the base currency (its rate is 1 on both sides), so it never gets a bucket.
    add(N_('{currency} 匯率').replace('{currency}', p.currency), 'fx', fxPart);
    add(label, 'market', mkt);
    if (mkt !== D.ZERO) movers.push({ name: p.account, label, amount: mkt });
  }
  for (const [k, b] of prior) if (!seen.has(k)) add(marketLabel(b.assetClass, b.currency), 'market', -b.base);

  const mag = (v: D.Dec) => (v < D.ZERO ? -v : v);
  const one = D.parse('1');
  return {
    at: new Date().toISOString(),
    before: D.toString(before.total, 2),
    after: D.toString(after.total, 2),
    buckets: [...buckets]
      .filter(([, b]) => mag(b.amount) >= one)
      .sort(([, x], [, y]) => (mag(y.amount) > mag(x.amount) ? 1 : -1))
      .map(([label, b]) => ({ label, kind: b.kind, amount: D.toString(b.amount, 2) })),
    movers: movers
      .filter((m) => mag(m.amount) >= one)
      .sort((x, y) => (mag(y.amount) > mag(x.amount) ? 1 : -1))
      .slice(0, 8)
      .map((m) => ({ name: m.name, label: m.label, amount: D.toString(m.amount, 2) })),
    notes,
  };
}

/** One line for a header or a terminal: 「匯率 +12.5 萬 · 台股 −3.0 萬」. */
export function bucketLine(s: ChangeSummary, max = 5): string {
  const fx = s.buckets.filter((b) => b.kind === 'fx');
  const fxTotal = D.sum(fx.map((b) => D.parse(b.amount)));
  const parts: Array<{ label: string; v: D.Dec }> = [];
  if (fx.length) parts.push({ label: t('匯率'), v: fxTotal });
  for (const b of s.buckets.filter((x) => x.kind === 'market')) parts.push({ label: bucketLabel(b.label), v: D.parse(b.amount) });
  const mag = (v: D.Dec) => (v < D.ZERO ? -v : v);
  return parts
    .sort((a, b) => (mag(b.v) > mag(a.v) ? 1 : -1))
    .slice(0, max)
    .map((p) => `${p.label} ${signedWan(p.v)}`)
    .join(' · ');
}

/** 「+29.1 萬」 / 「−3,312」 — 萬 above ten thousand, whole dollars below. */
export function signedWan(v: D.Dec): string {
  const neg = v < D.ZERO;
  const a = neg ? -v : v;
  const sign = neg ? '−' : '+';
  if (locale() === 'en') {
    // 「+291.0 K」 / 「+1.2 M」: the same one decimal, in thousands and millions.
    if (a >= D.parse('1000000')) return `${sign}${D.format(D.div(a, D.parse('1000000')), 1)} M`;
    if (a >= D.parse('10000')) return `${sign}${D.format(D.div(a, D.parse('1000')), 1)} K`;
    return `${sign}${D.format(a, 0)}`;
  }
  if (a >= D.parse('10000')) return `${sign}${D.format(D.div(a, D.parse('10000')), 1)} 萬`; // i18n-ignore: the Chinese unit, English is above
  return `${sign}${D.format(a, 0)}`;
}
