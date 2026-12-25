/** What the search box counts under 交易 is what its 看全部 lists: by amount, date, the other side of a transfer, a security or text. */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { open } from '../src/db.js';
import { initDatabase } from '../src/init.js';
import { saveAccount } from '../src/accounts.js';
import { saveSecurity } from '../src/securities.js';
import { addEntry, type EntryInput } from '../src/entry.js';
import { search } from '../src/search.js';
import { transactionsPage } from '../src/web/pages2.js';
import { searchPage } from '../src/web/pages4.js';

export function checkSearch(home: string): void {
  console.log('\n▸ search');
  const db = open(join(home, 'search-check.sqlite'));
  try {
    initDatabase(db, { base: 'TWD' });
    const made = <T extends { ok: boolean; id?: number; error?: string }>(r: T): number => {
      assert(r.ok && r.id, r.error);
      return r.id;
    };
    const account = (name: string, currency = 'TWD', assetClass = 'cash') => made(saveAccount(db, { name, currency, assetClass, initialBalance: '1000000' }));
    const [bank, savings, dollars, broker] = [account('Everyday bank'), account('Rainy day box'), account('Dollar box', 'USD'), account('Broker', 'TWD', 'equity')];
    const add = (e: Partial<EntryInput>) => made(addEntry(db, { type: 'expense', date: '2026-03-10', amount: '10', accountId: bank, ...e } as EntryInput));
    const phone = Array.from({ length: 60 }, (_, i) => add({ amount: '1399', date: `${2020 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}-05` }));
    const arrived = add({ type: 'transfer', accountId: dollars, toAccountId: bank, amount: '45', transferAmount: '1399', date: '2026-02-01' });
    const texted = add({ comment: 'order 1399' });
    const moved = add({ type: 'transfer', toAccountId: savings, amount: '500', date: '2026-02-02' });
    const stock = made(saveSecurity(db, { name: 'Example Lighthouse Co.', currency: 'TWD', assetClass: 'equity', quoteSource: 'manual' }));
    const bought = add({ accountId: broker, date: '2026-02-03', trade: { tradeType: 'buy', securityId: stock, quantity: '10', price: '20' } });

    const pages = (href: string): number[] => {
      const ids = new Set<number>();
      for (let offset = 0; ; offset += 50) {
        const q = new URL(href, 'http://localhost').searchParams;
        q.set('offset', String(offset));
        const found = [...transactionsPage(db, q).matchAll(/href="\/new\?edit=(\d+)/g)].map((m) => Number(m[1]));
        if (!found.length) return [...ids].sort((a, b) => a - b);
        found.forEach((id) => ids.add(id));
      }
    };
    const finds = (q: string, want: number[]) => {
      const g = search(db, q).find((x) => x.key === 'tx');
      assert.equal(g?.total, want.length, `「${q}」 in the search box`);
      assert.deepEqual(pages(g!.moreHref ?? `/transactions?q=${encodeURIComponent(q)}`), [...want].sort((a, b) => a - b), `「${q}」 in the list`);
      return g!;
    };
    const { moreHref } = finds('1399', [...phone, arrived, texted]);
    assert(moreHref, 'more than one page of results has a link to all of them');
    const page = searchPage(db, new URLSearchParams({ q: '1399' }));
    assert(page.includes(`<a href="${moreHref}">看全部 62 筆</a>`), 'and the page has it as a link');
    assert(!page.includes('&lt;'), 'not as its markup');
    finds('1,399', [...phone, arrived]);
    finds('2026-02', [arrived, moved, bought]);
    finds('2026-02-02', [moved]);
    finds('Rainy', [moved]);
    finds('Lighthouse', [bought]);
    assert.deepEqual(pages('/transactions?q=no+such+thing'), []);
    // Together with the other filters of the list.
    assert.deepEqual(pages('/transactions?q=1399&from=2024-06-01&type=transfer'), [arrived]);
    console.log('  ✓ the list behind 看全部 has what the search box counted: by amount, date, other account, security and text');
  } finally {
    db.close();
  }
}
