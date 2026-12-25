/**
 * "Today" is the date where the server runs (src/today.ts), not the UTC date,
 * which in Taipei is still yesterday's until eight in the morning.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.js';
import * as D from '../src/decimal.js';
import { initDatabase } from '../src/init.js';
import { saveAccount } from '../src/accounts.js';
import { addEntry } from '../src/entry.js';
import { netWorthFrom } from '../src/networth.js';
import { ledgerHealth } from '../src/mcp/read.js';
import { ledgerToday } from '../src/today.js';
import { newEntryPage } from '../src/web/pages3.js';

function inZone(tz: string, fn: () => void): void {
  const own = process.env.TZ;
  process.env.TZ = tz;
  try {
    fn();
  } finally {
    if (own === undefined) delete process.env.TZ;
    else process.env.TZ = own;
  }
}

export function checkToday(home: string): void {
  inZone('Asia/Taipei', () => assert.equal(ledgerToday(new Date('2026-12-31T16:30:00Z')), '2027-01-01'));
  inZone('America/Los_Angeles', () => assert.equal(ledgerToday(new Date('2027-01-01T02:00:00Z')), '2026-12-31'));

  // At any hour it is another day than the UTC one in one of these two, and not close to midnight there.
  inZone(new Date().getUTCHours() < 11 ? 'Etc/GMT+12' : 'Etc/GMT-14', () => {
    const today = ledgerToday();
    assert.notEqual(today, new Date().toISOString().slice(0, 10));
    const tomorrow = new Date(Date.parse(today) + 86400_000).toISOString().slice(0, 10);
    const db = open(join(home, 'today-check.sqlite'));
    try {
      initDatabase(db, { base: 'TWD' });
      const bank = saveAccount(db, { name: 'Example bank', currency: 'TWD', assetClass: 'cash', initialBalance: '10000' });
      assert(bank.ok && bank.id);
      const spend = (date: string, amount: string) => assert(addEntry(db, { type: 'expense', date, amount, accountId: bank.id! }).ok);
      const total = () => D.toString(netWorthFrom(db).total, 0);
      assert(newEntryPage(db, new URLSearchParams()).includes(`name="date" value="${today}"`), 'the form proposes today');
      spend(today, '5000');
      assert.equal(total(), '5000', 'what was spent today counts today');
      spend(tomorrow, '1000');
      assert.equal(total(), '5000', 'and tomorrow only tomorrow');
      assert.equal((ledgerHealth(db).data as { last_entry?: string }).last_entry, today, 'also in a query');
    } finally {
      db.close();
    }
  });

  // No other file works the day out for itself.
  const src = fileURLToPath(new URL('../src', import.meta.url));
  const own = /new Date\(\)\.toISOString\(\)\.slice\(0, ?(?:4|7|10)\)|(?<!\w)date\('now'/;
  for (const f of readdirSync(src, { recursive: true, encoding: 'utf8' }))
    if (f.endsWith('.ts')) assert(!own.test(readFileSync(join(src, f), 'utf8')), `src/${f}: today is ledgerToday(), also in SQL`);
  console.log('  ✓ today is the date where the server runs: forms, net worth and queries');
}
