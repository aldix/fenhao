/**
 * A fund buy entered by hand and the fund's own last quote (src/fund-price.ts),
 * through the entry form, the posting of a recurring purchase and the agent
 * tools.
 *
 * Units and price typed the wrong way round leave every balance right, so
 * nothing else in the ledger shows them. A price below half or above twice the
 * quote is asked about: nothing is written until those very figures are
 * confirmed, and then once. A price that cannot be compared is recorded, and
 * the page says that it was not. What a step may change is every column of every
 * table (ledger-diff.ts), and all of it runs in both UI languages.
 *
 *   npx tsx scripts/check-fund-price.ts     alone, in a temporary home
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveAccount } from '../src/accounts.js';
import { addEntry } from '../src/entry.js';
import { saveSecurity } from '../src/securities.js';
import { postBill, skipBill, unpostBill } from '../src/recurring.js';
import { confirmDraft, proposeBillPost, undoAgentBatch } from '../src/mcp/drafts.js';
import { proposeEdit, proposeTrade, type TradeProposal } from '../src/mcp/changes.js';
import { withLocale, type Locale } from '../src/i18n/index.js';
import { FormPage } from './form-page.js';
import { AGENT, agent, draftOf, must, openHousehold, plain, refused, said, works, type Household, type Line } from './posting-ledger.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');
const CJK = /[\u3400-\u9fff\uff00-\uffef]/;
/** The part of the page script that runs on the entry form. */
const SCRIPT: Array<[string, string]> = [['/* ==== 記一筆', '/* ==== 週期收支 edit form']];

export async function checkFundPrice(home: string, fail: (what: string) => void): Promise<void> {
  console.log("\n▸ the price of a fund buy, against the fund's own quote");
  let problems = 0;
  await Promise.all(
    (['zh-TW', 'en'] as const).map((l) =>
      withLocale(l, () => {
        const dir = join(home, `fund-price-${l}`);
        mkdirSync(dir, { recursive: true });
        return prices(dir, l, (what) => {
          problems++;
          fail(`fund price: [${l}] ${what}`);
        });
      }),
    ),
  );
  if (problems) return;
  console.log('  ✓ units and price the wrong way round, or another fund\'s figures, are asked about on the entry form and when posting a recurring purchase: both prices, dates and sources are shown, what was typed stays, no row is written');
  console.log('  ✓ confirmed, they are written once; any other figure, account, date, period or quote is asked about again; the ordinary button and Enter never confirm');
  console.log('  ✓ exactly half and exactly twice the quote pass; zero, later and other funds\' quotes are never used; with nothing to compare, the buy is saved and the page says so');
  console.log('  ✓ a cost of more than three times what arrived in the account is refused, posted or corrected, between currencies in both directions and after a fee; with no received amount on record, the figures stay and the memo can change');
  console.log('  ✓ a purchase with a part missing, or a price confirmed with no purchase left, is never posted as the debit alone: the form comes back as it was typed; with every field of the purchase blank, the debit is posted');
  console.log('  ✓ a memo corrected later, stocks, sales and imports are not asked about; an agent\'s draft carries the comparison and is refused once that changed');
}

/** A purchase as it is typed. */
interface Buy {
  account: number;
  security: number;
  quantity: string;
  price: string;
  date: string;
  commission?: string;
  /** Where the money comes from; none when absent. */
  from?: number;
}

