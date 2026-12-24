/**
 * What an agent's user agreed to is what is written, and what is undone stays
 * undone (src/mcp/drafts.ts, changes.ts).
 *
 * The split of a mortgage payment, the fund a debit buys and the category of a
 * leg are read from the ledger when a posting is written, so between a preview
 * and its confirmation they can become others. Each of the things they are read
 * from is changed in that time, and so is everything that has nothing to do with
 * them. Then batches of which one deleted what the other wrote, undone in either
 * order. What a step may change is every column of every table (ledger-diff.ts),
 * and all of it runs in both UI languages.
 *
 *   npx tsx scripts/check-agent-batches.ts     alone, in a temporary home
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveAccount } from '../src/accounts.js';
import { commitImport, DEFAULT_MAPPING, planImport, undoBatch } from '../src/csv-import.js';
import { addEntry, createCategory, deleteEntry } from '../src/entry.js';
import { saveLoan } from '../src/loans.js';
import { saveSecurity } from '../src/securities.js';
import { assignRole, postingCategory, setPostingCategory } from '../src/roles.js';
import { confirmDraft, proposeBillPost, proposeEntries, undoAgentBatch } from '../src/mcp/drafts.js';
import { proposeDelete, proposeEdit, proposeTrade } from '../src/mcp/changes.js';
import { withLocale, type Locale } from '../src/i18n/index.js';
import { AGENT, agent, draftOf, must, openHousehold, refused, said, works, type Answer, type Household, type Line } from './posting-ledger.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');

export async function checkAgentBatches(home: string, fail: (what: string) => void): Promise<void> {
  console.log('\n▸ what an agent showed is what it writes');
  let problems = 0;
  await Promise.all(
    (['zh-TW', 'en'] as const).map((l) =>
      withLocale(l, () => {
        const dir = join(home, `agent-batches-${l}`);
        mkdirSync(dir, { recursive: true });
        return batches(dir, l, (what) => {
          problems++;
          fail(`agent batches: [${l}] ${what}`);
        });
      }),
    ),
  );
  if (problems) return;
  console.log('  ✓ a posting that would come out with another amount, row, account, currency, category or fund than its preview is refused with all its rows, schedule and batch, and can be proposed again; anything else written meanwhile does not matter');
  console.log('  ✓ of two batches, where one deleted what the other wrote, the deletion is undone first; the other order is refused with the reason, changes nothing and closes nothing, and an entry of an undone batch never comes back');
}

async function batches(home: string, l: Locale, fail: (what: string) => void): Promise<void> {
  let h: Household | undefined;
  try {
    h = await openHousehold(home, l, fail);
    const { db, account, bank, second, fund, food, sql, row, alive, schedule, bill, since, post, mortgage, saving, units, step, only, gone, send, answer } = h;
    const RECORDED: Line[] = [/^\+ import_batches /];
    const confirm = (id: string) => agent(() => confirmDraft(db, AGENT, id, { allow_history_change: true }));

    // ---------------------------------------------------------------- a posting is written as it was shown
    interface Leg { type: string; account: string; amount_stored: string; currency: string; to_account: string | null; category: string | null; memo: string | null }
    /** The next payment, proposed: its draft and what the user sees of it. */
    const propose = (b: number, o = {}) => {
      const r = proposeBillPost(db, AGENT, { bill_id: b, ...o });
      return { id: draftOf(r), legs: (r.data as { legs: Leg[] }).legs, summary: r.summary };
    };
    /** Confirmed, it writes the rows it showed and nothing else. */
    const asShown = async (b: number, d: ReturnType<typeof propose>) => {
      const from = (db.prepare('SELECT MAX(id) FROM transactions').pluck().get() as number) + 1;
      const { next } = schedule(b);
      const lines = d.legs.flatMap((g): Line[] => [/^\+ transactions /, /^\+ bill_posting_rows /, ...(g.category ? [/^\+ transaction_splits /] : [])]);
      works(await only([...lines, ...(/ \[buy /.test(d.summary) ? [/^\+ trades /] : []), /^\+ bill_postings /, new RegExp(`^bills ${b} next_date: "${next}"`), ...RECORDED], () => confirm(d.id)));
      const name = (id: number | null) => id && db.prepare('SELECT name FROM accounts WHERE id = ?').pluck().get(id);
      const wrote = since(b, from).map((id) => {
        const r = row(id)!;
        return [r.type, name(r.account_id), r.amount, name(r.to_account_id), r.comment];
      });
      assert.deepEqual(wrote, d.legs.map((g) => [g.type, g.account, Math.round(Number(g.amount_stored) * 100), g.to_account, g.memo]));
    };
    /** It is not, once this has changed; proposed again, it shows what it is now, and that is written. */
    const notAsShown = async (b: number, change: () => unknown, o = {}) => {
      const old = propose(b, o);
      change();
      const r = await only([], () => confirm(old.id));
      refused(r, /propose it again/);
      refused(await only([], () => confirm(old.id)), undefined, 'the same draft a second time');
      const now = propose(b, o);
      const seen = (d: typeof old) => d.summary.replace(/^.* entr(y|ies): |\. The schedule .*$/gs, '');
      assert.notEqual(seen(now), seen(old), 'the change makes no difference, so this shows nothing');
      assert(r.error.includes(seen(now)), `the refusal does not say what it would be now (${seen(now)}): ${r.error}`);
      return now;
    };
    type Mortgage = ReturnType<typeof mortgage>;
    const terms = (m: Mortgage, o: object) => {
      const x = db.prepare('SELECT * FROM loans WHERE account_id = ?').get(m.loan) as Record<string, string | number>;
      must(saveLoan(db, {
        id: Number(x.id), name: String(x.name), currency: 'TWD', principal: '2400000', termMonths: '240', annualRate: '2.4', firstPaymentDate: '2026-01-05', drawnDate: '2025-12-05', monthlyPayment: '15000', accountId: m.loan, ...o,
      }));
    };
    const reclassify = (id: number, o: object) => {
      const a = db.prepare('SELECT name, currency, asset_class AS assetClass FROM accounts WHERE id = ?').get(id) as { name: string; currency: string; assetClass: string };
      must(saveAccount(db, { id, ...a, confirmOpeningChange: true, ...o }));
    };
    const otherCategory = (role: 'mortgage_interest' | 'mortgage_principal') => {
      const c = must(createCategory(db, `Home:${role} of the other bank`)).id!;
      must(assignRole(db, { role, categoryId: c }));
      must(setPostingCategory(db, role, c));
    };
    const CHANGES: Record<string, (m: Mortgage, last: [transfer: number, principal: number, interest: number]) => unknown> = {
      "last month's estimate was corrected from the statement": (_, [, , interest]) => must(addEntry(db, { id: interest, amount: '4000' } as never)),
      "the loan's rate was changed": (m) => terms(m, { annualRate: '3.1' }),
      'the loan became a larger one': (m) => terms(m, { principal: '2500000' }),
      'its account is a bank account now': (m) => reclassify(m.loan, { assetClass: 'cash' }),
      'interest has another category': () => otherCategory('mortgage_interest'),
      'principal has another category': () => otherCategory('mortgage_principal'),
    };
    for (const [what, change] of Object.entries(CHANGES))
      await step(`a mortgage payment: ${what}`, async () => {
        const was = (['mortgage_interest', 'mortgage_principal'] as const).map((r) => [r, postingCategory(db, r)!.id] as const);
        const m = mortgage();
        post(m.id);
        const last = post(m.id) as [number, number, number];
        await asShown(m.id, await notAsShown(m.id, () => change(m, last)));
        for (const [r, c] of was) must(setPostingCategory(db, r, c));
      });
    /** A fund in an account of its own. */
    let funds = 0;
    const newFund = () => {
      const name = `Fund ${++funds}`;
      const s = must(saveSecurity(db, { name, assetClass: 'fund', currency: 'TWD', quoteSource: 'manual', createAccount: true, accountName: `${name} account` }));
      buys(s.id!, s.accountId!, '2026-01-02');
      return { id: s.id!, accountId: s.accountId! };
    };
    const buys = (securityId: number, accountId: number, date: string) => must(addEntry(db, { date, type: 'expense', accountId, amount: '', trade: { tradeType: 'buy', securityId, quantity: '1', price: '30', fundingAccountId: null } }));
    await step('a fund purchase: the account has bought another fund since', async () => {
      const f = newFund(), other = newFund();
      const b = saving('a fund', { toAccountId: f.accountId });
      await asShown(b, await notAsShown(b, () => buys(other.id, f.accountId, '2026-03-01'), units));
    });
    await step('a fund purchase: its account is no investment account any more', async () => {
      const f = newFund();
      const b = saving('a fund, reclassified', { toAccountId: f.accountId });
      const d = propose(b, units);
      reclassify(f.accountId, { assetClass: 'cash' });
      refused(await only([], () => confirm(d.id)), l === 'en' ? /refused at confirm: .*nowhere to record the purchase/ : /refused at confirm: .*買進沒有地方記/);
    });
    await step('an expense: its account is in another currency now', async () => {
      const a = account('Account to change');
      const b = bill({ accountId: a, amount: '900', categoryId: food, comment: 'in another currency' });
      await notAsShown(b, () => sql("UPDATE accounts SET currency = 'USD' WHERE id = ?", a), { amount: '900' });
    });
    await step('a draft that does not say what it showed', async () => {
      const m = mortgage();
      const { id } = propose(m.id);
      sql("UPDATE agent_drafts SET payload = json_remove(payload, '$.bill.writes') WHERE id = ?", id);
      refused(await only([], () => confirm(id)), /propose it again/);
      await asShown(m.id, propose(m.id));
    });
    await step('whatever else is written meanwhile does not matter', async () => {
      const f = newFund(), m = mortgage(), other = mortgage();
      post(m.id);
      const [, , interest] = post(m.id);
      const b = saving('another fund', { toAccountId: f.accountId }), power = bill({ amount: '900', categoryId: food, comment: 'power' });
      const drafts = [[m.id, propose(m.id)], [b, propose(b, units)], [power, propose(power)]] as const;
      must(addEntry(db, { date: '2026-03-05', type: 'expense', accountId: bank, amount: '15000', categoryId: food, comment: 'an expense' }));
      must(addEntry(db, { date: '2026-03-05', type: 'transfer', accountId: second, toAccountId: bank, amount: '15000', comment: 'a transfer' }));
      post(other.id);
      must(addEntry(db, { id: interest, comment: 'a memo on the last one' } as never));
      terms(other, { annualRate: '3.1' });
      sql("INSERT INTO security_prices (security_id, date, price, source) VALUES (?, '2026-03-01', '31', 'user')", newFund().id);
      for (const [id, d] of drafts) await asShown(id, d);
    });
    await step('an account, a loan and a fund that got another name are the same ones', async () => {
      const m = mortgage(), f = newFund();
      const b = saving('a renamed fund', { toAccountId: f.accountId });
      const d = propose(m.id), e = propose(b, units);
      sql("UPDATE securities SET name = 'Fund under another name' WHERE id = ?", f.id);
      works(confirm(e.id));
      reclassify(m.loan, { name: 'Loan under another name' });
      terms(m, { name: 'The same terms' });
      assert(!d.legs.some((g) => g.memo?.includes('The same terms')) && propose(m.id).legs.some((g) => g.memo?.includes('The same terms')), 'the name is not in the memo');
      works(confirm(d.id));
      assert.equal(since(m.id, 0).length, 3);
    });

    // ---------------------------------------------------------------- undone in any order
    interface Written { batch: number; ids: number[] }
    const write = (draft: { data: unknown }): Written => {
      const r = confirmDraft(db, AGENT, draftOf(draft), { allow_history_change: true }).data as { batch_id: number; transaction_ids: number[] };
      return { batch: r.batch_id, ids: r.transaction_ids };
    };
    const remove = (id: number) => write(proposeDelete(db, AGENT, { id }));
    const UNDO: Record<string, (batch: number) => Answer | Promise<Answer>> = {
      'an agent': (batch) => agent(() => undoAgentBatch(db, AGENT, batch)),
      'the page': async (batch) => answer(await send('/agents/undo', { batch: String(batch) })),
    };
    const undo = UNDO['an agent']!;
    const closed = (batch: number): Line => new RegExp(`^import_batches ${batch} undone_at: null -> "`);
    /** Refused each way and however often, for this reason: nothing is changed, and the batch is not closed. */
    const stays = async (batch: number, why: RegExp) => {
      for (const [who, way] of [...Object.entries(UNDO), ...Object.entries(UNDO)]) refused(await only([], () => way(batch)), why, `${who}: undoing batch ${batch}`);
    };
    const nothingLeft = (batch: number, by: number[]) => new RegExp(`nothing of batch ${batch} is left to undo: batch ${by.join(' and ')} deleted what it wrote.*undo batch ${by.join(' and ')} first`);
    const ofUndone = (id: number, batch: number) => new RegExp(`entry #${id} was written by batch ${batch}, which was undone`);
    const entry = (memo: string) => ({ type: 'expense' as const, account: String(bank), amount: '400', date: '2026-04-02', memo });
    const buy = { security: fund.id!, account: String(fund.accountId!), action: 'buy' as const, quantity: '10', price: '30', date: '2026-04-03' };
    const PAYMENTS: Record<string, () => { data: unknown }> = {
      'a one-row payment': () => proposeBillPost(db, AGENT, { bill_id: bill({ amount: '900', categoryId: food, numberOfPayments: 3 }) }),
      'the last payment of a schedule': () => proposeBillPost(db, AGENT, { bill_id: bill({ amount: '900', categoryId: food, numberOfPayments: 1 }) }),
      'a mortgage payment': () => proposeBillPost(db, AGENT, { bill_id: mortgage('2.4', '2026-01-05', { numberOfPayments: 3 }).id }),
      'a debit with its purchase': () => proposeBillPost(db, AGENT, { bill_id: saving('undone in any order'), ...units }),
    };
    const WRITES: Record<string, () => { data: unknown }> = {
      ...PAYMENTS,
      'an entry': () => proposeEntries(db, AGENT, [entry('written by an agent')]),
      'a trade with the money for it': () => proposeTrade(db, AGENT, { ...buy, funding_account: String(bank), force_funding: true }),
    };
    for (const [what, propose] of Object.entries(WRITES))
      for (const [who, way] of Object.entries(UNDO))
        for (const wrongFirst of [false, true])
          await step(`${what}, deleted by another batch; undone by ${who}, ${wrongFirst ? 'the writing first' : 'the deletion first'}`, async () => {
            const draft = propose();
            // Of all of it only the history is left: two batches, and the record of the payment.
            await only([...RECORDED, ...RECORDED, ...(what in PAYMENTS ? [/^\+ bill_postings /] : [])], async () => {
              const a = write(draft);
              await only(RECORDED, async () => {
                const b = remove(a.ids.at(wrongFirst ? -1 : 0)!);
                assert.deepEqual(alive(a.ids), []);
                if (wrongFirst) await stays(a.batch, nothingLeft(a.batch, [b.batch]));
                works(await way(b.batch));
              });
              works(await way(a.batch));
              assert.deepEqual(alive(a.ids), []);
            });
          });
    await step('a batch with entries left is undone, and those deleted from it before do not come back', async () => {
      const a = write(proposeEntries(db, AGENT, [entry('one'), entry('two'), entry('three')]));
      const [one, two, three] = a.ids as [number, number, number];
      const b = remove(one), c = remove(two);
      works(await only([...gone([three]), closed(a.batch)], () => undo(a.batch)));
      await stays(b.batch, ofUndone(one, a.batch));
      await stays(c.batch, ofUndone(two, a.batch));
    });
    await step('two deletions that hold one batch', async () => {
      const a = write(proposeEntries(db, AGENT, [entry('one'), entry('two')]));
      const [one, two] = a.ids as [number, number];
      const b = remove(one), c = remove(two);
      await stays(a.batch, nothingLeft(a.batch, [b.batch, c.batch]));
      works(await undo(c.batch));
      works(await only([...gone([two]), closed(a.batch)], () => undo(a.batch)));
      await stays(b.batch, ofUndone(one, a.batch));
    });
    await step('an imported file can always be undone, and what an agent deleted from it does not come back', async () => {
      const file = Buffer.from('date,payee,amount\n2026-04-04,Shop A,-100\n2026-04-05,Shop B,-200\n');
      const m = { ...DEFAULT_MAPPING, accountId: bank, amountCol: 2, payeeCol: 1 };
      for (const all of [false, true]) {
        const a = must(commitImport(db, planImport(db, file, m), m)).batchId!;
        const ids = db.prepare('SELECT id FROM transactions WHERE import_batch = ? ORDER BY id').pluck().all(a) as number[];
        assert.equal(ids.length, 2);
        const deleted = (all ? ids : ids.slice(0, 1)).map((id) => [id, remove(id).batch] as const);
        works(await only([...gone(alive(ids)), closed(a)], () => said(undoBatch(db, a))));
        for (const [id, b] of deleted) await stays(b, ofUndone(id, a));
      }
    });
    await step('with nothing left and nothing that could bring it back, a batch is closed', async () => {
      const a = write(proposeEntries(db, AGENT, [entry('edited, then deleted by hand')]));
      write(proposeEdit(db, AGENT, { id: a.ids[0]!, memo: 'edited' }));
      must(deleteEntry(db, a.ids[0]!));
      // A deletion of something else.
      remove(write(proposeEntries(db, AGENT, [entry('another one')])).ids[0]!);
      works(await only([closed(a.batch)], () => undo(a.batch)));
      const c = write(proposeEntries(db, AGENT, [entry('deleted, brought back, then deleted by hand')]));
      works(await undo(remove(c.ids[0]!).batch));
      must(deleteEntry(db, c.ids[0]!));
      works(await only([closed(c.batch)], () => undo(c.batch)));
    });
    await step('the categories of a deleted entry come back as they were, also when later entries have their ids', async () => {
      const other = db.prepare('SELECT id FROM categories WHERE parent_id IS NOT NULL AND id <> ? ORDER BY id LIMIT 1').pluck().get(food) as number;
      const add = (comment: string, categoryId: number | null) => must(addEntry(db, { date: '2026-04-02', type: 'expense', accountId: bank, amount: '400', categoryId, comment })).id!;
      const id = add('in two categories', food);
      sql('UPDATE transaction_splits SET amount = -30000 WHERE transaction_id = ?', id);
      sql("INSERT INTO transaction_splits (transaction_id, category_id, amount, comment) VALUES (?, ?, -10000, 'the rest')", id, other);
      const splits = (which: string) => db.prepare(`SELECT ${which} FROM transaction_splits WHERE transaction_id = ? ORDER BY id`).raw().all(id);
      const [ids, was] = [splits('id'), splits('category_id, amount, comment')];
      const behind = add('its split comes after them', food);
      // As long as nothing else has them, with their ids too.
      works(await only([...RECORDED], () => undo(remove(id).batch)));
      must(deleteEntry(db, behind));
      add('without a category', null);
      const b = remove(id);
      const later = add('takes the first of them', food);
      assert.deepEqual(db.prepare('SELECT id FROM transaction_splits WHERE transaction_id = ?').raw().all(later), ids.slice(0, 1));
      // The second is free, with a later one behind it: kept, it would now come before the first.
      const second = add('took the second', food);
      add('the one after', food);
      must(deleteEntry(db, second));
      works(await only([new RegExp(`^\\+ transactions ${id} `), /^\+ transaction_splits /, /^\+ transaction_splits /, closed(b.batch)], () => undo(b.batch)));
      assert.deepEqual(splits('category_id, amount, comment'), was);
      // Only their ids say nothing: a category that was changed by hand since is not written over.
      const e = write(proposeEdit(db, AGENT, { id: later, memo: 'by an agent' }));
      must(addEntry(db, { id: later, categoryId: other } as never));
      await stays(e.batch, /changed after this batch was written/);
    });
    await step('batches undone in the wrong order before that was refused', async () => {
      const close = (batch: number) => sql("UPDATE import_batches SET undone_at = '2026-04-10T00:00:00.000Z' WHERE id = ?", batch);
      const a = write(PAYMENTS['a mortgage payment']!()), b = remove(a.ids[2]!);
      close(a.batch);
      await stays(b.batch, ofUndone(a.ids[0]!, a.batch));
      // One that came back all the same is on the ledger: a correction of it can be undone.
      const c = write(proposeEntries(db, AGENT, [entry('back again')]));
      close(c.batch);
      const e = write(proposeEdit(db, AGENT, { id: c.ids[0]!, memo: 'corrected' }));
      works(await only([`transactions ${c.ids[0]} comment: "corrected" -> "back again"`, closed(e.batch)], () => undo(e.batch)));
    });
  } catch (e) {
    fail(e instanceof Error ? (e.stack ?? e.message) : String(e));
  } finally {
    await h?.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const home = process.env.FENHAO_AGENT_BATCHES_HOME;
  if (home) {
    let problems = 0;
    await checkAgentBatches(home, (what) => {
      problems++;
      console.error(`  ✗ ${what}`);
    });
    if (problems) console.log(`\n${problems} problem(s)`);
    process.exitCode = problems ? 1 : 0;
  } else {
    // The home has to be set before src/ is loaded, so the check runs in a child.
    const dir = mkdtempSync(join(tmpdir(), 'fenhao-agent-batches-'));
    const env: NodeJS.ProcessEnv = { ...process.env, LEDGER_HOME: dir, FENHAO_AGENT_BATCHES_HOME: dir, FENHAO_OFFLINE: '1' };
    delete env.LEDGER_DB;
    process.exitCode = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url)], { cwd: APP, env, stdio: 'inherit' }).status ?? 1;
    rmSync(dir, { recursive: true, force: true });
  }
}
