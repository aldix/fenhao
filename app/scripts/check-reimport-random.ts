/**
 * AceMoney books and changes here, both made up at random, and every file
 * imported twice (src/import-ledger.ts, `misplaced` in src/mcp/changes.ts).
 *
 * check-reimport.ts has the cases somebody thought of. Here entries, trades and
 * schedules are added, corrected and taken out in AceMoney while they are edited,
 * deleted, posted and skipped here, on a page or by an agent, whose changes are
 * undone in any order among the others. Uids are missing or used twice, and
 * schedules have numbers around the first one of the app's own.
 *
 * What an entry really is stands in its memo, and which of a day's trades came
 * first is their order in the AceMoney book. The model below goes by these two. So
 * what has to be on the ledger, the balances, and what the units left have cost are
 * known without a look at any number the ledger gave out. They are compared after
 * every step. An import is accepted unless the model has a reason against it, and
 * refused only for one; a refusal changes nothing, and neither does the second
 * import of a file. What is here keeps its number, unless a trade that is new on
 * its day needs it.
 *
 *   npx tsx scripts/check-reimport-random.ts [first seed] [how many] [show]
 *
 * alone, in a temporary home. What fails is printed with its seed and with all
 * that was done, in order. The same seed does the same again.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { LEGACY_DB, open } from '../src/db.js';
import * as D from '../src/decimal.js';
import { mulberry32 } from '../src/demo.js';
import { addEntry, deleteEntry, deleteKey } from '../src/entry.js';
import { importLedger, ImportRefused } from '../src/import-ledger.js';
import { initDatabase } from '../src/init.js';
import { proposeDelete, proposeEdit } from '../src/mcp/changes.js';
import { confirmDraft, DraftError, proposeBillPost, undoAgentBatch } from '../src/mcp/drafts.js';
import { cashBalances, shareCounts } from '../src/networth.js';
import { heldCost } from '../src/performance.js';
import { deleteBill, postBill, saveBill, skipBill, ZERO_UID } from '../src/recurring.js';
import { importChanges, legacyTables } from './legacy-fixture.js';
import { changes, look } from './ledger-diff.js';
import { AGENT, draftOf, must } from './posting-ledger.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');
/** The books of `npm test`: every fault the import had so far, put back, spoils one of these at least. */
const [FIRST, RUNS] = [121, 60];

type Uid = string | null;
interface Trade {
  type: 'buy' | 'sell' | 'add_shares' | 'remove_shares';
  security: 1 | 2;
  units: number;
  price: number;
}
/** An entry or a schedule. */
interface Item {
  /** What it is, whatever number it gets. Its memo begins with this. */
  name: string;
  /** The number of a schedule in AceMoney. */
  bill: number | null;
  /** In the AceMoney book now. What was recorded here never is. */
  there: boolean;
  local: boolean;
  uid: Uid;
  day: string;
  /** Minor units, ledger sign. */
  amount: number;
  tag: boolean;
  trade: Trade | null;
}
/** What stands here of an item: as the last import wrote it, or `changed` here since. */
interface Stands extends Omit<Item, 'name' | 'bill' | 'there' | 'local'> {
  item: Item;
  memo: string;
  changed: boolean;
}
/** What an agent did, as its undo finds it. */
interface Batch {
  id: number;
  what: 'edit' | 'delete' | 'post';
  item: Item;
  before: Stands;
  after: Stands | null;
  /** The number of the entry, those of the trades beside it, and how many imports there had been. */
  row: number;
  beside: Array<{ name: string; id: number; uid: Uid }>;
  imports: number;
}

const own = (u: Uid): u is string => !!u && u !== ZERO_UID;
const takesOut = (t: Trade) => t.type === 'sell' || t.type === 'remove_shares';
const amountOf = (t: Trade) => ({ buy: -100, sell: 100, add_shares: 0, remove_shares: 0 })[t.type] * t.units * t.price;

/** What the units left have cost at their average, exactly: a numerator and a denominator, in the order given. */
function costOf(trades: Trade[]): [bigint, bigint] {
  let [cost, per, held] = [0n, 1n, 0n];
  for (const t of trades) {
    const units = BigInt(t.units);
    if (t.type === 'buy') cost += units * BigInt(t.price) * per;
    if (!takesOut(t)) held += units;
    else if (units >= held) [cost, per, held] = [0n, 1n, 0n];
    else [cost, per, held] = [cost * (held - units), per * held, held - units];
  }
  return [cost, per];
}

