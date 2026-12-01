/**
 * The web passcode and the session secret, as stored on disk.
 *
 * ## Passcode: a scrypt hash, never the passcode itself
 *
 * `$LEDGER_HOME/.passcode` holds one line:
 *
 *     scrypt$1$N=32768,r=8,p=1[,weak=1]$<salt, base64url>$<key, base64url>
 *
 * A file that holds anything else is a passcode typed in by hand (the old
 * format, and still how a Docker entrypoint or a person sets one): the server
 * hashes it on start, rewrites the file atomically (temp file, 0600, rename)
 * and logs that it did. `weak=1` records that the passcode was shorter than
 * MIN_PASSCODE_LENGTH; such a passcode keeps working, and /health says so.
 * Setting a new one (`npm run passcode`, 設定 page) refuses short ones.
 *
 * `LEDGER_PASSCODE` still works and wins over the file. It is hashed in memory
 * at start with a salt derived from the session secret, so the same passcode
 * gives the same record across restarts and sessions survive a restart.
 *
 * Verification derives the key with the record's own parameters and compares
 * with timingSafeEqual.
 *
 * ## Session secret
 *
 * `$LEDGER_HOME/.session-secret`: 32 random bytes (hex), generated once with
 * mode 0600 and never derived from the passcode. Session cookies are MACed
 * with it (web/auth.ts). Replacing it signs every device out (設定 → 登出所有裝置).
 */
