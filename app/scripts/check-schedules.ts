/**
 * Which payment of a schedule a posting is, and what taking it back does to the
 * schedule (src/recurring.ts, migration 10), through the pages, the engine and
 * the agent tools.
 *
 * A scheduled date is posted or skipped once and uses one payment. Undoing the
 * latest posting puts the schedule back exactly as it was; undoing an older one
 * leaves it alone, and that payment can be entered again without using another.
 * What a delete button or a draft says of the schedule has to be so when it is
 * pressed, or nothing goes. Checked for payments made on another day or
 * corrected, for pages sent twice or opened long ago, and for postings from
 * before the app kept a record of them.
 * What a step may change is every column of every table (ledger-diff.ts), and
 * all of it runs in both UI languages.
 *
 *   npx tsx scripts/check-schedules.ts     alone, in a temporary home
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, type DB } from '../src/db.js';
import { MIGRATIONS, SCHEMA_VERSION, userVersion } from '../src/migrations.js';
import { backupDir } from '../src/paths.js';
import { initDatabase } from '../src/init.js';
import { ledgerToday } from '../src/today.js';
import { saveAccount } from '../src/accounts.js';
import { addEntry } from '../src/entry.js';
import { exportJson, importJson } from '../src/export.js';
import { planAutopay, syncAutopay, autopayToJson, type StoredAutopay } from '../src/autopay.js';
import type { StatementPlan } from '../src/statement-import.js';
import * as D from '../src/decimal.js';
import * as R from '../src/recurring.js';
import { confirmDraft, proposeBillPost, undoAgentBatch } from '../src/mcp/drafts.js';
import { proposeDelete } from '../src/mcp/changes.js';
import { recurringDue } from '../src/mcp/read.js';
import { upcomingFlows } from '../src/web/pages3.js';
import { withLocale, type Locale } from '../src/i18n/index.js';
import { legacyBook } from './legacy-fixture.js';
import { changes, look } from './ledger-diff.js';
import { AGENT, agent, draftOf, drop, must, openHousehold, plain, refused, said, unrecord, works, type Answer, type Household, type Line, type Schedule } from './posting-ledger.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');

export async function checkSchedules(home: string, fail: (what: string) => void): Promise<void> {
  console.log('\n▸ which payment a posting is, and what an undo does to the schedule');
  let problems = 0;
  const no = (what: string) => {
    problems++;
    fail(`schedules: ${what}`);
  };
  await Promise.all(
    (['zh-TW', 'en'] as const).map((l) =>
      withLocale(l, () => {
        const dir = join(home, `schedules-${l}`);
        mkdirSync(dir, { recursive: true });
        return schedules(dir, l, (what) => no(`[${l}] ${what}`));
      }),
    ),
  );
  files(home, no);
  if (problems) return;
  console.log('  ✓ each scheduled date is posted or skipped once and uses one payment, whatever day it was paid; a page sent twice, an old one or a second client writes nothing');
  console.log('  ✓ one due on the 29th to 31st is due on the last day of a shorter month and on its own day again after it, also when the form is saved in between');
  console.log('  ✓ undoing the latest posting restores the date and the payments left exactly; an older one, or one after which the schedule was skipped, edited or deleted, leaves it, and can be entered again without using a payment');
  console.log('  ✓ a delete button on any page, and an agent\'s draft, whose word on the schedule no longer holds deletes nothing: where it stands, why it stays, whether the period can be entered again');
  console.log('  ✓ a posting from before there were records loses its entries only, when that is what was asked for; an agent\'s undo brings back rows, record and schedule, or nothing');
  console.log('  ✓ no amount is carried into another currency; records survive an export, a second AceMoney import and the upgrade from schema 9, which guesses nothing');
}

async function schedules(home: string, l: Locale, fail: (what: string) => void): Promise<void> {
  let h: Household | undefined;
  try {
    h = await openHousehold(home, l, fail);
    const { en, db, account, bank, second, fund, food, sql, row, alive, schedule, since, post, mortgage, saving, units, only, gone, back, get, send, answer, formOn, WAYS, ENTRIES_ONLY, extra, refuses } = h;
    const says = (chinese: RegExp, english: RegExp) => (en ? english : chinese);

    // ---- the tools of this check
    /** Schedules made by the step that runs: they go when it ends, so that no page grows long. */
    let made: number[] = [];
    const bill = (b: Partial<R.BillInput>): number => {
      const id = h!.bill(b);
      made.push(id);
      return id;
    };
    const step = (what: string, fn: () => unknown) =>
      h!.step(what, async () => {
        try {
          await fn();
        } finally {
          for (const id of made) R.deleteBill(db, id);
          made = [];
        }
      });
    let names = 0;
    /** A monthly expense, October 5 with 3 payments left unless said otherwise. */
    const monthly = (o: Partial<R.BillInput> = {}) => bill({ amount: '1200', categoryId: food, nextDate: '2026-10-05', numberOfPayments: 3, comment: `bill ${++names}`, ...o });
    /** The schedule stands there, and everything worked out from it agrees. */
    const stands = (b: number, next: string, left: number | null) => {
      assert.deepEqual(schedule(b), { next, left } satisfies Schedule);
      const monthlyBill = R.listBills(db).find((x) => x.id === b)?.frequency === 'monthly';
      const due = R.duePosts(db, { today: R.addMonths(next, 2) }).find((d) => d.bill.id === b);
      if (left === 0) assert.equal(due, undefined, 'a schedule that is over is still due');
      else if (monthlyBill) assert.deepEqual([due?.date, due?.periodsDue], [next, Math.min(3, left ?? 3)], 'due');
    };
    /** What one posting of a one-row bill adds. `to`: where it moves the schedule, when it does. */
    const adds = (b: number, to?: string): Line[] => {
      const { next, left } = schedule(b);
      return [/^\+ transactions /, /^\+ transaction_splits /, /^\+ bill_postings /, /^\+ bill_posting_rows /, ...(to ? moves(b, next, left, to) : [])];
    };
    const moves = (b: number, next: string, left: number | null, to: string): Line[] => [
      `bills ${b} next_date: "${next}" -> "${to}"`,
      ...(left === null ? [] : [`bills ${b} number_of_payments: ${left} -> ${left - 1}`]),
    ];
    const lastId = () => db.prepare('SELECT COALESCE(MAX(id), 0) FROM transactions').pluck().get() as number;
    /** The id by which an undone period is posted again. */
    const slot = (b: number, period: string) => R.undonePeriods(db, b).find((p) => p.period === period)?.id ?? -1;
    const open_ = (b: number) => R.undonePeriods(db, b).map((p) => p.period);
    interface Payment { period?: string; date?: string; amount?: string }
    /** Every way there is to post a payment: the next one, or by its period one that was undone. */
    const POSTS: Record<string, (b: number, o?: Payment) => Answer | Promise<Answer>> = {
      'the page': async (b, o = {}) => {
        const p = await formOn('/recurring', '/recurring/post', b, o.period ? { period: o.period } : {});
        if (!p.hasForm) return { ok: false, error: 'the page has no such form' };
        for (const k of ['date', 'amount'] as const) if (o[k]) p.set(k, o[k]);
        return answer(await send('/recurring/post', p.submit()));
      },
      postBill: (b, o = {}) => said(R.postBill(db, b, { period: schedule(b).next, ...o, replaces: o.period && o.period !== schedule(b).next ? slot(b, o.period) : null })),
      'an agent': (b, o = {}) => agent(() => confirmDraft(db, AGENT, draftOf(proposeBillPost(db, AGENT, { bill_id: b, period: schedule(b).next, ...o })), { allow_history_change: true })),
    };
    /** Post a payment that way: the rows it wrote. */
    const posted = async (how: string, b: number, o?: Payment): Promise<number[]> => {
      const from = lastId() + 1;
      const r = await POSTS[how]!(b, o);
      assert(r.ok, `${how}: ${r.error}`);
      return since(b, from);
    };
    const kindOfPost = (i: number) => Object.keys(POSTS)[i % 3]!;

    // ---------------------------------------------------------------- three payments
    for (const [i, [name, way]] of Object.entries(WAYS).entries())
      await step(`posted by ${kindOfPost(i)}, undone by ${name}: October, November, October again, November taken back`, async () => {
        const how = kindOfPost(i), written = extra(how);
        const b = monthly();
        const october = await only([...adds(b, '2026-11-05'), ...written], () => posted(how, b));
        stands(b, '2026-11-05', 2);
        const november = await only([...adds(b, '2026-12-05'), ...written], () => posted(how, b));
        stands(b, '2026-12-05', 1);
        const plan = R.undoPlan(db, october[0]!)!;
        works(await only([...gone(october), ...extra(name)], () => way(october[0]!)));
        stands(b, '2026-12-05', 1);
        assert.deepEqual([plan.period, plan.stays, plan.backTo, open_(b)], ['2026-10-05', 'newer', null, ['2026-10-05']]);
        // The right amount this time. It was paid for already.
        const again = await only([...adds(b), ...written], () => posted(how, b, { period: '2026-10-05', amount: '1250' }));
        stands(b, '2026-12-05', 1);
        assert.deepEqual([row(again[0]!)!.date, row(again[0]!)!.amount, open_(b)], ['2026-10-05', -125000, []]);
        // November is the latest that used one: what replaced October did not.
        works(await only([...gone(november), ...back(b, '2026-11-05'), ...extra(name)], () => way(november[0]!)));
        stands(b, '2026-11-05', 2);
        assert.deepEqual([alive(again), open_(b)], [again, []]);
        // And from here October is the older one again, whoever wrote it last.
        assert.equal(R.undoPlan(db, again[0]!)!.stays, 'replacement');
      });

    // ---------------------------------------------------------------- paid on another day
    for (const [i, [what, first, date, next]] of ([
      ['a day late', {}, '2026-10-06', '2026-11-05'],
      ['a week early', {}, '2026-09-28', '2026-11-05'],
      ['after the month-end it was due on', { nextDate: '2026-10-31' }, '2026-11-02', '2026-11-30'],
      ['late on a weekly schedule', { frequency: 'weekly' }, '2026-10-08', '2026-10-12'],
      ['late, with no end to the schedule', { numberOfPayments: null }, '2026-10-06', '2026-11-05'],
    ] as Array<[string, Partial<R.BillInput>, string, string]>).entries())
      for (const how of Object.keys(POSTS))
        await step(`${how}: ${what}`, async () => {
          const b = monthly(first);
          const { next: due, left } = schedule(b);
          const ids = await posted(how, b, { date });
          assert.equal(row(ids[0]!)!.date, date);
          stands(b, next, left === null ? null : left - 1);
          const [name, way] = Object.entries(WAYS)[i % 6]!;
          works(await only([...gone(ids), ...back(b, due), ...extra(name)], () => way(ids[0]!)));
          stands(b, due, left);
        });
    await step('due on the last days of a month: a shorter month ends before them, the next one does not', async () => {
      const y = Number(ledgerToday().slice(0, 4)) + 1, feb = `${y}-02-${new Date(Date.UTC(y, 2, 0)).getUTCDate()}`;
      const payer = account('Month-end Bank');
      const ahead = () => upcomingFlows(db, 600).filter((f) => f.accountId === payer).map((f) => f.date).slice(0, 4);
      const change = (b: number, o: Partial<R.BillInput>) =>
        must(R.saveBill(db, { id: b, type: 'expense', accountId: payer, amount: '1200', categoryId: food, nextDate: schedule(b).next, frequency: 'monthly', ...o }));
      for (const [day, due] of [
        [28, [`${y}-01-28`, `${y}-02-28`, `${y}-03-28`, `${y}-04-28`, `${y}-05-28`]],
        [29, [`${y}-01-29`, feb, `${y}-03-29`, `${y}-04-29`, `${y}-05-29`]],
        [31, [`${y}-01-31`, feb, `${y}-03-31`, `${y}-04-30`, `${y}-05-31`]],
      ] as Array<[number, string[]]>) {
        const b = monthly({ nextDate: due[0], numberOfPayments: null, accountId: payer });
        assert.deepEqual(ahead(), due.slice(0, 4), `the projection of day ${day}`);
        await posted('postBill', b);
        assert.deepEqual([schedule(b).next, ahead()], [due[1], due.slice(1)]);
        assert.equal(R.duePosts(db, { today: `${y}-03-30` }).find((d) => d.bill.id === b)?.periodsDue, day === 31 ? 1 : 2);
        // Another amount, saved from the form: the date is left as the page shows it.
        const form = await formOn(`/recurring/edit?id=${b}`, '/recurring/save', b);
        form.set('amount', '1300');
        works(await answer(await send('/recurring/save', form.submit())));
        assert.equal((await get(`/recurring/edit?id=${b}`)).includes(en ? `for day ${day} of the month` : `原本是 ${day} 日`), Number(feb.slice(8)) < day);
        works(said(R.skipBill(db, b)));
        assert.deepEqual([schedule(b).next, ahead()[0]], [due[2], due[2]], `day ${day} after February`);
        const [march] = await posted('an agent', b);
        assert.equal(schedule(b).next, due[3]);
        works(await WAYS.unpostBill!(march!));
        for (const how of ['postBill', 'an agent']) await posted(how, b);
        assert.equal(schedule(b).next, due[4]);
        R.deleteBill(db, b);
      }
      // Another date typed while it stood on the last day of February is meant. Another rhythm leaves the day as it was.
      for (const [what, o, next] of [
        ['a new date', { nextDate: `${y}-02-25` }, `${y}-03-25`],
        ['every quarter', { frequency: 'quarterly' }, `${y}-05-31`],
        ['every week', { frequency: 'weekly' }, `${y}-03-07`],
      ] as const) {
        const b = monthly({ nextDate: `${y}-01-31`, numberOfPayments: null, accountId: payer });
        works(said(R.skipBill(db, b)));
        change(b, o);
        works(said(R.skipBill(db, b)));
        assert.equal(schedule(b).next, next, what);
      }
      // One that goes by weeks has no day of the month to go back to: nothing about one on its form, nor once it goes by months.
      const b = monthly({ nextDate: `${y}-01-31`, frequency: 'weekly', numberOfPayments: null, accountId: payer });
      for (let week = 0; week < 4; week++) works(said(R.skipBill(db, b)));
      assert.equal(schedule(b).next, `${y}-02-28`);
      assert(!(await get(`/recurring/edit?id=${b}`)).includes(en ? 'of the month' : '原本是'));
      change(b, {});
      works(said(R.skipBill(db, b)));
      assert.equal(schedule(b).next, `${y}-03-28`, 'every month instead of every week');
    });
    await step('a date or amount corrected afterwards does not change which payment it was', async () => {
      const b = monthly(), m = mortgage('2.4', '2026-10-07', { numberOfPayments: 3 });
      made.push(m.id);
      const [one] = post(b), three = post(m.id);
      must(addEntry(db, { id: one, date: '2026-11-05', amount: '1300' } as never));
      works(await only([...gone([one!]), ...back(b, '2026-10-05')], () => WAYS['the undo button']!(one!)));
      stands(b, '2026-10-05', 3);
      must(addEntry(db, { id: three[1], amount: '10300' } as never));
      for (const id of three) sql("UPDATE transactions SET date = '2026-10-12' WHERE id = ?", id);
      works(await only([...gone(three), ...back(m.id, '2026-10-07')], () => WAYS.unpostBill!(three[2]!)));
      stands(m.id, '2026-10-07', 3);
    });

    // ---------------------------------------------------------------- once
    const nothingWritten = says(/沒有再寫一次|什麼都沒有寫/, /nothing was written/);
    await step('one page sent twice, posting and skipping', async () => {
      const b = monthly();
      const form = (await formOn('/recurring', '/recurring/post', b)).submit();
      works(await only(adds(b, '2026-11-05'), async () => answer(await send('/recurring/post', form))));
      stands(b, '2026-11-05', 2);
      const again = await only([], async () => answer(await send('/recurring/post', form)));
      refused(again, nothingWritten);
      assert.match(again.error, says(/2026-10-05 這一期已經過帳/, /2026-10-05 payment is already posted/));
      // The next month's: skipped, and the same page sent again.
      const skip = (await formOn('/recurring', '/recurring/skip', b)).submit();
      works(await only([/^\+ bill_postings /, ...moves(b, '2026-11-05', 2, '2026-12-05')], async () => answer(await send('/recurring/skip', skip))));
      const twice = await only([], async () => answer(await send('/recurring/skip', skip)));
      refused(twice, says(/2026-11-05 這一期已經跳過/, /2026-11-05 payment was already skipped/));
      stands(b, '2026-12-05', 1);
    });
    await step('three requests at once, of one page', async () => {
      const b = monthly();
      const form = (await formOn('/recurring', '/recurring/post', b)).submit(), skip = (await formOn('/recurring', '/recurring/skip', b)).submit();
      const r = await only(adds(b, '2026-11-05'), () => Promise.all([send('/recurring/post', form), send('/recurring/post', form), send('/recurring/skip', skip)]));
      assert.equal(r.filter((to) => to.includes('saved=1')).length, 1, r.join(' '));
      stands(b, '2026-11-05', 2);
      const two = monthly();
      const other = (await formOn('/recurring', '/recurring/skip', two)).submit();
      const s = await only([/^\+ bill_postings /, ...moves(two, '2026-10-05', 3, '2026-11-05')], () => Promise.all([send('/recurring/skip', other), send('/recurring/skip', other)]));
      assert.equal(s.filter((to) => to.includes('saved=1')).length, 1, s.join(' '));
      stands(two, '2026-11-05', 2);
    });
    await step('a second client that waits for the first', async () => {
      const b = monthly();
      const form = (await formOn('/recurring', '/recurring/post', b)).submit(), skip = (await formOn('/recurring', '/recurring/skip', b)).submit();
      const r = await only(adds(b, '2026-11-05'), async () => {
        db.exec('BEGIN IMMEDIATE');
        let waiting: Array<Promise<string>> = [];
        try {
          must(R.postBill(db, b, {}));
          waiting = [send('/recurring/post', form), send('/recurring/skip', skip)];
          // The server runs into the lock before it is let go.
          await new Promise((ok) => setTimeout(ok, 400));
        } finally {
          db.exec('COMMIT');
        }
        return Promise.all(waiting);
      });
      for (const to of r) assert.match(decodeURIComponent(to), nothingWritten);
      stands(b, '2026-11-05', 2);
    });
    await step('the same day again, from the engine and from an agent', async () => {
      const b = monthly();
      post(b, { date: '2026-10-05' });
      const r = await only([], () => said(R.postBill(db, b, { date: '2026-10-05' })));
      refused(r, /2026-10-05.*2026-11-05/);
      const a = await only([], () => agent(() => proposeBillPost(db, AGENT, { bill_id: b, date: '2026-10-05' })));
      assert.match(a.error, /period=2026-11-05/);
      stands(b, '2026-11-05', 2);
    });
    await step('two drafts of one payment, and a draft of one posted on the page since', async () => {
      const b = monthly();
      const [first, twin, third] = [1, 2, 3].map(() => draftOf(proposeBillPost(db, AGENT, { bill_id: b })));
      const confirm = (id: string) => agent(() => confirmDraft(db, AGENT, id, { allow_history_change: true }));
      works(confirm(first!));
      refused(await only([], () => confirm(twin!)));
      const later = draftOf(proposeBillPost(db, AGENT, { bill_id: b }));
      await posted('the page', b);
      for (const id of [third!, later]) refused(await only([], () => confirm(id)));
      stands(b, '2026-12-05', 1);
    });
    await step('a page opened before the schedule was changed', async () => {
      const b = monthly({ comment: 'stale' });
      const pages = {
        '/recurring/post': (await formOn('/recurring', '/recurring/post', b)).submit(),
        '/recurring/skip': (await formOn('/recurring', '/recurring/skip', b)).submit(),
        '/recurring/save': new URLSearchParams([...(await formOn(`/recurring/edit?id=${b}`, '/recurring/save', b)).submit()]),
      };
      must(R.saveBill(db, { id: b, type: 'expense', accountId: bank, amount: '900', categoryId: food, nextDate: '2026-10-05', frequency: 'monthly', numberOfPayments: 3, comment: 'stale' }));
      for (const [path, form] of Object.entries(pages)) {
        const r = await only([], async () => answer(await send(path, form)));
        refused(r, says(/在你打開之後變過了/, /changed after you opened the page/), path);
      }
      // A form from before pages said which payment they were about.
      const bare = await only([], async () => answer(await send('/recurring/post', { id: String(b), date: '2026-10-05', amount: '900' })));
      refused(bare, nothingWritten);
      refused(await only([], async () => answer(await send('/recurring/skip', { id: String(b) }))));
    });
    await step('an undo of something else than the page showed', async () => {
      const b = monthly();
      const [october] = post(b);
      const undo = async (id: number) => (await formOn(`/new?edit=${id}`, '/recurring/unpost', id)).submit();
      const old = await undo(october!);
      const [november] = post(b);
      for (const path of ['/recurring/unpost', '/delete']) {
        const r = await only([], async () => answer(await send(path, old)));
        refused(r, says(/變過了，所以什麼都沒有刪/, /nothing was deleted/), path);
      }
      const seen = await undo(november!);
      must(addEntry(db, { id: november, amount: '1201' } as never));
      refused(await only([], async () => answer(await send('/recurring/unpost', seen))), undefined, 'an undo of an entry corrected since');
      const now = await undo(november!);
      works(await only([...gone([november!]), ...back(b, '2026-11-05')], async () => answer(await send('/recurring/unpost', now))));
      refused(await only([], async () => answer(await send('/recurring/unpost', now))), undefined, 'the same undo a second time');
    });

    // ---------------------------------------------------------------- the last one
    const over = says(/期數已經用完/, /no payments left/);
    for (const how of Object.keys(POSTS))
      await step(`${how}: the last payment, and it comes back`, async () => {
        const b = monthly({ numberOfPayments: 1 });
        const ids = await posted(how, b);
        stands(b, '2026-11-05', 0);
        assert(!(await formOn('/recurring', '/recurring/post', b)).hasForm, 'the page offers another one');
        for (const more of ['postBill', 'an agent']) assert.match((await only([], () => POSTS[more]!(b))).error, over, more);
        assert.match((await only([], () => said(R.postBill(db, b)))).error, over);
        assert.match((await only([], () => said(R.skipBill(db, b)))).error, over);
        assert.match((await only([], async () => answer(await send('/recurring/post', { id: String(b), period: '2026-11-05', amount: '1200' })))).error, over);
        stands(b, '2026-11-05', 0);
        works(await only([...gone(ids), ...back(b, '2026-10-05')], () => WAYS['a delete button']!(ids[0]!)));
        stands(b, '2026-10-05', 1);
        // Undone as an older one, at none left, it can still be entered again: it was paid for.
        await posted(how, b);
        must(R.saveBill(db, { id: b, type: 'expense', accountId: bank, amount: '1200', categoryId: food, nextDate: '2026-12-05', frequency: 'monthly', numberOfPayments: 0 }));
        const [old] = db.prepare('SELECT id FROM transactions WHERE from_bill = ?').pluck().all(b) as number[];
        works(await WAYS.deleteEntry!(old!));
        stands(b, '2026-12-05', 0);
        const again = await only([...adds(b), ...extra(how)], () => posted(how, b, { period: '2026-10-05' }));
        assert.equal(again.length, 1);
        stands(b, '2026-12-05', 0);
      });
    await step('the last payment skipped', async () => {
      const b = monthly({ numberOfPayments: 1 });
      works(said(R.skipBill(db, b, { period: '2026-10-05', rev: R.billRev(db, b) })));
      stands(b, '2026-11-05', 0);
      assert.match((await only([], () => said(R.skipBill(db, b)))).error, over);
      assert.deepEqual(open_(b), []);
    });
    await step('a schedule without an end has none after a posting, a skip and an undo', async () => {
      const b = monthly({ numberOfPayments: null });
      const [first] = post(b);
      stands(b, '2026-11-05', null);
      works(await WAYS['an agent']!(first!));
      stands(b, '2026-10-05', null);
      works(said(R.skipBill(db, b)));
      stands(b, '2026-11-05', null);
    });
    await step('the form of a schedule that is over keeps it over', async () => {
      const b = monthly({ numberOfPayments: 1 });
      post(b);
      const form = async () => formOn(`/recurring/edit?id=${b}`, '/recurring/save', b);
      assert.equal((await form()).value('numberOfPayments'), '0');
      works(await answer(await send('/recurring/save', (await form()).submit())));
      stands(b, '2026-11-05', 0);
      for (const wrong of ['-1', '1.5', 'two']) assert.match((await only([], async () => answer(await send('/recurring/save', (await form()).set('numberOfPayments', wrong).submit())))).error, says(/剩餘期數要是整數/, /must be a whole number/), wrong);
      works(await answer(await send('/recurring/save', (await form()).set('numberOfPayments', '').submit())));
      stands(b, '2026-11-05', null);
      assert.match((await only([], () => said(R.saveBill(db, { type: 'expense', accountId: bank, amount: '1', nextDate: '2026-10-05', frequency: 'monthly', numberOfPayments: 0 })))).error, says(/1 以上的整數/, /1 or more/));
    });

    // ---------------------------------------------------------------- skipped, edited, deleted since
    const later = (b: number) => R.undoPlan(db, db.prepare('SELECT MIN(id) FROM transactions WHERE from_bill = ?').pluck().get(b) as number)!.stays;
    for (const [i, how] of ['the page', 'the engine'].entries())
      await step(`a month skipped by ${how} after a posting stays skipped when that is undone`, async () => {
        const b = monthly();
        const [october] = post(b);
        if (i) works(said(R.skipBill(db, b, { period: '2026-11-05' })));
        else works(await answer(await send('/recurring/skip', (await formOn('/recurring', '/recurring/skip', b)).submit())));
        stands(b, '2026-12-05', 1);
        const why = later(b);
        const [name, way] = Object.entries(WAYS)[i * 5]!;
        works(await only([...gone([october!]), ...extra(name)], () => way(october!)));
        stands(b, '2026-12-05', 1);
        assert.equal(why, 'skipped');
        // October was paid for; the skipped month is not on offer.
        assert.deepEqual(open_(b), ['2026-10-05']);
        assert.equal((await formOn('/recurring', '/recurring/post', b, { period: '2026-11-05' })).hasForm, false);
        await posted('the page', b, { period: '2026-10-05' });
        stands(b, '2026-12-05', 1);
      });
    const edit = (b: number, o: Partial<R.BillInput>) =>
      must(R.saveBill(db, { id: b, type: 'expense', accountId: bank, amount: '1200', categoryId: food, nextDate: schedule(b).next, frequency: 'monthly', numberOfPayments: schedule(b).left, ...o }));
    for (const [what, change] of [['next date', { nextDate: '2027-01-20' }], ['payments left', { numberOfPayments: 9 }], ['end', { numberOfPayments: null }], ['frequency', { frequency: 'weekly' }]] as Array<[string, Partial<R.BillInput>]>)
      await step(`a schedule whose ${what} was changed since stays as it was set`, async () => {
        const b = monthly();
        const [october] = post(b);
        edit(b, change);
        const set = schedule(b), why = later(b);
        works(await only(gone([october!]), () => WAYS['a delete button']!(october!)));
        assert.deepEqual([schedule(b), why], [set, 'edited']);
      });
    await step('that a month can be entered again is said when it can, and not when the schedule was set back to it or it was skipped after all', async () => {
      const promised = async (id: number) => [
        says(/可以補過帳/, /can be posted again/).test(plain(await get(`/new?edit=${id}`))),
        /can be posted again/.test(proposeDelete(db, AGENT, { id }).summary),
      ];
      for (const [what, since, free] of [
        ['later', (b: number) => edit(b, { nextDate: '2027-01-20' }), true],
        ['back to it', (b: number) => edit(b, { nextDate: '2026-10-05', numberOfPayments: 3 }), false],
        ['before it', (b: number) => edit(b, { nextDate: '2026-09-05', numberOfPayments: 3 }), false],
        ['back to it, and it was skipped', (b: number) => (edit(b, { nextDate: '2026-10-05' }), works(said(R.skipBill(db, b)))), false],
      ] as Array<[string, (b: number) => void, boolean]>) {
        const b = monthly();
        const [october] = post(b);
        since(b);
        assert.deepEqual(await promised(october!), [free, free], what);
        works(await only(gone([october!]), () => WAYS['the undo button']!(october!)));
        assert.deepEqual(open_(b), free ? ['2026-10-05'] : [], what);
      }
    });
    await step('another amount, or a date that was changed and put back, is no reason to leave it', async () => {
      const b = monthly();
      const [october] = post(b);
      edit(b, { amount: '1500', comment: 'dearer now' });
      edit(b, { nextDate: '2027-01-20', amount: '1500' });
      edit(b, { nextDate: '2026-11-05', amount: '1500' });
      works(await only([...gone([october!]), ...back(b, '2026-10-05')], () => WAYS.unpostBill!(october!)));
      stands(b, '2026-10-05', 3);
    });
    await step('a schedule set back by hand to look as if the latest posting had not been', async () => {
      const b = monthly();
      const [october] = post(b), [november] = post(b, { period: '2026-11-05', date: '2026-11-07' });
      edit(b, { nextDate: '2026-11-05', numberOfPayments: 2 });
      // Its own posting is still there, if on another day.
      refused(await only([], () => said(R.postBill(db, b))), new RegExp(`2026-11-05.*#${november}`));
      const why = later(b);
      works(await only(gone([october!]), () => WAYS.unpostBill!(october!)));
      stands(b, '2026-11-05', 2);
      assert.deepEqual([why, open_(b)], ['newer', ['2026-10-05']]);
      // Skipped instead, it goes on.
      works(said(R.skipBill(db, b)));
      stands(b, '2026-12-05', 1);
      // November goes too; it cannot give back what was skipped.
      works(await only(gone([november!]), () => WAYS.unpostBill!(november!)));
      stands(b, '2026-12-05', 1);
      assert.deepEqual(open_(b), ['2026-10-05'], 'a period that was skipped last is not on offer');
    });
    await step('or as if the latest had never been posted, once that was undone', async () => {
      const b = monthly();
      const [october] = post(b), [november] = post(b);
      edit(b, { nextDate: '2027-01-20' });
      works(await WAYS.unpostBill!(november!));
      edit(b, { nextDate: '2026-11-05', numberOfPayments: 2 });
      // Date, count and frequency are those October left behind. What November used was not given back.
      works(await only(gone([october!]), () => WAYS.unpostBill!(october!)));
      stands(b, '2026-11-05', 2);
    });
    await step('a deleted schedule stays away, and its undone months with it', async () => {
      const b = monthly();
      const [october] = post(b), [november] = post(b);
      works(await WAYS.unpostBill!(october!));
      const form = (await formOn('/recurring', '/recurring/post', b, { period: '2026-10-05' })).submit();
      must(R.deleteBill(db, b));
      assert.deepEqual(R.undonePeriods(db, b), []);
      refused(await only([], async () => answer(await send('/recurring/post', form))));
      const [name, way] = ['an agent', WAYS['an agent']!] as const;
      works(await only([...gone([november!]), ...extra(name)], () => way(november!)));
      assert.equal(R.listBills(db).some((x) => x.id === b), false);
    });

    // ---------------------------------------------------------------- what a button says of the schedule
    /** Every button for October there is, and what it asks. */
    const buttons = async (id: number) =>
      (
        await Promise.all(
          ([['/transactions', '/delete'], ['/new', '/delete'], [`/account?id=${bank}`, '/delete'], ['/recurring', '/recurring/unpost'], [`/new?edit=${id}`, '/recurring/unpost']] as const).map(
            async ([url, action]) => ({ url, action, page: await formOn(url, action, id) }),
          ),
        )
      ).filter((x) => x.page.hasForm).map((x) => ({ ...x, asks: x.page.form.dataset.confirm!, press: async () => answer(await send(x.action, x.page.submit())) }));
    const both = (o: Partial<R.BillInput> = {}) => { const b = monthly(o); return { b, october: post(b), november: post(b) }; };
    type Two = { b: number; october: number[]; november: number[] };
    const without = async ({ november }: Two) => works(await WAYS.unpostBill!(november[0]!));
    let roles: Array<Record<string, unknown>> = [];
    interface Case {
      make: () => Two;
      /** October's rows are what they were, and what was said of the schedule is not so any more. */
      then: (x: Two) => unknown;
      /** How many pages have a button before and after; five when absent. */
      pages?: [number, number];
      /** The pages do not say it, only an agent's preview does. */
      unsaid?: true;
      entriesOnly?: true;
    }
    const CASES: Record<string, Case> = {
      'it can be entered again, until the schedule is deleted': { make: both, then: ({ b }) => must(R.deleteBill(db, b)) },
      'the schedule stays because of November, until that is skipped instead': { make: both, then: async (x) => { await without(x); works(said(R.skipBill(db, x.b))); } },
      'the schedule stays because of November, until it is set to another date without it': { make: both, then: async (x) => { await without(x); edit(x.b, { nextDate: '2027-01-20' }); } },
      'it can be entered again, until the schedule is set back to it': { make: () => { const x = both(); edit(x.b, { nextDate: '2027-01-20' }); return x; }, then: ({ b }) => edit(b, { nextDate: '2026-10-05' }) },
      'it can be entered again, until it is skipped after all and the schedule put back': {
        make: () => { const b = monthly(), october = post(b); works(said(R.skipBill(db, b))); return { b, october, november: [] }; },
        then: ({ b }) => { edit(b, { nextDate: '2026-10-05', numberOfPayments: 3 }); works(said(R.skipBill(db, b))); edit(b, { nextDate: '2026-12-05', numberOfPayments: 1 }); },
      },
      'where the schedule stands, until December is posted': { make: both, then: ({ b }) => void post(b), unsaid: true },
      'where the schedule stands, until it has more payments left': { make: both, then: ({ b }) => void edit(b, { numberOfPayments: 9 }), unsaid: true },
      // Without the roles of its rows it could not be taken back, and nothing was said of the two that go along.
      'nothing of what goes along, until it is known what they are': {
        make: () => {
          const m = mortgage('2.4', '2026-10-05');
          made.push(m.id);
          const x = { b: m.id, october: unrecord(db, post(m.id)), november: post(m.id) };
          roles = db.prepare("SELECT * FROM category_roles WHERE role IN ('mortgage_principal', 'mortgage_interest')").all() as typeof roles;
          sql("DELETE FROM category_roles WHERE role IN ('mortgage_principal', 'mortgage_interest')");
          return x;
        },
        then: () => { for (const r of roles) sql(`INSERT INTO category_roles (${Object.keys(r).join(', ')}) VALUES (${Object.keys(r).map(() => '?').join(', ')})`, ...Object.values(r)); },
        pages: [3, 5],
      },
      'that the schedule stays at November when only the entries go, until it is set to another date': {
        make: () => { const b = monthly(); return { b, october: unrecord(db, post(b)), november: [] }; },
        then: ({ b }) => edit(b, { nextDate: '2026-12-24' }),
        pages: [1, 1],
        entriesOnly: true,
      },
    };
    for (const [what, c] of Object.entries(CASES))
      // The first of them by every button and by an agent, the others by one after the other.
      for (const which of c === Object.values(CASES)[0] ? [0, 1, 2, 3, 4, 5] : [Object.values(CASES).indexOf(c)])
        await step(`a button says ${what}`, async () => {
          const x = c.make(), id = x.october[0]!;
          const propose = () => proposeDelete(db, AGENT, { id, ...(c.entriesOnly ? { entries_only: true } : {}) });
          const confirm = (d: ReturnType<typeof propose>) => agent(() => confirmDraft(db, AGENT, draftOf(d), { allow_history_change: true }));
          const old = await buttons(id), draft = c.pages?.[0] === 3 ? null : propose();
          await c.then(x);
          for (const { url, press } of old) refused(await only([], press), says(/^這次過帳或它的排程在你打開之後變過了，所以什麼都沒有刪/, /^This posting or its schedule changed after you opened the page, so nothing was deleted/), url);
          if (draft) refused(await only([], () => confirm(draft)), says(/^refused at confirm: 這次過帳或它的排程/, /^refused at confirm: This posting or its schedule changed/));
          // Read again it says what is so now, and is that.
          const now = await buttons(id), again = propose();
          assert.deepEqual([old.length, now.length], c.pages ?? [5, 5]);
          for (const { url, asks } of now) assert.equal(old.some((o) => o.url === url && o.asks === asks), !!c.unsaid, `${url}: ${asks}`);
          if (draft) assert.notEqual(again.summary.replace(/^.*?: /, ''), draft.summary.replace(/^.*?: /, ''));
          const button = now[which % (now.length + 1)];
          works(await only([...gone(x.october), ...(button ? [] : extra('an agent'))], button ? button.press : () => confirm(again)));
        });

    // ---------------------------------------------------------------- entered again
    await step('an undone month is entered again once, and undone again', async () => {
      const b = monthly();
      const [october] = post(b);
      post(b);
      post(b);
      stands(b, '2027-01-05', 0);
      works(await WAYS['the undo button']!(october!));
      const page = async () => (await formOn('/recurring', '/recurring/post', b, { period: '2026-10-05' })).submit();
      const old = await page();
      edit(b, { amount: '1300' });
      refused(await only([], async () => answer(await send('/recurring/post', old))), says(/在你打開之後變過了/, /changed after you opened the page/));
      const form = await page(), slotOf = slot(b, '2026-10-05');
      refused(await only([], () => said(R.postBill(db, b, { period: '2026-11-05', replaces: slotOf }))), undefined, 'another month in its place');
      works(await only(adds(b), async () => answer(await send('/recurring/post', form))));
      for (const twice of [async () => answer(await send('/recurring/post', form)), () => said(R.postBill(db, b, { replaces: slotOf })), () => said(R.postBill(db, b, { period: '2026-10-05', replaces: slotOf }))]) {
        refused(await only([], twice), says(/不能補過帳|已經過帳|變過了/, /cannot be posted again|already posted|changed after/));
      }
      // Undone and entered again as often as one likes: the schedule never moves.
      for (const how of Object.keys(POSTS)) {
        const [standing] = db.prepare("SELECT id FROM transactions WHERE from_bill = ? AND date = '2026-10-05'").pluck().all(b) as number[];
        works(await only(gone([standing!]), () => WAYS.deleteEntry!(standing!)));
        stands(b, '2027-01-05', 0);
        assert.deepEqual(open_(b), ['2026-10-05']);
        await only([...adds(b), ...extra(how)], () => posted(how, b, { period: '2026-10-05', date: '2026-10-05' }));
        stands(b, '2027-01-05', 0);
      }
    });
    await step('a month the schedule was set back to is due, not entered again for nothing', async () => {
      const b = monthly();
      const [october] = post(b);
      post(b);
      works(await WAYS.unpostBill!(october!));
      const form = (await formOn('/recurring', '/recurring/post', b, { period: '2026-10-05' })).submit(), slotOf = slot(b, '2026-10-05');
      edit(b, { nextDate: '2026-10-05', numberOfPayments: 2 });
      assert.deepEqual(open_(b), []);
      refused(await only([], () => said(R.postBill(db, b, { replaces: slotOf }))));
      refused(await only([], async () => answer(await send('/recurring/post', form))));
      await only(adds(b, '2026-11-05'), () => posted('postBill', b));
      stands(b, '2026-11-05', 1);
      // November has its entry already.
      refused(await only([], () => said(R.postBill(db, b))));
    });
    await step('a month given back to the schedule, which then was set past it, is not free', async () => {
      const b = monthly();
      works(await WAYS.unpostBill!(post(b)[0]!));
      edit(b, { nextDate: '2026-11-05' });
      stands(b, '2026-11-05', 3);
      assert.deepEqual(open_(b), []);
    });
    await step('the day of another posting is taken, for this bill only', async () => {
      const b = monthly(), other = monthly({ nextDate: '2026-11-05' });
      const [october] = post(b);
      const [november] = post(b);
      works(await WAYS.unpostBill!(october!));
      const taken = says(new RegExp(`2026-11-05 已經有一次過帳（#${november}）`), new RegExp(`already has a posting on 2026-11-05 \\(#${november}\\)`));
      for (const how of Object.keys(POSTS)) {
        assert.match((await only([], () => POSTS[how]!(b, { period: '2026-10-05', date: '2026-11-05' }))).error, taken, how);
        assert.match((await only([], () => POSTS[how]!(b, { date: '2026-11-05' }))).error, taken, how);
      }
      await only(adds(other, '2026-12-05'), () => posted('postBill', other));
      await only(adds(b), () => posted('postBill', b, { period: '2026-10-05', date: '2026-11-04' }));
    });
    await step('a month that was never undone, or never posted, is not one to enter again', async () => {
      const b = monthly();
      post(b);
      const past = says(/不能補過帳/, /cannot be posted again/);
      for (const period of ['2026-10-05', '2026-09-05', '2026-12-05']) {
        assert.match((await only([], () => said(R.postBill(db, b, { period, replaces: -1 })))).error, past);
        refused(await only([], () => said(R.postBill(db, b, { period }))), undefined, period);
        refused(await only([], () => agent(() => proposeBillPost(db, AGENT, { bill_id: b, period }))), undefined, period);
      }
      // Of another schedule.
      const c = monthly();
      const [first] = post(c);
      post(c);
      works(await WAYS.unpostBill!(first!));
      assert.match((await only([], () => said(R.postBill(db, b, { replaces: slot(c, '2026-10-05') })))).error, past);
    });
    await step('a mortgage payment and a fund purchase are entered again with all their rows', async () => {
      const m = mortgage('2.4', '2026-10-09'), s = saving('fund again', { nextDate: '2026-10-25' });
      made.push(m.id, s);
      const loan = post(m.id), bought = post(s, units);
      post(m.id);
      post(s);
      for (const ids of [loan, bought]) works(await only(gone(ids), () => WAYS['the undo button']!(ids[1]!)));
      const three = await posted('the page', m.id, { period: '2026-10-09' });
      assert.deepEqual(three.map((id) => row(id)!.type), ['transfer', 'expense', 'expense']);
      const p = (await formOn('/recurring', '/recurring/post', s, { period: '2026-10-25' })).set('quantity', '99').set('price', '30');
      const from = lastId() + 1;
      works(await answer(await send('/recurring/post', p.submit())));
      assert.deepEqual(since(s, from).map((id) => row(id)!.amount), [300000, -297000]);
      assert.deepEqual([schedule(m.id).next, schedule(s).next], ['2026-12-09', '2026-12-25']);
      assert.deepEqual(R.undonePeriods(db).filter((x) => [m.id, s].includes(x.bill.id)), []);
    });

    // ---------------------------------------------------------------- from before there were records
    const unknown = says(/查不到，所以沒有刪/, /nothing was deleted and nothing is guessed|unknown and is not guessed/);
    for (const [what, make] of [
      ['a one-row bill', () => { const b = monthly(); return { b, ids: post(b, { period: '2026-10-05', date: '2026-10-06' }) }; }],
      ['a mortgage payment', () => { const m = mortgage('2.4', '2026-10-05'); made.push(m.id); return { b: m.id, ids: post(m.id) }; }],
      ['a fund purchase', () => { const s = saving('older fund', { nextDate: '2026-10-05' }); made.push(s); return { b: s, ids: post(s, units) }; }],
    ] as Array<[string, () => { b: number; ids: number[] }]>) {
      await step(`${what} without a record, the latest: refused, with what can be done`, async () => {
        const { b, ids } = make();
        unrecord(db, ids);
        const plan = R.undoPlan(db, ids[0]!)!;
        assert.deepEqual([plan.stays, plan.entriesOnly, plan.backTo, plan.period], ['unrecorded', true, null, null]);
        await refuses(ids, [en ? /unknown/ : /查不到|unknown/]);
        assert.match((await WAYS['the undo button']!(ids[0]!)).error, unknown);
        // The lists lead to the page where it can be chosen; they offer no button that would be refused.
        const html = await get(`/account?id=${row(ids[0]!)!.account_id}`);
        assert(html.includes(`/new?edit=${ids[0]}#undo`), 'no way there');
        assert(!new RegExp(`action="/delete"[^>]*>\\s*<input type="hidden" name="id" value="${ids[0]}"`).test(html), 'there is a button');
        const page = plain(await get(`/new?edit=${ids[0]}`));
        assert.match(page, says(/過帳前排程停在哪一天、還剩幾期，帳本裡查不到/, /are not in the ledger and are not guessed/));
        for (const id of ids) assert(page.includes(`#${id}`), `the page does not name #${id}`);
        assert(page.includes(schedule(b).next), 'the page does not say where the schedule stays');
      });
      for (const [name, way] of Object.entries(ENTRIES_ONLY))
        await step(`${what} without a record: only its entries, by ${name}`, async () => {
          const { b, ids } = make();
          unrecord(db, ids);
          const was = schedule(b);
          works(await only([...gone(ids), ...extra(name)], () => way(ids.at(-1)!)));
          assert.deepEqual(schedule(b), was);
          assert.deepEqual(open_(b), [], 'no month is made up');
        });
    }
    await step('an older one without a record goes, and the schedule stays', async () => {
      for (const after of ['posted', 'posted without a record', 'skipped'] as const)
        for (const [name, way] of Object.entries(WAYS)) {
          const b = monthly();
          const [october] = unrecord(db, post(b));
          if (after === 'skipped') works(said(R.skipBill(db, b)));
          else {
            const ids = post(b);
            if (after !== 'posted') unrecord(db, ids);
          }
          works(await only([...gone([october!]), ...extra(name)], () => way(october!)));
          stands(b, '2026-12-05', 1);
          assert.deepEqual(open_(b), []);
        }
    });
    await step('one without a record behind an undone one that has it', async () => {
      const b = monthly();
      const [october] = unrecord(db, post(b));
      const [november] = post(b);
      works(await only([...gone([november!]), ...back(b, '2026-11-05')], () => WAYS.unpostBill!(november!)));
      // The schedule stands after October again, and what it was before that is still unknown.
      assert.equal(R.undoPlan(db, october!)!.stays, 'unrecorded');
      refused(await only([], () => WAYS.unpostBill!(october!)));
    });
    await step('one without a record that is not whole: neither choice', async () => {
      const m = mortgage('2.4', '2026-10-05');
      made.push(m.id);
      const ids = unrecord(db, post(m.id));
      drop(db, ids[1]!);
      const rest = [ids[0]!, ids[2]!];
      await refuses(rest, []);
      for (const [name, way] of Object.entries(ENTRIES_ONLY)) for (const id of rest) refused(await only([], () => way(id)), undefined, name);
      assert.doesNotMatch(plain(await get(`/new?edit=${ids[0]}`)), says(/只刪這/, /Delete only/));
    });
    await step('only the entries is not a choice where the schedule goes back', async () => {
      const b = monthly();
      const [october] = post(b);
      refused(await only([], () => said(R.unpostBill(db, october!, { entriesOnly: true }))));
      assert.match((await only([], () => ENTRIES_ONLY['an agent']!(october!))).error, /without entries_only/);
      const plainEntry = must(addEntry(db, { date: '2026-10-05', type: 'expense', accountId: bank, amount: '5', categoryId: food })).id!;
      assert.match((await only([], () => ENTRIES_ONLY['an agent']!(plainEntry))).error, /not posted from a recurring bill/);
      // Agreed to for a posting that has got a successor since: what the schedule does is the same, but it is not what was shown.
      const c = monthly();
      const [first] = unrecord(db, post(c));
      const form = (await formOn(`/new?edit=${first}`, '/recurring/unpost', first!)).submit();
      must(addEntry(db, { id: first, amount: '1300' } as never));
      refused(await only([], async () => answer(await send('/recurring/unpost', form))));
    });

    // ---------------------------------------------------------------- two currencies
    const dollars = account('Dollar Bank', 'USD');
    await step('a schedule from one currency to another needs both amounts', async () => {
      const across = { type: 'transfer', accountId: bank, toAccountId: dollars, amount: '3200', nextDate: '2026-10-05', frequency: 'monthly' } as const;
      assert.match((await only([], () => said(R.saveBill(db, across)))).error, says(/跨幣別/, /currenc/));
      const b = bill({ ...across, transferAmount: '100' });
      const p = await formOn('/recurring', '/recurring/post', b);
      assert.deepEqual([p.value('amount'), p.value('transferAmount')], ['3200', '100']);
      const [first] = await posted('the page', b);
      assert.deepEqual([row(first!)!.amount, row(first!)!.transfer_amount], [320000, 10000]);
      // Another amount leaves: what arrives is not the schedule's figure any more.
      const wrong = await only([], () => said(R.postBill(db, b, { amount: '3300' })));
      assert.match(wrong.error, says(/「轉入金額」必須填/, /Amount received|received/));
      const [second_] = since(b, must(R.postBill(db, b, { amount: '3300', transferAmount: '103.5' })).id!);
      assert.deepEqual([row(second_!)!.amount, row(second_!)!.transfer_amount], [330000, 10350]);
      refused(agent(() => proposeBillPost(db, AGENT, { bill_id: b, amount: '3300' })));
      works(agent(() => confirmDraft(db, AGENT, draftOf(proposeBillPost(db, AGENT, { bill_id: b, amount: '3300', to_amount: '103.5' })), { allow_history_change: true })));
    });
    await step('one saved with the same number on both sides says what is not known', async () => {
      const b = bill({ type: 'transfer', accountId: bank, toAccountId: dollars, amount: '3200', transferAmount: '100', nextDate: '2026-10-05' });
      sql('UPDATE transactions SET transfer_amount = amount WHERE bill_id = ?', b);
      const p = await formOn('/recurring', '/recurring/post', b);
      assert.deepEqual([p.value('amount'), p.value('transferAmount')], ['3200', '']);
      assert.throws(() => p.submit(), /transferAmount is required/);
      refused(await only([], () => said(R.postBill(db, b))));
      works(await answer(await send('/recurring/post', p.set('transferAmount', '99').submit())));
      assert.deepEqual(db.prepare('SELECT amount, transfer_amount FROM transactions WHERE from_bill = ?').raw().all(b), [[320000, 9900]]);
    });
    await step('a fee on the way: both of the schedule\'s own amounts', async () => {
      const b = bill({ type: 'transfer', accountId: bank, toAccountId: second, amount: '1015', transferAmount: '1000', nextDate: '2026-10-05' });
      const [first] = post(b);
      assert.deepEqual([row(first!)!.amount, row(first!)!.transfer_amount], [101500, 100000]);
      assert.match((await only([], () => said(R.postBill(db, b, { amount: '2015' })))).error, says(/一起填「轉入金額」/, /needs its “Amount received” too/));
      works(said(R.postBill(db, b, { amount: '2015', transferAmount: '2000' })));
    });
    await step('a bill priced in another currency than the account that pays it', async () => {
      const b = monthly({ currency: 'CNY', amount: '1800' });
      const p = await formOn('/recurring', '/recurring/post', b);
      assert.equal(p.value('amount'), '');
      assert.throws(() => p.submit(), /amount is required/);
      const r = await only([], () => said(R.postBill(db, b)));
      assert.match(r.error, says(/以 CNY 計價，請填入實際從帳戶扣的 TWD 金額/, /priced in CNY: enter the TWD amount/));
      refused(await only([], () => agent(() => proposeBillPost(db, AGENT, { bill_id: b }))));
      const [first] = await posted('the page', b, { amount: '8023' });
      assert.equal(row(first!)!.amount, -802300);
    });
    await step('an amount that is no number is not the schedule\'s amount', async () => {
      const b = monthly();
      for (const amount of ['12oo', '-5', '0']) refused(await only([], () => said(R.postBill(db, b, { amount }))), undefined, amount);
      const s = bill({ type: 'transfer', toAccountId: second, amount: '500', nextDate: '2026-10-05' });
      for (const transferAmount of ['x', '0']) refused(await only([], () => said(R.postBill(db, s, { transferAmount }))), undefined, transferAmount);
    });

    // ---------------------------------------------------------------- an agent's undo
    const confirmed = (r: { data: unknown }) => confirmDraft(db, AGENT, draftOf(r), { allow_history_change: true }).data as { batch_id: number };
    const undone = (batch: number): Line[] => [new RegExp(`^import_batches ${batch} undone_at: null`)];
    const undoes = (batch: number) => () => agent(() => undoAgentBatch(db, AGENT, batch));
    /** Something entered after them, so that the numbers of the rows before it are not given out again once they are deleted. */
    const anything = () => must(addEntry(db, { date: '2026-10-01', type: 'expense', accountId: bank, amount: '5', categoryId: food }));
    await step('a posting confirmed and undone', async () => {
      const b = monthly({ numberOfPayments: 1 });
      const before = look(db);
      const draft = proposeBillPost(db, AGENT, { bill_id: b, date: '2026-10-06', period: '2026-10-05' });
      const shown = draft.data as { period: string; schedule: unknown };
      assert.deepEqual([shown.period, shown.schedule], ['2026-10-05', { before: { next_date: '2026-10-05', payments_left: 1 }, after: { next_date: '2026-11-05', payments_left: 0 } }]);
      const { batch_id } = confirmed(draft);
      stands(b, '2026-11-05', 0);
      const r = undoAgentBatch(db, AGENT, batch_id);
      assert.match(r.summary, /goes back from 2026-11-05 with 0 payment\(s\) left to 2026-10-05 with 1/);
      stands(b, '2026-10-05', 1);
      assert.deepEqual(changes(before, look(db)).filter((x) => !/^\+ (import_batches|bill_postings) /.test(x)), []);
    });
    await step('a posting confirmed, a later one posted, and the batch undone', async () => {
      const b = monthly();
      const { batch_id } = confirmed(proposeBillPost(db, AGENT, { bill_id: b }));
      post(b);
      const first = db.prepare('SELECT MIN(id) FROM transactions WHERE from_bill = ?').pluck().get(b) as number;
      const r = await only([...gone([first]), ...undone(batch_id)], () => undoAgentBatch(db, AGENT, batch_id));
      assert.match(r.summary, /stays at 2026-12-05 with 1 payment\(s\) left, because a later period was posted.*2026-10-05 payment can be posted again/);
      const due = recurringDue(db, {}).data as { undone_periods: Array<{ bill_id: number; period: string }> };
      assert.deepEqual(due.undone_periods.filter((x) => x.bill_id === b).map((x) => x.period), ['2026-10-05']);
      // Put back by the agent: no payment is used.
      const again = proposeBillPost(db, AGENT, { bill_id: b, period: '2026-10-05' });
      assert.match(again.summary, /takes the place of a posting that was undone: no payment is used and the schedule stays at 2026-12-05/);
      confirmed(again);
      stands(b, '2026-12-05', 1);
    });
    await step('a deletion confirmed and undone: rows, record and schedule as they were', async () => {
      for (const which of ['the latest', 'an older one', 'the last payment', 'one that was entered again'] as const) {
        const m = mortgage('2.4', '2026-10-05', { numberOfPayments: which === 'the last payment' ? 1 : 3 });
        made.push(m.id);
        let ids = post(m.id);
        if (which === 'an older one' || which === 'one that was entered again') post(m.id);
        if (which === 'one that was entered again') {
          works(await WAYS.unpostBill!(ids[0]!));
          ids = await posted('postBill', m.id, { period: '2026-10-05' });
        }
        const before = look(db);
        const { batch_id } = confirmed(proposeDelete(db, AGENT, { id: ids[1]! }));
        assert.deepEqual(alive(ids), []);
        works(undoes(batch_id)());
        assert.deepEqual(changes(before, look(db)).filter((x) => !x.startsWith('+ import_batches ')), [], which);
        // Undone as before, by any other way.
        const plan = R.undoPlan(db, ids[0]!)!;
        assert.equal(plan.problem, null);
        assert.equal(plan.stays, which === 'an older one' ? 'newer' : which === 'one that was entered again' ? 'replacement' : null);
      }
    });
    await step('a deletion cannot be undone over what was written since', async () => {
      const refusedBecause = async (batch: number, why: RegExp) => {
        refused(await only([], undoes(batch)), why);
      };
      // The same month posted again: as the next one, and in its old place.
      const b = monthly();
      const [october] = post(b);
      anything();
      const first = confirmed(proposeDelete(db, AGENT, { id: october! })).batch_id;
      post(b, { period: '2026-10-05', date: '2026-10-07' });
      await refusedBecause(first, /posted, skipped or edited since/);
      const c = monthly();
      const [oct] = post(c);
      post(c);
      const older = confirmed(proposeDelete(db, AGENT, { id: oct! })).batch_id;
      const [again] = await posted('postBill', c, { period: '2026-10-05', date: '2026-10-07' });
      await refusedBecause(older, new RegExp(`2026-10-05 payment .* posted again since \\(#${again}\\)`));
      // With that one gone it can.
      works(await WAYS.unpostBill!(again!));
      works(await only([/^\+ transactions /, /^\+ transaction_splits /, /^\+ bill_posting_rows /, /^bill_postings \d+ undone_at: ".*" -> null$/, ...undone(older)], undoes(older)));
      assert.deepEqual(open_(c), []);
      stands(c, '2026-12-05', 1);
      // Its day taken by another month.
      const d = monthly();
      const [early] = post(d);
      post(d);
      const day = confirmed(proposeDelete(db, AGENT, { id: early! })).batch_id;
      post(d, { period: '2026-12-05', date: '2026-10-05' });
      await refusedBecause(day, /already has|taken|another posting|same day/i);
      // The schedule deleted. The next one made does not get its number.
      const e = monthly({ numberOfPayments: 1 });
      const [only_] = post(e);
      anything();
      const last = confirmed(proposeDelete(db, AGENT, { id: only_! })).batch_id;
      must(R.deleteBill(db, e));
      const next = monthly({ numberOfPayments: 1 });
      assert.notEqual(next, e);
      await refusedBecause(last, new RegExp(`recurring bill ${e} was deleted since`));
    });
    await step('only the entries, deleted by an agent, come back', async () => {
      const m = mortgage('2.4', '2026-10-05');
      made.push(m.id);
      const ids = unrecord(db, post(m.id));
      anything();
      const before = look(db);
      const { batch_id } = confirmed(proposeDelete(db, AGENT, { id: ids[0]!, entries_only: true }));
      // The schedule goes on meanwhile; the entries have nothing to do with that.
      post(m.id);
      works(undoes(batch_id)());
      const left = changes(before, look(db)).filter((x) => !/^\+ /.test(x));
      assert.deepEqual(left, moves(m.id, '2026-11-05', null, '2026-12-05'));
      assert.deepEqual(alive(ids), ids);
    });
    await step('a batch from before there were records', async () => {
      const b = monthly();
      const { batch_id } = confirmed(proposeBillPost(db, AGENT, { bill_id: b }));
      const [october] = db.prepare('SELECT id FROM transactions WHERE from_bill = ?').pluck().all(b) as number[];
      unrecord(db, [october!]);
      const r = await only([], undoes(batch_id));
      assert.match(r.error, /entries_only=true/);
      stands(b, '2026-11-05', 2);
    });
    await step('a journal written before there were records', async () => {
      const b = monthly();
      const [october] = unrecord(db, post(b));
      const was = look(db);
      const rows = (table: string, key: string, id: number) => db.prepare(`SELECT * FROM ${table} WHERE ${key} = ?`).all(id);
      const [then] = rows('bills', 'id', b) as Array<Record<string, unknown>>;
      // As that version deleted it: the row gone, the schedule back on the day of the entry with one more to pay.
      const journal = {
        kind: 'delete',
        before: { transactions: rows('transactions', 'id', october!), splits: rows('transaction_splits', 'transaction_id', october!), trades: [], tags: [] },
        after: { transactions: [], splits: [], trades: [], tags: [] },
        deleted_imports: [],
        bill: { id: b, before: then, after: { ...then, next_date: '2026-10-05', number_of_payments: 3 } },
      };
      drop(db, october!);
      sql("UPDATE bills SET next_date = '2026-10-05', number_of_payments = 3 WHERE id = ?", b);
      const batch = Number(sql("INSERT INTO import_batches (kind, profile, rows, mapping, created_at) VALUES ('agent', 'stdio', 0, ?, '2026-10-05T00:00:00.000Z')", JSON.stringify({ kind: 'delete', journal })).lastInsertRowid);
      works(undoes(batch)());
      assert.deepEqual(changes(was, look(db)).filter((x) => !x.startsWith('+ import_batches ')), []);
    });

    // ---------------------------------------------------------------- what a statement does to an autopay
    await step('a statement that skips an occurrence, and one that takes that back', async () => {
      const [card, other] = [account('Card X', 'TWD', 'credit'), account('Card Y', 'TWD', 'credit')];
      const pays = (to: number) => bill({ type: 'transfer', toAccountId: to, amount: '400', nextDate: '2030-11-02', automatic: true, numberOfPayments: 5 });
      const b = pays(card), c = pays(other);
      const plan = (accountId: number, owed: string) =>
        ({
          statement: { issuer: 'test', issuerName: 'test', currency: 'TWD', periodStart: '2030-09-19', closingDate: '2030-10-18', dueDate: '2030-11-02', closingBalance: D.parse(owed), warnings: [], lines: [] },
          totalsOk: true,
          cards: [{ last4: '0001', label: null, accountId, account: String(accountId), source: 'chosen', guess: null }],
          lines: [],
        }) as unknown as StatementPlan;
      const posting = post(b);
      sql("UPDATE transactions SET date = '2030-08-02' WHERE from_bill = ?", b);
      sql("UPDATE bills SET next_date = '2030-11-02' WHERE id = ?", b);
      sql("UPDATE bill_postings SET next_after = '2030-11-02', next_before = '2030-10-02', period = '2030-10-02' WHERE bill_id = ?", b);
      const r = syncAutopay(db, plan(card, '0'), null);
      assert.deepEqual([r?.kind, r && 'writes' in r && r.writes?.length, schedule(b)], ['change', 1, { next: '2030-12-02', left: 3 }]);
      assert.equal(R.undoPlan(db, posting[0]!)!.stays, 'skipped');
      // Read again for the other card: the skip never was.
      syncAutopay(db, plan(other, '0'), JSON.parse(JSON.stringify(autopayToJson(r!))) as StoredAutopay);
      assert.deepEqual([schedule(b), schedule(c)], [{ next: '2030-11-02', left: 4 }, { next: '2030-12-02', left: 4 }]);
      assert.deepEqual(open_(b), []);
      works(await only([...gone(posting), ...back(b, '2030-10-02')], () => WAYS.unpostBill!(posting[0]!)));
      assert.deepEqual(schedule(b), { next: '2030-10-02', left: 5 });
      assert.equal(planAutopay(db, plan(other, '0')).kind === 'none', false);
    });

    // ---------------------------------------------------------------- the months ahead
    await step('the projection follows the schedule', async () => {
      const today = ledgerToday(), start = R.addMonths(today, 1).slice(0, 8) + '05';
      const b = monthly({ nextDate: start, comment: 'ahead', accountId: account('Projection Bank') });
      const payer = (db.prepare('SELECT account_id AS a FROM transactions WHERE bill_id = ?').get(b) as { a: number }).a;
      const ahead = () => upcomingFlows(db, 200).filter((f) => f.accountId === payer).map((f) => f.date);
      const all = [0, 1, 2].map((n) => R.addMonths(start, n));
      assert.deepEqual(ahead(), all);
      const [first] = post(b, { period: start, date: today });
      assert.deepEqual(ahead(), all.slice(1));
      const [second_] = post(b, { period: all[1], date: R.addMonths(today, 1) });
      works(await WAYS.unpostBill!(first!));
      assert.deepEqual(ahead(), all.slice(2));
      const [again] = await posted('postBill', b, { period: start, date: today });
      assert.deepEqual(ahead(), all.slice(2));
      works(await WAYS.unpostBill!(second_!));
      assert.deepEqual(ahead(), all.slice(1));
      post(b, { period: all[1], date: R.addMonths(today, 1) });
      post(b, { period: all[2], date: R.addMonths(today, 2) });
      assert.deepEqual([ahead(), alive([again!]).length], [[], 1]);
    });

    // ---------------------------------------------------------------- what is said beforehand
    await step('each posting says what its undo does, with the date it goes back to', async () => {
      const b = monthly({ nextDate: '2027-01-05', comment: 'words' });
      const [older] = post(b, { period: '2027-01-05', date: '2027-12-01' }), [latest] = post(b, { period: '2027-02-05', date: '2027-12-02' });
      const rowOf = (html: string, id: number) => {
        const at = html.indexOf(`<input type="hidden" name="id" value="${id}">`);
        return html.slice(html.lastIndexOf('<tr', at), html.indexOf('</tr>', at));
      };
      const html = await get('/recurring');
      const [one, two] = [rowOf(html, older!), rowOf(html, latest!)];
      assert.match(plain(two), says(/2027-02-05 那一期.*排程退回 2027-02-05，剩 2 期/, /for 2027-02-05.*goes back to 2027-02-05, 2 payments left/));
      assert.match(two, says(/data-confirm="[^"]*排程會退回過帳前的樣子：下次 2027-02-05，剩 2 期/, /data-confirm="[^"]*goes back to what it was before: next 2027-02-05, 2 payments left/));
      assert.match(plain(one), says(/2027-01-05 那一期.*排程不動：之後還有過帳/, /for 2027-01-05.*Schedule stays: a later payment was posted/));
      assert.match(one, says(/data-confirm="[^"]*排程維持不變。這一期之後可以補過帳/, /data-confirm="[^"]*the schedule stays as it is. This payment can be posted again/));
      works(said(R.skipBill(db, b)));
      assert.match(plain(rowOf(await get('/recurring'), latest!)), says(/排程不動：之後跳過了一期/, /Schedule stays: a later payment was skipped/));
      works(await WAYS.unpostBill!(older!));
      const card = (await get('/recurring')).split('id="undone"')[1] ?? '';
      assert.match(plain(card), says(/補過帳不會多用一期|補過帳 不會多用一期/, /uses no further payment/));
      assert.match(plain(card), /2027-01-05/);
      const next = (await formOn('/recurring', '/recurring/post', b, { period: '2027-01-05' })).submit();
      assert.deepEqual([next.get('date'), next.get('amount'), Number(next.get('replaces'))], ['2027-01-05', '1200', slot(b, '2027-01-05')]);
      const edit_ = plain(await get(`/new?edit=${latest}`));
      assert.match(edit_, says(/復原這次過帳.*2027-02-05 那一期.*之後跳過了一期/, /Undo this posting.*2027-02-05 payment.*later payment was skipped/));
    });
  } catch (e) {
    fail(e instanceof Error ? (e.stack ?? e.message) : String(e));
  } finally {
    await h?.close();
  }
}

