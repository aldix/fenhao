/**
 * A household with recurring bills, and the tools that the checks of posting
 * them share (check-postings.ts, check-schedules.ts): a server on it, what a
 * step may change in the whole ledger, every way there is to take an entry out,
 * and the forms of its pages as a browser sends them. check-edits.ts, which has
 * a household of its own, uses those that need none.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, type DB } from '../src/db.js';
import { initDatabase } from '../src/init.js';
import { saveAccount } from '../src/accounts.js';
import { saveSecurity } from '../src/securities.js';
import { addEntry, deleteEntry, deleteKey } from '../src/entry.js';
import { saveLoan } from '../src/loans.js';
import { postBill, saveBill, undonePeriods, undoPlan, unpostBill, type BillInput, type PostInput } from '../src/recurring.js';
import { confirmDraft } from '../src/mcp/drafts.js';
import { proposeDelete } from '../src/mcp/changes.js';
import type { Principal } from '../src/mcp/tokens.js';
import type { Locale } from '../src/i18n/index.js';
import { FormPage } from './form-page.js';
import { changes, look } from './ledger-diff.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');
const CJK = /[\u3400-\u9fff\uff00-\uffef]/;
export const AGENT: Principal = { id: 'stdio', label: 'check', canWrite: true, transport: 'stdio' };

export interface Row {
  id: number; date: string; type: string; amount: number; transfer_amount: number | null; comment: string | null; account_id: number;
  to_account_id: number | null; from_bill: number | null; bill_id: number | null;
}

/** What one way of writing something answered. */
export interface Answer {
  ok: boolean;
  error: string;
}

/** Where a schedule stands. */
export interface Schedule {
  next: string;
  left: number | null;
}

/** What a step may change: one line of `changes`, or a pattern for one line. */
export type Line = string | RegExp;

export const plain = (html: string) =>
  html.replace(/<[^>]*>/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

export const must = <T extends { ok: boolean; error?: string }>(r: T): T => {
  assert(r.ok, r.error);
  return r;
};

/** The web server on this home, on a port of its own choosing. `pause`: the directory that says where it stops (pause-query.ts). */
export async function serve(home: string, pause?: string): Promise<{ base: string; stop: () => Promise<void> }> {
  const env: NodeJS.ProcessEnv = { ...process.env, LEDGER_HOME: home, FENHAO_OFFLINE: '1', PORT: '0', FENHAO_PAUSE: pause };
  for (const k of ['LEDGER_DB', 'BACKUP_DIR', 'LEDGER_PASSCODE', 'HOST']) delete env[k];
  const child = spawn(process.execPath, ['--import', 'tsx', ...(pause ? ['--import', './scripts/pause-query.ts'] : []), 'src/web/server.ts'], { cwd: APP, env, stdio: 'pipe' });
  let log = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', (b: Buffer) => (log += b.toString()));
  const stop = () =>
    new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', () => resolve());
      child.kill();
    });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && child.exitCode === null) {
    const port = /http:\/\/localhost:(\d+)/.exec(log)?.[1];
    if (port) return { base: `http://127.0.0.1:${port}`, stop };
    await new Promise((r) => setTimeout(r, 50));
  }
  await stop();
  throw new Error(`the server did not start:\n${log}`);
}

/** `fn` changes exactly this, in the whole ledger. A pattern stands for one line. */
export const onlyChanges = (db: DB) => async <T>(want: Line[], fn: () => T | Promise<T>): Promise<T> => {
  const before = look(db);
  const result = await fn();
  const got = changes(before, look(db));
  const missing = want.filter((w) => {
    const i = got.findIndex((g) => (typeof w === 'string' ? g === w : w.test(g)));
    if (i >= 0) got.splice(i, 1);
    return i < 0;
  });
  if (missing.length || got.length) throw new Error([...missing.map((m) => `did not happen: ${m}`), ...got.map((g) => `not expected: ${g}`)].join('\n      '));
  return result;
};