import { createHash, createHmac, randomBytes, scrypt as scryptCb, scryptSync, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { APP_DIR, statePath } from './paths.js';
import { t } from './i18n/index.js';

/** Shortest passcode accepted when one is set. Existing shorter ones still work (flagged). */
export const MIN_PASSCODE_LENGTH = 8;

/** 2^15 x 8 x 128 bytes = 32 MiB per derivation, about 50-100 ms: once per login. */
const PARAMS = { N: 32768, r: 8, p: 1 } as const;
const KEYLEN = 32;
const MAXMEM = 64 * 1024 * 1024;

export interface PasscodeRecord {
  N: number;
  r: number;
  p: number;
  weak: boolean;
  salt: Buffer;
  key: Buffer;
}

/** `$LEDGER_HOME/.passcode`, or the old `app/.passcode` if only that one exists. */
export function passcodeFile(): string {
  return statePath('.passcode', join(APP_DIR, '.passcode'));
}

/** `$LEDGER_HOME/.session-secret`, next to the passcode file. */
export function sessionSecretFile(): string {
  return join(dirname(passcodeFile()), '.session-secret');
}

const b64 = (b: Buffer) => b.toString('base64url');

export function formatRecord(r: PasscodeRecord): string {
  return `scrypt$1$N=${r.N},r=${r.r},p=${r.p}${r.weak ? ',weak=1' : ''}$${b64(r.salt)}$${b64(r.key)}`;
}

/** A stored record, or null when the text is not one (a hand-typed passcode). */
export function parseRecord(line: string): PasscodeRecord | null {
  const m = /^scrypt\$1\$([A-Za-z0-9=,]+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/.exec(line.trim());
  if (!m) return null;
  const opts = new Map(m[1]!.split(',').map((kv) => kv.split('=') as [string, string]));
  const N = Number(opts.get('N'));
  const r = Number(opts.get('r'));
  const p = Number(opts.get('p'));
  // Bounds keep a tampered file from asking for gigabytes of memory per login.
  if (!Number.isInteger(N) || N < 1024 || N > 1 << 20 || (N & (N - 1)) !== 0) return null;
  if (!Number.isInteger(r) || r < 1 || r > 32 || !Number.isInteger(p) || p < 1 || p > 16) return null;
  const salt = Buffer.from(m[2]!, 'base64url');
  const key = Buffer.from(m[3]!, 'base64url');
  if (salt.length < 16 || key.length !== KEYLEN) return null;
  return { N, r, p, weak: opts.get('weak') === '1', salt, key };
}

/** Hash a passcode. `salt` is random unless given (LEDGER_PASSCODE, see above). */
export function hashPasscode(passcode: string, salt: Buffer = randomBytes(16)): PasscodeRecord {
  const key = scryptSync(passcode.normalize('NFC'), salt, KEYLEN, { ...PARAMS, maxmem: MAXMEM });
  return { ...PARAMS, weak: [...passcode].length < MIN_PASSCODE_LENGTH, salt, key };
}

/** Constant-time check of a typed passcode against a record (async: scrypt runs off the event loop). */
export function verifyPasscode(given: string, r: PasscodeRecord): Promise<boolean> {
  return new Promise((resolve) => {
    scryptCb(given.trim().normalize('NFC'), r.salt, KEYLEN, { N: r.N, r: r.r, p: r.p, maxmem: MAXMEM }, (err, key) => {
      resolve(!err && key.length === r.key.length && timingSafeEqual(key, r.key));
    });
  });
}

/**
 * Identifies the passcode without revealing it: a hash of the stored record.
 * The session MAC includes it, so changing the passcode ends every session.
 */
export function fingerprint(r: PasscodeRecord): string {
  return createHash('sha256').update(formatRecord(r)).digest('hex').slice(0, 32);
}

/** Write a file atomically with mode 0600: temp file next to it, then rename. */
function writePrivate(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
  chmodSync(path, 0o600);
}

/** The session secret, created on first use. */
export function sessionSecret(file = sessionSecretFile()): Buffer {
  if (existsSync(file)) {
    const hex = readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(hex)) return Buffer.from(hex, 'hex');
    throw new Error(`${file} is not a session secret (64 hex characters); delete it to have a new one made (signs every device out)`);
  }
  return rotateSessionSecret(file);
}

/** A new session secret: every session cookie issued so far stops working. */
export function rotateSessionSecret(file = sessionSecretFile()): Buffer {
  const secret = randomBytes(32);
  writePrivate(file, secret.toString('hex') + '\n');
  return secret;
}

export interface LoadedPasscode {
  record: PasscodeRecord;
  source: 'env' | 'file';
  /** True when a hand-typed file was converted to a hash during this load. */
  migrated: boolean;
}

/**
 * The passcode in force, or null when none is set. A hand-typed `.passcode`
 * is replaced by its hash here (the only place that writes it besides
 * `setPasscode`); `migrate: false` reads without writing (health checks, stdio).
 */
export function loadPasscode(opts: { file?: string; migrate?: boolean; secret?: () => Buffer } = {}): LoadedPasscode | null {
  const file = opts.file ?? passcodeFile();
  const env = process.env.LEDGER_PASSCODE?.trim();
  if (env) {
    const stored = parseRecord(env);
    if (stored) return { record: stored, source: 'env', migrated: false };
    // Deterministic salt, so the record (and the session fingerprint) is stable across restarts.
    const secret = (opts.secret ?? sessionSecret)();
    const salt = createHmac('sha256', secret).update('LEDGER_PASSCODE salt').digest().subarray(0, 16);
    return { record: hashPasscode(env, salt), source: 'env', migrated: false };
  }
  if (!existsSync(file)) return null;
  const line = readFileSync(file, 'utf8').split('\n')[0]!.trim();
  if (!line) return null;
  const stored = parseRecord(line);
  if (stored) return { record: stored, source: 'file', migrated: false };
  if (line.startsWith('scrypt$')) throw new Error(`${file}: unreadable passcode hash; set a new passcode with \`npm run passcode\``);
  const record = hashPasscode(line);
  if (opts.migrate === false) return { record, source: 'file', migrated: false };
  writePrivate(file, formatRecord(record) + '\n');
  return { record, source: 'file', migrated: true };
}

/** What /health and the settings page say about the passcode, without writing anything. */
export function passcodeStatus(): { set: boolean; source: 'env' | 'file' | null; weak: boolean } {
  try {
    const env = process.env.LEDGER_PASSCODE?.trim();
    if (env) return { set: true, source: 'env', weak: parseRecord(env)?.weak ?? [...env].length < MIN_PASSCODE_LENGTH };
    const file = passcodeFile();
    if (!existsSync(file)) return { set: false, source: null, weak: false };
    const line = readFileSync(file, 'utf8').split('\n')[0]!.trim();
    if (!line) return { set: false, source: null, weak: false };
    return { set: true, source: 'file', weak: parseRecord(line)?.weak ?? [...line].length < MIN_PASSCODE_LENGTH };
  } catch {
    return { set: false, source: null, weak: false };
  }
}

/** Refusal text for a new passcode, or null when it is acceptable. */
export function passcodeProblem(passcode: string): string | null {
  const p = passcode.trim();
  if ([...p].length < MIN_PASSCODE_LENGTH) return t('通行碼至少要 {n} 個字', { n: MIN_PASSCODE_LENGTH });
  if (/[\r\n]/.test(passcode)) return t('通行碼不能有換行');
  return null;
}

/** Store a new passcode as a hash. Refuses short ones; refuses when LEDGER_PASSCODE is in charge. */
export function setPasscode(passcode: string, file = passcodeFile()): { ok: true; record: PasscodeRecord } | { ok: false; error: string } {
  if (process.env.LEDGER_PASSCODE?.trim()) return { ok: false, error: t('通行碼由環境變數 LEDGER_PASSCODE 設定，請改那裡') };
  const problem = passcodeProblem(passcode);
  if (problem) return { ok: false, error: problem };
  const record = hashPasscode(passcode.trim());
  writePrivate(file, formatRecord(record) + '\n');
  return { ok: true, record };
}

/** Remove the passcode file (only allowed while serving on loopback; the server checks that at start). */
export function removePasscode(file = passcodeFile()): boolean {
  if (!existsSync(file)) return false;
  unlinkSync(file);
  return true;
}
