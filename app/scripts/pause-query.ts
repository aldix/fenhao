/**
 * Loaded into the server by check-deletes.ts: stops it right before one of its
 * queries, so that the check can write to the ledger at that very moment, as any
 * other process may. Left to chance, a page that reads an entry twice is right
 * every time it is looked at.
 *
 *   FENHAO_PAUSE=<directory> node --import tsx --import ./scripts/pause-query.ts src/web/server.ts
 *
 * The file `at` in that directory says which query: any word, and how many to
 * count from there. The server takes the file away when it is there, and goes on
 * when it finds the file `go`.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const [at, go] = ['at', 'go'].map((f) => join(process.env.FENHAO_PAUSE!, f)) as [string, string];
const cell = new Int32Array(new SharedArrayBuffer(4));
let asked = '';
let left = 0;

const statement = Object.getPrototypeOf(new Database(':memory:').prepare('SELECT 1')) as Record<string, (...a: unknown[]) => unknown>;
for (const how of ['get', 'all', 'iterate', 'run']) {
  const query = statement[how]!;
  statement[how] = function (...a) {
    const now = existsSync(at) ? readFileSync(at, 'utf8') : '';
    if (now !== asked) [asked, left] = [now, Number(now.split(' ')[1] ?? 0)];
    if (left && --left === 0) {
      rmSync(at);
      // A check that is gone by now does not hold it for ever.
      for (let ms = 0; ms < 10_000 && !existsSync(go); ms++) Atomics.wait(cell, 0, 0, 1);
      rmSync(go, { force: true });
    }
    return query.apply(this, a);
  };
}