/** One book. Throws what is wrong; `log` says what was done until then. */
function play(path: string, seed: number, log: string[], tally: (what: string) => void): void {
  const rnd = mulberry32(seed);
  const int = (n: number) => Math.floor(rnd() * n);
  const some = (p: number) => rnd() < p;
  const pick = <T>(a: readonly T[]): T => a[int(a.length)]!;

  // What the book is about: what goes wrong takes several things that have to meet, and in a book of everything they seldom do.
  const about = pick(['everything', 'trades', 'trades', 'crowd', 'crowd', 'twins', 'twins', 'schedules'] as const);
  /** How often a uid is missing, or that of another one. */
  const missing = about === 'everything' ? pick([0, 0.1, 0.3]) : about === 'schedules' ? pick([0, 0.2]) : about === 'crowd' ? 0 : pick([0, 0, 0, 0.1]);
  const twice = about === 'twins' ? 0.4 : about === 'everything' ? pick([0, 0, 0.1]) : 0;
  const zeros = some(0.8);
  // Schedules made here begin at 900000.
  const firstBill = about === 'schedules' ? pick([1, 899_998, 900_000]) : 1;
  const KINDS = { everything: ['entry', 'entry', 'trade', 'trade', 'schedule'], trades: ['entry', 'trade'], crowd: ['entry', 'trade', 'trade', 'trade'], twins: ['entry', 'entry', 'trade', 'schedule'], schedules: ['entry', 'schedule', 'schedule'] } as const;
  /** What happens in AceMoney, in parts of one: an entry is added, taken out, gets a uid, another amount, another day. The rest: schedules get other numbers. */
  const [added, out, named, amended, moved] = about === 'crowd' ? [0.5, 0.65, 0.65, 0.7, 1] : [0.4, 0.8, 0.88, 0.95, 0.98];
  let [names, uids, bills, days, years] = [0, 0, firstBill, 0, 2040];

  /** All there ever were, in the order of the AceMoney book. One that was taken out keeps its place; what was recorded here comes last. */
  const book: Item[] = [];
  const there = () => book.filter((i) => i.there);
  const here = new Map<Item, Stands>();
  /** Deleted here: the uid each had. */
  const gone = new Map<Item, Uid>();
  /** Posted from a schedule: the memo and the amount at that time. */
  const postings: Array<{ memo: string; amount: number }> = [];
  const batches: Batch[] = [];
  /** The number of the entry that a batch changed or deleted. Until it is undone no other one can have that. */
  const held = new Map<Batch, number>();
  let imports = 0;

  // ------------------------------------------------------------------ AceMoney
  const newUid = (bill: boolean): Uid => {
    if (some(missing)) return pick([null, null, '', ZERO_UID]);
    if (some(twice)) {
      // Never that of something that is not in the book any more: by its uid this would be that.
      const had = (u: Uid) => book.filter((i) => i.uid === u || here.get(i)?.uid === u || gone.get(i) === u);
      const free = there().filter((i) => own(i.uid) && had(i.uid).every((i) => i.there));
      const from = free.filter((i) => (i.bill !== null) === (some(0.7) ? bill : !bill));
      if (from.length) return pick(from).uid;
    }
    return `u${++uids}`;
  };
  const add = () => {
    const kind = pick<'entry' | 'trade' | 'schedule'>(KINDS[about]);
    const type = pick(['buy', 'buy', 'sell', 'sell', 'add_shares', 'remove_shares'] as const);
    const trade: Trade | null = kind === 'trade' ? { type, security: some(0.9) ? 1 : 2, units: 1 + int(type === 'buy' ? 40 : 15), price: 1 + int(90) } : null;
    const item: Item = {
      name: `${kind[0]}${++names}`,
      bill: kind === 'schedule' ? bills++ : null,
      there: true,
      local: false,
      uid: newUid(kind === 'schedule'),
      day: some(0.8) ? '2026-02-01' : '2026-02-02',
      amount: trade ? amountOf(trade) : -100 * (1 + int(900)),
      tag: some(0.3),
      trade,
    };
    const now = there();
    // A new trade is mostly the last one, in a book of trades.
    const at = about === 'trades' && trade && some(0.7) ? now.length : int(now.length + 1);
    book.splice(at < now.length ? book.indexOf(now[at]!) : book.findIndex((i) => i.local) < 0 ? book.length : book.findIndex((i) => i.local), 0, item);
    log.push(`AceMoney: + ${item.name}${item.bill === null ? '' : ` no. ${item.bill}`} ${JSON.stringify(item.uid)}${trade ? ` ${item.day.slice(8)} ${trade.type} ${trade.units} at ${trade.price} of ${trade.security}` : ''}${at < now.length ? ` before ${now[at]!.name}` : ''}`);
  };
  const inAceMoney = () => {
    const now = there();
    const what = rnd();
    if (what < added || !now.length) return add();
    const i = about === 'trades' && some(0.6) ? (now.find((x) => !x.trade) ?? now[0]!) : pick(now);
    if (what < out) {
      // Another one with its uid that was never here would pass for it from then on, and nothing could tell.
      if (own(i.uid) && now.some((o) => o !== i && o.uid === i.uid && !here.has(o) && !gone.has(o))) return;
      i.there = false;
      log.push(`AceMoney: - ${i.name}`);
    } else if (what < named) {
      const o = now.find((x) => !own(x.uid) && !here.get(x)?.changed && !gone.has(x));
      if (o) log.push(`AceMoney: ${o.name} gets uid ${(o.uid = `u${++uids}`)}`);
    } else if (what < amended) {
      if (i.trade) {
        i.trade = { ...i.trade, price: i.trade.price + 1 };
        i.amount = amountOf(i.trade);
      } else i.amount -= 100;
      log.push(`AceMoney: another amount for ${i.name}`);
    } else if (what < moved) {
      i.day = i.day === '2026-02-01' ? '2026-02-02' : '2026-02-01';
      log.push(`AceMoney: ${i.name} on ${i.day}`);
    } else {
      bills = firstBill;
      for (const b of now) if (b.bill !== null) b.bill = bills++;
      log.push('AceMoney: the schedules have other numbers');
    }
  };
  /** The number each has in the file: tools/convert.py counts them. */
  const numbers = new Map<Item, number>();
  /** The book as a file. */
  const write = () => {
    numbers.clear();
    for (const [k, i] of there().entries()) numbers.set(i, k + 1);
    rmSync(LEGACY_DB, { force: true });
    const f = new Database(LEGACY_DB);
    legacyTables(f);
    f.exec(`INSERT INTO currencies VALUES (1, 'TWD'); INSERT INTO account_groups VALUES (1, 'g1', 'Bank'), (2, 'g2', 'Stock');
      INSERT INTO accounts VALUES (1, 'a1', 'Example Bank', 1, NULL, 1, 0, 0, NULL), (2, 'a2', 'Example Share', 2, NULL, 1, 0, 0, NULL);
      INSERT INTO categories VALUES (1, 'c1', 'Lunch', 'Lunch', NULL, NULL); INSERT INTO tags VALUES (1, 'x1', 'trip', 0);`);
    const bill = f.prepare("INSERT INTO bills VALUES (?, ?, '2030-11-01', 'monthly', 1, 0)");
    const entry = f.prepare("INSERT INTO transactions VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'cleared', NULL, NULL, ?, NULL, ?)");
    const trade = f.prepare("INSERT INTO investment_transactions VALUES (?, ?, ?, ?, ?, '0', NULL)");
    const tag = f.prepare('INSERT INTO transaction_tags VALUES (?, 1)');
    f.transaction(() =>
      numbers.forEach((n, i) => {
        if (i.bill !== null) bill.run(i.bill, i.uid);
        const income = i.trade?.type === 'sell' || i.trade?.type === 'add_shares';
        entry.run(n, i.bill !== null && zeros ? ZERO_UID : i.uid, i.day, income ? 'income' : 'expense', i.amount, i.name, i.trade ? 2 : 1, i.trade ? null : 1, i.bill);
        if (i.trade) trade.run(n, 6 + i.trade.security, i.trade.type, String(i.trade.units), String(i.trade.price));
        if (i.tag) tag.run(n);
      }),
    )();
    f.close();
  };

  // ------------------------------------------------------------------ the ledger, by the model and as it is
  for (let k = 4 + int(5); k > 0; k--) add();
  write();
  const db = open(path);
  try {
    initDatabase(db, { base: 'TWD' });
    db.exec("INSERT INTO securities (legacy_id, name, asset_class, currency) VALUES (7, 'Example Share', 'equity', 'TWD'), (8, 'Another Share', 'equity', 'TWD')");

    const line = (memo: string, what: string, amount: number, tags: number, trade: string | null) => `${memo}: ${what} ${amount} ${tags} ${trade ?? ''}`;
    const isHere = () =>
      (
        db
          .prepare(
            `SELECT t.comment AS memo, CASE WHEN t.from_bill IS NOT NULL THEN 'posted' WHEN t.bill_id IS NOT NULL THEN 'schedule' ELSE t.date END AS what, t.amount,
                    (SELECT COUNT(*) FROM transaction_tags g WHERE g.transaction_id = t.id) AS tags, d.type || ' ' || d.quantity || ' ' || d.price || ' ' || d.security_id AS trade
               FROM transactions t LEFT JOIN trades d ON d.transaction_id = t.id`,
          )
          .all() as Array<{ memo: string; what: string; amount: number; tags: number; trade: string | null }>
      )
        .map((r) => line(r.memo, r.what, r.amount, r.tags, r.trade))
        .sort();
    const shouldBe = () =>
      [
        ...[...here.values()].map((s) => line(s.memo, s.item.bill === null ? s.day : 'schedule', s.amount, s.tag ? 1 : 0, s.trade && `${s.trade.type} ${s.trade.units} ${s.trade.price} ${s.trade.security}`)),
        ...postings.map((p) => line(p.memo, 'posted', p.amount, 0, null)),
      ].sort();
    /** The trades here as they really came: by day, and on one day in the order of the book. */
    const trades = () => [...here.values()].filter((s) => s.trade).sort((a, b) => (a.day === b.day ? book.indexOf(a.item) - book.indexOf(b.item) : a.day < b.day ? -1 : 1));
    const compare = (when: string) => {
      const [is, should] = [isHere(), shouldBe()];
      const less = (a: string[], b: string[]) => a.filter((x, k) => a.indexOf(x) !== k || !b.includes(x));
      if (JSON.stringify(is) !== JSON.stringify(should)) assert.fail(`${when}: on the ledger and should not be: ${JSON.stringify(less(is, should))}; missing: ${JSON.stringify(less(should, is))} (${is.length} rows, ${should.length} expected)`);
      const sum = (trade: boolean) => [...here.values()].filter((s) => s.item.bill === null && !!s.trade === trade).reduce((a, s) => a + s.amount, 0);
      const units = (security: number) => trades().filter((s) => s.trade!.security === security).reduce((a, s) => a + (takesOut(s.trade!) ? -1 : 1) * s.trade!.units, 0);
      const cash = cashBalances(db), shares = shareCounts(db).get(2);
      assert.deepEqual(
        [D.toString(cash.get(1) ?? D.ZERO, 2), D.toString(cash.get(2) ?? D.ZERO, 2), ...[1, 2].map((s) => D.toString(shares?.get(s) ?? D.ZERO, 0))],
        [D.toString(D.fromMinor(sum(false) + postings.reduce((a, p) => a + p.amount, 0)), 2), D.toString(D.fromMinor(sum(true)), 2), String(units(1)), String(units(2))],
        `${when}: the bank, the investment account and the units of the two securities`,
      );
      const [a, b] = [1, 2].map((security) => costOf(trades().map((s) => s.trade!).filter((t) => t.security === security))) as [[bigint, bigint], [bigint, bigint]];
      const [cost, per] = [a[0] * b[1] + b[0] * a[1], a[1] * b[1]];
      const has = heldCost(db).get(2)?.cost ?? D.ZERO;
      // Its nine decimals, give or take what rounding each average adds up to.
      const off = has * per - cost * D.parse('1');
      if ((off < 0n ? -off : off) > 1000n * per) assert.fail(`${when}: what is left has cost ${D.toString(has, 4)}, and ${D.toString((cost * D.parse('1')) / per, 4)} by the order the trades really had`);
    };

    // ------------------------------------------------------------------ an import
    /** The number something has here. Only for what the refusals are about: the numbers. */
    const numberOf = (s: Stands) => db.prepare('SELECT id FROM transactions WHERE comment = ? AND from_bill IS NULL').pluck().get(s.memo) as number;
    type Placed = Pick<Item, 'day' | 'trade'>;
    const sameDay = (a: Placed, b: Placed) => !!a.trade && !!b.trade && a.day === b.day && a.trade.security === b.trade.security;
    /** It makes a difference which of the two was first. */
    const ordered = (a: Placed, b: Placed) => sameDay(a, b) && (takesOut(a.trade!) || takesOut(b.trade!));
    /** The numbers that none of the file can have: of the entries and templates that no import takes away, and of what an agent can bring back. */
    const inUse = () => new Set([...held.values(), ...(db.prepare("SELECT id FROM transactions WHERE origin = 'app' OR bill_id IN (SELECT id FROM bills WHERE origin = 'app') OR bill_id IN (SELECT from_bill FROM transactions) OR bill_id IN (SELECT bill_id FROM bill_postings)").pluck().all() as number[])]);
    /** What the last import wrote here of this one of the file, as far as that can be told: by a uid that no other one has, or word for word. */
    const known = (i: Item): Stands | null => {
      const was = here.get(i);
      if (!was || was.changed || was.uid !== i.uid) return null;
      const like = (o: Item) => (o.bill === null) === (i.bill === null) && o.uid === i.uid;
      const alone = own(i.uid) && there().filter(like).length === 1 && [...here.values()].filter((s) => !s.changed && like({ ...s.item, uid: s.uid })).length === 1;
      return alone || (was.day === i.day && was.amount === i.amount && was.trade?.price === i.trade?.price) ? was : null;
    };
    /** What was changed here, and stays under its number. */
    const kept = () => [...here.values()].filter((s) => s.changed && !s.item.local);
    /** Why this file cannot be imported; null when it can. */
    const reason = (): string | null => {
      const file = there();
      const local = file.find((i) => i.bill !== null && i.bill >= 900_000 && i.uid === null);
      if (local) return `schedule ${local.name} would pass for one made here`;
      const untouched = [...here.values()].filter((s) => !s.changed);
      const over = new Set<Item>();
      const mine = kept().map((s) => ({ item: s.item, uid: s.uid, deleted: false }));
      for (const { item, uid, deleted } of [...mine, ...[...gone].map(([item, uid]) => ({ item, uid, deleted: true }))]) {
        if (!own(uid)) return `${item.name} has no uid of its own`;
        // A record of a deletion does not say which of the two it was.
        const like = (o: Item) => deleted || (o.bill === null) === (item.bill === null);
        const those = file.filter((o) => like(o) && o.uid === uid);
        if (those.length > 1 || (those.length && untouched.some((s) => like(s.item) && s.uid === uid))) return `the uid of ${item.name} is that of another one too`;
        for (const o of those) over.add(o);
      }
      // Trades that stay, and those of the file that have to be on the right side of them.
      const beside = kept().flatMap((s) => file.filter((i) => !over.has(i) && ordered(s, i)).map((i): [Stands, Item] => [s, i]));
      for (const [s, i] of beside)
        if (!(s.item.there && s.item.day === s.day) && known(i)?.day !== s.day) return `nothing says which was first, ${s.item.name} or ${i.name}`;
      // Each has to get a number between two of those that stay, and so has all that comes before or after it that day.
      const used = inUse();
      const order = (i: Item) => book.indexOf(i);
      const range = (i: Item): [number, number] => {
        const day = beside.filter(([, o]) => sameDay(o, i));
        return [
          Math.max(0, ...day.filter(([s, o]) => order(o) <= order(i) && order(s.item) < order(o)).map(([s]) => numberOf(s))),
          Math.min(1_000_000, ...day.filter(([s, o]) => order(o) >= order(i) && order(s.item) > order(o)).map(([s]) => numberOf(s))),
        ];
      };
      const ranges = file.filter((i) => i.trade && !over.has(i)).map(range);
      const [starts, ends] = [0, 1].map((k) => [...new Set(ranges.map((r) => r[k]!))].filter((n) => n < 1_000_000)) as [number[], number[]];
      for (const from of starts)
        for (const to of ends) {
          const want = ranges.filter((r) => r[0] >= from && r[1] <= to).length;
          const have = Array.from({ length: Math.max(0, to - from - 1) }, (_, k) => from + 1 + k).filter((n) => !used.has(n)).length;
          if (want > have) return `${want} trades have to stand between ${from} and ${to}, where ${have} numbers are free`;
        }
      return null;
    };
    const importTwice = () => {
      for (const which of ['the first import', 'the second import']) {
        const before = look(db);
        const why = reason();
        // A trade that is new on its day can need the place of another one there, and beside one that was changed here the number of anything.
        // The trades of a day may change places among them, for they stand as the file has them.
        const news = there().filter((i) => known(i)?.day !== i.day && !here.get(i)?.changed && !gone.has(i));
        const stood = there().filter((i) => known(i) && !news.some((o) => sameDay(i, o)));
        const places = () => stood.map((i) => `${i.trade ? `${i.day} ${i.trade.security}` : i.name} ${numberOf(here.get(i)!)}`).sort();
        const had = news.some((i) => kept().some((s) => sameDay(s, i))) ? null : places();
        let refused: string | null = null;
        try {
          importLedger(db);
        } catch (e) {
          if (!(e instanceof ImportRefused)) throw new Error(`${which} stopped: ${e instanceof Error ? e.message : String(e)}`);
          refused = e.message;
        }
        if (refused !== null) {
          log.push(`${which} is refused (${why ?? refused})`);
          assert.deepEqual(changes(before, look(db)), [], `${which} was refused, and changed something`);
          if (why === null) assert.fail(`${which} was refused, and nothing speaks against it: ${refused}`);
          tally('refused');
          continue;
        }
        log.push(`${which} is accepted`);
        if (why !== null) assert.fail(`${which} was accepted, though ${why}`);
        tally('accepted');
        for (const [i, s] of here) if (!s.changed) here.delete(i);
        for (const i of there()) if (!here.has(i) && !gone.has(i)) here.set(i, { item: i, memo: i.name, uid: i.uid, day: i.day, amount: i.amount, tag: i.tag, trade: i.trade, changed: false });
        imports++;
        compare(which);
        if (had) assert.deepEqual(places(), had, `${which}: what was here has other numbers`);
        if (which === 'the second import') assert.deepEqual(importChanges(before, look(db)), [], 'the same file once more changes something');
      }
    };

    // ------------------------------------------------------------------ changes here
    const confirmed = (p: { data: unknown }) => (confirmDraft(db, AGENT, draftOf(p), { allow_history_change: true }).data as { batch_id: number }).batch_id;
    const agents = (what: Batch['what'], item: Item, before: Stands, propose: () => { data: unknown }, after: Stands | null) => {
      const beside = [...here.values()].filter((o) => o !== before && !o.item.local && sameDay(before, o)).map((o) => ({ name: o.item.name, id: numberOf(o), uid: o.uid }));
      const row = numberOf(before);
      const batch: Batch = { id: confirmed(propose()), what, item, before, after, row, beside, imports };
      batches.push(batch);
      if (what !== 'post') held.set(batch, row);
      log.push(`  as batch ${batch.id}`);
    };
    const changeEntry = (s: Stands) => {
      const { item } = s;
      const id = numberOf(s);
      const by = pick(['page', 'agent'] as const);
      if (some(about === 'twins' ? 0.6 : about === 'crowd' ? 0.15 : 0.4)) {
        log.push(`${by}: delete ${item.name}`);
        if (!s.changed && !item.local && !own(s.uid)) {
          // It is deleted in AceMoney.
          const no = by === 'page' ? deleteEntry(db, id, { key: deleteKey(db, id)! }) : (() => { try { return proposeDelete(db, AGENT, { id }), { ok: true }; } catch { return { ok: false }; } })();
          return void assert(!no.ok, `${item.name} has no uid, was not changed here, and could be deleted`);
        }
        if (by === 'page') must(deleteEntry(db, id, { key: deleteKey(db, id)! }));
        else agents('delete', item, s, () => proposeDelete(db, AGENT, { id }), null);
        here.delete(item);
        if (!item.local) gone.set(item, own(s.uid) ? s.uid : null);
        return;
      }
      const memo = `${item.name} edited ${++names}`;
      // To a day of its own, or another amount. The figures of a trade stay.
      const day = some(about === 'crowd' ? 0.1 : 0.3) ? new Date(Date.UTC(2026, 2, ++days)).toISOString().slice(0, 10) : null;
      const amount = !s.trade && some(0.4) ? 1 + int(900) : null;
      const now: Stands = { ...s, memo, day: day ?? s.day, amount: amount === null ? s.amount : -100 * amount, changed: true };
      log.push(`${by}: edit ${item.name}${day ? `, to ${day}` : ''}${amount ? `, ${amount}` : ''}`);
      const to = { id, ...(day ? { date: day } : {}), ...(amount ? { amount: String(amount) } : {}) };
      if (by === 'page') must(addEntry(db, { ...to, comment: memo } as never));
      else agents('edit', item, s, () => proposeEdit(db, AGENT, { ...to, memo }), now);
      here.set(item, now);
    };
    const changeSchedule = (s: Stands) => {
      const { item } = s;
      const id = db.prepare('SELECT bill_id FROM transactions WHERE id = ?').pluck().get(numberOf(s)) as number;
      const what = pick(['post', 'post', 'skip', 'edit', 'delete'] as const);
      const by = what === 'post' ? pick(['page', 'agent'] as const) : 'page';
      log.push(`${by}: ${what} ${item.name}`);
      const now: Stands = { ...s, changed: true };
      if (what === 'post') {
        if (by === 'page') must(postBill(db, id));
        else agents('post', item, s, () => proposeBillPost(db, AGENT, { bill_id: id }), now);
        postings.push({ memo: s.memo, amount: s.amount });
      } else if (what === 'skip') must(skipBill(db, id));
      else if (what === 'edit') {
        now.memo = `${item.name} edited ${++names}`;
        now.amount = -700;
        // Each time to a later year: not back to a period that was posted.
        must(saveBill(db, { id, type: 'expense', accountId: 1, amount: '7', nextDate: `${++years}-01-01`, frequency: 'monthly', numberOfPayments: null, comment: now.memo }));
      } else {
        must(deleteBill(db, id));
        here.delete(item);
        if (!item.local) gone.set(item, own(s.uid) ? s.uid : null);
        return;
      }
      here.set(item, now);
    };
    const record = () => {
      const trade: Trade | null = some(0.7) ? { type: pick(['buy', 'sell']), security: 1, units: 1 + int(20), price: 1 + int(90) } : null;
      const item: Item = { name: `here${++names}`, bill: null, there: false, local: true, uid: null, day: '2026-02-01', amount: trade ? amountOf(trade) : -500, tag: false, trade };
      log.push(`page: record ${item.name}${trade ? `, ${trade.type} ${trade.units} at ${trade.price}` : ''}`);
      if (trade)
        must(addEntry(db, { date: item.day, type: trade.type === 'buy' ? 'expense' : 'income', accountId: 2, amount: String(trade.units * trade.price), comment: item.name, trade: { tradeType: trade.type, securityId: 1, quantity: String(trade.units), price: String(trade.price) } } as never));
      else {
        // A schedule, numbered from 900000 on.
        item.bill = must(saveBill(db, { type: 'expense', accountId: 1, amount: '5', nextDate: '2030-12-01', frequency: 'monthly', comment: item.name })).id!;
        log[log.length - 1] += `, schedule ${item.bill}`;
      }
      book.push(item);
      here.set(item, { item, memo: item.name, uid: null, day: item.day, amount: item.amount, tag: false, trade, changed: true });
    };
    /** Why this change cannot be undone any more; null when it can. */
    const stays = (b: Batch): string | null => {
      if (b.what !== 'delete' && here.get(b.item) !== b.after) return 'it was changed since';
      // Of what is recorded here the last number is given out again.
      if (b.what === 'delete' && b.item.local && db.prepare('SELECT 1 FROM transactions WHERE id = ?').get(b.row)) return 'its number is in use';
      if (b.what === 'post' || b.item.local || imports === b.imports || (b.after && b.after.day === b.before.day)) return null;
      for (const o of [...here.values()].filter((x) => x.item !== b.item && !x.item.local && ordered(b.before, x))) {
        const was = b.beside.filter((x) => own(o.uid) && x.uid === o.uid);
        if (was.length !== 1 || was[0]!.id < b.row !== numberOf(o) < b.row) return `${o.item.name} stands beside it, and may have been first or not`;
      }
      return null;
    };
    const undo = () => {
      const b = pick(batches);
      const why = stays(b);
      // What undoing a posting does when the schedule has moved on is for check-schedules.ts.
      if (b.what === 'post' && why !== null) return;
      batches.splice(batches.indexOf(b), 1);
      const before = look(db);
      try {
        undoAgentBatch(db, AGENT, b.id);
      } catch (e) {
        if (!(e instanceof DraftError)) throw e;
        log.push(`agent: undo batch ${b.id} is refused (${why ?? e.message})`);
        assert.deepEqual(changes(before, look(db)), [], 'an undo was refused, and changed something');
        if (why === null) assert.fail(`the undo was refused, and nothing speaks against it: ${e.message}`);
        tally('undo refused');
        return;
      }
      log.push(`agent: undo batch ${b.id}, ${b.what} of ${b.item.name}`);
      if (why !== null) assert.fail(`the undo was accepted, though ${why}`);
      held.delete(b);
      tally('undone');
      if (b.what === 'post') postings.splice(postings.findIndex((p) => p.memo === b.before.memo), 1), here.set(b.item, { ...b.after! });
      else {
        here.set(b.item, b.before);
        gone.delete(b.item);
      }
    };

    importTwice();
    for (let round = 0; round < 5; round++) {
      for (let k = int(5); k > 0; k--) {
        if (batches.length && some(0.4)) undo();
        else if (some(0.12) && imports) record();
        else {
          const all = [...here.values()];
          if (!all.length) break;
          // Mostly a trade in a book of trades or a crowd of them; in one of twins, what has the uid of something that was deleted.
          const those = about === 'trades' || about === 'crowd' ? all.filter((s) => s.trade) : about === 'twins' ? all.filter((s) => [...gone.values()].includes(s.uid)) : [];
          const s = pick(those.length && some(0.7) ? those : all);
          if (s.item.bill === null) changeEntry(s);
          else changeSchedule(s);
        }
        compare('after that');
      }
      for (let k = int(4); k > 0; k--) inAceMoney();
      write();
      importTwice();
    }
  } finally {
    db.close();
    rmSync(LEGACY_DB, { force: true });
  }
}

