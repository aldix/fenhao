/**
 * Who is allowed to see the ledger.
 *
 * The server used to bind 0.0.0.0 unconditionally with no authentication of any
 * kind, which meant that opening the laptop on an office network published net
 * worth, every account balance, years of transactions, loan
 * balances and salary to anyone who scanned the port -- and, because /delete and
 * /account/delete are ordinary POSTs, let them delete it too.
 *
 * Three rules, in order of how much they matter:
 *
 *  1. HOST defaults to 127.0.0.1. The forgetful case is now the safe one.
 *  2. Binding anywhere else without a passcode is refused at startup. You cannot
 *     expose this to a network by accident, only on purpose and with a lock.
 *  3. With a passcode set, every request needs it -- including from localhost.
 *
 * Rule 3 looks stricter than necessary and is deliberate. The tempting version
 * ("skip the check for 127.0.0.1") breaks the moment a reverse proxy sits in
 * front, because the proxy connects from localhost: `tailscale serve` would hand
 * the whole ledger to anything that reached it. One rule with no exceptions is
 * shorter to read and has nowhere for a hole to hide. The cookie lasts 30 days,
 * so the cost is typing the passcode once a month per device.
 *
 * Leaving the passcode unset stays supported: with no passcode and a loopback
 * bind there is no way in from outside, so there is nothing to protect against.
 * Nothing below runs then: no session secret is created, no cookie is set.
 *
 * Storage (src/passcode.ts): the passcode is kept only as a scrypt hash, and the
 * session cookie is MACed with a random secret in $LEDGER_HOME/.session-secret,
 * not with anything derived from the passcode. The MAC covers a fingerprint of
 * the passcode record, so changing the passcode still ends every session, and
 * replacing the secret (設定 → 登出所有裝置) does the same without changing it.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  fingerprint,
  loadPasscode,
  passcodeFile,
  rotateSessionSecret,
  sessionSecret,
  setPasscode,
  verifyPasscode,
  type PasscodeRecord,
} from '../passcode.js';
import { assetUrl } from './assets.js';
import { htmlLang, t } from '../i18n/index.js';

export { passcodeFile };

const COOKIE = 'ledger_auth';
export const SESSION_DAYS = 30;
const MAX_AGE = SESSION_DAYS * 86400;

/** Addresses that mean "this machine", so binding to one exposes nothing. */
export function isLoopback(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '::ffff:127.0.0.1';
}

/** What the server checks sessions against; null when no passcode is set. */
export interface AuthState {
  record: PasscodeRecord;
  source: 'env' | 'file';
  /** The passcode record's fingerprint, mixed into every session MAC. */
  fp: string;
  secret: Buffer;
}

/**
 * Load the passcode (hashing a hand-typed `.passcode` in place) and the session
 * secret. Returns null, and creates nothing, when no passcode is set.
 */
export function loadAuth(log: (line: string) => void = console.log): AuthState | null {
  const loaded = loadPasscode();
  if (!loaded) return null;
  if (loaded.migrated) log(`  通行碼檔已改存成 scrypt 雜湊（${passcodeFile()}），原文不再保存`); // i18n-ignore: terminal output
  return { record: loaded.record, source: loaded.source, fp: fingerprint(loaded.record), secret: sessionSecret() };
}

/** `v2.<expires>.<mac>`: the MAC covers the expiry and the passcode fingerprint. */
function mac(state: AuthState, expires: number): string {
  return createHmac('sha256', state.secret).update(`v2.${expires}.${state.fp}`).digest('base64url');
}

/**
 * Whether the request reached us over HTTPS. Only a proxy can know, so
 * `X-Forwarded-Proto` is believed only with `FENHAO_TRUST_PROXY=1`; anyone can
 * send that header to a server that is reached directly.
 */
export function viaHttps(req: IncomingMessage): boolean {
  if (process.env.FENHAO_TRUST_PROXY !== '1') return false;
  const proto = req.headers['x-forwarded-proto'];
  const first = (Array.isArray(proto) ? proto[0] : proto)?.split(',')[0]?.trim().toLowerCase();
  return first === 'https';
}

