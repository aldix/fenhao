/**
 * Filing errors in the imported ledger, corrected in place.
 *
 * The ask: distributions filed without a category should be fixed once, in the
 * ledger, rather than relabelled every time something is displayed.
 *
 * ## What is corrected
 *
 * Imported ledgers commonly hold distributions with no category at all -- for
 * example every monthly payout from funds held inside an investment-linked
 * policy. They are not unidentified: AceMoney wrote a `dividend` trade on each
 * one naming the security. The category field was simply never filled in.
 *
 * Until now the app worked around that at display time, relabelling them as
 * 「投資收入:配息（某某收益基金）」 on the way to the screen. That is a plaster:
 * the ledger still says nothing, AceMoney still shows a blank, and every new
 * report has to remember to apply the same trick. Writing the category down
 * fixes it once.
 *
 * ## Why this is safe to run against imported rows
 *
 * Editing an imported row adopts it -- `origin` becomes `app`, `adopted` is set,
 * and the `uid` is kept so a re-import skips it. `verify` still counts adopted
 * rows on the AceMoney side, which is exactly right here: a category is not a
 * number, so reconciliation must stay green. If it goes red after this, the
 * correction changed something it had no business changing.
 *
 * Idempotent by construction -- it asks `attributedRows` who owns each payment
 * and writes the same answer every time, so `npm run setup` always lands here.
 */
import { attributedRows } from './attribution.js';
import type { DB } from './db.js';
import { ownUid } from './recurring.js';
import { postingCategory, unmappedMessage } from './roles.js';

/**
 * The category every identified distribution should carry: the posting
 * category of the `dividend` role (roles.ts).
 *
 * The existing tree, not a new one. Stock dividends are already filed there,
 * and it carries a distribution role, so a corrected row is picked up by the
 * ordinary rule and needs no attribution at all afterwards.
 */
/**
 * ## Blanks only
 *
 * The first version of this overwrote whatever category it found, and destroyed
 * dozens of policy payouts filed under 投資收入:保險 -- a distinction the user drew
 * on purpose when switching categories partway through, and which
 * `attribution.ts` documents. "Fix the ones I filed wrong" is not a licence to
 * overwrite the ones filed deliberately, and this code cannot tell the two apart.
 *
 * So it only fills in a category where there is none. One row is left wrong on
 * purpose: a few-cent stock dividend paid into a bank account and filed under
 * 投資收入:利息. It is a dividend, not interest, but changing it means writing a
 * rule that reads intent out of comment text -- which is how a government
 * subsidy once came to be counted as investment income for years.
 */

export interface CorrectionResult {
  /** Rows that had no category and now carry one. */
  categorised: number;
  /** Always 0 -- kept so the seed line reads the same. Nothing is overwritten. */
  recategorised: number;
  /** Already correct, left alone. */
  unchanged: number;
  /** Set when no category has the dividend role: nothing was filled in. */
  unmapped?: string;
}

export function applyCorrections(db: DB): CorrectionResult {
  const cat = postingCategory(db, 'dividend');
  if (!cat) return { categorised: 0, recategorised: 0, unchanged: 0, unmapped: unmappedMessage('dividend') };

  const existing = db.prepare(
    'SELECT s.id, s.category_id AS cid FROM transaction_splits s WHERE s.transaction_id = ?',
  );
  const insert = db.prepare(
    'INSERT INTO transaction_splits (transaction_id, category_id, amount, comment) VALUES (?, ?, ?, NULL)',
  );
  // Adopted, so the next import leaves it alone -- same mechanism as any other
  // edit made in the app. One that was recorded here is not the import's to begin with.
  // One without a uid of its own stays the file's: an import would not know it again,
  // and take no file. It is written anew each time, and comes here again right after.
  const adopt = db.prepare("UPDATE transactions SET origin = 'app', adopted = 1 WHERE id = ? AND origin <> 'app'");
  const rowOf = db.prepare('SELECT amount, uid FROM transactions WHERE id = ?');

  const targets = new Map<number, number>();
  for (const r of attributedRows(db)) targets.set(r.transactionId, cat.id);

  let categorised = 0;
  const alreadyFiled = 0;
  let unchanged = 0;
  db.transaction(() => {
    for (const [txId, categoryId] of targets) {
      const rows = existing.all(txId) as Array<{ id: number; cid: number | null }>;
      // Anything already filed stays as filed -- see the note above.
      if (rows.length > 0) {
        unchanged++;
        continue;
      }
      const row = rowOf.get(txId) as { amount: number; uid: string | null };
      insert.run(txId, categoryId, row.amount);
      if (ownUid(row.uid)) adopt.run(txId);
      categorised++;
    }
  })();
  return { categorised, recategorised: alreadyFiled, unchanged };
}
