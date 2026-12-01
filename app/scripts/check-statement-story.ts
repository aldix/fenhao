/** Rehearse the documented story through the actual local web endpoints. */
import assert from 'node:assert/strict';
import { open, type DB } from '../src/db.js';
import { deleteAccount } from '../src/accounts.js';
import { deleteEntry } from '../src/entry.js';
import { balanceOn, checkAssertions } from '../src/assertions.js';
import { planStatement, commitStatement, statementStatus } from '../src/statement-import.js';
import { parseStatementText } from '../src/statements/index.js';
import * as D from '../src/decimal.js';
import { addStatementStory, storyCategory } from './demo-statement.js';
import { withLocale } from '../src/i18n/index.js';
import { ledgerHealth } from '../src/health.js';
import { STORY, storyFixture } from './statement-fixtures.js';

function dump(db: DB): string {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'import_batches' ORDER BY name").all() as { name: string }[])
    .map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM "${name}" ORDER BY 1, 2`).all())).join('\n');
}

function finishCleanup(failed: boolean, cleanup: () => void): void {
  try { cleanup(); } catch (error) {
    if (!failed) throw error;
    console.warn('Additional story cleanup failure:', error);
  }
}

export async function checkStatementStory(base: string): Promise<void> {
  console.log('\n▸ repeatable statement demo story');
  const db = open();
  const batchCount = () => (db.prepare('SELECT COUNT(*) AS n FROM import_batches').get() as { n: number }).n;
  const batchesBefore = batchCount();
  const accountId = addStatementStory(db);
  const grocery = storyCategory(db).fullName;
  assert.equal(ledgerHealth(db).uncategorised.count, 0);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM transactions t WHERE account_id = ? AND NOT EXISTS (SELECT 1 FROM transaction_splits s WHERE s.transaction_id = t.id AND s.category_id IS NOT NULL)').get(accountId) as { n: number }).n, 0);
  // A secondary cleanup failure must not replace the original test failure.
  const primary = new Error('primary story failure');
  const originalWarn = console.warn;
  let warned = false;
  try {
    console.warn = () => { warned = true; };
    assert.throws(() => { try { throw primary; } finally { finishCleanup(true, () => { throw new Error('cleanup'); }); } }, e => e === primary);
    assert(warned);
    assert.throws(() => finishCleanup(false, () => { throw new Error('cleanup'); }), /cleanup/);
  } finally { console.warn = originalWarn; }
  let failed = false;
  const initial = dump(db);
  const statement = parseStatementText(storyFixture());
  const plan = () => planStatement(db, statement, { prefer: accountId });
  const post = (path: string, values: Record<string, string>) => fetch(base + path,
    { method: 'POST', redirect: 'manual', body: new URLSearchParams(values) });
  try {
    assert.equal(plan().totalsOk, true);
    for (const locale of ['zh-TW', 'en'] as const) withLocale(locale, () => {
      const current = plan(); current.lines[0]!.note = null;
      const refused = commitStatement(db, current, { take: [0] });
      assert(!refused.ok && refused.error?.includes(statementStatus('matched')));
      assert(!refused.error?.includes('(matched)') && !refused.error?.includes('（matched）'));
    });
    assert.deepEqual(plan().lines.map(l => l.status), ['matched', 'matched', 'missing']);
    assert.equal(D.toString(plan().balance!.actual, 2), '-1730.00');
    assert.equal(D.toString(plan().balance!.expected, 2), '-1829.00');
    assert.equal(D.toString(plan().balance!.difference, 2), '99.00');
    assert.equal(D.toString(plan().balance!.afterTicked, 2), '-1829.00');
    const form = new FormData();
    form.append('file', new Blob([storyFixture()]), STORY.file);
    form.append('account', String(accountId));
    const upload = await fetch(base + '/import/statement/upload', { method: 'POST', redirect: 'manual', body: form });
    assert.equal(upload.status, 303);
    const sid = /s=([0-9a-f]{16})/.exec(upload.headers.get('location') ?? '')?.[1];
    assert(sid);
    const preview = await (await fetch(base + upload.headers.get('location'))).text();
    assert(preview.includes('帳單有、帳本沒有：1 筆'));
    assert(preview.includes('新增勾選的之後'));
    assert.equal(dump(db), initial, 'upload and preview must not change accounting tables');
    const commit = await post('/import/statement/commit', { s: sid, [`acct_${STORY.last4}`]: String(accountId), take: '2', cat_2: grocery });
    assert.equal(commit.status, 303);
    const batch = /done=(\d+)/.exec(commit.headers.get('location') ?? '')?.[1];
    assert(batch);
    const doneUrl = commit.headers.get('location')!;
    const after = await (await fetch(base + doneUrl)).text();
    assert(after.includes('帳單有、帳本沒有：0 筆'));
    assert(after.includes('<th class="">時間（UTC）</th>'), 'the import history says its times are UTC');
    // The success banner carries its own undo for exactly this batch, with the
    // count and confirmation from the database and a clean return address.
    const bannerUndos = (html: string) =>
      [...html.matchAll(/<form method="post" action="\/import\/statement\/undo"([^>]*)>([\s\S]*?)<\/form>/g)]
        .filter((m) => m[2]!.includes('撤銷這一批'))
        .map((m) => ({
          confirm: /data-confirm="([^"]*)"/.exec(m[1]!)?.[1],
          batch: /name="batch" value="([^"]*)"/.exec(m[2]!)?.[1],
          back: /name="back" value="([^"]*)"/.exec(m[2]!)?.[1]?.replace(/&amp;/g, '&'),
        }));
    const banner = bannerUndos(after);
    assert.equal(banner.length, 1, 'exactly one undo in the success banner');
    assert.equal(banner[0]!.batch, batch);
    assert.equal(banner[0]!.confirm, `撤銷第 ${batch} 批，刪除它新增的 1 筆？`);
    assert(after.includes(`已新增 <b>1</b> 筆（第 ${batch} 批），卡片與帳戶的對應也記住了。`));
    // A stale or edited count in the URL changes neither the sentence nor the confirmation.
    const stale = await (await fetch(base + doneUrl.replace(/([?&])n=\d+/, '$1n=999'))).text();
    assert(stale.includes(`已新增 <b>1</b> 筆`) && !stale.includes('<b>999</b>'), 'the banner must not repeat a count from the query');
    assert.equal(bannerUndos(stale)[0]?.confirm, `撤銷第 ${batch} 批，刪除它新增的 1 筆？`);
    // A missing, malformed or non-statement batch gets no undo form.
    const csvBatch = Number(db.prepare(
      "INSERT INTO import_batches (created_at, kind, account_id, file_name, profile, rows) VALUES ('2026-10-12T00:00:00Z', 'csv', ?, 'other.csv', 'test', 0)",
    ).run(accountId).lastInsertRowid);
    try {
      for (const bad of ['999999', 'x', String(csvBatch)]) {
        const page = await (await fetch(base + doneUrl.replace(/done=\d+/, `done=${bad}`))).text();
        assert.equal(bannerUndos(page).length, 0, `no banner undo for done=${bad}`);
      }
    } finally { db.prepare('DELETE FROM import_batches WHERE id = ?').run(csvBatch); }
    assert.deepEqual(plan().lines.map(l => l.status), ['matched', 'matched', 'matched']);
    assert.equal(plan().balance!.difference, 0n);
    // The added purchase is filed like the two already recorded, so health stays green.
    const added = db.prepare(`SELECT c.full_name AS category FROM transactions t JOIN transaction_splits s ON s.transaction_id = t.id
      JOIN categories c ON c.id = s.category_id WHERE t.import_batch = ?`).all(Number(batch)) as { category: string }[];
    assert.deepEqual(added.map((r) => r.category), [grocery]);
    assert.equal(ledgerHealth(db).uncategorised.count, 0);
    const repeated = await post('/import/statement/commit', { s: sid, [`acct_${STORY.last4}`]: String(accountId), take: '2', cat_2: grocery });
    assert.equal(repeated.status, 303);
    // The refusal reads as "already there", not as a failure to add.
    const repeatedPage = await (await fetch(base + repeated.headers.get('location'))).text();
    assert(repeatedPage.includes('「EXAMPLE VENDING」已經在帳上（對上），這次沒有再新增'), 'a re-submit says the line is already in the ledger');
    assert.equal(D.toString(balanceOn(db, accountId, STORY.closing), 2), '-1829.00');
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE account_id = ?').get(accountId) as { n: number }).n, 3);
    const saved = await post('/assertion/save', { accountId: String(accountId), date: STORY.closing,
      balance: '-1829.00', source: 'Synthetic story statement', back: `/import/statement?s=${sid}` });
    assert.equal(saved.status, 303);
    assert.equal(checkAssertions(db, { accountId }).all.length, 1);
    assert.equal(checkAssertions(db, { accountId }).failing.length, 0);
    // Undo as the browser does: the banner's button, with that form's own batch and `back`.
    const back = banner[0]!.back;
    assert(back && !/[?&](done|n)=/.test(back), `the undo button must not carry the commit status back: ${back}`);
    const undo = await post('/import/statement/undo', { batch: banner[0]!.batch!, back });
    assert.equal(undo.status, 303);
    assert.match(undo.headers.get('location') ?? '', /undone=/);
    const undonePage = await (await fetch(base + undo.headers.get('location'))).text();
    assert(undonePage.includes(`已撤銷第 ${batch} 批`));
    assert(!undonePage.includes('已新增'), 'the undone page must not still announce the commit it reversed');
    assert.equal(bannerUndos(undonePage).length, 0);
    // Reopening the old success address still tells what happened, but offers no undo.
    const reopened = await (await fetch(base + doneUrl)).text();
    assert(reopened.includes(`（第 ${batch} 批）`));
    assert.equal(bannerUndos(reopened).length, 0, 'an undone batch has no banner undo');
    assert.equal(D.toString(balanceOn(db, accountId, STORY.closing), 2), '-1730.00');
    assert.equal(checkAssertions(db, { accountId }).failing.length, 1, 'undo must not erase an independently recorded statement assertion');
    const assertion = db.prepare('SELECT id FROM balance_assertions WHERE account_id = ?').get(accountId) as { id: number };
    const deleted = await post('/assertion/delete', { id: String(assertion.id), back: `/import/statement?s=${sid}` });
    assert.equal(deleted.status, 303);
    assert.equal(dump(db), initial, 'undo restores data except batch audit; separately saved assertion is removed explicitly');
    assert.deepEqual(plan().lines.map(l => l.status), ['matched', 'matched', 'missing']);
    console.log('  ✓ two matches, 99 missing, preview without writes, confirm, replay without duplicates, passing assertion, banner undo (database count, no form for stale/invalid/undone batches), undo and explicit assertion cleanup');
  } catch (error) { failed = true; throw error; } finally {
    try { finishCleanup(failed, () => {
    for (const row of db.prepare('SELECT id FROM balance_assertions WHERE account_id = ?').all(accountId) as { id: number }[])
      db.prepare('DELETE FROM balance_assertions WHERE id = ?').run(row.id);
    for (const row of db.prepare('SELECT id FROM transactions WHERE account_id = ?').all(accountId) as { id: number }[])
      deleteEntry(db, row.id);
    db.prepare("DELETE FROM import_batches WHERE kind = 'statement' AND account_id = ?").run(accountId);
    assert(deleteAccount(db, accountId).ok);
    assert.equal(batchCount(), batchesBefore, 'test-only import audit rows must also be cleaned');
    }); } finally { db.close(); }
  }
}