/**
 * The session cookie. `SameSite=Strict`: it is not sent on a request another
 * site starts, not even a top-level link (that lands on the login page once);
 * opening the app, a bookmark or the installed PWA is not cross-site and keeps
 * it. `Secure` when the request came through an HTTPS proxy (viaHttps); on
 * plain LAN HTTP the flag would make the cookie never come back.
 */
export function makeCookie(state: AuthState, secure: boolean, now = Date.now()): string {
  const expires = now + MAX_AGE * 1000;
  return `${COOKIE}=v2.${expires}.${mac(state, expires)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${MAX_AGE}${secure ? '; Secure' : ''}`;
}

export function clearCookie(secure = false): string {
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;
}

export function cookieValid(header: string | undefined, state: AuthState, now = Date.now()): boolean {
  if (!header) return false;
  const raw = header
    .split(';')
    .map((p) => p.trim())
    .find((p) => p.startsWith(COOKIE + '='));
  if (!raw) return false;
  const [v, expires, given] = raw.slice(COOKIE.length + 1).split('.');
  const exp = Number(expires);
  // Expiry is checked here, not left to the browser's Max-Age: a copied cookie stops working too.
  if (v !== 'v2' || !Number.isSafeInteger(exp) || exp < now || exp > now + MAX_AGE * 1000 + 60_000 || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(mac(state, exp));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Constant-time passcode check (scrypt, off the event loop). */
export function passcodeMatches(given: string, state: AuthState): Promise<boolean> {
  return verifyPasscode(given, state.record);
}

/** 設定 → 登出所有裝置: a new session secret; every cookie, this one included, stops working. */
export function logoutEverywhere(state: AuthState): void {
  state.secret = rotateSessionSecret();
}

/**
 * 設定 → 通行碼: check the current one, store the new one hashed. Every other
 * session ends (the fingerprint changes); the caller re-issues this device's cookie.
 */
export async function changePasscode(
  state: AuthState,
  current: string,
  next: string,
  confirm: string,
): Promise<{ ok: boolean; error?: string; wrongCurrent?: boolean }> {
  if (state.source === 'env') return { ok: false, error: t('通行碼由環境變數 LEDGER_PASSCODE 設定，請改那裡再重新啟動') };
  if (!(await passcodeMatches(current, state))) return { ok: false, error: t('目前的通行碼不對'), wrongCurrent: true };
  if (next !== confirm) return { ok: false, error: t('兩次輸入的新通行碼不一樣') };
  const r = setPasscode(next);
  if (!r.ok) return r;
  state.record = r.record;
  state.fp = fingerprint(r.record);
  return { ok: true };
}

/**
 * Failed attempts, per source address.
 *
 * Not a real rate limiter -- it exists so a passcode short enough to type on a
 * phone cannot be walked through at network speed. Five free tries, then the
 * response is held for a second per extra attempt, capped at ten.
 */
const failures = new Map<string, number>();

export function failureDelayMs(ip: string): number {
  return Math.min(Math.max(0, (failures.get(ip) ?? 0) - 4), 10) * 1000;
}

export function noteFailure(ip: string): void {
  failures.set(ip, (failures.get(ip) ?? 0) + 1);
}

export function clearFailures(ip: string): void {
  failures.delete(ip);
}

/**
 * Login page. Deliberately not the app shell: no nav, no balances, no hint about
 * what is behind it. A page that must render before you are trusted should carry
 * nothing worth reading.
 */
export function loginPage(error?: string): string {
  return `<!doctype html>
<html lang="${htmlLang()}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>${t('分毫 Fenhao')}</title>
<link rel="icon" href="/icons/icon.svg">
<link rel="stylesheet" href="${assetUrl('/static/login.css')}">
</head>
<body>
<form method="post" action="/login">
  <h1>${t('分毫')}</h1>
  <p>${t('這台裝置需要通行碼，記住 {days} 天。', { days: SESSION_DAYS })}</p>
  <label for="p">${t('通行碼')}</label>
  <input id="p" name="passcode" type="password" autocomplete="current-password" autofocus required>
  <button type="submit">${t('進入')}</button>
  ${error ? '<p class="err">' + error + '</p>' : ''}
</form>
</body></html>`;
}
