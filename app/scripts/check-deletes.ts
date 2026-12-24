/**
 * A delete button takes what its page showed, or nothing (deleteKey, src/entry.ts).
 *
 * A new entry gets the highest id plus one. A page that was left open can so hold
 * the id of what is another entry by now: an expense in the place of a posting,
 * or a posting, with its schedule, in the place of an expense. The forms are
 * read from every page that has one and sent as they are: once, twice, after
 * the entry was changed, after its id went to an entry of each other kind, and
 * without the word that says what was shown. Refused, nothing changes in any
 * table (ledger-diff.ts). All of it runs in both UI languages.
 *
 * A page can also be overtaken while it is made: it reads the entry for its list,
 * and reads it again for the button. So the id goes to another entry right before
 * a query of the server (pause-query.ts), before each one of them in turn.
 *
 *   npx tsx scripts/check-deletes.ts     alone, in a temporary home
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.js';
import * as D from '../src/decimal.js';
import { postDividend } from '../src/dividends.js';
import { addEntry, deleteEntry, deleteKey } from '../src/entry.js';
import { atOneMoment } from '../src/memo.js';
import { netWorthFrom } from '../src/networth.js';
import { billRev, deleteBill } from '../src/recurring.js';
import { withLocale, type Locale } from '../src/i18n/index.js';
import { must, openHousehold, plain, refused, said, works, type Household, type Line } from './posting-ledger.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');

export async function checkDeletes(home: string, fail: (what: string) => void): Promise<void> {
  console.log('\n▸ a delete button takes what its page showed');
  let problems = 0;
  await Promise.all(
    (['zh-TW', 'en'] as const).map((l) =>
      withLocale(l, () => {
        const dir = join(home, `deletes-${l}`);
        mkdirSync(dir, { recursive: true });
        return deletes(dir, l, (what) => {
          problems++;
          fail(`deletes: [${l}] ${what}`);
        });
      }),
    ),
  );
  if (problems) return;
  console.log('  ✓ an entry, a trade with its cash, a dividend and a posting are deleted as shown; a form from before the entry changed or its id went to another one, sent twice or without its key, deletes nothing');
  console.log('  ✓ a page is read at one moment: its button is for the entry it shows, whichever query another process writes before, and so are the figures kept for the next page');
}

/** A form with a delete button, and where it goes. */
interface Button {
  url: string;
  action: string;
  form: URLSearchParams;
  /** What is shown in the row that it is in. */
  beside: string;
}