async function prices(home: string, l: Locale, fail: (what: string) => void): Promise<void> {
  let h: Household | undefined;
  try {
    h = await openHousehold(home, l, fail);
    const { en, db, base, account, bank, second, fund, food, sql, row, schedule, bill, post, mortgage, saving, units, step, only, get } = h;
    const FUND = { account: fund.accountId!, security: fund.id! };

    // ---- the tools of this check
    /** What a fund was worth that day. A second one for the same day replaces the first. */
    const quote = (security: number, date: string, price: string, note = 'statement', source = 'user') =>
      sql('INSERT OR REPLACE INTO security_prices (security_id, date, price, source, note) VALUES (?, ?, ?, ?, ?)', security, date, price, source, note);
    /** A fund with an account of its own and these quotes. */
    const newFund = (name: string, quotes: Array<[string, string]> = [], assetClass = 'fund') => {
      const s = must(saveSecurity(db, { name, assetClass, currency: 'TWD', quoteSource: 'manual', createAccount: true, accountName: `${name} account` }));
      for (const [date, price] of quotes) quote(s.id!, date, price);
      return { account: s.accountId!, security: s.id! };
    };
    quote(FUND.security, '2026-03-01', '30');

    interface Sent { status: number; to: string; text: string; html: string }
    const send = async (path: string, form: URLSearchParams): Promise<Sent> => {
      const res = await fetch(base + path, { method: 'POST', redirect: 'manual', body: form });
      const html = await res.text(), text = plain(html);
      if (en && CJK.test(text)) throw new Error(`Chinese after ${path}: ${/.{0,30}[\u3400-\u9fff]+.{0,30}/.exec(text)?.[0]}`);
      assert(!/\b(undefined|NaN|null)\b/.test(text), text);
      if (res.status === 422) assert.equal(res.headers.get('cache-control'), 'no-store');
      return { status: res.status, to: res.headers.get('location') ?? '', text, html };
    };
    const entryForm = (html: string) => new FormPage(html, 'form#ef').script(SCRIPT, new Map());
    /** The purchase filled in on 記一筆, field by field. */
    const typed = async (b: Buy, o: Record<string, string> = {}, url = '/new'): Promise<FormPage> => {
      const p = entryForm(await get(url));
      const fields = { accountId: b.account, tradeType: 'buy', securityId: b.security, date: b.date, quantity: b.quantity, price: b.price, commission: b.commission ?? '', fundingAccountId: b.from ?? '', ...o };
      for (const [k, v] of Object.entries(fields)) p.set(k, String(v));
      return p;
    };
    /** What the page has to say of the two prices, whole: which is which, in what, of when and from where. */
    const compared = (b: Pick<Buy, 'price' | 'date' | 'quantity'>, q: { price: string; date: string; source?: string }) =>
      en
        ? `This purchase: ${b.price} TWD × ${b.quantity} units ( ${b.date} ) The fund's quote: ${q.price} TWD ( ${q.date} , source: ${q.source ?? 'statement'})`
        : `這筆買進： ${b.price} TWD × ${b.quantity} 股（ ${b.date} ） 基金的報價： ${q.price} TWD （ ${q.date} ，來源：${q.source ?? 'statement'}）`;
    const QUOTE = { price: '30', date: '2026-03-01' };
    /** Not recorded: the page asks, and shows this. */
    const asks = (r: Sent, name: string, shows: string) => {
      assert.equal(r.status, 422, `it was not asked about: ${r.status} ${decodeURIComponent(r.to)} ${/(沒有存檔|Not saved).{0,200}/.exec(r.text)?.[0] ?? ''}`);
      assert.match(r.text, en ? /Not (saved|posted) yet/ : /還沒有(存檔|過帳)/);
      assert(r.text.includes(en ? `“${name}”` : `「${name}」`), `the question does not name ${name}`);
      assert(r.text.includes(shows), `the page does not show: ${shows}\n${/(This purchase|這筆買進).{0,200}/.exec(r.text)?.[0]}`);
    };
    /** The button that confirms a price was pressed, and there is no purchase to have one. */
    const NONE_LEFT = en ? /there is no fund purchase left in what is filled in/ : /現在填的內容裡已經沒有基金的買進/;
    const saved = (r: Sent) => assert.equal(r.status, 303, `it was not saved: ${/(Not saved|Not posted|沒有存檔|沒有過帳).{0,200}/.exec(r.text)?.[0]}`);
    /** Saved after nothing was said about the price. */
    const quietly = (r: Sent) => {
      saved(r);
      assert.doesNotMatch(r.to, /bought/);
    };
    /** One purchase, and nothing else. */
    const one = (o: { paid?: boolean; category?: boolean } = {}): Line[] => [
      ...(o.paid === false ? [] : [/^\+ transactions \d+ .*"type":"transfer"/]),
      /^\+ transactions \d+ .*"type":"expense"/,
      /^\+ trades \d+ .*"type":"buy"/,
      ...(o.category ? [/^\+ transaction_splits /] : []),
    ];
    const lastBuy = () => db.prepare("SELECT MAX(transaction_id) FROM trades WHERE type = 'buy'").pluck().get() as number;
    const figures = (id: number) => db.prepare('SELECT security_id, quantity, price, commission FROM trades WHERE transaction_id = ?').get(id);

    // ---------------------------------------------------------------- 記一筆
    /** 100 units at 29.9, with the two the wrong way round. The total is the same. */
    const SWAPPED: Buy = { ...FUND, quantity: '29.9', price: '100', commission: '10', date: '2026-03-12', from: bank };
    await step('units and price the wrong way round: asked, kept as typed, written once when confirmed', async () => {
      const p = await typed(SWAPPED, { comment: 'monthly <b>&', payeeId: '' });
      const r = await only([], () => send('/new', p.submit()));
      asks(r, 'Example Fund', compared(SWAPPED, QUOTE));
      const back = entryForm(r.html);
      assert.deepEqual(
        ['accountId', 'securityId', 'tradeType', 'quantity', 'price', 'commission', 'date', 'fundingAccountId', 'comment', 'amount'].map((f) => back.value(f)),
        [String(FUND.account), String(FUND.security), 'buy', '29.9', '100', '10', '2026-03-12', String(bank), 'monthly <b>&', '3000'],
      );
      assert(!r.html.includes('monthly <b>'), 'what was typed is not escaped');
      // Enter presses the ordinary button, which asks again however often it is pressed.
      for (let i = 0; i < 2; i++) asks(await only([], () => send('/new', back.submit())), 'Example Fund', compared(SWAPPED, QUOTE));
      const confirm = back.submit('priceSeen');
      quietly(await only(one(), () => send('/new', confirm)));
      const id = lastBuy();
      assert.deepEqual(figures(id), { security_id: FUND.security, quantity: '29.9', price: '100', commission: '10' });
      // Sent again, it would be another purchase: that is said, and is a question of its own.
      const twice = await only([], () => send('/new', confirm));
      asks(twice, 'Example Fund', compared(SWAPPED, QUOTE));
      assert.match(twice.text, en ? new RegExp(`already on record|on record already.*#${id}`) : new RegExp(`已經有一樣的買進.*#${id}`));
      quietly(await only(one(), () => send('/new', entryForm(twice.html).submit('priceSeen'))));
    });
    await step('two of the same confirmation at once', async () => {
      const b = { ...SWAPPED, date: '2026-03-14' };
      const confirm = entryForm((await send('/new', (await typed(b)).submit())).html).submit('priceSeen');
      const r = await only(one(), () => Promise.all([send('/new', confirm), send('/new', confirm)]));
      assert.deepEqual(r.map((x) => x.status).sort(), [303, 422]);
    });
    await step('below half: units and price the other way round', async () => {
      const b = { ...FUND, quantity: '90', price: '2', date: '2026-03-15' };
      asks(await only([], async () => send('/new', (await typed(b)).submit())), 'Example Fund', compared(b, QUOTE));
    });
    await step('what a confirmation is for: any other figure, account, day or quote is another question', async () => {
      const b = { ...SWAPPED, date: '2026-03-16' };
      const other = newFund('Twin Fund', [['2026-03-01', '30']]);
      const again = account('Second fund account', 'TWD', 'fund');
      const asked = async () => entryForm((await send('/new', (await typed(b)).submit())).html);
      const seen = (await asked()).submit('priceSeen').get('priceSeen')!;
      const CHANGES: Record<string, Record<string, string>> = {
        units: { quantity: '29.8' }, price: { price: '100.1' }, fee: { commission: '11' }, day: { date: '2026-03-17' }, 'the bank that pays': { fundingAccountId: String(second) },
        'no bank': { fundingAccountId: '' }, account: { accountId: String(again), securityId: String(FUND.security), fundingAccountId: String(bank) }, fund: { securityId: String(other.security) },
      };
      for (const [what, set] of Object.entries(CHANGES)) {
        const p = await asked();
        for (const [k, v] of Object.entries(set)) p.set(k, v);
        const form = p.submit('priceSeen');
        assert.equal(form.get('priceSeen'), seen);
        const r = await only([], () => send('/new', form));
        assert.equal(r.status, 422, `another ${what} went in on the old confirmation`);
        const next = entryForm(r.html).submit('priceSeen').get('priceSeen');
        assert(next && next !== seen, `another ${what} has the same confirmation`);
      }
      const QUOTES: Record<string, () => unknown> = {
        'another price': () => quote(FUND.security, '2026-03-01', '30.5'),
        'a newer one': () => quote(FUND.security, '2026-03-10', '30'),
        'another source': () => quote(FUND.security, '2026-03-01', '30', 'statement', 'yahoo'),
        'another statement': () => quote(FUND.security, '2026-03-01', '30', 'another statement'),
      };
      for (const [what, change] of Object.entries(QUOTES)) {
        const confirm = (await asked()).submit('priceSeen');
        change();
        assert.equal((await only([], () => send('/new', confirm))).status, 422, `${what}: the old confirmation still counts`);
        sql('DELETE FROM security_prices WHERE security_id = ?', FUND.security);
        quote(FUND.security, '2026-03-01', '30');
      }
      // None of this has to do with the price: a later quote, the words, a figure written another way.
      quote(FUND.security, '2026-03-20', '99');
      const p = (await asked()).set('comment', 'as on the statement').set('categoryName', db.prepare('SELECT full_name FROM categories WHERE id = ?').pluck().get(food) as string).set('price', '100.00');
      quietly(await only(one({ category: true }), () => send('/new', p.submit('priceSeen'))));
      sql("DELETE FROM security_prices WHERE date = '2026-03-20'");
    });
    await step('corrected after the question, it is simply saved', async () => {
      const b = { ...SWAPPED, date: '2026-03-18' };
      const p = entryForm((await send('/new', (await typed(b)).submit())).html).set('quantity', '100').set('price', '29.9');
      quietly(await only(one(), () => send('/new', p.submit())));
      assert.deepEqual(figures(lastBuy()), { security_id: FUND.security, quantity: '100', price: '29.9', commission: '10' });
    });
    await step('half and twice the quote, and a hair beyond', async () => {
      for (const [price, far] of [['15', false], ['14.999999999', true], ['60', false], ['60.000000001', true], ['30', false], ['0.000000001', true]] as const) {
        const b = { ...FUND, quantity: '100000000', price, date: '2026-03-19' };
        const form = (await typed(b)).submit();
        if (far) asks(await only([], () => send('/new', form)), 'Example Fund', compared({ ...b, quantity: '100,000,000' }, QUOTE));
        else quietly(await only(one({ paid: false }), () => send('/new', form)));
      }
    });
    await step("two funds: each is compared with its own quotes, on the day of the purchase", async () => {
      const dear = newFund('Dear Fund', [['2026-01-01', '3'], ['2026-02-01', '300'], ['2026-04-01', '3']]);
      // The figures of the one entered for the other.
      const wrong = { ...FUND, quantity: '10', price: '300', date: '2026-03-20', from: bank };
      asks(await only([], async () => send('/new', (await typed(wrong)).submit())), 'Example Fund', compared(wrong, QUOTE));
      quietly(await only(one(), async () => send('/new', (await typed({ ...wrong, ...dear })).submit())));
      const cheap = { ...dear, quantity: '100', price: '30', date: '2026-03-20' };
      asks(await only([], async () => send('/new', (await typed(cheap)).submit())), 'Dear Fund', compared(cheap, { price: '300', date: '2026-02-01' }));
      // The quote of the day itself counts, the one of the day after does not.
      for (const [date, price] of [['2026-01-31', '3'], ['2026-02-01', '300'], ['2026-03-31', '300'], ['2026-04-01', '3']] as const)
        quietly(await only(one({ paid: false }), async () => send('/new', (await typed({ ...dear, quantity: '1', price, date })).submit())));
    });
    await step('nothing to compare with: saved, and the page says that and why', async () => {
      const none = en ? /The price was not checked : there is no quote of “Quiet Fund” on or before 2026-03-21/ : /單價沒有核對 ：「Quiet Fund」在 2026-03-21 以前（含當天）沒有報價可以比/;
      const quiet = newFund('Quiet Fund');
      const b = { ...quiet, quantity: '29.9', price: '100', date: '2026-03-21' };
      const says = async (why: RegExp) => {
        const r = await only(one({ paid: false }), async () => send('/new', (await typed(b)).submit()));
        saved(r);
        assert.match(plain(await get(r.to)), why);
        return r.to;
      };
      const to = await says(none);
      // The page to add one on.
      const link = /href="(\/prices\/edit\?security=\d+)"/.exec(await get(to))?.[1];
      assert(link && plain(await get(link)).includes('Quiet Fund'), `no page to add a quote on: ${link}`);
      quote(quiet.security, '2026-03-22', '30');
      await says(none);
      quote(quiet.security, '2026-03-02', '0');
      quote(quiet.security, '2026-03-03', '-1');
      await says(none);
      // Zero is no quote: the one before it is.
      quote(quiet.security, '2026-03-01', '30');
      asks(await only([], async () => send('/new', (await typed(b)).submit())), 'Quiet Fund', compared(b, QUOTE));
      // The note is about the ledger as it is: with a quote on record there is nothing to say.
      assert.doesNotMatch(plain(await get(to)), none);
      quietly(await only(one({ paid: false }), async () => send('/new', (await typed({ ...b, quantity: '100', price: '29.9' })).submit())));
      // Quoted in another currency: 30 dollars and 100 Taiwan dollars are no comparison.
      const abroad = must(saveSecurity(db, { name: 'Dollar Fund', assetClass: 'fund', currency: 'USD', quoteSource: 'manual' })).id!;
      quote(abroad, '2026-03-01', '30');
      const inTwd = account('Dollar fund in TWD', 'TWD', 'fund');
      const r = await only(one({ paid: false }), async () => send('/new', (await typed({ ...b, account: inTwd, security: abroad })).submit()));
      saved(r);
      assert.match(plain(await get(r.to)), en ? /The price was not checked : “Dollar Fund” is quoted in USD and this account is in TWD/ : /單價沒有核對 ：「Dollar Fund」的報價是 USD，這個帳戶記的是 TWD/);
    });
    await step('a new category and an unusual price: one question after the other', async () => {
      const b = { ...SWAPPED, date: '2026-03-23' };
      const name = 'Funds:first purchase';
      const first = await only([], async () => send('/new', (await typed(b, { categoryName: 'Funds : first purchase' })).submit()));
      assert.equal(first.status, 422);
      assert(!entryForm(first.html).submit('newCategory').has('priceSeen'));
      const second_ = await only([], () => send('/new', entryForm(first.html).submit('newCategory')));
      asks(second_, 'Example Fund', compared(b, QUOTE));
      assert.throws(() => entryForm(second_.html).submit('newCategory'), /no button newCategory/, 'the category is asked about again');
      // Another name was not agreed to.
      const renamed = await only([], () => send('/new', entryForm(second_.html).set('categoryName', 'Funds:other').submit('priceSeen')));
      assert.equal(renamed.status, 422);
      assert.match(renamed.text, /Funds:other/);
      const made: Line[] = [/^\+ categories \d+ .*"full_name":"Funds"/, new RegExp(`^\\+ categories \\d+ .*"full_name":"${name}"`)];
      quietly(await only([...one({ category: true }), ...made], () => send('/new', entryForm(second_.html).submit('priceSeen'))));
      const p = entryForm((await send('/new', entryForm((await send('/new', (await typed({ ...b, date: '2026-03-24' }, { categoryName: 'Funds:second purchase' })).submit())).html).submit('newCategory'))).html);
      quietly(await only([...one({ category: true }), /^\+ categories \d+ .*"full_name":"Funds:second purchase"/], () => send('/new', p.set('quantity', '100').set('price', '29.9').submit())));
    });

    // ---------------------------------------------------------------- a purchase corrected
    const odd = (o: Partial<Buy> = {}) => {
      const b = { ...SWAPPED, ...o };
      must(addEntry(db, { date: b.date, type: 'expense', accountId: b.account, amount: '', trade: { tradeType: 'buy', securityId: b.security, quantity: b.quantity, price: b.price, commission: b.commission, fundingAccountId: b.from ?? null } }));
      return lastBuy();
    };
    const edit = async (id: number, set: Record<string, string>) => {
      const p = entryForm(await get(`/new?edit=${id}`));
      for (const [k, v] of Object.entries(set)) p.set(k, v);
      return p;
    };
    await step('an oddly priced purchase on record: only what is corrected about the purchase is asked about', async () => {
      const id = odd({ date: '2026-04-01' }), cash = row(id)!, pays = db.prepare("SELECT id FROM transactions WHERE type = 'transfer' AND date = '2026-04-01'").pluck().get() as number;
      assert(cash && pays);
      quietly(await only([`transactions ${id} comment: null -> "checked"`], async () => send('/new', (await edit(id, { comment: 'checked' })).submit())));
      quietly(await only([], async () => send('/new', (await edit(id, {})).submit())));
      quietly(await only([`transactions ${pays} account_id: ${bank} -> ${second}`], async () => send('/new', (await edit(id, { fundingAccountId: String(second) })).submit())));
      quietly(await only([], async () => send('/new', (await edit(id, { price: '100.0', quantity: '29.90' })).submit())));
      for (const [set, want] of [
        [{ price: '101' }, { price: '101' }], [{ quantity: '29' }, { quantity: '29' }], [{ date: '2026-04-02' }, { date: '2026-04-02' }], [{ commission: '12' }, {}],
      ] as const) {
        const r = await only([], async () => send('/new', (await edit(id, set)).submit()));
        asks(r, 'Example Fund', compared({ ...SWAPPED, date: '2026-04-01', ...want }, QUOTE));
      }
      const r = await send('/new', (await edit(id, { date: '2026-04-02' })).submit());
      const confirm = entryForm(r.html).submit('priceSeen');
      quietly(await only([`transactions ${id} date: "2026-04-01" -> "2026-04-02"`, `transactions ${pays} date: "2026-04-01" -> "2026-04-02"`], () => send('/new', confirm)));
      // Twice is once: the entry has those values.
      quietly(await only([], () => send('/new', confirm)));
      // Without a quote it says so after a correction too, and nothing after another memo.
      const quiet = newFund('Unquoted Fund'), old = odd({ ...quiet, date: '2026-04-03', from: undefined });
      const corrected = await send('/new', (await edit(old, { price: '99' })).submit());
      saved(corrected);
      assert.match(plain(await get(corrected.to)), en ? /no quote of “Unquoted Fund” on or before 2026-04-03/ : /「Unquoted Fund」在 2026-04-03 以前（含當天）沒有報價/);
      quietly(await send('/new', (await edit(old, { comment: 'checked' })).submit()));
      // The figures put right, nobody asks.
      quietly(await only([`trades ${id} quantity: "29.9" -> "100"`, `trades ${id} price: "100" -> "29.9"`], async () => send('/new', (await edit(id, { quantity: '100', price: '29.9' })).submit())));
    });
    await step('a price confirmed on the entry form, with no fund purchase left in it', async () => {
      const stock = newFund('Another Stock', [], 'equity');
      const asked = entryForm((await send('/new', (await typed({ ...SWAPPED, date: '2026-04-08' })).submit())).html).submit('priceSeen');
      const LEFT: Record<string, [set: Record<string, string>, lines: Line[]]> = {
        'an expense': [{ tradeType: '', accountId: String(bank), amount: '100', fundingAccountId: '' }, [/^\+ transactions /]],
        'a sale': [{ tradeType: 'sell', type: 'income', quantity: '1', fundingAccountId: '' }, [/^\+ transactions /, /^\+ trades .*"type":"sell"/]],
        'a stock': [{ accountId: String(stock.account), securityId: String(stock.security), fundingAccountId: '' }, one({ paid: false })],
      };
      for (const [what, [set, lines]] of Object.entries(LEFT)) {
        const form = new URLSearchParams(asked);
        for (const [k, v] of Object.entries(set)) form.set(k, v);
        const r = await only([], () => send('/new', form));
        assert.equal(r.status, 422, `${what} was saved with the button that confirms a price`);
        assert.match(r.text, NONE_LEFT);
        assert(!/name="priceSeen"/.test(r.html), 'there is no price to confirm, and a button that does');
        // The ordinary button saves it.
        form.delete('priceSeen');
        quietly(await only(lines, () => send('/new', form)));
      }
      // Corrected back to what it was, a purchase on record is still one: only the memo is another.
      const id = odd({ date: '2026-04-09' });
      const back = entryForm((await send('/new', (await edit(id, { price: '101' })).submit())).html);
      quietly(await only([`transactions ${id} comment: null -> "checked"`], () => send('/new', back.set('price', '100').set('comment', 'checked').submit('priceSeen'))));
      const other = entryForm((await send('/new', (await edit(id, { price: '101' })).submit())).html).submit('priceSeen');
      for (const [k, v] of Object.entries({ securityId: String(stock.security), accountId: String(stock.account) })) other.set(k, v);
      assert.equal((await only([], () => send('/new', other))).status, 422);
    });
    await step('the purchase a recurring posting made, corrected on the same form', async () => {
      const b = saving('corrected later');
      const [, buy] = post(b, { quantity: '29.9', price: '100', commission: '10' });
      quietly(await only([/^transactions \d+ comment: /], async () => send('/new', (await edit(buy!, { comment: 'checked' })).submit())));
      asks(await only([], async () => send('/new', (await edit(buy!, { price: '99' })).submit())), 'Example Fund', compared({ quantity: '29.9', price: '99', date: '2026-03-25' }, QUOTE));
    });
    await step('stocks, sales and shares without a price are no fund buys; a fund is known by itself or by its account', async () => {
      const stock = newFund('Example Stock', [['2026-03-01', '30']], 'equity');
      const b = { quantity: '1', price: '100', date: '2026-04-05' };
      quietly(await only(one({ paid: false }), async () => send('/new', (await typed({ ...b, ...stock })).submit())));
      quietly(await only([/^\+ transactions /, /^\+ trades .*"type":"sell"/], async () => send('/new', (await typed({ ...b, ...FUND }, { tradeType: 'sell' })).submit())));
      quietly(await only([/^\+ transactions /, /^\+ trades .*"type":"add_shares"/], async () => send('/new', (await typed({ ...b, ...FUND, price: '' }, { tradeType: 'add_shares' })).submit())));
      asks(await only([], async () => send('/new', (await typed({ ...b, security: stock.security, account: FUND.account })).submit())), 'Example Stock', compared(b, QUOTE));
      asks(await only([], async () => send('/new', (await typed({ ...b, security: FUND.security, account: stock.account })).submit())), 'Example Fund', compared(b, QUOTE));
      // The engine takes what an import or the demo gives it.
      await only(one(), () => odd({ date: '2026-04-06' }));
    });

    // ---------------------------------------------------------------- 週期收支
    /** The posting form of a schedule: the one the page shows first, which after a question is the one that was sent back. */
    const postForm = (html: string, b: number, holds: Record<string, string> = {}) =>
      new FormPage(html, (f) => f.attrs.action === '/recurring/post' && Object.entries({ id: String(b), ...holds }).every(([k, v]) => f.elements.some((e) => e.attrs.name === k && e.value === v)));
    const filled = async (b: number, set: Record<string, string>, holds?: Record<string, string>) => {
      const p = postForm(await get('/recurring'), b, holds);
      for (const [k, v] of Object.entries(set)) p.set(k, v);
      return p;
    };
    const swapped = { quantity: '29.9', price: '100', commission: '10' };
    /** A posting with its purchase, and what it does to the schedule. */
    const posting = (b: number, from: string, to?: string): Line[] => [
      ...one(), /^\+ bill_postings /, /^\+ bill_posting_rows /, /^\+ bill_posting_rows /, ...(to ? [`bills ${b} next_date: "${from}" -> "${to}"`] : []),
    ];
    const posted = (r: Sent) => {
      assert.equal(r.status, 303, r.text.slice(0, 400));
      assert.match(r.to, /^\/recurring\?saved=1/, decodeURIComponent(r.to));
    };
    await step('a recurring purchase the wrong way round: the debit limit cannot see it, the quote does', async () => {
      const b = saving('monthly <b>&fund');
      const r = await only([], async () => send('/recurring/post', (await filled(b, { ...swapped, amount: '3001', date: '2026-03-26' })).submit()));
      asks(r, 'Example Fund', compared({ ...SWAPPED, date: '2026-03-26' }, QUOTE));
      assert(r.text.includes(en ? 'monthly <b>&fund, due 2026-03-25' : '2026-03-25 monthly <b>&fund'), 'the page does not say which payment it asks about');
      const back = postForm(r.html, b);
      // A filled field no longer shows its placeholder: which is the price has to stand beside it.
      for (const [name, label] of Object.entries({ quantity: ['股數', 'Quantity'], price: ['單價', 'Price'], commission: ['手續費', 'Commission'] }))
        assert.equal(back.form.elements.find((e) => e.attrs.name === name)?.closest('label')?.textContent.trim(), label[en ? 1 : 0]);
      assert.deepEqual(['period', 'date', 'amount', 'quantity', 'price', 'commission'].map((f) => back.value(f)), ['2026-03-25', '2026-03-26', '3001', '29.9', '100', '10']);
      asks(await only([], () => send('/recurring/post', back.submit())), 'Example Fund', compared({ ...SWAPPED, date: '2026-03-26' }, QUOTE));
      for (const [k, v] of [['quantity', '29.8'], ['price', '101'], ['commission', '9'], ['amount', '3000'], ['date', '2026-03-27']] as const) {
        const other = postForm(r.html, b).set(k, v).submit('priceSeen');
        assert.equal((await only([], () => send('/recurring/post', other))).status, 422, `another ${k} went in on the old confirmation`);
      }
      const confirm = back.submit('priceSeen');
      posted(await only(posting(b, '2026-03-25', '2026-04-25'), () => send('/recurring/post', confirm)));
      const twice = await only([], () => send('/recurring/post', confirm));
      assert.match(decodeURIComponent(twice.to), en ? /error=.*posted/ : /error=.*過帳/);
    });
    await step('a confirmation is for one payment', async () => {
      const b = saving('one payment');
      const seen = async (holds?: Record<string, string>) => {
        const r = await send('/recurring/post', (await filled(b, { ...swapped, date: '2026-04-20' }, holds)).submit());
        return { page: r, confirm: postForm(r.html, b).submit('priceSeen') };
      };
      const march = await seen();
      must(skipBill(db, b));
      const april = await seen();
      const form = april.confirm;
      assert.equal(form.get('period'), '2026-04-25');
      const wrong = new URLSearchParams(form);
      wrong.set('priceSeen', march.confirm.get('priceSeen')!);
      assert.equal((await only([], () => send('/recurring/post', wrong))).status, 422, "March's confirmation went in for April");
      posted(await only(posting(b, '2026-04-25', '2026-05-25'), () => send('/recurring/post', form)));
    });
    await step('a payment that was undone and is posted again', async () => {
      const b = saving('undone');
      const [march] = post(b, units);
      post(b, units);
      must(unpostBill(db, march!));
      const holds = { period: '2026-03-25' };
      const r = await only([], async () => send('/recurring/post', (await filled(b, swapped, holds)).submit()));
      asks(r, 'Example Fund', compared({ ...SWAPPED, date: '2026-03-25' }, QUOTE));
      posted(await only(posting(b, ''), () => send('/recurring/post', postForm(r.html, b, holds).submit('priceSeen'))));
      assert.equal(schedule(b).next, '2026-05-25');
    });
    const over = (received: string) => new RegExp(en ? `more than three times the ${received} that arrived` : `超過轉入金額 ${received} 的三倍`);
    /** Not posted, for the purchase in it: the page says why, and the form is there with everything as it was typed. */
    const notPosted = (r: Sent, why: RegExp, b: number, form: URLSearchParams): FormPage => {
      assert.equal(r.status, 422, `it was posted, or what was typed is gone: ${decodeURIComponent(r.to)}`);
      assert.match(r.text, en ? /Not posted yet/ : /還沒有過帳/);
      assert.match(r.text, why);
      const p = postForm(r.html, b);
      for (const [k, v] of form) if (k !== 'priceSeen') assert.equal(p.value(k), v, `${k} did not come back as it was typed`);
      assert(!p.form.elements.some((e) => e.attrs.name === 'priceSeen'), 'there is no price to confirm, and a button that does');
      return p;
    };
    const missing = (...f: Array<'quantity' | 'price'>) => {
      const names = f.map((x) => ({ quantity: ['股數', 'Quantity'], price: ['單價', 'Price'] })[x][en ? 1 : 0]);
      return new RegExp(en ? `Still missing: ${names.join(', ')}\\. .*leave all of the purchase's fields blank` : `還缺：${names.join('、')}。.*買進的欄位要全部留空`);
    };
    /** Only the debit. */
    const alone = (b: number, from: string, to: string): Line[] => [/^\+ transactions /, /^\+ bill_postings /, /^\+ bill_posting_rows /, `bills ${b} next_date: "${from}" -> "${to}"`];
    await step('a purchase with a part missing: not posted, kept as typed, and posted once it is filled in', async () => {
      const b = saving('a part missing');
      const PARTS: Array<[typed: Partial<Record<'quantity' | 'price' | 'commission', string>>, why: RegExp]> = [
        [{ quantity: '100' }, missing('price')], [{ quantity: '100', commission: '10' }, missing('price')],
        [{ price: '29.9' }, missing('quantity')], [{ price: '29.9', commission: '10' }, missing('quantity')],
        [{ commission: '10' }, missing('quantity', 'price')], [{ commission: '0' }, missing('quantity', 'price')],
      ];
      for (const [set, why] of PARTS) {
        const form = (await filled(b, { ...set, amount: '3001', date: '2026-03-26' })).submit();
        const back = notPosted(await only([], () => send('/recurring/post', form)), why, b, form);
        // What came back is sent again as it is, and is no more complete for it.
        notPosted(await only([], () => send('/recurring/post', back.submit())), why, b, form);
        refused(await only([], () => said(postBill(db, b, set))), why);
        refused(await only([], () => agent(() => proposeBillPost(db, AGENT, { bill_id: b, ...set }))), why);
      }
      const form = (await filled(b, { quantity: '100', amount: '3001', date: '2026-03-26' })).submit();
      const back = notPosted(await send('/recurring/post', form), missing('price'), b, form);
      posted(await only(posting(b, '2026-03-25', '2026-04-25'), () => send('/recurring/post', back.set('price', '29.9').submit())));
      assert.deepEqual(figures(lastBuy()), { security_id: FUND.security, quantity: '100', price: '29.9', commission: '0' });
    });
    await step('a part taken out after the question: neither button posts the rest', async () => {
      const b = saving('taken out');
      const asked = await send('/recurring/post', (await filled(b, swapped)).submit());
      asks(asked, 'Example Fund', compared({ ...SWAPPED, date: '2026-03-25' }, QUOTE));
      const without = (...f: string[]) => f.reduce((p, name) => p.set(name, ''), postForm(asked.html, b));
      for (const f of [['price'], ['quantity'], ['quantity', 'price']] as const)
        for (const button of [undefined, 'priceSeen']) {
          const form = without(...f).submit(button);
          const back = notPosted(await only([], () => send('/recurring/post', form)), missing(...f), b, form);
          // Put back, the old figures are asked about again: there was nothing left to confirm.
          for (const name of f) back.set(name, swapped[name]);
          asks(await only([], () => send('/recurring/post', back.submit())), 'Example Fund', compared({ ...SWAPPED, date: '2026-03-25' }, QUOTE));
        }
      // All of it taken out: a price confirmed is not a debit on its own, which the ordinary button posts.
      const form = without('quantity', 'price', 'commission').submit('priceSeen');
      const back = notPosted(await only([], () => send('/recurring/post', form)), NONE_LEFT, b, form);
      quietly(await only(alone(b, '2026-03-25', '2026-04-25'), () => send('/recurring/post', back.submit())));
    });
    await step('a part missing when an undone payment is posted again: it is still that payment', async () => {
      const b = saving('undone, a part missing');
      const [march] = post(b, units);
      post(b, units);
      must(unpostBill(db, march!));
      const holds = { period: '2026-03-25' };
      const form = (await filled(b, { quantity: '100' }, holds)).submit();
      assert(form.get('replaces'));
      const back = notPosted(await only([], () => send('/recurring/post', form)), missing('price'), b, form);
      posted(await only(posting(b, ''), () => send('/recurring/post', back.set('price', '29.9').submit())));
      assert.equal(schedule(b).next, '2026-05-25');
    });
    await step('a purchase where there is none to record: refused and not left out', async () => {
      const nowhere = en ? /does not pay into an investment account, so there is nowhere to record the purchase/ : /不是轉到投資帳戶，填的買進沒有地方記/;
      const f = newFund('Fund to reclassify'), untraded = newFund('Fund without a trade');
      odd({ ...f, date: '2026-01-05' });
      const b = saving('reclassified', { toAccountId: f.account });
      const page = await filled(b, units), form = page.submit();
      must(saveAccount(db, { id: f.account, name: 'No fund any more', currency: 'TWD', assetClass: 'cash', confirmOpeningChange: true } as never));
      for (const seen of ['', 'yes']) {
        form.set('priceSeen', seen);
        const r = await only([], () => send('/recurring/post', form));
        assert.equal(r.status, 422, decodeURIComponent(r.to));
        assert.match(r.text, nowhere);
        assert.equal(postForm(r.html, b).value('quantity'), undefined);
      }
      quietly(await only(alone(b, '2026-03-25', '2026-04-25'), async () => send('/recurring/post', postForm((await send('/recurring/post', form)).html, b).submit())));
      for (const [what, id] of Object.entries({ 'an expense': bill({ amount: '900', categoryId: food }), 'a mortgage payment': mortgage().id })) {
        for (const set of [units, { quantity: '100' }, { commission: '1' }])
          for (const r of [agent(() => proposeBillPost(db, AGENT, { bill_id: id, ...set })), said(postBill(db, id, set))]) refused(r, nowhere, what);
        works(agent(() => proposeBillPost(db, AGENT, { bill_id: id })));
      }
      const u = saving('no trade to go by', { toAccountId: untraded.account });
      const typed = (await filled(u, units)).submit();
      notPosted(await only([], () => send('/recurring/post', typed)), en ? /no earlier trades to take the security from/ : /抓不到標的/, u, typed);
    });
    await step('the limit of three times what arrived stands, and no confirmation lifts it', async () => {
      const b = saving('limit');
      for (const [set, more] of [[{ quantity: '1000', price: '29.9' }, ''], [{ quantity: '1000', price: '100' }, ''], [{ quantity: '1000', price: '100' }, 'yes']] as const) {
        const form = (await filled(b, set)).submit();
        if (more) form.set('priceSeen', more);
        notPosted(await only([], () => send('/recurring/post', form)), over('3,000.00'), b, form);
      }
    });
    const dollars = account('Dollar Bank', 'USD');
    /** Payments that arrive as another figure, and purchases of one: units, price, and whether that is within three times it. */
    const ARRIVES: Record<string, { from: number; currency: string; amount: string; transferAmount: string; says: string; buys: Array<[quantity: string, price: string, within: boolean]> }> = {
      'TWD that arrive as USD': { from: bank, currency: 'USD', amount: '3200', transferAmount: '100', says: '100.00', buys: [['10', '10', true], ['10.15', '10', true], ['50', '10', false], ['30', '10', true], ['30.001', '10', false]] },
      'USD that arrive as TWD': { from: dollars, currency: 'TWD', amount: '100', transferAmount: '3200', says: '3,200.00', buys: [['10', '320', true], ['10', '321', true], ['30', '320', true], ['30', '320.001', false]] },
      'a payment that arrives less a fee': { from: bank, currency: 'TWD', amount: '3000', transferAmount: '2985', says: '2,985.00', buys: [['100', '29.85', true], ['101', '29.85', true], ['300', '29.85', true], ['300.01', '29.85', false]] },
    };
    for (const [what, f] of Object.entries(ARRIVES)) {
      const s = must(saveSecurity(db, { name: `Fund of ${what}`, assetClass: 'fund', currency: f.currency, quoteSource: 'manual', createAccount: true, accountName: `Account of ${what}` }));
      odd({ account: s.accountId!, security: s.id!, date: '2026-01-05', from: undefined }); // the account has to have a fund in it
      const b = saving(what, { accountId: f.from, toAccountId: s.accountId!, amount: f.amount, transferAmount: f.transferAmount });
      await step(`${what}: a purchase is posted within three times what arrived`, async () => {
        for (const [quantity, price, within] of f.buys) {
          const form = (await filled(b, { quantity, price })).submit();
          const draft = agent(() => proposeBillPost(db, AGENT, { bill_id: b, quantity, price }));
          if (!within) {
            notPosted(await only([], () => send('/recurring/post', form)), over(f.says), b, form);
            refused(draft, over(f.says));
            continue;
          }
          works(draft);
          posted(await only(posting(b, '2026-03-25', '2026-04-25'), () => send('/recurring/post', form)));
          must(unpostBill(db, lastBuy()));
        }
      });
      await step(`${what}: a purchase is corrected within the same limit`, async () => {
        const [debit, buy] = post(b, { quantity: '1', price: f.buys[0]![1] }) as [number, number];
        const paid = row(debit);
        for (const [quantity, price, within] of f.buys) {
          const form = (await edit(buy, { quantity, price })).submit();
          if (!within) {
            const r = await only([], () => send('/new', form));
            assert.equal(r.status, 422, `${quantity} at ${price} was saved`);
            assert.match(r.text, over(f.says));
            refused(await only([], () => said(addEntry(db, { id: buy, trade: { quantity, price } } as never))), over(f.says));
            continue;
          }
          const was = figures(buy) as Record<string, string>;
          const now = Object.entries({ quantity, price }).filter(([k, v]) => was[k] !== v).map(([k, v]) => `trades ${buy} ${k}: "${was[k]}" -> "${v}"`);
          saved(await only([...now, new RegExp(`^transactions ${buy} amount: `), new RegExp(`^transactions ${buy} comment: `)], () => send('/new', form)));
        }
        assert.deepEqual(row(debit), paid);
      });
    }
    await step('a debit that does not say what arrived: the purchase keeps its figures, the memo can change, and the page says why', async () => {
      const b = saving('not on record');
      const [debit, buy] = post(b, units) as [number, number];
      sql('UPDATE transactions SET transfer_amount = NULL WHERE id = ?', debit);
      const why = en ? /no “Amount received” on record\..*undo the posting and post it again/ : /扣款沒有記下「轉入金額」.*請復原這次過帳，再重新過帳/;
      const changes = [{ quantity: '99' }, { price: '30' }, { commission: '11' }, { quantity: '1', price: '1', commission: '1' }];
      for (const id of [debit, buy]) {
        const p = await edit(id, {});
        assert.match(p.text, why);
        for (const f of ['amount', 'quantity', 'price', 'commission']) assert.notEqual(p.value(f) !== undefined && !p.locked(f), true, `${f} of #${id} can be changed`);
        for (const trade of changes) refused(await only([], () => said(addEntry(db, { id, trade } as never))), why);
        quietly(await only([new RegExp(`^transactions ${id} comment: .* -> "checked"$`)], async () => send('/new', (await edit(id, { comment: 'checked' })).submit())));
        refused(agent(() => proposeEdit(db, AGENT, { id, amount: '1' })), /no received amount on record/);
      }
      // Nothing was put in for it, and with one on record the figures can be corrected.
      assert.equal(row(debit)!.transfer_amount, null);
      sql('UPDATE transactions SET transfer_amount = amount WHERE id = ?', debit);
      saved(await send('/new', (await edit(buy, { quantity: '99' })).submit()));
    });
    await step('a cost a little above the debit, cash left over, and the debit alone', async () => {
      const b = saving('ordinary');
      posted(await only(posting(b, '2026-03-25', '2026-04-25'), async () => send('/recurring/post', (await filled(b, { ...units, quantity: '101' })).submit())));
      posted(await only(posting(b, '2026-04-25', '2026-05-25'), async () => send('/recurring/post', (await filled(b, { ...units, quantity: '50' })).submit())));
      const debit = await only(alone(b, '2026-05-25', '2026-06-25'), async () => send('/recurring/post', (await filled(b, {})).submit()));
      posted(debit);
      quietly(debit);
    });
    await step('a recurring purchase with nothing to compare with', async () => {
      const quiet = newFund('Silent Fund');
      const b = saving('silent', { toAccountId: quiet.account });
      odd({ ...quiet, date: '2026-01-05' }); // the account has to have a fund in it
      const r = await only(posting(b, '2026-03-25', '2026-04-25'), async () => send('/recurring/post', (await filled(b, swapped)).submit()));
      posted(r);
      assert.match(plain(await get(r.to)), en ? /there is no quote of “Silent Fund” on or before 2026-03-25/ : /「Silent Fund」在 2026-03-25 以前（含當天）沒有報價/);
    });

    // ---------------------------------------------------------------- the agent tools
    interface Check { result: string; price: string; units: string; currency: string; quote: { price: string; currency: string; date: string; source: string } | null; same_buys: number[]; fund: { name: string } }
    interface Draft { draft_id: string; warnings: string[]; price_check?: Check; written: boolean }
    const draft = (r: { data: unknown }) => r.data as Draft;
    const RECORDED: Line[] = [/^\+ import_batches /];
    const confirm = (id: string) => agent(() => confirmDraft(db, AGENT, id, { allow_history_change: true }));
    const ODD = /UNUSUAL PRICE: 29\.9 units of Example Fund at 100 TWD.*last quote is 30 TWD \(2026-03-01, user\)/;
    const again = /propose it again/;
    const trade = (o: Partial<TradeProposal> = {}): TradeProposal => ({ account: String(FUND.account), security: FUND.security, action: 'buy', quantity: '29.9', price: '100', fee: '10', date: '2026-05-05', funding_account: String(bank), force_funding: true, ...o });
    await step('an agent proposes a purchase the wrong way round', async () => {
      const d = draft(await only([], () => proposeTrade(db, AGENT, trade())));
      assert.match(d.warnings.join('\n'), ODD);
      assert.deepEqual(
        { ...d.price_check!, fund: d.price_check!.fund.name, quote: { ...d.price_check!.quote! } },
        { fund: 'Example Fund', date: '2026-05-05', units: '29.9', price: '100', currency: 'TWD', result: 'far_from_quote', quote: { price: '30', currency: 'TWD', date: '2026-03-01', source: 'user', note: 'statement' }, same_buys: [] },
      );
      works(await only([...one(), ...RECORDED], () => confirm(d.draft_id)));
      const id = lastBuy();
      refused(await only([], () => confirm(d.draft_id)));
      // The same units at another price, or on another day, are another purchase.
      odd({ date: '2026-05-05', price: '99' });
      odd({ date: '2026-05-04' });
      const next = draft(proposeTrade(db, AGENT, trade()));
      assert.deepEqual(next.price_check!.same_buys, [id]);
      assert.match(next.warnings.join('\n'), new RegExp(`on record already.*#${id}`));
    });
    await step('an agent\'s draft is for the comparison it showed', async () => {
      const PROPOSALS: Record<string, () => { data: unknown }> = {
        'a trade far off': () => proposeTrade(db, AGENT, trade({ date: '2026-05-06' })),
        'a trade near the quote': () => proposeTrade(db, AGENT, trade({ date: '2026-05-06', quantity: '100', price: '29.9' })),
        'a posting': () => proposeBillPost(db, AGENT, { bill_id: monthly, ...swapped }),
        'an edit': () => proposeEdit(db, AGENT, { id: recorded, date: '2026-05-08' }),
      };
      const monthly = saving('drafts'), recorded = odd({ date: '2026-05-07' });
      const CHANGES: Record<string, () => unknown> = {
        'another price': () => quote(FUND.security, '2026-03-01', '30.5'),
        'a newer quote': () => quote(FUND.security, '2026-03-02', '30'),
        'no quote any more': () => 0,
      };
      for (const [what, propose] of Object.entries(PROPOSALS))
        for (const [why, change] of Object.entries(CHANGES)) {
          const id = draftOf(propose());
          if (why === 'no quote any more') sql('DELETE FROM security_prices WHERE security_id = ?', FUND.security);
          change();
          const r = await only([], () => confirm(id));
          refused(r, again, `${what}, ${why}`);
          sql('DELETE FROM security_prices WHERE security_id = ?', FUND.security);
          quote(FUND.security, '2026-03-01', '30');
        }
      // The same purchase recorded in between: it would be there twice.
      const twins = [1, 2].map(() => draftOf(proposeTrade(db, AGENT, trade({ date: '2026-05-06' }))));
      works(confirm(twins[0]!));
      refused(await only([], () => confirm(twins[1]!)), again);
      // A draft from before the comparison was kept says nothing about it.
      const old = draftOf(proposeTrade(db, AGENT, trade({ date: '2026-05-09' })));
      sql("UPDATE agent_drafts SET payload = json_remove(payload, '$.change.price') WHERE id = ?", old);
      refused(await only([], () => confirm(old)), again);
      // Unchanged, each of them is written, and once.
      const b = draft(proposeBillPost(db, AGENT, { bill_id: monthly, ...swapped }));
      assert.match(b.warnings.join('\n'), ODD);
      works(await only([...posting(monthly, '2026-03-25', '2026-04-25'), ...RECORDED], () => confirm(b.draft_id)));
      const e = draft(proposeEdit(db, AGENT, { id: recorded, date: '2026-05-08' }));
      assert.match(e.warnings.join('\n'), ODD);
      const moved = db.prepare("SELECT id FROM transactions WHERE date = '2026-05-07'").pluck().all() as number[];
      works(await only([...moved.map((id) => `transactions ${id} date: "2026-05-07" -> "2026-05-08"`), ...RECORDED], () => confirm(e.draft_id)));
      const batch = db.prepare('SELECT MAX(id) FROM import_batches').pluck().get() as number;
      // Taken back, it is as odd as it was: that is not asked about.
      await only([...moved.map((id) => `transactions ${id} date: "2026-05-08" -> "2026-05-07"`), /^import_batches /], () => undoAgentBatch(db, AGENT, batch));
    });
    await step('what an agent is told when there is nothing to compare, and when there is nothing to ask', async () => {
      const mute = newFund('Mute Fund');
      const none = draft(proposeTrade(db, AGENT, trade({ account: String(mute.account), security: mute.security })));
      assert.equal(none.price_check!.result, 'no_quote');
      assert.equal(none.price_check!.quote, null);
      assert.match(none.warnings.join('\n'), /the price was not checked: there is no quote of Mute Fund on or before 2026-05-05/);
      quote(mute.security, '2026-05-01', '30');
      refused(await only([], () => confirm(none.draft_id)), again);
      const dollars = must(saveSecurity(db, { name: 'Agent Dollar Fund', assetClass: 'fund', currency: 'USD', quoteSource: 'manual' })).id!;
      quote(dollars, '2026-03-01', '30');
      const cross = draft(proposeTrade(db, AGENT, trade({ account: String(account('Agent dollar fund in TWD', 'TWD', 'fund')), security: dollars })));
      assert.equal(cross.price_check!.result, 'other_currency');
      assert.match(cross.warnings.join('\n'), /not checked: Agent Dollar Fund is quoted in USD, this account is in TWD/);
      works(await only([...one(), ...RECORDED], () => confirm(cross.draft_id)));
      const near = draft(proposeTrade(db, AGENT, trade({ quantity: '100', price: '29.9' })));
      assert.equal(near.price_check!.result, 'near_quote');
      assert.doesNotMatch(near.warnings.join('\n'), /price/i);
      const stock = newFund('Agent Stock', [['2026-03-01', '30']], 'equity');
      const silent = [
        proposeTrade(db, AGENT, trade({ account: String(stock.account), security: stock.security })),
        proposeTrade(db, AGENT, trade({ action: 'sell', quantity: '1' })),
        proposeEdit(db, AGENT, { id: odd({ date: '2026-05-11' }), memo: 'checked' }),
      ].map(draft);
      for (const d of silent) {
        assert.equal(d.price_check, undefined);
        assert.doesNotMatch(d.warnings.join('\n'), /price/i);
        works(confirm(d.draft_id));
      }
    });
  } finally {
    await h?.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const home = process.env.FENHAO_FUND_PRICE_HOME;
  if (home) {
    let problems = 0;
    await checkFundPrice(home, (what) => {
      problems++;
      console.error(`  ✗ ${what}`);
    });
    if (problems) console.log(`\n${problems} problem(s)`);
    process.exitCode = problems ? 1 : 0;
  } else {
    // The home has to be set before src/ is loaded, so the check runs in a child.
    const dir = mkdtempSync(join(tmpdir(), 'fenhao-fund-price-'));
    const env: NodeJS.ProcessEnv = { ...process.env, LEDGER_HOME: dir, FENHAO_FUND_PRICE_HOME: dir, FENHAO_OFFLINE: '1' };
    delete env.LEDGER_DB;
    process.exitCode = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url)], { cwd: APP, env, stdio: 'inherit' }).status ?? 1;
    rmSync(dir, { recursive: true, force: true });
  }
}