export function checkReimportRandom(home: string, fail: (what: string) => void, from = FIRST, runs = RUNS, show = false): void {
  console.log('\n▸ AceMoney files and changes here, at random');
  const dir = join(home, 'reimport-random');
  mkdirSync(dir, { recursive: true });
  const tally = new Map<string, number>();
  let problems = 0;
  for (let seed = from; seed < from + runs; seed++) {
    const log: string[] = [];
    const path = join(dir, `${seed}.sqlite`);
    try {
      play(path, seed, log, (what) => tally.set(what, (tally.get(what) ?? 0) + 1));
    } catch (e) {
      problems++;
      if (problems <= 10) fail(`random books: seed ${seed} (npx tsx scripts/check-reimport-random.ts ${seed} 1): ${(e instanceof Error ? e.message : String(e)).slice(0, 1200)}\n      ${log.join('\n      ')}`);
    }
    if (show) console.log(`seed ${seed}\n      ${log.join('\n      ')}`);
    for (const f of ['', '-wal', '-shm']) rmSync(path + f, { force: true });
  }
  const n = (what: string) => tally.get(what) ?? 0;
  const did = `${n('accepted')} files imported and ${n('refused')} refused, ${n('undone')} changes of an agent undone and ${n('undo refused')} not`;
  if (problems) return void fail(`random books: ${problems} of ${runs} are wrong (${did})`);
  console.log(`  ✓ ${runs} books from seed ${from}, ${did}: what is there, the balances, the units and their cost are those of the model after every step, and nothing was refused without a reason`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const home = process.env.FENHAO_REIMPORT_HOME;
  if (home) {
    let problems = 0;
    const [from, runs, show] = process.argv.slice(2);
    checkReimportRandom(home, (what) => (problems++, console.error(`  ✗ ${what}`)), Number(from ?? FIRST), Number(runs ?? RUNS), show !== undefined);
    process.exitCode = problems ? 1 : 0;
  } else {
    // The home has to be set before src/ is loaded, so the check runs in a child.
    const dir = mkdtempSync(join(tmpdir(), 'fenhao-reimport-'));
    const env: NodeJS.ProcessEnv = { ...process.env, LEDGER_HOME: dir, FENHAO_REIMPORT_HOME: dir, FENHAO_OFFLINE: '1' };
    delete env.LEDGER_DB;
    process.exitCode = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), ...process.argv.slice(2)], { cwd: APP, env, stdio: 'inherit' }).status ?? 1;
    rmSync(dir, { recursive: true, force: true });
  }
}
