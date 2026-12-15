/**
 * `npm run try`: the synthetic demo ledger, one command, any platform.
 *
 *   npm run try                      build the demo once, then start it (offline)
 *   npm run try -- --locale en       in English (later runs keep the language;
 *                                    --locale zh-TW switches back)
 *
 * The ledger lives in one fixed folder, `<os.tmpdir()>/fenhao-try`, and nowhere
 * else: LEDGER_HOME, LEDGER_DB, BACKUP_DIR, LEDGER_PASSCODE and HOST from the
 * caller's environment are dropped, so a first visitor's `app/data` and anyone's
 * own ledger are never opened.
 *
 * Ownership is a random id stored twice: in the marker file and in the ledger's
 * `meta` table. A run reuses the folder's ledger only when both are regular
 * files and the ids match, checked read-only before anything opens the ledger
 * for writing, migrating or serving, and again after a build. Anything else
 * there -- a ledger without a marker, a marker without a ledger, a replaced
 * ledger beside an old marker, a link, a WAL / shm / journal file without its
 * ledger -- is refused and left as it is. The lock must be a regular file too.
 *
 * Building is serialised by a lock file in the folder (a crashed holder's lock
 * is taken over) and happens in a staging folder of its own; the result is
 * copied in without overwriting anything (the marker last), and a failure
 * removes only the staging folder and the files this run copied in.
 *
 * The variables are set here rather than as `VAR=x` in package.json, which
 * Windows shells do not understand. The server runs as a child process (the
 * same file `npm start` runs) so it reads them from the start; FENHAO_TRY
 * tells it to leave out the phone hint, whose `HOST=0.0.0.0 npm start` would
 * open the caller's own ledger, not this one.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { DEFAULT_LOCALE, isLocale, t, withLocale, type Locale } from './i18n/index.js';
import { ledgerLocaleAt } from './locale.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');
/** Written after the demo was built, with the id the ledger also carries. */
export const TRY_MARKER = 'fenhao-try.json';
/** SQLite's files beside a database: replayed into whatever main file appears next to them. */
const SIDECARS = ['-wal', '-shm', '-journal'];
/** The `meta` key holding the same id inside the ledger. */
export const TRY_META_KEY = 'try_id';
const LOCK = '.try-lock';
const DEFAULT_PORT = '4321';
/** How long a second run waits for the first one's build. */
const LOCK_WAIT_MS = 120_000;

/** The one folder `npm run try` uses, read on every call (tests point TMPDIR elsewhere). */
export function tryHome(): string {
  return join(tmpdir(), 'fenhao-try');
}

/** A refusal or failure: one plain sentence, no stack, exit 1. Thrown so locks are released on the way out. */
class Refusal extends Error {}

function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

const statOf = (p: string): Stats | null => {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
};

/**
 * Our folder, or a refusal: on a shared /tmp another user could have made it
 * first, or left a link to somewhere else. Created private to this user.
 */