export const said = (r: { ok: boolean; error?: string }): Answer => ({ ok: r.ok, error: r.error ?? '' });
/** It was done, not refused. */
export const works = (r: Answer) => assert(r.ok, r.error);
/**
 * It was refused, for this reason. Not a bare `assert(!r.ok)`: to word the
 * failure of one, Node parses the file it is in, which takes minutes in a long one.
 */
export const refused = (r: Answer, why?: RegExp, what = 'it') => {
  assert(!r.ok, `${what} was accepted`);
  if (why) assert.match(r.error, why);
};
/** An agent tool: it answers, or throws the reason. */
export const agent = (fn: () => { data: unknown }): Answer => {
  try {
    fn();
    return { ok: true, error: '' };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
};
export const draftOf = (r: { data: unknown }) => (r.data as { draft_id: string }).draft_id;

/** These postings as they were written before the app kept a record of each one (migration 10). */
export function unrecord(db: DB, ids: number[]): number[] {
  const list = JSON.stringify(ids);
  const records = db.prepare('SELECT DISTINCT posting_id FROM bill_posting_rows WHERE transaction_id IN (SELECT value FROM json_each(?))').pluck().all(list);
  db.prepare('DELETE FROM bill_posting_rows WHERE transaction_id IN (SELECT value FROM json_each(?))').run(list);
  for (const id of records) db.prepare('DELETE FROM bill_postings WHERE id = ?').run(id);
  return ids;
}

/** Take a row out behind the app's back. */
export function drop(db: DB, id: number): void {
  for (const table of ['transaction_splits', 'trades', 'bill_posting_rows']) db.prepare(`DELETE FROM ${table} WHERE transaction_id = ?`).run(id);
  db.prepare('DELETE FROM transactions WHERE id = ?').run(id);
}

export type Household = Awaited<ReturnType<typeof openHousehold>>;

export async function openHousehold(home: string, l: Locale, fail: (what: string) => void, pause?: string) {
  const en = l === 'en';
  const db = open(join(home, 'ledger.sqlite'));
  initDatabase(db, { base: 'TWD', locale: l });
  const account = (name: string, currency = 'TWD', assetClass = 'cash') => must(saveAccount(db, { name, currency, assetClass, initialBalance: assetClass === 'cash' ? '900000' : '0', confirmOpeningChange: true })).id!;
  const bank = account('Example Bank'), second = account('Second Bank');
  const fund = must(saveSecurity(db, { name: 'Example Fund', assetClass: 'fund', currency: 'TWD', quoteSource: 'manual', createAccount: true, accountName: 'Fund account' }));
  must(addEntry(db, { date: '2025-12-01', type: 'expense', accountId: fund.accountId!, amount: '', trade: { tradeType: 'buy', securityId: fund.id!, quantity: '10', price: '30', fundingAccountId: bank } }));
  const food = (db.prepare('SELECT id FROM categories WHERE parent_id IS NOT NULL AND id NOT IN (SELECT category_id FROM category_role_members) ORDER BY id LIMIT 1').get() as { id: number }).id;

  const sql = (s: string, ...a: unknown[]) => db.prepare(s).run(...a);
  const row = (id: number) => db.prepare('SELECT * FROM transactions WHERE id = ?').get(id) as Row | undefined;
  const alive = (ids: number[]) => ids.filter((id) => row(id));
  const schedule = (bill: number) => db.prepare('SELECT next_date AS next, number_of_payments AS "left" FROM bills WHERE id = ?').get(bill) as Schedule;
  const bill = (b: Partial<BillInput>) => must(saveBill(db, { type: 'expense', accountId: bank, amount: '', nextDate: '2026-03-08', frequency: 'monthly', ...b })).id!;
  /** The rows a bill has posted since this one. */
  const since = (bill: number, id: number) => db.prepare('SELECT id FROM transactions WHERE from_bill = ? AND id >= ? ORDER BY id').pluck().all(bill, id) as number[];
  const post = (id: number, o: PostInput = {}) => since(id, must(postBill(db, id, o)).id!);
  let homes = 0;
  /** A loan of its own with a monthly payment, so no two steps share a day. */
  const mortgage = (annualRate = '2.4', nextDate = '2026-01-05', o: Partial<BillInput> = {}) => {
    const loan = account(`Home loan ${++homes}`, 'TWD', 'loan');
    must(saveLoan(db, { name: `Example mortgage ${homes}`, currency: 'TWD', principal: '2400000', termMonths: '240', annualRate, firstPaymentDate: nextDate, drawnDate: '2025-12-05', monthlyPayment: '15000', accountId: loan }));
    return { loan, id: bill({ type: 'transfer', amount: '15000', toAccountId: loan, nextDate, comment: `payment ${homes}`, ...o }) };
  };
  const saving = (comment: string, o: Partial<BillInput> = {}) => bill({ type: 'transfer', amount: '3000', toAccountId: fund.accountId!, nextDate: '2026-03-25', comment, ...o });
  const units = { quantity: '100', price: '29.9', commission: '10' };

  const server = await serve(home, pause);
  const { base } = server;

  const step = async (what: string, fn: () => unknown): Promise<void> => {
    try {
      await fn();
    } catch (e) {
      fail(`${what}: ${(e instanceof Error ? e.message : String(e)).slice(0, 1500)}`);
    }
  };
  const only = onlyChanges(db);
  const recordsOf = (ids: number[]) =>
    db.prepare('SELECT DISTINCT posting_id FROM bill_posting_rows WHERE transaction_id IN (SELECT value FROM json_each(?))').pluck().all(JSON.stringify(ids)) as number[];
  /** What the ledger loses when these rows go, and nothing that is not theirs. The record of a posting stays and says when it was undone. */
  const gone = (ids: number[]): Line[] => [
    ...ids.flatMap((id) => [
      `- transactions ${id}`,
      ...(db.prepare('SELECT id FROM transaction_splits WHERE transaction_id = ?').pluck().all(id) as number[]).map((s) => `- transaction_splits ${s}`),
      ...['trades', 'bill_posting_rows'].filter((table) => db.prepare(`SELECT 1 FROM ${table} WHERE transaction_id = ?`).get(id)).map((table) => `- ${table} ${id}`),
    ]),
    ...recordsOf(ids).map((r) => new RegExp(`^bill_postings ${r} undone_at: null -> "`)),
  ];
  /** The schedule stands on this payment again, and has one more left. */
  const back = (b: number, period: string): Line[] => {
    const { next, left } = schedule(b);
    const record = db.prepare("SELECT id FROM bill_postings WHERE bill_id = ? AND period = ? AND kind = 'post' AND undone_at IS NULL").pluck().get(b, period);
    return [
      `bills ${b} next_date: ${JSON.stringify(next)} -> ${JSON.stringify(period)}`,
      ...(left === null ? [] : [`bills ${b} number_of_payments: ${left} -> ${left + 1}`]),
      `bill_postings ${record} returned: 0 -> 1`,
    ];
  };

  const get = async (url: string): Promise<string> => {
    const res = await fetch(base + url);
    const html = await res.text();
    assert.equal(res.status, 200, url);
    if (en && CJK.test(plain(html))) throw new Error(`Chinese on ${url}: ${/.{0,30}[\u3400-\u9fff]+.{0,30}/.exec(plain(html))?.[0]}`);
    return html;
  };
  const send = async (path: string, form: Record<string, string> | URLSearchParams): Promise<string> => {
    const res = await fetch(base + path, { method: 'POST', redirect: 'manual', body: new URLSearchParams(form) });
    assert.equal(res.status, 303);
    return res.headers.get('location')!;
  };
  /** Follow a redirect: refused when the page it leads to says so. */
  const answer = async (to: string): Promise<Answer> => {
    const text = plain(await get(to.split('#')[0]!));
    const error = new URL(to, base).searchParams;
    const why = error.get('kept') ?? error.get('error');
    if (why === null) return { ok: true, error: '' };
    assert(text.includes(why.replace(/\s+/g, ' ')), `${to} does not show why: ${why}`);
    return { ok: false, error: why };
  };
  /** The form on a page that sends this row's or schedule's `id` to `action`, and has these values in it. */
  const formOn = async (url: string, action: string, id: number, holds: Record<string, string> = {}): Promise<FormPage> =>
    new FormPage(await get(url), (f) => f.attrs.action === action && Object.entries({ id: String(id), ...holds }).every(([name, value]) => f.elements.some((e) => e.attrs.name === name && e.value === value)));

  /** Every page and tool says beforehand what an undo does to the schedule, from one plan. Whichever way it is done, that is what it did. */
  const asSaid = (way: (id: number) => Answer | Promise<Answer>) => async (id: number): Promise<Answer> => {
    const plan = undoPlan(db, id);
    const r = await way(id);
    if (!plan || !r.ok) return r;
    const now = db.prepare('SELECT next_date AS date, number_of_payments AS left FROM bills WHERE id = ? AND EXISTS (SELECT 1 FROM transactions WHERE bill_id = bills.id)').get(plan.billId) ?? null;
    assert.deepEqual(now, plan.backTo ?? plan.now, 'the schedule is not where the undo said it would be');
    assert.equal(undonePeriods(db, plan.billId).some((p) => p.id === plan.record), plan.again, `whether ${plan.period} can be posted again is not what was said`);
    return r;
  };
  /** Every way there is to take an entry out of the ledger. */
  const WAYS: Record<string, (id: number) => Answer | Promise<Answer>> = Object.fromEntries(Object.entries<(id: number) => Answer | Promise<Answer>>({
    'the undo button': async (id) => answer(await send('/recurring/unpost', { id: String(id), key: deleteKey(db, id) ?? '' })),
    'a delete button': async (id) => answer(await send('/delete', { id: String(id), key: deleteKey(db, id) ?? '', back: `/account?id=${row(id)?.account_id ?? bank}` })),
    'the list of transactions': async (id) => answer(await send('/delete', { id: String(id), key: deleteKey(db, id) ?? '', back: '/transactions?q=payment' })),
    unpostBill: (id) => said(unpostBill(db, id)),
    deleteEntry: (id) => said(deleteEntry(db, id)),
    'an agent': (id) => agent(() => confirmDraft(db, AGENT, draftOf(proposeDelete(db, AGENT, { id })), { allow_history_change: true })),
  }).map(([name, way]) => [name, asSaid(way)]));
  /** Every way there is to delete only the entries of a posting. */
  const ENTRIES_ONLY: Record<string, (id: number) => Answer | Promise<Answer>> = {
    'the edit page': async (id) => {
      const p = await formOn(`/new?edit=${id}`, '/recurring/unpost', id);
      return p.hasForm ? answer(await send('/recurring/unpost', p.submit())) : { ok: false, error: 'the page has no such form' };
    },
    unpostBill: (id) => said(unpostBill(db, id, { entriesOnly: true })),
    'an agent': (id) => agent(() => confirmDraft(db, AGENT, draftOf(proposeDelete(db, AGENT, { id, entries_only: true })), { allow_history_change: true })),
  };
  /** Batches are kept as history, also when they are undone. */
  const RECORDED: Line[] = [/^\+ import_batches /];
  /** What this way writes besides. */
  const extra = (way: string) => (way === 'an agent' ? RECORDED : []);
  /** None of the ways deletes any of these, or changes anything. */
  const refuses = async (ids: number[], why: RegExp[]) => {
    for (const [name, way] of Object.entries(WAYS))
      for (const id of ids) {
        const r = await only([], () => way(id));
        refused(r, undefined, `${name}: deleting #${id}`);
        for (const w of why) assert.match(r.error, w);
      }
  };
  const close = async () => {
    await server.stop();
    db.close();
  };
  return {
    en, db, base, account, bank, second, fund, food, sql, row, alive, schedule, bill, since, post, mortgage, saving, units,
    step, only, gone, back, get, send, answer, formOn, WAYS, ENTRIES_ONLY, extra, refuses, close,
  };
}
