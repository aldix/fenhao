/**
 * UI language: gettext-style, with the Traditional Chinese source text as the key.
 *
 *   t('已記下 {n} 筆', { n })        zh-TW: the key, interpolated; en: the English entry
 *   tn('{n} 筆', n)                  the same, with an English singular/plural pair
 *   tc('field', '帳戶')               the same word in a context that needs its own English
 *   N_('總覽')                        marks a key in a table built at load time; call t() when rendering
 *
 * A missing English entry falls back to the Chinese text, so an untranslated
 * string is visible but never breaks a page. The catalogue is one file per
 * source module (`i18n/en/<module>.json`, found by `catalog.ts`): adding one is a
 * new file and nothing else, so work on different modules never conflicts.
 *
 * The locale is request-scoped (AsyncLocalStorage): the server reads the ledger's
 * `meta.ui_locale` and runs each request inside `withLocale`, so engine code
 * (health items, notes, errors) can call t() without a parameter threaded
 * through every function. Outside a request (CLI, tests) it is zh-TW unless
 * `setDefaultLocale` says otherwise. Anything cached that holds text must have
 * the locale in its key: `ledgerMemo` (memo.ts) adds it to every key.
 *
 * Interpolation replaces `{name}` only for names present in `vars`; any other
 * brace is left alone, so a key that happens to contain one is unchanged. Values
 * are inserted as given: a key may contain HTML, and so may its translation, and
 * the caller escapes user text before passing it in, as it did before.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { catalog } from './catalog.js';

export const LOCALES = ['zh-TW', 'en'] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = 'zh-TW';
/** How each locale names itself, for the language picker. */
export const LOCALE_NAMES: Record<Locale, string> = { 'zh-TW': '繁體中文', en: 'English' };

/** A translation: a string, or an English singular/plural pair for tn(). */
export type Entry = string | { one: string; other: string };
export type Dict = Record<string, Entry>;
export type Vars = Record<string, string | number | bigint>;

export function isLocale(v: unknown): v is Locale {
  return typeof v === 'string' && (LOCALES as readonly string[]).includes(v);
}

const als = new AsyncLocalStorage<Locale>();
let fallback: Locale = DEFAULT_LOCALE;

/** The locale of the current request, else the process default. */
export function locale(): Locale {
  return als.getStore() ?? fallback;
}

/** Run `fn` (and everything async it starts) in a locale. */
export function withLocale<T>(l: Locale, fn: () => T): T {
  return als.run(l, fn);
}

/** The locale outside any request: CLI scripts and tests. */
export function setDefaultLocale(l: Locale): void {
  fallback = l;
}

function fill(s: string, vars?: Vars): string {
  if (!vars) return s;
  return s.replace(/\{(\w+)\}/g, (m, k: string) => (Object.hasOwn(vars, k) ? String(vars[k]) : m));
}

/** An empty translation (a stub `npm run i18n:missing -- --stub` wrote) counts as missing. */
function lookup(zh: string): Entry | undefined {
  const l = locale();
  return l === 'zh-TW' ? undefined : catalog(l).get(zh);
}

/** Translate a Chinese source string into the current locale. */
export function t(zh: string, vars?: Vars): string {
  const e = lookup(zh);
  if (!e) return fill(zh, vars);
  return fill(typeof e === 'string' ? e : e.other, vars);
}

/**
 * The same Chinese word translated differently by context: 帳戶 is "Accounts"
 * as a nav tab and "Account" as a form field. The dictionary key is
 * `context|zh` ("field|帳戶"); without such an entry the plain key is used.
 */
export function tc(context: string, zh: string, vars?: Vars): string {
  const l = locale();
  const e = l === 'zh-TW' ? undefined : catalog(l).get(`${context}|${zh}`);
  if (!e) return t(zh, vars);
  return fill(typeof e === 'string' ? e : e.other, vars);
}

/**
 * A count. Chinese has no plural, so the key is one string; the English entry
 * may be `{ one, other }`. `{n}` is filled with `n` unless `vars` sets it
 * (to pass a formatted number, say).
 */
export function tn(zh: string, n: number | bigint, vars?: Vars): string {
  const all = { n, ...vars };
  const e = lookup(zh);
  if (!e) return fill(zh, all);
  if (typeof e === 'string') return fill(e, all);
  return fill(Number(n) === 1 ? e.one : e.other, all);
}

/** Marks a key in data built at module load (nav labels, tables); translate it with t() when rendering. */
export function N_(zh: string): string {
  return zh;
}

/** `<html lang>` for the current locale. zh-TW keeps the value the pages always had. */
export function htmlLang(): string {
  return locale() === 'en' ? 'en' : 'zh-Hant';
}

/**
 * The separator between list items in running text: 、 in Chinese, a comma in English.
 * The same as t('、'), named so call sites read as what they are.
 */
export function listSep(): string {
  return locale() === 'en' ? ', ' : '、';
}

/**
 * Strings for the page script (web/static/app.js), as a data- attribute.
 * The script keeps the Chinese text as its default, so nothing is emitted in
 * zh-TW and those pages stay exactly as they were; in other locales the
 * attribute carries the translated strings, keyed by the Chinese text.
 * `esc` is the HTML attribute escaper (charts.ts), passed in to keep this
 * module free of web imports.
 */
export function jsMessages(keys: string[], esc: (s: string) => string): string {
  if (locale() === 'zh-TW') return '';
  const out: Record<string, string> = {};
  for (const k of keys) out[k] = t(k);
  return ` data-i18n="${esc(JSON.stringify(out))}"`;
}