function ensureHome(home: string): void {
  if (!existsSync(home) && !statOf(home)) mkdirSync(home, { recursive: true, mode: 0o700 });
  const st = lstatSync(home);
  const mine = typeof process.getuid !== 'function' || st.uid === process.getuid();
  if (!st.isDirectory() || st.isSymbolicLink() || !mine) throw new Refusal(t('{home} 不是這個使用者自己的資料夾，npm run try 不會用它。', { home }));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Hold the folder's build lock; waits while another live run holds it. Returns the release. */
async function lock(home: string): Promise<() => void> {
  const path = join(home, LOCK);
  const deadline = Date.now() + LOCK_WAIT_MS;
  let told = false;
  const timedOut = () => new Refusal(t('等了 {seconds} 秒，另一個 npm run try 還沒建好示範帳本。', { seconds: LOCK_WAIT_MS / 1000 }));
  for (;;) {
    // Every way round this loop passes here: none of them can spin past the deadline.
    if (Date.now() > deadline) throw timedOut();
    try {
      const fd = openSync(path, 'wx', 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(path, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    // Only a regular file is a lock this command made; a folder or a link there is left alone.
    const st = statOf(path);
    if (!st) continue; // released in between
    if (!st.isFile()) throw new Refusal(t('{path} 不是 npm run try 的鎖檔，不會動它。', { path }));
    let holder = NaN;
    try {
      holder = Number(readFileSync(path, 'utf8'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; // released in between
      throw new Refusal(t('讀不到 {path}：{error}', { path, error: (e as Error).message }));
    }
    // A run that crashed while holding it: take it over (an empty file is one being written).
    if (holder > 0 && holder !== process.pid && !alive(holder)) {
      rmSync(path, { force: true });
      continue;
    }
    if (!told) {
      console.log(`\n  ${t('另一個 npm run try 正在建立示範帳本，等它完成…')}`);
      told = true;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * What is in the folder, read-only: nothing of ours yet ('empty'), our demo
 * ('ours'), or a refusal. Nothing here opens the ledger for writing.
 */
function inspect(home: string): 'empty' | 'ours' {
  const ledger = join(home, 'ledger.sqlite');
  const marker = join(home, TRY_MARKER);
  const l = statOf(ledger);
  const m = statOf(marker);
  if (!l && !m) {
    // A WAL or journal left without its main file would be replayed into the new demo
    // (and migrated) the moment the server opened it: refuse, and leave it as it is.
    const orphan = SIDECARS.map((x) => `ledger.sqlite${x}`).find((f) => statOf(join(home, f)));
    if (orphan) throw new Refusal(t('{home} 裡有不屬於 npm run try 的帳本檔 {file}，不會建立、開啟或啟動示範帳本。', { home, file: orphan }));
    return 'empty';
  }
  const refuse = () => new Refusal(t('{home} 裡的帳本對不上 npm run try 留下的標記，不會開啟、修改或啟動它。', { home }));
  if (!l?.isFile() || !m?.isFile()) throw refuse();
  let id: unknown;
  try {
    id = (JSON.parse(readFileSync(marker, 'utf8')) as { id?: unknown }).id;
  } catch {
    throw refuse();
  }
  if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) throw refuse();
  let stored: string | undefined;
  try {
    const db = new Database(ledger, { readonly: true, fileMustExist: true });
    try {
      stored = (db.prepare('SELECT value FROM meta WHERE key = ?').get(TRY_META_KEY) as { value: string } | undefined)?.value;
    } finally {
      db.close();
    }
  } catch {
    throw refuse();
  }
  if (stored !== id) throw refuse();
  return 'ours';
}

/** Build the demo in a staging folder, then copy it in without overwriting anything. */
async function build(home: string, wanted: Locale | undefined): Promise<void> {
  const staging = mkdtempSync(join(home, '.try-build-'));
  const copied: string[] = [];
  const homeEnv = process.env.LEDGER_HOME;
  // Everything the build writes (backups, seed checks) stays in the staging folder.
  process.env.LEDGER_HOME = staging;
  try {
    const { init } = await import('./init.js');
    const { open, setMeta } = await import('./db.js');
    const { generateDemo } = await import('./demo.js');
    const id = randomBytes(16).toString('hex');
    const db = join(staging, 'ledger.sqlite');
    init(db, { locale: wanted });
    const handle = open(db);
    try {
      generateDemo(handle, { today: process.env.DEMO_TODAY || undefined });
      setMeta(handle, TRY_META_KEY, id);
      // Everything into the main file: only that file is copied.
      handle.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      handle.close();
    }
    writeFileSync(join(staging, TRY_MARKER), JSON.stringify({ synthetic: true, createdBy: 'npm run try', id, created: new Date().toISOString() }, null, 2) + '\n');
    // The marker last: until it is in place, the ledger is not reused. A sidecar that
    // appeared since the folder was inspected refuses the copy (inspect says why).
    if (inspect(home) !== 'empty') throw new Error('the folder changed while the demo was built');
    for (const f of ['ledger.sqlite', TRY_MARKER]) {
      copyFileSync(join(staging, f), join(home, f), constants.COPYFILE_EXCL);
      copied.push(join(home, f));
    }
  } catch (e) {
    for (const p of copied) rmSync(p, { force: true });
    throw new Refusal(t('建立示範帳本失敗：{error}', { error: e instanceof Error ? e.message : String(e) }));
  } finally {
    process.env.LEDGER_HOME = homeEnv;
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Start `src/web/server.ts` with `env`; resolves with the URL from its banner, or why it stopped. */
function startServer(env: NodeJS.ProcessEnv): Promise<{ child: ChildProcess; url?: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', join(APP, 'src/web/server.ts')], { cwd: APP, env, stdio: ['inherit', 'pipe', 'pipe'] });
    let out = '';
    let stderr = '';
    let url: string | undefined;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve({ child, url, stderr });
    };
    child.stdout!.on('data', (b: Buffer) => {
      const s = b.toString();
      process.stdout.write(s);
      if (done) return;
      out += s;
      url ??= /http:\/\/localhost:\d+/.exec(out)?.[0];
      // The banner ends with an empty line.
      if (url && /\n\s*\n/.test(out.slice(out.indexOf(url)))) finish();
    });
    child.stderr!.on('data', (b: Buffer) => {
      // Held back while starting: a port already in use is answered below, not with a stack.
      if (done) process.stderr.write(b);
      else stderr += b.toString();
    });
    child.on('exit', finish);
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const asked = flagValue(args, '--locale');
  if (asked !== undefined && !isLocale(asked)) throw new Refusal(t('不認得的語言 {locale}：請用 zh-TW 或 en', { locale: asked }));
  const wanted = asked as Locale | undefined;
  const say = wanted ?? DEFAULT_LOCALE;

  const home = tryHome();
  const db = join(home, 'ledger.sqlite');
  // Before any module that reads them is loaded.
  process.env.LEDGER_HOME = home;
  process.env.FENHAO_OFFLINE = '1';
  for (const k of ['LEDGER_DB', 'BACKUP_DIR', 'LEDGER_PASSCODE', 'HOST']) delete process.env[k];

  withLocale(say, () => ensureHome(home));
  let reused = false;
  const release = await withLocale(say, () => lock(home));
  try {
    if (withLocale(say, () => inspect(home)) === 'ours') {
      reused = true;
      if (wanted && wanted !== ledgerLocaleAt(db)) {
        const { open } = await import('./db.js');
        const { setLedgerLocale } = await import('./init.js');
        const handle = open(db);
        try {
          setLedgerLocale(handle, wanted);
        } finally {
          handle.close();
        }
      }
    } else {
      withLocale(say, () => console.log(`\n  ${t('第一次執行：正在建立虛構的示範帳本，要幾秒鐘…')}`));
      await withLocale(say, () => build(home, wanted));
      // What will be served is what was built: the same check a later run makes.
      withLocale(say, () => inspect(home));
    }
  } finally {
    release();
  }
  const lang = ledgerLocaleAt(db);

  const portGiven = !!process.env.PORT;
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: process.env.PORT || DEFAULT_PORT, FENHAO_TRY: '1' };
  let started = await startServer(env);
  if (!started.url && !portGiven && /EADDRINUSE/.test(started.stderr)) {
    withLocale(lang, () => console.log(`\n  ${t('連接埠 {port} 已經有程式在用，改用另一個空的連接埠。', { port: DEFAULT_PORT })}`));
    // PORT=0: the server binds a free port itself and prints it.
    started = await startServer({ ...env, PORT: '0' });
  }
  const { child, url, stderr } = started;
  if (!url) {
    if (/EADDRINUSE/.test(stderr)) throw new Refusal(withLocale(lang, () => t('連接埠 {port} 已經有程式在用。請把 PORT 環境變數設成另一個號碼再執行一次。', { port: env.PORT! })));
    process.stderr.write(stderr);
    throw new Refusal(withLocale(lang, () => t('伺服器沒有啟動（結束代碼 {code}）。', { code: String(child.exitCode ?? child.signalCode ?? '') })));
  }

  withLocale(lang, () => {
    console.log(`  ${reused ? t('沿用上次建立的示範帳本。') : t('示範帳本建好了。')}`);
    console.log(`    ${t('網址')}  ${url}`);
    console.log(`    ${t('帳本')}  ${db}`);
    console.log(`  ${t('這是虛構資料。要記自己的帳，請看 docs/zh/install.md 的「建立自己的帳本」。')}`);
    console.log(`  ${t('按 Ctrl+C 關掉伺服器。想要一本新的示範帳本：關掉後刪掉 {home} 再執行一次。', { home })}\n`);
  });

  // Ctrl+C reaches both processes from a terminal; a kill sent to this one alone is passed on.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => child.kill(sig));
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 0 : 1)));
}

main().catch((e) => {
  if (e instanceof Refusal) console.error(`\n  ${e.message}\n`);
  else console.error(e);
  process.exitCode = 1;
});
