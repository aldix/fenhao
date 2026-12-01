/** Create a disposable synthetic household and a three-line reconciliation story. */
import { mkdtempSync, writeFileSync, rmSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DB } from '../src/db.js';
import { saveAccount } from '../src/accounts.js';
import { addEntry } from '../src/entry.js';
import { STORY, storyFixture } from './statement-fixtures.js';

/**
 * The starter grocery category, in whichever language the ledger was started.
 * The two recorded purchases use it, and so does the added one in the story.
 */
export function storyCategory(db: DB): { id: number; fullName: string } {
  const category = db.prepare("SELECT id, full_name AS fullName FROM categories WHERE full_name IN ('飲食:食材', 'Food:Groceries') ORDER BY id LIMIT 1").get() as { id: number; fullName: string } | undefined;
  if (!category) throw new Error('Synthetic starter grocery category missing');
  return category;
}

/** Called only on synthetic ledgers; the CLI always creates a fresh temporary home. */
export function addStatementStory(db: DB): number {
  return db.transaction(() => {
    const category = storyCategory(db);
    const account = saveAccount(db, { name: STORY.account, currency: 'TWD', assetClass: 'credit' });
    if (!account.ok || !account.id) throw new Error(account.error);
    for (const [date, amount, comment] of [
      ['2026-09-22', '1250', 'Corner Market'],
      ['2026-10-03', '480', 'EXAMPLE BOOKS'],
    ] as const) {
      const entry = addEntry(db, { date, amount, comment, type: 'expense', accountId: account.id, categoryId: category.id });
      if (!entry.ok) throw new Error(entry.error);
    }
    return account.id;
  })();
}

export async function buildStatementStory(home: string): Promise<void> {
  if (dirname(realpathSync(home)) !== realpathSync(tmpdir()) || readdirSync(home).length)
    throw new Error('Story generation requires an empty system-temporary directory');
  process.env.LEDGER_HOME = home;
  process.env.FENHAO_OFFLINE = '1';
  delete process.env.LEDGER_DB;
  delete process.env.BACKUP_DIR;
  try {
    const { open } = await import('../src/db.js');
    const { initDatabase } = await import('../src/init.js');
    const { generateDemo } = await import('../src/demo.js');
    const db = open(join(home, 'ledger.sqlite'));
    try {
      initDatabase(db);
      generateDemo(db, { today: STORY.today });
      const accountId = addStatementStory(db);
      const { ledgerHealth } = await import('../src/health.js');
      const problems = ledgerHealth(db, { today: STORY.today }).items.filter(i => i.status !== 'ok' && i.status !== 'info');
      if (problems.length) throw new Error(`Synthetic story health: ${problems.map(i => i.key).join(', ')}`);
      writeFileSync(join(home, STORY.file), storyFixture());
      writeFileSync(join(home, 'story.json'), JSON.stringify({ synthetic: true, ...STORY, accountId, category: storyCategory(db).fullName }, null, 2) + '\n');
      console.log(`Synthetic story ready: ${home}`);
      console.log(`Upload: ${join(home, STORY.file)}`);
      console.log(`Account: ${STORY.account} (${accountId}); closing date: ${STORY.closing}`);
      console.log('See docs/statement-demo.md for rehearsal and cleanup. No server was started.');
    } finally { db.close(); }
  } catch (error) { throw error; }
}

async function main(): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'fenhao-story-'));
  try { await buildStatementStory(home); }
  catch (error) { rmSync(home, { recursive: true, force: true }); throw error; }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
