/**
 * Where the instance's state lives.
 *
 * Everything that belongs to one person's ledger rather than to the code --
 * the database, the passcode, the access log, statements and import files,
 * backups, seed files -- sits under one directory, `LEDGER_HOME`. It defaults
 * to `app/data/` (gitignored); point it anywhere else to keep personal data
 * outside the checkout entirely.
 *
 *   $LEDGER_HOME/ledger.sqlite      the ledger (LEDGER_DB still overrides)
 *   $LEDGER_HOME/acemoney.sqlite    AceMoney import, written by tools/convert.py
 *   $LEDGER_HOME/.passcode          web passcode, as a scrypt hash (LEDGER_PASSCODE overrides)
 *   $LEDGER_HOME/.session-secret    key for session cookies (only with a passcode)
 *   $LEDGER_HOME/access.log         one line per web request
 *   $LEDGER_HOME/export/            statements, broker reports, AceMoney exports
 *   $LEDGER_HOME/backups/           `npm run backup` snapshots (BACKUP_DIR overrides)
 *   $LEDGER_HOME/seed/*.json        personal seed data (see seedfile.ts)
 *
 * Older checkouts kept these in the source tree (`app/ledger.sqlite`,
 * `app/.passcode`, `export/` and `acemoney.sqlite` at the repo root). When
 * LEDGER_HOME is not set, a file found only at its old place keeps being used
 * there, with a one-line warning saying where to move it. Nothing is ever moved
 * or deleted automatically. An explicit LEDGER_HOME never falls back: it means
 * "everything is here".
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The `app/` directory of this checkout. */
export const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
/** The repository root (parent of `app/`). */
export const REPO_DIR = join(APP_DIR, '..');

/** Root of the instance's private data. Read on every call, so tests can switch it. */
export function ledgerHome(): string {
  const env = process.env.LEDGER_HOME;
  return env ? resolve(env) : join(APP_DIR, 'data');
}

const warned = new Set<string>();

/**
 * `$LEDGER_HOME/<rel>`, or the pre-LEDGER_HOME location `legacy` when only
 * that one exists and LEDGER_HOME was left at its default.
 */
export function statePath(rel: string, legacy: string | null = null): string {
  const target = join(ledgerHome(), rel);
  if (legacy && !process.env.LEDGER_HOME && !existsSync(target) && existsSync(legacy)) {
    if (!warned.has(legacy)) {
      warned.add(legacy);
      console.warn(`⚠  using old location ${legacy}; move it to ${target} (LEDGER_HOME) when convenient`);
    }
    return legacy;
  }
  return target;
}

/** The directory of statements, broker reports and AceMoney exports. */
export function exportDir(): string {
  return statePath('export', join(REPO_DIR, 'export'));
}

/**
 * Default backup location: `$LEDGER_HOME/backups/`. Set BACKUP_DIR to a synced
 * folder (iCloud Drive, Google Drive, ...) to get the snapshots off this disk --
 * those sync a *finished* file safely, which is exactly what a live database is not.
 *
 * Before LEDGER_HOME, the default was an `acemoney-backup` folder in iCloud
 * Drive, Google Drive or the home directory. If one of those already exists
 * and LEDGER_HOME is at its default, it keeps being used (with a warning), so
 * the existing snapshot rotation is not split across two places.
 */
function defaultBackupDir(): string {
  const target = statePath('backups');
  if (process.env.LEDGER_HOME || existsSync(target)) return target;
  const legacy = [
    join(homedir(), 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'acemoney-backup'),
    join(homedir(), 'Google Drive', 'acemoney-backup'),
    join(homedir(), 'acemoney-backup'),
  ].find((c) => existsSync(c));
  if (!legacy) return target;
  console.warn(`⚠  backing up to old location ${legacy}; set BACKUP_DIR to keep it, or move it to ${target}`);
  return legacy;
}

/** Where snapshots go: BACKUP_DIR, else the default above. Read on every call. */
export function backupDir(): string {
  return process.env.BACKUP_DIR || defaultBackupDir();
}
