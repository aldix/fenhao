/**
 * Posting recurring bills and taking postings back (src/recurring.ts), through
 * the pages, the engine and the agent tools.
 *
 * A posting is one act of one to three rows. For a mortgage payment, a monthly
 * fund purchase and a one-row bill: every way there is to delete an entry takes
 * back all of it, whichever row it is given, and nothing else in the ledger; one
 * with a row missing or a row too many is refused by all of them and stays as it
 * is. So it is for postings from before their rows were listed, whatever became
 * of the account and the schedule since. What is compared is every column of
 * every table (ledger-diff.ts). All of it runs in both UI languages.
 *
 *   npx tsx scripts/check-postings.ts     alone, in a temporary home
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveAccount } from '../src/accounts.js';
import { addEntry, deleteEntry } from '../src/entry.js';
import { deleteLoan } from '../src/loans.js';
import { deleteBill, recentPosts, saveBill, undoPlan, unpostBill, type BillInput } from '../src/recurring.js';
import { postingCategory } from '../src/roles.js';
import { undoBatch } from '../src/csv-import.js';
import { confirmDraft, proposeBillPost, undoAgentBatch } from '../src/mcp/drafts.js';
import { proposeDelete } from '../src/mcp/changes.js';
import { withLocale, type Locale } from '../src/i18n/index.js';
import { AGENT, agent, draftOf, drop, must, openHousehold, plain, refused, said, unrecord, works, type Household } from './posting-ledger.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');

export async function checkPostings(home: string, fail: (what: string) => void): Promise<void> {
  console.log('\n▸ posting recurring bills and taking postings back');
  let problems = 0;
  await Promise.all(
    (['zh-TW', 'en'] as const).map((l) =>
      withLocale(l, () => {
        const dir = join(home, `postings-${l}`);
        mkdirSync(dir, { recursive: true });
        return postings(dir, l, (what) => {
          problems++;
          fail(`postings: [${l}] ${what}`);
        });
      }),
    ),
  );
  if (problems) return;
  console.log('  ✓ a posting is deleted whole from any of its rows (pages, engine, agent, batch undo), also after a correction, and nothing else goes with it');
  console.log('  ✓ one with a row missing, too many or linked elsewhere is refused by every one of them, says which rows were found, and can be undone once it is whole again');
  console.log('  ✓ an older mortgage payment stays one act, or is refused, when its account, its loan and its schedule were changed since; a one-row bill and a debit without units stay deletable one by one');
}

async function postings(home: string, l: Locale, fail: (what: string) => void): Promise<void> {
  let h: Household | undefined;
  try {
    h = await openHousehold(home, l, fail);
    const { en, db, bank, second, fund, food, sql, row, alive, schedule, bill, post, mortgage, saving, units, step, only, gone, back, get, send, WAYS, ENTRIES_ONLY, extra, refuses } = h;

    // ---------------------------------------------------------------- whole postings
    for (const [name, way] of Object.entries(WAYS)) {
      for (const [leg, part] of ['transfer', 'principal', 'interest'].entries())
        for (const rate of ['2.4', '0'])
          await step(`${name}, given the ${part} of a mortgage payment at ${rate}%`, async () => {
            const m = mortgage(rate);
            const january = post(m.id), february = post(m.id);
            assert.equal(february.length, 3);
            if (rate === '0') assert.equal(row(february[2]!)!.amount, 0, 'the bank charged nothing');
            // Entries of the same day that are nobody else's business.
            const own = must(addEntry(db, { date: '2026-02-05', type: 'expense', accountId: m.loan, amount: '700', categoryId: postingCategory(db, 'mortgage_principal')!.id, comment: 'a payment on top' })).id!;
            const other = post(bill({ amount: '700', categoryId: food, nextDate: '2026-02-05', comment: 'another bill' }))[0]!;
            works(await only([...gone(february), ...back(m.id, '2026-02-05'), ...extra(name)], () => way(february[leg]!)));
            assert.deepEqual(alive([own, other]), [own, other]);
            works(await only([...gone(january), ...back(m.id, '2026-01-05'), ...extra(name)], () => way(january[leg]!)));
          });
      await step(`${name}, given an older mortgage payment`, async () => {
        const m = mortgage();
        const january = post(m.id);
        post(m.id);
        works(await only([...gone(january), ...extra(name)], () => way(january[1]!)));
      });
      await step(`${name}, given either row of a monthly fund purchase`, async () => {
        const s = saving(`fund by ${name}`);
        for (const leg of [0, 1]) {
          const ids = post(s, units);
          assert.equal(ids.length, 2);
          works(await only([...gone(ids), ...back(s, '2026-03-25'), ...extra(name)], () => way(ids[leg]!)));
        }
        // The debit alone is a whole posting: the units are filled in later, or never.
        const debit = post(s);
        assert.equal(debit.length, 1);
        works(await only([...gone(debit), ...back(s, '2026-03-25'), ...extra(name)], () => way(debit[0]!)));
      });
      await step(`${name}, given a posting that has a twin on the same day`, async () => {
        const b = bill({ amount: '1399', categoryId: food, comment: `power by ${name}` });
        const [first] = post(b), [twin] = post(b);
        sql("UPDATE transactions SET date = '2026-03-08' WHERE id = ?", twin);
        works(await only([...gone([first!]), ...extra(name)], () => way(first!)));
        works(await only([...gone([twin!]), ...back(b, '2026-04-08'), ...extra(name)], () => way(twin!)));
        // Of three rows each, too: which belong together was written down.
        const m = mortgage();
        const january = post(m.id), february = post(m.id);
        for (const id of february) sql("UPDATE transactions SET date = '2026-01-05' WHERE id = ?", id);
        works(await only([...gone(january), ...extra(name)], () => way(january[1]!)));
        works(await only([...gone(february), ...back(m.id, '2026-02-05'), ...extra(name)], () => way(february[2]!)));
      });
    }

    await step('a mortgage payment that was corrected is still deleted whole, from any row', async () => {
      for (const leg of [0, 1, 2]) {
        const m = mortgage();
        const [transfer, principal, interest] = post(m.id) as [number, number, number];
        must(addEntry(db, { id: transfer, amount: '15100', transferAmount: '15100', comment: 'bank says 15,100' } as never));
        must(addEntry(db, { id: principal, amount: '10299' } as never));
        must(addEntry(db, { id: interest, amount: '4801', comment: 'left 2,389,701' } as never));
        works(await only([...gone([transfer, principal, interest]), ...back(m.id, '2026-01-05')], () => WAYS.unpostBill!([transfer, principal, interest][leg]!)));
      }
    });

    await step('a posting whose schedule was deleted goes, and the schedule stays away', async () => {
      for (const recorded of [true, false]) {
        const m = mortgage();
        const ids = post(m.id);
        if (!recorded) unrecord(db, ids);
        must(deleteBill(db, m.id));
        works(await only(gone(ids), () => WAYS['the undo button']!(ids[1]!)));
        assert.equal(db.prepare('SELECT 1 FROM transactions WHERE bill_id = ?').get(m.id), undefined);
      }
    });

    await step('the template of a schedule is not an entry to delete', async () => {
      const b = bill({ amount: '10', categoryId: food, comment: 'template' });
      const template = (db.prepare('SELECT id FROM transactions WHERE bill_id = ?').get(b) as { id: number }).id;
      refused(await only([], () => WAYS.deleteEntry!(template)));
      refused(await only([], () => WAYS['a delete button']!(template)));
    });

    // ---------------------------------------------------------------- damaged ones
    const words = (...rows: Array<[string, string, number | undefined]>) => rows.map(([zh, english, id]) => new RegExp(`${en ? english : zh} #${id}(?!\\d)`));
    const unlink = (...ids: number[]) => ids.forEach((id) => sql('UPDATE transactions SET from_bill = NULL WHERE id = ?', id));
    const needs = en ? /one transfer, one principal and one interest/ : /轉帳、本金、利息各一列/;
    const nothingGone = en ? /none was deleted and the schedule did not move/ : /一列都沒有刪，排程也沒有動/;
    const damaged: Array<[string, (ids: [number, number, number], m: { id: number; loan: number }) => { ask: number[]; why: RegExp[] }]> = [
      ['the principal carries no link', ([t, p, i]) => (unlink(p), { ask: [t, i], why: [...words(['轉帳', 'transfer', t], ['利息', 'interest', i], ['本金', 'principal', p]), en ? /not linked to it/ : /沒連在一起/] })],
      ['the interest carries no link', ([t, p, i]) => (unlink(i), { ask: [t, p], why: words(['轉帳', 'transfer', t], ['本金', 'principal', p], ['利息', 'interest', i]) })],
      ['neither leg carries a link', ([t, p, i]) => (unlink(p, i), { ask: [t], why: words(['轉帳', 'transfer', t], ['本金', 'principal', p], ['利息', 'interest', i]) })],
      ['the transfer carries no link', ([t, p, i]) => (unlink(t), { ask: [p, i], why: words(['本金', 'principal', p], ['利息', 'interest', i]) })],
      ['the transfer is gone', ([t, p, i]) => (drop(db, t), { ask: [p, i], why: words(['本金', 'principal', p], ['利息', 'interest', i]) })],
      ['the principal is gone', ([t, p, i]) => (drop(db, p), { ask: [t, i], why: words(['轉帳', 'transfer', t], ['利息', 'interest', i]) })],
      ['the interest is gone', ([t, p, i]) => (drop(db, i), { ask: [t, p], why: words(['轉帳', 'transfer', t], ['本金', 'principal', p]) })],
      ['there is a second interest', ([t, p, i], m) => {
        const extra = must(addEntry(db, { date: row(t)!.date, type: 'expense', accountId: m.loan, amount: '12', categoryId: postingCategory(db, 'mortgage_interest')!.id })).id!;
        sql('UPDATE transactions SET from_bill = ? WHERE id = ?', m.id, extra);
        return { ask: [t, p, i, extra], why: words(['轉帳', 'transfer', t], ['利息', 'interest', extra]) };
      }],
      ['the interest is in a category of its own', ([t, p, i]) => {
        sql('UPDATE transaction_splits SET category_id = ? WHERE transaction_id = ?', food, i);
        return { ask: [t, p, i], why: words(['其他', 'other', i]) };
      }],
      ['two payments were written on one day', ([t, p, i], m) => {
        const again = unrecord(db, post(m.id));
        for (const id of again) sql('UPDATE transactions SET date = ? WHERE id = ?', row(t)!.date, id);
        return { ask: [t, p, i, ...again], why: words(['轉帳', 'transfer', t], ['轉帳', 'transfer', again[0]]) };
      }],
      ['the interest is paired with another entry', ([t, p, i]) => {
        const stranger = must(addEntry(db, { date: '2026-01-07', type: 'expense', accountId: bank, amount: '5', categoryId: food })).id!;
        for (const id of [i, stranger]) sql('UPDATE transactions SET pair_id = ? WHERE id = ?', i, id);
        return { ask: [t, p, i, stranger], why: words(['其他', 'other', stranger]) };
      }],
    ];
    for (const [what, damage] of damaged)
      await step(`an older mortgage payment of which ${what}`, async () => {
        // Late enough to be among the postings the page lists.
        const m = mortgage('2.4', '2026-09-05');
        const { ask, why } = damage(unrecord(db, post(m.id)) as [number, number, number], m);
        await refuses(ask, [nothingGone, ...(what.includes('paired') ? [] : [needs]), ...why]);
        // On the page: named, linked, and no button that would be refused.
        const html = await get('/recurring');
        const at = html.indexOf(`/new?edit=${ask[0]}"`);
        assert(at > 0, 'the page does not name its rows');
        const tr = html.slice(html.lastIndexOf('<tr', at), html.indexOf('</tr>', at));
        assert(!tr.includes('/recurring/unpost'), 'there is a button');
        for (const id of ask) assert(tr.includes(`/new?edit=${id}"`), `#${id}`);
        assert.match(plain(tr), en ? /do not add up to a whole posting/ : /對不起來，不能整組刪掉/);
        // It stands in nobody else's way.
        const [next] = post(m.id, { period: schedule(m.id).next, date: '2026-12-05' });
        works(await WAYS.unpostBill!(next!));
      });
    // Written with the list of its rows, a posting is whole when they are all there, whatever became of the links and categories.
    for (const [what, damage] of damaged) {
      const whole = /no link|a link|category/.test(what), other = /two payments/.test(what);
      if (other) continue; // (a twin on the same day, above)
      await step(`a mortgage payment on record of which ${what}`, async () => {
        const m = mortgage('2.4', '2026-09-05');
        const ids = post(m.id) as [number, number, number];
        const { ask } = damage(ids, m);
        if (!whole) return refuses(ask, [nothingGone, ...(what.includes('paired') ? [] : [needs])]);
        works(await only([...gone(ids), ...back(m.id, '2026-09-05')], () => WAYS['the undo button']!(ask[0]!)));
      });
    }

    await step('a monthly fund purchase with a row missing or one too many', async () => {
      const both = en ? /one debit and one purchase/ : /扣款、買進各一列/;
      const s = saving('fund, damaged');
      const [debit, buy] = unrecord(db, post(s, units)) as [number, number];
      unlink(debit);
      await refuses([buy], [nothingGone, both, ...words(['買進', 'purchase', buy])]);
      sql('UPDATE transactions SET from_bill = ? WHERE id = ?', s, debit);
      const again = unrecord(db, post(s, units));
      sql('UPDATE transactions SET date = ? WHERE id = ?', row(debit)!.date, again[1]);
      await refuses([debit, buy, again[1]!], [nothingGone, both, ...words(['扣款', 'debit', debit], ['買進', 'purchase', buy], ['買進', 'purchase', again[1]])]);
    });

    // ---------------------------------------------------------------- the account, the loan and the schedule were changed since
    type Mortgage = ReturnType<typeof mortgage>;
    const reclassify = (id: number, assetClass: string) => {
      const a = db.prepare('SELECT name, currency FROM accounts WHERE id = ?').get(id) as { name: string; currency: string };
      must(saveAccount(db, { id, ...a, assetClass, confirmOpeningChange: true }));
    };
    const toBank = (m: Mortgage) => reclassify(m.loan, 'cash');
    const toExpense = (m: Mortgage) => must(saveBill(db, { id: m.id, type: 'expense', accountId: bank, amount: '15000', categoryId: food, nextDate: schedule(m.id).next, frequency: 'monthly' }));
    const unlinkLoan = (m: Mortgage) => must(deleteLoan(db, db.prepare('SELECT id FROM loans WHERE account_id = ?').pluck().get(m.loan) as number));
    const became: Array<[string, (m: Mortgage) => void]> = [
      ['whose account is a bank account now', toBank],
      ['whose schedule is an expense now', toExpense],
      ['whose account and schedule are something else now', (m) => (toBank(m), toExpense(m))],
      ['of which only the rows are left as they were', (m) => (toBank(m), toExpense(m), unlinkLoan(m))],
      ['whose schedule is gone', (m) => (toBank(m), must(deleteBill(db, m.id)))],
    ];
    const NAMES = [['轉帳', 'transfer'], ['本金', 'principal'], ['利息', 'interest']] as const;
    for (const [i, [what, change]] of became.entries()) {
      await step(`an older mortgage payment ${what} goes whole, from any row`, async () => {
        for (const [leg, [name, way]] of Object.entries(ENTRIES_ONLY).entries()) {
          const m = mortgage();
          const older = unrecord(db, post(m.id)), ids = unrecord(db, post(m.id));
          // On the same day and account, and nobody else's business.
          const own = must(addEntry(db, { date: '2026-02-05', type: 'expense', accountId: m.loan, amount: '700', categoryId: postingCategory(db, 'mortgage_principal')!.id, comment: 'on top' })).id!;
          change(m);
          works(await only([...gone(older), ...extra('an agent')], () => WAYS['an agent']!(older[leg]!)));
          // The latest: the schedule cannot be put back, so its entries only.
          const last = schedule(m.id) && db.prepare('SELECT 1 FROM transactions WHERE bill_id = ?').get(m.id) ? way : WAYS.deleteEntry!;
          works(await only([...gone(ids), ...(last === way ? extra(name) : [])], () => last(ids[leg]!)));
          assert.deepEqual(alive([own]), [own]);
        }
      });
      await step(`an older mortgage payment ${what} is corrected leg by leg, and stays one`, async () => {
        const m = mortgage();
        const [t, p, interest] = unrecord(db, post(m.id)) as [number, number, number];
        change(m);
        const estimate = (id: number) => /推算|derived/.test(row(id)!.comment!);
        must(addEntry(db, { id: interest, amount: '4801' } as never));
        must(addEntry(db, { id: p, comment: 'left 2,389,701' } as never));
        assert.deepEqual([row(interest)!.amount, estimate(interest), estimate(p)], [-480100, false, true], 'the memo says of the wrong one that it is an estimate');
        refused(await only([], () => said(addEntry(db, { id: p, date: '2026-01-09' } as never))));
        refused(await only([], () => said(addEntry(db, { id: p, categoryName: '' } as never))));
        works(await only(gone([t, p, interest]), () => said(unpostBill(db, p, { entriesOnly: !!undoPlan(db, p)!.entriesOnly }))));
      });
      // What is left of a payment when some of its rows lost their link.
      for (const kept of [[0], [1], [2], [0, 1], [0, 2], [1, 2]])
        await step(`the ${kept.map((k) => NAMES[k]![1]).join(' and ')} of an older mortgage payment ${what}`, async () => {
          const m = mortgage();
          const ids = unrecord(db, post(m.id));
          unlink(...ids.filter((_, k) => !kept.includes(k)));
          change(m);
          const ask = kept.map((k) => ids[k]!);
          // All of them named: those that are linked, and those that are not.
          const why = [nothingGone, needs, ...words(...NAMES.map(([zh, english], k): [string, string, number] => [zh, english, ids[k]!]))];
          if (i === 2) await refuses(ask, why);
          for (const id of ask) {
            for (const r of [said(deleteEntry(db, id)), said(unpostBill(db, id, { entriesOnly: true })), ...(i === 2 ? [await ENTRIES_ONLY['the edit page']!(id), await ENTRIES_ONLY['an agent']!(id)] : [])]) refused(r, undefined, `#${id}`);
            for (const w of why) assert.match(said(deleteEntry(db, id)).error, w);
            for (const edit of [{ amount: '77' }, { date: '2026-01-09' }, { accountId: second }]) refused(await only([], () => said(addEntry(db, { id, ...edit } as never))), undefined, JSON.stringify(edit));
            must(addEntry(db, { id, comment: `seen ${id}` } as never));
          }
          assert.deepEqual(alive(ids), ids);
        });
    }
    // Rows that are gone cannot tell. Then it is known by its account, its loan, its bill, or what the bill booked there in another month.
    const left: Array<[string, number[], (m: Mortgage, ids: number[]) => void]> = [
      ['its transfer, on an account of a loan', [0], unlinkLoan],
      ['its transfer, on an account that a loan is linked to', [0], toBank],
      ['its transfer, by a bill that booked the interest of another month', [0], (m) => (post(m.id), toBank(m), toExpense(m), unlinkLoan(m))],
      ['its principal, by a bill that pays into that account', [1], (m) => (toBank(m), unlinkLoan(m))],
      ['its interest, by a bill that paid into that account once', [2], (m) => (post(m.id), toBank(m), toExpense(m), unlinkLoan(m))],
      ['its principal and its interest', [1, 2], (m) => (toBank(m), toExpense(m), unlinkLoan(m))],
      ['its transfer and an interest in another category', [0, 2], (m, ids) => (toBank(m), toExpense(m), unlinkLoan(m), sql('UPDATE transaction_splits SET category_id = ? WHERE transaction_id = ?', food, ids[2]))],
    ];
    for (const [what, kept, change] of left)
      await step(`an older mortgage payment of which nothing is left but ${what}`, async () => {
        const m = mortgage();
        const ids = unrecord(db, post(m.id));
        for (const [k, id] of ids.entries()) if (!kept.includes(k)) drop(db, id);
        change(m, ids);
        for (const id of kept.map((k) => ids[k]!))
          for (const way of [() => deleteEntry(db, id), () => unpostBill(db, id, { entriesOnly: true }), () => addEntry(db, { id, amount: '77' } as never)]) refused(await only([], () => said(way())), undefined, `#${id}`);
      });

    await step('postings of one row each stay that, whatever the schedule is now', async () => {
      const m = mortgage();
      const interest = postingCategory(db, 'mortgage_interest')!.id;
      const day = '2026-06-10';
      const byHand = (o: object) => must(addEntry(db, { date: day, amount: '15000', comment: 'by hand', ...o } as never)).id!;
      const toLoan = { type: 'transfer', accountId: bank, toAccountId: m.loan, amount: '15000', categoryId: null } as const;
      const kinds: Array<[string, Partial<BillInput>, ((b: number) => unknown)?]> = [
        ['an expense', { amount: '1399', categoryId: food }],
        ['an expense whose schedule pays the mortgage now', { amount: '1399', categoryId: food }, (b) => must(saveBill(db, { id: b, nextDate: schedule(b).next, frequency: 'monthly', ...toLoan }))],
        ['an income', { type: 'income', amount: '50000' }],
        ['a transfer to a bank', { type: 'transfer', amount: '20000', toAccountId: second }],
        ['a transfer to the bank that pays the interest', { type: 'transfer', amount: '20000', toAccountId: second }, () => byHand({ type: 'expense', accountId: second, categoryId: interest })],
        ['interest paid from the bank', { amount: '4800', categoryId: interest }],
        ['interest paid from a bank that was topped up for it', { accountId: second, amount: '4800', categoryId: interest }, () => byHand({ type: 'transfer', accountId: bank, toAccountId: second })],
        ['a fee on the loan', { accountId: m.loan, amount: '300', categoryId: food }],
        ['a debit for a fund', { type: 'transfer', amount: '3000', toAccountId: fund.accountId! }],
      ];
      for (const [what, o, change] of kinds)
        try {
          const b = bill({ nextDate: day, comment: what, ...o });
          const [first] = unrecord(db, post(b)), [twin] = unrecord(db, post(b));
          sql('UPDATE transactions SET date = ? WHERE id = ?', day, twin);
          change?.(b);
          must(addEntry(db, { id: first, amount: '77' } as never));
          works(await only(gone([first!]), () => WAYS.deleteEntry!(first!)));
          works(await only(gone([twin!]), () => said(unpostBill(db, twin!, { entriesOnly: true }))));
        } catch (e) {
          throw new Error(`${what}: ${e instanceof Error ? e.message : e}`);
        }
    });
    await step('a monthly fund purchase whose account is something else now', async () => {
      const usual = fund.accountId!;
      const s = saving('fund, reclassified');
      const purchase = unrecord(db, post(s, units)), debit = unrecord(db, post(s));
      reclassify(usual, 'cash');
      try {
        works(await only(gone(purchase), () => WAYS.deleteEntry!(purchase[1]!)));
        works(await only(gone(debit), () => said(unpostBill(db, debit[0]!, { entriesOnly: true }))));
      } finally {
        reclassify(usual, 'fund');
      }
    });
    await step('a one-row posting is not moved to an account that a loan is linked to', async () => {
      const m = mortgage();
      toBank(m);
      for (const recorded of [true, false]) {
        const [id] = post(bill({ type: 'transfer', amount: '20000', toAccountId: second, comment: 'to be moved' }));
        if (!recorded) unrecord(db, [id!]);
        refused(await only([], () => said(addEntry(db, { id, toAccountId: m.loan } as never))));
      }
    });

    await step('an agent batch that is refused can be undone once its posting is whole', async () => {
      for (const part of [1, 2]) {
        const m = mortgage();
        const done = confirmDraft(db, AGENT, draftOf(proposeBillPost(db, AGENT, { bill_id: m.id })), { allow_history_change: true }).data as { batch_id: number; transaction_ids: number[] };
        const ids = done.transaction_ids;
        assert.equal(ids.length, 3);
        // As it was read before there was a list: by its links, so a missing one makes it a part.
        const kept = db.prepare('SELECT * FROM bill_posting_rows WHERE transaction_id = ?').get(ids[part]) as { posting_id: number; part: string };
        sql('DELETE FROM bill_posting_rows WHERE transaction_id = ?', ids[part]);
        unlink(ids[part]!);
        for (const way of [() => agent(() => undoAgentBatch(db, AGENT, done.batch_id)), () => said(undoBatch(db, done.batch_id))]) {
          const r = await only([], way);
          refused(r);
          assert.match(r.error, needs);
        }
        sql('UPDATE transactions SET from_bill = ? WHERE id = ?', m.id, ids[part]);
        sql('INSERT INTO bill_posting_rows (transaction_id, posting_id, part) VALUES (?, ?, ?)', ids[part], kept.posting_id, kept.part);
        works(await only([...gone(ids), ...back(m.id, '2026-01-05'), new RegExp(`^import_batches ${done.batch_id} undone_at: null`)], () => agent(() => undoAgentBatch(db, AGENT, done.batch_id))));
        // Once. A second undo finds nothing to do and does not touch the record of the first.
        for (const way of [() => agent(() => undoAgentBatch(db, AGENT, done.batch_id)), () => said(undoBatch(db, done.batch_id))]) refused(await only([], way));
      }
    });

    await step('an agent deletion of a whole posting comes back row for row', async () => {
      const m = mortgage();
      const ids = post(m.id);
      await only([/^\+ import_batches /], () => {
        const { batch_id } = confirmDraft(db, AGENT, draftOf(proposeDelete(db, AGENT, { id: ids[2]! })), { allow_history_change: true }).data as { batch_id: number };
        assert.deepEqual(alive(ids), []);
        undoAgentBatch(db, AGENT, batch_id);
      });
    });

    await step('two requests to undo one posting', async () => {
      const m = mortgage();
      post(m.id);
      const ids = post(m.id);
      const r = await only([...gone(ids), ...back(m.id, '2026-02-05')], () => Promise.all([0, 1, 2].map((leg) => send('/recurring/unpost', { id: String(ids[leg]), key: undoPlan(db, ids[leg]!)!.key }))));
      assert.equal(r.filter((to) => to.includes('saved=1')).length, 1, r.join(' '));
    });

    // ---------------------------------------------------------------- what is said beforehand
    await step('the question before a delete says what goes', async () => {
      const m = mortgage('2.4', '2027-01-05');
      const older = post(m.id), newer = post(m.id);
      const one = bill({ amount: '50', categoryId: food, nextDate: '2027-01-06', comment: 'one row' });
      const [single] = post(one), [twin] = post(one);
      sql("UPDATE transactions SET date = '2027-01-06' WHERE id = ?", twin);
      const question = (html: string, id: number, action = '/recurring/unpost') => {
        const form = [...html.matchAll(/<form [^>]*>[\s\S]*?<\/form>/g)].map((x) => x[0]).find((f) => f.includes(`action="${action}"`) && f.includes(`name="id" value="${id}"`));
        return form ? plain(/data-confirm="([^"]*)"/.exec(form)![1]!) : null;
      };
      const goes = (n: number) => (en ? new RegExp(`${n} entries will be deleted together`) : new RegExp(`一併刪掉 ${n} 筆`));
      const returns = en ? /goes back to what it was before: next/ : /會退回過帳前的樣子：下次/, stays = en ? /the schedule stays as it is/ : /排程維持不變/;
      const html = await get('/recurring');
      const [q1, q2, q3, q4] = [newer[0]!, older[0]!, single!, twin!].map((id) => question(html, id) ?? 'no button');
      assert(goes(3).test(q1!) && returns.test(q1!), q1);
      assert(goes(3).test(q2!) && stays.test(q2!), q2);
      assert(stays.test(q3!) && returns.test(q4!), `${q3} / ${q4}`);
      for (const q of [q3!, q4!]) assert(!goes(3).test(q), q);
      assert.equal(recentPosts(db, 999).filter((p) => p.id === single || p.id === twin).length, 2, 'two postings of one row each');
      // The same on the lists that offer to delete a row.
      for (const [url, id] of [[`/account?id=${m.loan}`, newer[2]!], ['/transactions?q=payment', newer[0]!], ['/new', newer[1]!]] as const) {
        const q = question(await get(url), id, '/delete') ?? 'no button';
        assert(goes(3).test(q) && returns.test(q), `${url}: ${q}`);
      }
      const buy = must(addEntry(db, { date: '2027-01-08', type: 'expense', accountId: fund.accountId!, amount: '', trade: { tradeType: 'buy', securityId: fund.id!, quantity: '1', price: '30', fundingAccountId: second } })).id!;
      assert.match(question(await get('/new'), buy, '/delete') ?? '', en ? /one of 2 rows recorded together/ : /一起記的 2 筆之一/);
    });
  } catch (e) {
    fail(e instanceof Error ? (e.stack ?? e.message) : String(e));
  } finally {
    await h?.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const home = process.env.FENHAO_POSTINGS_HOME;
  if (home) {
    let problems = 0;
    await checkPostings(home, (what) => {
      problems++;
      console.error(`  ✗ ${what}`);
    });
    if (problems) console.log(`\n${problems} problem(s)`);
    process.exitCode = problems ? 1 : 0;
  } else {
    // The home has to be set before src/ is loaded, so the check runs in a child.
    const dir = mkdtempSync(join(tmpdir(), 'fenhao-postings-'));
    const env: NodeJS.ProcessEnv = { ...process.env, LEDGER_HOME: dir, FENHAO_POSTINGS_HOME: dir, FENHAO_OFFLINE: '1' };
    delete env.LEDGER_DB;
    process.exitCode = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url)], { cwd: APP, env, stdio: 'inherit' }).status ?? 1;
    rmSync(dir, { recursive: true, force: true });
  }
}
