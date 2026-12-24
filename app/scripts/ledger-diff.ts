/**
 * What a write changed: every column of every row of every table, before and after.
 *
 * A check that names the rows it looks at misses the damage nobody thought of,
 * which is how deleting a coupon's transfer while saving its memo went unseen.
 * This one names what may change, and anything else is a failure.
 */
import type { DB } from '../src/db.js';

/** Bookkeeping of the agent tools and the quote refresh: not the ledger. */
const NOT_LEDGER = new Set(['agent_drafts', 'agent_calls', 'agent_tokens', 'quote_runs', 'tw_listings']);

export type Look = Map<string, Record<string, unknown>>;

/** Every row, by table and primary key. */
export function look(db: DB): Look {
  const out: Look = new Map();
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>) {
    if (NOT_LEDGER.has(name)) continue;
    const key = (db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string; pk: number }>)
      .filter((c) => c.pk)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name);
    for (const r of db.prepare(`SELECT ${key.length ? '' : 'rowid AS _rowid, '}* FROM "${name}"`).all() as Array<Record<string, unknown>>)
      out.set(`${name} ${(key.length ? key : ['_rowid']).map((k) => r[k]).join('/')}`, r);
  }
  return out;
}

/**
 * One line per difference: `transactions 12 comment: "a" -> "b"`,
 * `+ trades 12 {...}` for a row that is new, `- trades 12` for one that is gone.
 */
export function changes(before: Look, after: Look): string[] {
  const out: string[] = [];
  for (const [k, b] of before) {
    const a = after.get(k);
    if (!a) out.push(`- ${k}`);
    else for (const c of Object.keys({ ...b, ...a })) if (a[c] !== b[c]) out.push(`${k} ${c}: ${JSON.stringify(b[c])} -> ${JSON.stringify(a[c])}`);
  }
  for (const [k, a] of after) if (!before.has(k)) out.push(`+ ${k} ${JSON.stringify(a)}`);
  return out;
}
