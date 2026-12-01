/**
 * Consistent database snapshots.
 *
 * Copying `ledger.sqlite` while the server is running gives you a file that may
 * be mid-write, with its WAL left behind -- a backup that restores to a corrupt
 * database is worse than no backup, because you only find out when you need it.
 *
 * `VACUUM INTO` takes a proper snapshot from inside SQLite: it is transactional,
 * safe while other connections are reading and writing, and produces a single
 * self-contained file with no WAL to carry along.
 */
import { createReadStream, createWriteStream, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { APP_DB } from './db.js';
import { backupDir } from './paths.js';

/** Keep this many snapshots; older ones are pruned. */
const KEEP = 30;

export interface BackupResult {
  path: string;
  bytes: number;
  pruned: string[];
}

export function backup(dir = backupDir()): BackupResult {
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const target = join(dir, `ledger-${stamp}.sqlite`);

  // Read-only and without migrations: a backup must never change the ledger it
  // copies. Opening it through open() once let a scheduled backup, running newer
  // code than the server, migrate the live ledger and lock the server out.
  const db = new Database(APP_DB, { readonly: true, fileMustExist: true });
  try {
    // Parameters are not allowed in VACUUM INTO, and the path is ours, not input.
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }

  const pruned: string[] = [];
  // Both extensions: snapshots taken before compression was added are still
  // there and still count against the quota.
  const snaps = readdirSync(dir)
    .filter((f) => /^ledger-.*\.sqlite(\.gz)?$/.test(f))
    .sort()
    .reverse();
  for (const old of snaps.slice(KEEP)) {
    unlinkSync(join(dir, old));
    pruned.push(old);
  }

  return { path: target, bytes: statSync(target).size, pruned };
}

/**
 * Gzip the snapshot and drop the original.
 *
 * A SQLite ledger typically compresses to under a quarter of its size, so thirty
 * dailies cost a fraction of the space -- which matters on a free iCloud tier
 * holding one file's history. Safe because `VACUUM INTO` has already produced a
 * finished, consistent file: this compresses a snapshot, never a live database.
 *
 * Restoring is `gunzip ledger-....sqlite.gz`.
 */
export async function compressSnapshot(path: string): Promise<{ path: string; bytes: number }> {
  const gz = path + '.gz';
  await pipeline(createReadStream(path), createGzip({ level: 9 }), createWriteStream(gz));
  unlinkSync(path);
  return { path: gz, bytes: statSync(gz).size };
}
