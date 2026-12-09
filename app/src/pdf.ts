/**
 * Text out of a (possibly password-protected) PDF, through poppler's
 * `pdftotext -layout`.
 *
 * The password reaches pdftotext as a command-line argument (`-upw`): poppler
 * has no password-file or stdin option, so other local users can see it in the
 * process list while it runs (SECURITY.md, known limitations). Everywhere else
 * it is kept out of sight: never written to a file or the log, and never in an
 * error message -- Node's own "Command failed: ..." message spells out the
 * whole command line, password included, so errors here are rebuilt from the
 * exit status and poppler's stderr only.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { exportDir } from './paths.js';
import { t } from './i18n/index.js';

export function pdftotextPath(): string {
  for (const p of ['/opt/homebrew/bin/pdftotext', '/usr/local/bin/pdftotext', '/usr/bin/pdftotext'])
    if (existsSync(p)) return p;
  throw new Error(t('找不到 pdftotext（macOS：brew install poppler；Debian/Ubuntu：apt install poppler-utils）'));
}

export class PdfPasswordError extends Error {
  constructor() {
    super(t('PDF 有密碼保護，密碼不對或沒有提供'));
  }
}

/**
 * The PDF's text, or a PdfPasswordError / a plain error that names no argument.
 * `layout` is pdftotext's column-preserving text; `bbox` is its HTML word list
 * with each word's box, for files whose layout text a watermark scrambles.
 */
export type PdfMode = 'layout' | 'bbox';

export function pdfText(path: string, password?: string | null, mode: PdfMode = 'layout'): string {
  const flag = mode === 'bbox' ? '-bbox' : '-layout';
  const args = password ? ['-upw', password, flag, path, '-'] : [flag, path, '-'];
  try {
    return execFileSync(pdftotextPath(), args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    const err = e as { status?: number | null; stderr?: string | Buffer; code?: string };
    const stderr = String(err.stderr ?? '');
    if (/password/i.test(stderr)) throw new PdfPasswordError();
    if (err.code === 'ENOENT') throw new Error(t('找不到 pdftotext（brew install poppler）'));
    // stderr is poppler's own message (it never echoes the password); the
    // exception's message would.
    throw new Error(
      t('pdftotext 讀不了這個檔（結束碼 {code}）', { code: err.status ?? '?' }) +
        (stderr ? t('：{msg}', { msg: stderr.trim().split('\n')[0]!.slice(0, 200) }) : ''),
    );
  }
}

/**
 * Password files for statements: `$LEDGER_HOME/export/password` and any
 * `password<something>` next to it (one per issuer, e.g. `password-dbs`), one
 * line each. Returned as paths; the contents are read only when tried.
 */
export function passwordFiles(): string[] {
  const dir = exportDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^password/i.test(f))
    .filter((f) => {
      try {
        return statSync(join(dir, f)).isFile();
      } catch {
        return false;
      }
    })
    .sort((a, b) => (a === 'password' ? -1 : b === 'password' ? 1 : a < b ? -1 : 1))
    .map((f) => join(dir, f));
}

/**
 * Read a statement PDF: without a password first, then the typed one, then
 * each password file. Says which password file worked (its name only) so the
 * page can show it; the typed password is used for this call and forgotten.
 */
export function readPdfWithPasswords(
  path: string,
  typed?: string | null,
  mode: PdfMode = 'layout',
): { text: string; via: 'none' | 'typed' | string } {
  try {
    return { text: pdfText(path, null, mode), via: 'none' };
  } catch (e) {
    if (!(e instanceof PdfPasswordError)) throw e;
  }
  if (typed) {
    try {
      return { text: pdfText(path, typed, mode), via: 'typed' };
    } catch (e) {
      if (!(e instanceof PdfPasswordError)) throw e;
    }
  }
  for (const f of passwordFiles()) {
    const pw = readFileSync(f, 'utf8').replace(/[\r\n]/g, '');
    if (!pw) continue;
    try {
      return { text: pdfText(path, pw, mode), via: f.slice(f.lastIndexOf('/') + 1) };
    } catch (e) {
      if (!(e instanceof PdfPasswordError)) throw e;
    }
  }
  throw new PdfPasswordError();
}