/** Once, in one language: what outlives a running app. An export, a second import, an upgrade. */
function files(home: string, fail: (what: string) => void): void {
  const step = (what: string, fn: () => void) => {
    try {
      fn();
    } catch (e) {
      fail(`${what}: ${(e instanceof Error ? e.message : String(e)).slice(0, 1500)}`);
    }
  };
  const schedule = (db: DB, b: number) => db.prepare('SELECT next_date, number_of_payments FROM bills WHERE id = ?').raw().get(b) as [string, number | null];
  const household = (path: string, o?: Parameters<typeof open>[1]) => {
    const db = open(path, o);
    initDatabase(db, { base: 'TWD' });
    return { db, bank: must(saveAccount(db, { name: 'Example Bank', currency: 'TWD', assetClass: 'cash', initialBalance: '1000' })).id! };
  };

  step('an exported ledger, restored: the record of each posting is still there', () => {
    const { db, bank } = household(join(home, 'schedules-export.sqlite'));
    const copy = open(join(home, 'schedules-restored.sqlite'));
    try {
      const b = must(R.saveBill(db, { type: 'expense', accountId: bank, amount: '10', nextDate: '2026-10-05', frequency: 'monthly', numberOfPayments: 3 })).id!;
      const first = must(R.postBill(db, b, { period: '2026-10-05', date: '2026-10-06' })).id!, latest = must(R.postBill(db, b, { period: '2026-11-05', date: '2026-11-07' })).id!;
      must(R.unpostBill(db, first));
      const gone = must(R.saveBill(db, { type: 'expense', accountId: bank, amount: '10', nextDate: '2026-10-05', frequency: 'monthly' })).id!;
      must(R.deleteBill(db, gone));
      importJson(copy, exportJson(db), { writeSeeds: false });
      assert.deepEqual(changes(look(db), look(copy)).filter((x) => !x.startsWith('meta ')), []);
      assert.deepEqual(R.undonePeriods(copy, b).map((p) => p.period), ['2026-10-05']);
      must(R.unpostBill(copy, latest));
      assert.deepEqual(schedule(copy, b), ['2026-11-05', 2]);
      const [slot] = R.undonePeriods(copy, b);
      must(R.postBill(copy, b, { replaces: slot!.id }));
      assert.deepEqual(schedule(copy, b), ['2026-11-05', 2]);
      assert(must(R.saveBill(copy, { type: 'expense', accountId: bank, amount: '10', nextDate: '2026-10-05', frequency: 'monthly' })).id! > gone, 'the number of a deleted schedule is not given out again');
    } finally {
      copy.close();
      db.close();
    }
  });

  step('a second AceMoney import leaves a schedule of which only the record is left', () => {
    const { db, importAgain, done } = legacyBook(join(home, 'schedules-reimport.sqlite'));
    try {
      // 13: posted twice, the first undone. 14: posted and undone, so nothing but a record says so.
      const first = must(R.postBill(db, 13)).id!;
      must(R.postBill(db, 13));
      must(R.unpostBill(db, first));
      must(R.unpostBill(db, must(R.postBill(db, 14, { period: '2030-11-04', date: '2030-11-06' })).id!));
      const before = look(db);
      importAgain();
      assert.deepEqual(changes(before, look(db)).filter((x) => /^[-+]? ?bill/.test(x)), [13, 14].map((id) => `bills ${id} origin: "acemoney" -> "app"`));
      assert.deepEqual([schedule(db, 13), schedule(db, 14)], [['2031-01-03', 1], ['2030-11-04', 3]]);
      assert.deepEqual(R.undonePeriods(db).map((p) => [p.bill.id, p.period]), [[13, '2030-11-03']]);
    } finally {
      done();
    }
  });

  const NINE = MIGRATIONS.slice(0, 9);
  /** A ledger of schema 9 with a schedule that has been posted twice, the first a day late, and an agent's batch. */
  const nine = (path: string) => {
    const { db, bank } = household(path, { migrations: NINE });
    db.prepare("INSERT INTO bills (id, uid, next_date, frequency, automatic, number_of_payments, origin) VALUES (900000, NULL, '2026-12-05', 'monthly', 1, 1, 'app')").run();
    const add = db.prepare("INSERT INTO transactions (id, date, type, amount, account_id, state, origin, bill_id, from_bill, comment) VALUES (?, ?, 'expense', -1000, ?, 'uncleared', 'app', ?, ?, 'older')");
    add.run(1000001, '2026-12-05', bank, 900000, null);
    add.run(1000002, '2026-10-06', bank, null, 900000);
    add.run(1000003, '2026-11-05', bank, null, 900000);
    return db;
  };
  const backups = () => (existsSync(backupDir()) ? readdirSync(backupDir()).filter((f) => f.startsWith(`pre-migration-${SCHEMA_VERSION}-`)) : []);
  step('an upgrade from schema 9: nothing is changed and nothing is guessed', () => {
    const path = join(home, 'schedules-nine.sqlite');
    const old = nine(path);
    const before = look(old);
    old.close();
    const had = backups();
    const db = open(path);
    try {
      assert.equal(userVersion(db), SCHEMA_VERSION);
      assert.deepEqual(changes(before, look(db)), []);
      assert.deepEqual(['bill_postings', 'bill_posting_rows'].map((x) => db.prepare(`SELECT COUNT(*) FROM ${x}`).pluck().get()), [0, 0]);
      const fresh = backups().filter((f) => !had.includes(f));
      assert.equal(fresh.length, 1, `backups: ${fresh.join(' ')}`);
      // The way back: the file from before opens as schema 9, with everything in it.
      const kept = open(join(backupDir(), fresh[0]!), { migrations: NINE });
      try {
        assert.equal(userVersion(kept), 9);
        assert.deepEqual(changes(before, look(kept)), []);
      } finally {
        kept.close();
      }
      // What those postings can do now.
      assert.deepEqual([1000002, 1000003].map((id) => R.undoPlan(db, id)!.stays), ['newer', 'unrecorded']);
      refused(said(R.unpostBill(db, 1000003)));
      assert.deepEqual(changes(before, look(db)), []);
      const latest = must(R.postBill(db, 900000)).id!;
      assert.deepEqual(schedule(db, 900000), ['2027-01-05', 0]);
      must(R.unpostBill(db, latest));
      assert.deepEqual(schedule(db, 900000), ['2026-12-05', 1]);
      must(R.unpostBill(db, 1000003, { entriesOnly: true }));
      assert.deepEqual(schedule(db, 900000), ['2026-12-05', 1]);
    } finally {
      db.close();
    }
  });
  step('an upgrade that fails halfway leaves schema 9 as it was', () => {
    const path = join(home, 'schedules-nine-fails.sqlite');
    const old = nine(path);
    const before = look(old);
    old.close();
    const stops = { ...MIGRATIONS[9]!, up: (db: DB) => { MIGRATIONS[9]!.up(db); throw new Error('stopped halfway'); } };
    assert.throws(() => open(path, { migrations: [...NINE, stops] }).close(), /stopped halfway/);
    const db = open(path, { migrations: NINE });
    try {
      assert.equal(userVersion(db), 9);
      assert.deepEqual(changes(before, look(db)), []);
    } finally {
      db.close();
    }
  });
  step('an export of schema 9 is restored without records', () => {
    const old = nine(join(home, 'schedules-nine-export.sqlite'));
    const db = open(join(home, 'schedules-nine-restored.sqlite'));
    try {
      assert.equal(importJson(db, { ...exportJson(old), schemaVersion: 9 }, { writeSeeds: false }).migratedFrom, 9);
      assert.deepEqual(changes(look(old), look(db)).filter((x) => !x.startsWith('meta ')), []);
      assert.equal(R.undoPlan(db, 1000003)!.entriesOnly, true);
    } finally {
      db.close();
      old.close();
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const home = process.env.FENHAO_SCHEDULES_HOME;
  if (home) {
    let problems = 0;
    await checkSchedules(home, (what) => {
      problems++;
      console.error(`  ✗ ${what}`);
    });
    if (problems) console.log(`\n${problems} problem(s)`);
    process.exitCode = problems ? 1 : 0;
  } else {
    // The home has to be set before src/ is loaded, so the check runs in a child.
    const dir = mkdtempSync(join(tmpdir(), 'fenhao-schedules-'));
    const env: NodeJS.ProcessEnv = { ...process.env, LEDGER_HOME: dir, FENHAO_SCHEDULES_HOME: dir, FENHAO_OFFLINE: '1' };
    delete env.LEDGER_DB;
    process.exitCode = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url)], { cwd: APP, env, stdio: 'inherit' }).status ?? 1;
    rmSync(dir, { recursive: true, force: true });
  }
}