async function deletes(home: string, l: Locale, fail: (what: string) => void): Promise<void> {
  let h: Household | undefined;
  try {
    const pause = join(home, 'pause');
    mkdirSync(pause);
    h = await openHousehold(home, l, fail, pause);
    const { en, db, base, bank, second, fund, food, sql, row, alive, schedule, bill, post, mortgage, units, saving, step, only, gone, back, get, send, answer } = h;
    const changed = en ? /nothing was deleted/ : /變過了，所以什麼都沒有刪/;
    const lastId = () => db.prepare('SELECT MAX(id) FROM transactions').pluck().get() as number;

    // ---------------------------------------------------------------- the kinds of entries, and the pages with a button for them
    interface Kind {
      /** Records one; its rows. */
      make: () => number[];
      /** What goes when it is deleted. */
      goes?: (ids: number[]) => Line[];
      /** Changes to one of its rows. */
      edits: Array<(ids: number[]) => object>;
      pages?: string[];
    }
    let n = 0;
    const entry = (o: object) => must(addEntry(db, { date: '2026-06-11', accountId: bank, amount: String(100 + ++n), comment: `made ${n}`, ...o } as never)).id!;
    // The schedules are there from the start: the template of a new one would take the id that its posting is to take.
    const payments = new Map<number, [bill: number, period: string]>();
    const posted = (id: number, o = {}) => {
      const { next } = schedule(id);
      const ids = post(id, o);
      payments.set(ids[0]!, [id, next]);
      return ids;
    };
    const power = bill({ amount: '1399', categoryId: food, nextDate: '2026-06-13', numberOfPayments: 99, comment: 'power' });
    const savings = saving('savings', { nextDate: '2026-06-14' });
    const travel = db.prepare('SELECT id FROM categories WHERE parent_id IS NOT NULL AND id <> ? AND id NOT IN (SELECT category_id FROM category_role_members) ORDER BY id').pluck().get(food) as number;
    const loan = mortgage('2.4', '2026-06-15').id;
    const givenBack = (ids: number[]): Line[] => [...gone(ids), ...back(...payments.get(ids[0]!)!)];
    const KINDS: Record<string, Kind> = {
      'an expense': { make: () => [entry({ type: 'expense', categoryId: food })], edits: [() => ({ amount: '77' }), () => ({ categoryId: travel })] },
      'a transfer': { make: () => [entry({ type: 'transfer', toAccountId: second })], edits: [() => ({ comment: 'another memo' })] },
      'a buy and its cash': {
        make: () => {
          const id = entry({ type: 'expense', accountId: fund.accountId, amount: '', trade: { tradeType: 'buy', securityId: fund.id, quantity: '10', price: '30', fundingAccountId: bank } });
          return [id, id + 1];
        },
        // The second one costs what it did: only its units and price say that it changed.
        edits: [([trade]) => ({ id: trade, trade: { quantity: '9' } }), ([trade]) => ({ id: trade, trade: { quantity: '20', price: '15' } })],
      },
      'a dividend': {
        make: () => must(postDividend(db, { securityId: fund.id!, exDate: '2026-06-01', date: '2026-06-12', gross: String(100 + ++n), fee: '3', toAccountId: bank, bonusShares: '' })).ids!,
        edits: [() => ({ comment: 'another memo' })],
        pages: ['/income'],
      },
      'a posted expense': { make: () => posted(power), goes: givenBack, edits: [() => ({ amount: '77' }), () => ({ categoryId: travel })], pages: ['/recurring'] },
      'a fund purchase': { make: () => posted(savings, units), goes: givenBack, edits: [([, buy]) => ({ id: buy, trade: { quantity: '101' } })], pages: ['/recurring'] },
      'a mortgage payment': { make: () => posted(loan), goes: givenBack, edits: [([, , interest]) => ({ id: interest, amount: '4801' })], pages: ['/recurring'] },
    };
    /** The buttons on this page that would delete one of these rows, each with what the row of the page says. */
    const buttonsOn = (url: string, html: string, ids: number[]): Button[] => {
      const its = [...html.matchAll(/<form [^>]*action="(\/delete|\/recurring\/unpost)"[^>]*>(.*?)<\/form>/gs)]
        .map((f) => ({
          url,
          action: f[1]!,
          form: new URLSearchParams([...f[2]!.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)">/g)].map((x): [string, string] => [x[1]!, x[2]!.replace(/&amp;/g, '&')])),
          beside: plain(html.slice(html.lastIndexOf('<tr', f.index), f.index)),
        }))
        .filter((f) => ids.includes(Number(f.form.get('id'))));
      assert(its.length, `no button on ${url}`);
      return its;
    };
    /** Every button on any page that would delete this entry, whichever of its rows it is for. */
    const buttons = async (ids: number[], kind: Kind): Promise<Button[]> => {
      const accounts = [...new Set(ids.flatMap((id) => [row(id)!.account_id, row(id)!.to_account_id ?? 0]).filter(Boolean))];
      const urls = ['/transactions', '/new', ...accounts.map((a) => `/account?id=${a}`), ...(kind.pages ?? []), ...(kind.goes ? ids.map((id) => `/new?edit=${id}`) : [])];
      return (await Promise.all(urls.map(async (url) => buttonsOn(url, await get(url), ids)))).flat();
    };
    const press = async (b: Button) => answer(await send(b.action, b.form));
    const goes = (kind: Kind, ids: number[]) => (kind.goes ?? gone)(ids);

    // ---------------------------------------------------------------- another process writes while a page is made
    const [at, go] = [join(pause, 'at'), join(pause, 'go')];
    let asked = 0;
    /** What this answers when `meanwhile` is done right before the server's nth query. Null: it has fewer. */
    const during = async (n: number, ask: () => Promise<Response>, meanwhile: () => void): Promise<string | null> => {
      writeFileSync(at, `${++asked} ${n}`);
      let done = false;
      const page = ask().then((r) => r.text()).finally(() => (done = true));
      while (!done && existsSync(at)) await new Promise((r) => setTimeout(r, 1));
      if (existsSync(at)) {
        rmSync(at);
        await page;
        return null;
      }
      try {
        meanwhile();
      } finally {
        writeFileSync(go, '');
      }
      return page;
    };
    /** Nobody is writing. While a form is saved the server is, and then nobody else can. */
    const free = () => {
      db.pragma('busy_timeout = 0');
      try {
        db.transaction(() => {}).immediate();
        return true;
      } catch {
        return false;
      } finally {
        db.pragma('busy_timeout = 5000');
      }
    };
    /** Something with a button, and the amount it is told by. */
    type Made = { ids: number[]; amount: string };
    const told = (make: (amount: string) => number[]) => (): Made => {
      const amount = String(100 + (++n % 800));
      return { ids: make(amount), amount };
    };
    const expense = told((amount) => [entry({ type: 'expense', categoryId: food, amount })]);
    const dividend = told((amount) => must(postDividend(db, { securityId: fund.id!, exDate: '2026-06-01', date: '2026-06-12', gross: amount, fee: '', toAccountId: bank, bonusShares: '' })).ids!);
    const payment = told((amount) => posted(power, { amount }));
    const page = (url: (id: number) => string) => (id: number) => fetch(base + url(id));
    const form = (path: string, fields: (id: number) => Record<string, string>) => async (id: number) => {
      const res = await fetch(base + path, { method: 'POST', redirect: 'manual', body: new URLSearchParams(fields(id)) });
      assert.equal(res.status, 422, path);
      return res;
    };
    const PAGES: Record<string, [make: () => Made, ask: (id: number) => Promise<Response>]> = {
      'the list of transactions': [expense, page(() => '/transactions')],
      'the list below the entry form': [expense, page(() => '/new')],
      'the page of an account': [expense, page(() => `/account?id=${bank}`)],
      'the dividends received': [dividend, page(() => '/income')],
      'the recent postings': [payment, page(() => '/recurring')],
      'the page of a posted entry': [payment, page((id) => `/new?edit=${id}`)],
      'the entry form, refused': [expense, form('/new', () => ({ type: 'expense', date: 'no date' }))],
      'the form of a posted entry, refused': [payment, form('/new', (id) => ({ id: String(id), date: 'no date' }))],
      'the entry form, a new category refused': [expense, form('/category/create', () => ({ fullName: '' }))],
      'the recent postings, one refused': [payment, form('/recurring/post', () => ({ id: String(savings), period: schedule(savings).next, rev: billRev(db, savings)!, quantity: 'ten', price: '30' }))],
    };
    for (const [name, [make, ask]] of Object.entries(PAGES))
      await step(`${name}, made while the id of an entry goes to another one`, async () => {
        const seen = { before: 0, after: 0 };
        // Each language takes every other query: between them, all.
        for (let q = en ? 1 : 2; ; q += 2) {
          const old = make(), id = old.ids[0]!;
          let now: Made | undefined;
          const html = await during(q, () => ask(id), () => {
            if (!free()) return;
            must(deleteEntry(db, id));
            now = make();
            assert.equal(now.ids[0], id, 'the id was not used again, so this shows nothing');
          });
          for (const b of html !== null && now ? buttonsOn(name, html, [id]) : []) {
            const shown = [old, now!].filter((x) => new RegExp(`(?<![\\d.,])${x.amount}(\\.00)?(?![\\d,])`).test(b.beside));
            assert.equal(shown.length, 1, `before query ${q}: the row shows ${shown.length ? 'both entries' : 'neither'}: ${b.beside}`);
            const it = shown[0] === now;
            const lines = it ? (make === payment ? givenBack : gone)(now!.ids) : [];
            await only(lines, () => send(b.action, b.form)).catch((e: Error) => assert.fail(`before query ${q}: the button beside ${b.beside}${it ? '' : ' (another entry by now)'}\n      ${e.message}`));
            seen[it ? 'after' : 'before']++;
            if (it) break;
          }
          if (row(id)) must(deleteEntry(db, id));
          if (html === null) break;
        }
        assert(seen.before > 5 && seen.after > 0, `pressed ${seen.before} buttons of an entry that was gone and ${seen.after} of one that was there`);
      });
    await step('what is kept for the next page is of the moment at which it was read', () => {
      const path = join(home, 'moment.sqlite');
      db.exec(`VACUUM INTO '${path}'`);
      const [reader, writer] = [open(path), open(path)];
      const total = () => netWorthFrom(reader).total;
      const earn = () => must(addEntry(writer, { date: '2026-06-11', type: 'income', accountId: bank, amount: '1000' }));
      try {
        const more = D.parse('1000');
        let was = total();
        for (const kept of [true, false]) {
          // Asked about for the first time after the other one has written, or before.
          if (!kept) (earn(), (was += more));
          atOneMoment(reader, () => {
            if (kept) assert.equal(total(), was);
            earn();
            assert.equal(total(), was, 'what was written meanwhile is counted');
            assert.equal(atOneMoment(reader, total), was, 'a moment within the moment');
          });
          assert.equal(total(), (was += more), 'the figure from before the entry was kept as the one after it');
        }
        // Written just as the moment is chosen: whether it is in it or not, it is there afterwards.
        const prepare = reader.prepare.bind(reader);
        reader.prepare = ((q: string) => {
          reader.prepare = prepare;
          earn();
          return prepare(q);
        }) as typeof prepare;
        atOneMoment(reader, () => assert.equal(total(), was + more));
        assert.equal(total(), (was += more));
        assert.throws(() => atOneMoment(reader, () => assert.fail('while reading')), /while reading/);
        earn();
        assert.equal(total(), was + more, 'the moment ended with the page that failed');
      } finally {
        for (const c of [reader, writer]) c.close();
      }
    });

    for (const [name, kind] of Object.entries(KINDS)) {
      await step(`${name}: every button deletes it whole, and once`, async () => {
        const count = (await buttons(kind.make(), kind)).length;
        for (let i = 0; i < count; i++) {
          const ids = kind.make();
          const b = (await buttons(ids, kind))[i]!;
          // Pressed twice: the second request finds nothing, or is a second too late.
          const r = await only(goes(kind, ids), () => Promise.all([press(b), press(b)]));
          assert.equal(r.filter((x) => x.ok).length, 1, `${b.url}: ${r.map((x) => x.error).join(' / ')}`);
          refused(await only([], () => press(b)), undefined, `${b.url}: a third time`);
        }
      });
      await step(`${name}: not without saying which one was shown`, async () => {
        const ids = kind.make();
        for (const id of ids)
          for (const path of ['/delete', '/recurring/unpost'])
            for (const key of ['', '&key=', '&key=0123456789abcdef']) refused(await only([], async () => answer(await send(path, new URLSearchParams(`id=${id}${key}`)))), undefined, `${path} with id=${id}${key}`);
        refused(await only([], () => said(deleteEntry(db, ids[0]!, { key: '' }))));
        assert.deepEqual(alive(ids), ids);
      });
      await step(`${name}: not once it was changed, until the page is read again`, async () => {
        for (const edit of kind.edits) {
          const ids = kind.make();
          const old = await buttons(ids, kind);
          must(addEntry(db, { id: ids[0], ...edit(ids) } as never));
          for (const b of old) refused(await only([], () => press(b)), changed, `the button on ${b.url}, after ${edit}`);
          const now = await buttons(ids, kind);
          works(await only(goes(kind, ids), () => press(now[0]!)));
        }
      });
      await step(`${name}: not what took its id`, async () => {
        const ids = kind.make();
        const old = await buttons(ids, kind);
        must(deleteEntry(db, ids[0]!));
        for (const [other, taking] of Object.entries(KINDS)) {
          const taken: number[][] = [];
          while (lastId() < ids.at(-1)!) taken.push(taking.make());
          assert.deepEqual(alive(ids), ids, 'the ids were not used again, so this shows nothing');
          for (const b of old) refused(await only([], () => press(b)), undefined, `the button on ${b.url}, which is ${other}'s now`);
          for (const [first] of taken.reverse()) must(deleteEntry(db, first!));
        }
        // The template of a new schedule takes an id as well.
        const b = bill({ amount: '5', categoryId: food, nextDate: '2026-06-16', comment: 'takes an id' });
        assert.equal(db.prepare('SELECT id FROM transactions WHERE bill_id = ?').pluck().get(b), ids[0]);
        for (const x of old) refused(await only([], () => press(x)), undefined, `the button on ${x.url}, which is a template's now`);
        must(deleteBill(db, b));
      });
    }
    await step('a row that joined the entry since is not taken along', async () => {
      const [trade, cash] = KINDS['a buy and its cash']!.make() as [number, number], [more] = KINDS['an expense']!.make() as [number];
      const old = await buttons([trade, cash], KINDS['a buy and its cash']!);
      const alone = await buttons([more], KINDS['an expense']!);
      sql('UPDATE transactions SET pair_id = ? WHERE id = ?', trade, more);
      for (const b of [...old, ...alone]) refused(await only([], () => press(b)), changed, `the button on ${b.url}`);
      works(await only(gone([trade, cash, more]), async () => press((await buttons([trade, cash, more], KINDS['a buy and its cash']!))[0]!)));
    });
    await step('the same word for the same entry, whichever of its rows is asked about', () => {
      for (const kind of Object.values(KINDS)) {
        const ids = kind.make();
        assert.equal(new Set(ids.map((id) => deleteKey(db, id))).size, 1);
      }
      assert.equal(deleteKey(db, lastId() + 1), null);
    });
  } catch (e) {
    fail(e instanceof Error ? (e.stack ?? e.message) : String(e));
  } finally {
    await h?.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const home = process.env.FENHAO_DELETES_HOME;
  if (home) {
    let problems = 0;
    await checkDeletes(home, (what) => {
      problems++;
      console.error(`  ✗ ${what}`);
    });
    if (problems) console.log(`\n${problems} problem(s)`);
    process.exitCode = problems ? 1 : 0;
  } else {
    // The home has to be set before src/ is loaded, so the check runs in a child.
    const dir = mkdtempSync(join(tmpdir(), 'fenhao-deletes-'));
    const env: NodeJS.ProcessEnv = { ...process.env, LEDGER_HOME: dir, FENHAO_DELETES_HOME: dir, FENHAO_OFFLINE: '1' };
    delete env.LEDGER_DB;
    process.exitCode = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url)], { cwd: APP, env, stdio: 'inherit' }).status ?? 1;
    rmSync(dir, { recursive: true, force: true });
  }
}
