/**
 * Which quote sources a refresh may use.
 *
 * Two kinds, kept apart on purpose:
 *
 *   official   -- TWSE and TPEx OpenAPI, the Federal Reserve
 *                 Board's H.10 file (the default FX source), the US Treasury's
 *                 daily yields. Published as open data for
 *                 machine use. Always on (unless `FENHAO_OFFLINE` is set).
 *   unofficial -- Yahoo Finance, FT fund pages, public.com bond pages,
 *                 bluegamma. Public web pages or undocumented endpoints, not
 *                 APIs offered for this purpose. Off unless named in
 *                 `FENHAO_UNOFFICIAL_QUOTES` (comma-separated ids, or `all`).
 *
 * A disabled source is never a zero. Every fetcher for an unofficial source
 * calls `requireSource()` first and throws `SourceDisabledError` before any
 * request leaves the machine; the refresh records the holding as "source
 * disabled" rather than failed, its last stored price (if any) keeps its own
 * date, and the pages that show prices say why the price is not moving.
 */

import type { DB } from './db.js';
import * as D from './decimal.js';
import { shareCounts } from './networth.js';
import { baseCurrency } from './base-currency.js';
import { h10Covers } from './h10.js';
import { offline } from './offline.js';
import { listSep, t, tn } from './i18n/index.js';

export type UnofficialSource = 'yahoo' | 'ft' | 'public' | 'bluegamma';

// Getters, so the text follows the locale of the request that reads it.
export const UNOFFICIAL_SOURCES: Record<UnofficialSource, { readonly label: string; readonly usedFor: string }> = {
  yahoo: {
    label: 'Yahoo Finance',
    get usedFor() {
      return t('美股、港股報價、當日匯率（預設用官方的聯準會 H.10）、歷史價格、除息紀錄');
    },
  },
  ft: {
    get label() {
      return t('FT 基金頁');
    },
    get usedFor() {
      return t('境外基金淨值');
    },
  },
  public: {
    get label() {
      return t('public.com 債券頁');
    },
    get usedFor() {
      return t('債券市價');
    },
  },
  bluegamma: {
    label: 'bluegamma',
    get usedFor() {
      return t('10 年期 SOFR 交換利率');
    },
  },
};

export const ENV_VAR = 'FENHAO_UNOFFICIAL_QUOTES';

const IDS = Object.keys(UNOFFICIAL_SOURCES) as UnofficialSource[];

let warned = false;

/** The unofficial sources enabled by `FENHAO_UNOFFICIAL_QUOTES`, read on every call. */
export function enabledUnofficial(): Set<UnofficialSource> {
  const raw = (process.env[ENV_VAR] ?? '').toLowerCase();
  const names = raw.split(/[\s,]+/).filter(Boolean);
  if (names.includes('all')) return new Set(IDS);
  const out = new Set<UnofficialSource>();
  const unknown: string[] = [];
  for (const n of names) {
    if ((IDS as string[]).includes(n)) out.add(n as UnofficialSource);
    else if (n !== 'none') unknown.push(n);
  }
  if (unknown.length && !warned) {
    warned = true;
    console.warn(`${ENV_VAR}: unknown source ${unknown.join(', ')} (known: ${IDS.join(', ')}, all)`);
  }
  return out;
}

export function sourceEnabled(id: UnofficialSource): boolean {
  return enabledUnofficial().has(id);
}

export class SourceDisabledError extends Error {
  constructor(readonly source: UnofficialSource) {
    super(disabledReason(source));
    this.name = 'SourceDisabledError';
  }
}

/** One sentence for the UI: what is off and how to turn it on. */
export function disabledReason(id: UnofficialSource): string {
  return t('價格來源未啟用：{source} 是非官方來源，預設關閉（設定 {env}={id} 啟用）', { source: UNOFFICIAL_SOURCES[id].label, env: ENV_VAR, id });
}

/** Throws before any request is made when `id` is not enabled. */
export function requireSource(id: UnofficialSource): void {
  if (!sourceEnabled(id)) throw new SourceDisabledError(id);
}

export function isSourceDisabled(e: unknown): e is SourceDisabledError {
  return e instanceof SourceDisabledError;
}

/**
 * The unofficial source a security's `quote_source` depends on, or null for the
 * official boards and manual prices. TW listings use the official bulk feeds;
 * Yahoo only stands in for them when a feed lags, which is optional.
 */
export function feedFor(quoteSource: string): UnofficialSource | null {
  if (quoteSource === 'yahoo') return 'yahoo';
  if (quoteSource === 'ft') return 'ft';
  return null;
}

/** The disabled source a security's price would need, or null when it can be fetched. */
export function disabledFeedFor(sec: {
  quote_source: string;
  quote_symbol: string | null;
  auto_quote: number;
}): UnofficialSource | null {
  if (!sec.auto_quote || !sec.quote_symbol) return null;
  const f = feedFor(sec.quote_source);
  return f && !sourceEnabled(f) ? f : null;
}

export interface DisabledNeed {
  source: UnofficialSource;
  label: string;
  reason: string;
  /** Held securities (and structured-note underlyings) that would be quoted from it. */
  holdings: string[];
  /** Currencies whose rate to TWD would come from it. */
  currencies: string[];
  /** Bonds with a quote page on it. */
  bonds: string[];
  /** Reference-rate series that would come from it. */
  series: string[];
}

/**
 * What in this ledger needs a source that is switched off, grouped by source.
 * Empty when every source the ledger would use is enabled (or none is needed),
 * and in offline mode.
 */
export function disabledNeeds(db: DB): DisabledNeed[] {
  const enabled = enabledUnofficial();
  // Offline mode fetches nothing at all and says so itself; listing sources as
  // "disabled" on top of that would name the wrong reason.
  if (enabled.size === IDS.length || offline()) return [];
  const out = new Map<UnofficialSource, DisabledNeed>();
  const need = (id: UnofficialSource) => {
    let n = out.get(id);
    if (!n) {
      n = { source: id, label: UNOFFICIAL_SOURCES[id].label, reason: disabledReason(id), holdings: [], currencies: [], bonds: [], series: [] };
      out.set(id, n);
    }
    return n;
  };

  const held = new Set<number>();
  for (const m of shareCounts(db).values()) for (const [sid, q] of m) if (q !== D.ZERO) held.add(sid);
  const underlying = new Set(
    (db.prepare('SELECT DISTINCT symbol FROM structured_underlyings').all() as Array<{ symbol: string }>).map((r) => r.symbol),
  );
  for (const s of db
    .prepare('SELECT id, name, quote_source, quote_symbol, auto_quote FROM securities ORDER BY name')
    .all() as Array<{ id: number; name: string; quote_source: string; quote_symbol: string | null; auto_quote: number }>) {
    if (!held.has(s.id) && !(s.quote_symbol && underlying.has(s.quote_symbol))) continue;
    const f = disabledFeedFor(s);
    if (f) need(f).holdings.push(s.name);
  }

  if (!enabled.has('yahoo')) {
    const cur = db
      .prepare(
        `SELECT DISTINCT currency AS c FROM accounts UNION SELECT DISTINCT currency FROM securities ORDER BY 1`,
      )
      .all() as Array<{ c: string }>;
    // The Fed's H.10 rates (official, on by default) cover the major currencies;
    // only the rest still depend on Yahoo.
    const base = baseCurrency(db);
    for (const { c } of cur) if (c !== base && !h10Covers(c, base)) need('yahoo').currencies.push(c);
  }
  if (!enabled.has('public')) {
    for (const b of db
      .prepare(
        `SELECT a.name FROM bond_terms b JOIN accounts a ON a.id = b.account_id
          WHERE b.quote_url IS NOT NULL ORDER BY a.name`,
      )
      .all() as Array<{ name: string }>)
      need('public').bonds.push(b.name);
  }
  if (!enabled.has('bluegamma')) {
    const ra = db.prepare("SELECT COUNT(*) AS n FROM structured_products WHERE kind = 'range_accrual'").get() as { n: number };
    if (ra.n && !isInventedSeries(db, 'USD_SOFR_CMS_10Y')) need('bluegamma').series.push('USD SOFR CMS 10Y');
  }
  return [...out.values()];
}

/**
 * A reference series the demo ledger made up (`source = 'demo'`). No source may
 * extend it: a market rate next to invented ones, or an estimate calibrated on
 * them, would look like an observation and be neither.
 */
export function isInventedSeries(db: DB, series: string): boolean {
  return db.prepare("SELECT 1 FROM reference_rates WHERE series = ? AND source = 'demo' LIMIT 1").get(series) !== undefined;
}

/** "3 檔持股、匯率 USD、HKD" -- what a disabled source is holding back. */
export function needSummary(n: DisabledNeed): string {
  const parts: string[] = [];
  if (n.holdings.length) parts.push(tn('{n} 檔持股', n.holdings.length));
  if (n.currencies.length) parts.push(t('匯率 {list}', { list: n.currencies.join(listSep()) }));
  if (n.bonds.length) parts.push(tn('{n} 檔債券市價', n.bonds.length));
  if (n.series.length) parts.push(t('參考利率 {list}', { list: n.series.join(listSep()) }));
  return parts.join(listSep());
}

/**
 * How long a source gets to answer, body included. Node waits five minutes for the
 * first byte on its own, and one silent host then holds up the whole refresh.
 */
export const FETCH_TIMEOUT_MS = 20_000;

/** `fetch` that gives up after FETCH_TIMEOUT_MS. Every request to a quote source goes through it. */
export function fetchInTime(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
}

/** A request that ran out of time, or an error wrapped around one. Asking again costs the same wait. */
export function isTimeout(e: unknown): boolean {
  return e instanceof Error && (e.name === 'TimeoutError' || isTimeout(e.cause));
}

/**
 * An error as one line for the refresh log. Node's fetch reports every network-level
 * failure as "fetch failed" and keeps the reason (ECONNRESET, UND_ERR_CONNECT_TIMEOUT,
 * ENOTFOUND...) in `cause`, which is what tells a flaky host from a blocked one.
 */
export function errorText(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  // The wrapper's message already holds the text below, plus the host.
  if (isTimeout(e.cause)) return e.message;
  if (isTimeout(e)) return tn('{n} 秒內沒有回應', FETCH_TIMEOUT_MS / 1000);
  const c = (e as { cause?: unknown }).cause as { code?: string; message?: string } | undefined;
  const why = c?.code ?? c?.message;
  return why && !e.message.includes(why) ? `${e.message} (${why})` : e.message;
}
