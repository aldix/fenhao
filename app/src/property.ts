/**
 * Real estate on the balance sheet.
 *
 * A house has no ticker and no daily close. What exists is a handful of dated
 * points -- what it cost, what it is thought to be worth now -- and everything
 * between them is interpolation. That is not a defect to hide: it is how
 * property is valued, and the alternative (holding it at cost for ten years,
 * then jumping 8M in one month) would put a cliff in the net-worth curve that
 * never happened.
 *
 * Capital improvements are recorded as valuation context rather than added to
 * value, because a 1.5M renovation rarely adds 1.5M to what a buyer will pay.
 */
import type { DB } from './db.js';
import * as D from './decimal.js';
import { array, date, int, loadSeed, nullable, object, str, type Spec } from './seedfile.js';
import { adopt, adoptedIds, APP_ID_FLOOR, attempt, FormError, nextAppId, parseDate, parseMinor, sourceOrDefault } from './edits.js';
import { t } from './i18n/index.js';
import { ledgerToday } from './today.js';

export interface Property {
  id: number;
  name: string;
  currency: string;
  acquired_date: string;
  purchase_price: number;
  note: string | null;
}

export interface Valuation {
  date: string;
  value: D.Dec;
  source: string;
}

export type PropertySeed = Omit<Property, 'id'> & { valuations: Array<{ date: string; value: number; source: string }> };

const PROPERTY_SEED: Spec<PropertySeed[]> = array(
  object({
    name: str,
    currency: str,
    acquired_date: date,
    /** Integer minor units. */
    purchase_price: int,
    note: nullable(str),
    valuations: array(object({ date: date, value: int, source: str })),
  }),
);

/** Properties and their dated valuations, from `$LEDGER_HOME/seed/property.json`. */
export function loadPropertySeed(): PropertySeed[] {
  return loadSeed('property', PROPERTY_SEED, []);
}

/**
 * Seed properties from the file: the property at position i is id i + 1,
 * upserted with its valuations. A property adopted in the app (edited, revalued,
 * linked or deleted there) is skipped, valuations included; properties created
 * in the app (ids from APP_ID_FLOOR) are never touched.
 */
export function seedProperties(db: DB): number {
  const ins = db.prepare(
    `INSERT INTO properties (id, name, currency, acquired_date, purchase_price, note)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, currency = excluded.currency,
       acquired_date = excluded.acquired_date, purchase_price = excluded.purchase_price, note = excluded.note`,
  );
  const insV = db.prepare(
    `INSERT INTO property_valuations (property_id, date, value, source) VALUES (?, ?, ?, ?)
     ON CONFLICT(property_id, date) DO UPDATE SET value = excluded.value, source = excluded.source`,
  );
  const seed = loadPropertySeed();
  const adopted = adoptedIds(db, 'property');
  let n = 0;
  db.transaction(() => {
    seed.forEach((p, i) => {
      const id = i + 1;
      if (adopted.has(id)) return;
      ins.run(id, p.name, p.currency, p.acquired_date, p.purchase_price, p.note);
      for (const v of p.valuations) insV.run(id, v.date, v.value, v.source);
      n++;
    });
  })();
  return n;
}

// ------------------------------------------------------------------ editing in the app

export interface PropertyInput {
  id?: number | null;
  name?: string | null;
  currency?: string | null;
  acquiredDate?: string | null;
  purchasePrice?: string | null;
  note?: string | null;
  /** Loan ids secured on this property. */
  loanIds?: number[];
}

/** Create or update a property. Editing a seeded one adopts it. */
export function saveProperty(db: DB, input: PropertyInput): { ok: true; id: number } | { ok: false; error: string } {
  if (input.id && !db.prepare('SELECT 1 FROM properties WHERE id = ?').get(input.id))
    return { ok: false, error: t('找不到這筆不動產') };
  return attempt(() => {
    const name = (input.name ?? '').trim();
    if (!name) throw new FormError(t('請填名稱'));
    if (db.prepare('SELECT 1 FROM properties WHERE name = ? AND id != ?').get(name, input.id ?? 0))
      throw new FormError(t('已經有一筆叫「{name}」的不動產', { name }));
    const currency = (input.currency ?? '').trim().toUpperCase();
    if (!db.prepare('SELECT 1 FROM currencies WHERE code = ?').get(currency)) throw new FormError(t('不認得幣別「{currency}」', { currency }));
    const acquired = parseDate(input.acquiredDate, t('取得日'));
    const price = parseMinor(input.purchasePrice, t('購入價'), { positive: true });
    const loanIds = [...new Set(input.loanIds ?? [])];
    for (const l of loanIds) {
      const loan = db.prepare('SELECT currency FROM loans WHERE id = ?').get(l) as { currency: string } | undefined;
      if (!loan) throw new FormError(t('選了一筆不存在的貸款'));
    }
    const id = input.id || nextAppId(db, 'properties');
    db.transaction(() => {
      db.prepare(
        `INSERT INTO properties (id, name, currency, acquired_date, purchase_price, note) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, currency = excluded.currency,
           acquired_date = excluded.acquired_date, purchase_price = excluded.purchase_price, note = excluded.note`,
      ).run(id, name, currency, acquired, price, (input.note ?? '').trim() || null);
      db.prepare('DELETE FROM property_loans WHERE property_id = ?').run(id);
      const link = db.prepare('INSERT INTO property_loans (property_id, loan_id) VALUES (?, ?)');
      for (const l of loanIds) link.run(id, l);
      // A new property with no mark at all would be valued at nothing (and
      // left off the balance sheet); its purchase is the first mark.
      if (!input.id)
        db.prepare('INSERT OR IGNORE INTO property_valuations (property_id, date, value, source) VALUES (?, ?, ?, ?)').run(
          id,
          acquired,
          price,
          t('購入價'),
        );
      if (id < APP_ID_FLOOR) adopt(db, 'property', id);
    })();
    return { id };
  });
}

/** Delete a property with its valuations and loan links (dependent rows first). */
export function deleteProperty(db: DB, id: number): { ok: boolean; error?: string } {
  if (!db.prepare('SELECT 1 FROM properties WHERE id = ?').get(id)) return { ok: false, error: t('找不到這筆不動產') };
  db.transaction(() => {
    db.prepare('DELETE FROM property_valuations WHERE property_id = ?').run(id);
    db.prepare('DELETE FROM property_loans WHERE property_id = ?').run(id);
    db.prepare('DELETE FROM properties WHERE id = ?').run(id);
    if (id < APP_ID_FLOOR) adopt(db, 'property', id);
  })();
  return { ok: true };
}

/** Add or replace the valuation on one date. `source` is required provenance (defaulted). */
export function saveValuation(
  db: DB,
  input: { propertyId: number; date?: string | null; value?: string | null; source?: string | null },
): { ok: true } | { ok: false; error: string } {
  if (!db.prepare('SELECT 1 FROM properties WHERE id = ?').get(input.propertyId)) return { ok: false, error: t('找不到這筆不動產') };
  return attempt(() => {
    const date = parseDate(input.date, t('估值日期'));
    const value = parseMinor(input.value, t('估值'), { positive: true });
    db.transaction(() => {
      db.prepare(
        `INSERT INTO property_valuations (property_id, date, value, source) VALUES (?, ?, ?, ?)
         ON CONFLICT(property_id, date) DO UPDATE SET value = excluded.value, source = excluded.source`,
      ).run(input.propertyId, date, value, sourceOrDefault(input.source));
      if (input.propertyId < APP_ID_FLOOR) adopt(db, 'property', input.propertyId);
    })();
    return {};
  });
}

export function deleteValuation(db: DB, propertyId: number, date: string): { ok: boolean; error?: string } {
  const r = db.prepare('DELETE FROM property_valuations WHERE property_id = ? AND date = ?').run(propertyId, date);
  if (!r.changes) return { ok: false, error: t('找不到這筆估值') };
  if (propertyId < APP_ID_FLOOR) adopt(db, 'property', propertyId);
  return { ok: true };
}

/** Loan ids secured on each property. */
export function propertyLoanIds(db: DB, propertyId: number): number[] {
  return (db.prepare('SELECT loan_id AS id FROM property_loans WHERE property_id = ? ORDER BY loan_id').all(propertyId) as Array<{ id: number }>).map(
    (r) => r.id,
  );
}

export function allProperties(db: DB): Property[] {
  return db.prepare('SELECT * FROM properties ORDER BY id').all() as Property[];
}

export function valuations(db: DB, propertyId: number): Valuation[] {
  return (
    db
      .prepare('SELECT date, value, source FROM property_valuations WHERE property_id = ? ORDER BY date')
      .all(propertyId) as Array<{ date: string; value: number; source: string }>
  ).map((r) => ({ date: r.date, value: D.fromMinor(r.value), source: r.source }));
}

export interface PropertyValue {
  property: Property;
  value: D.Dec;
  /** True when the figure sits between two marks rather than on one. */
  interpolated: boolean;
  basis: string;
}

/** Straight-line between the surrounding marks; flat outside them. */
export function propertyValueAt(vals: Valuation[], asOf: string): { value: D.Dec; interpolated: boolean } | null {
  if (!vals.length) return null;
  if (asOf <= vals[0]!.date) return { value: vals[0]!.value, interpolated: false };
  const last = vals[vals.length - 1]!;
  if (asOf >= last.date) return { value: last.value, interpolated: false };
  for (let i = 1; i < vals.length; i++) {
    const a = vals[i - 1]!;
    const b = vals[i]!;
    if (asOf <= b.date) {
      const span = Date.parse(b.date) - Date.parse(a.date);
      const into = Date.parse(asOf) - Date.parse(a.date);
      if (span <= 0) return { value: b.value, interpolated: false };
      const frac = D.div(D.parse(String(into)), D.parse(String(span)));
      return { value: a.value + D.mul(b.value - a.value, frac), interpolated: true };
    }
  }
  return { value: last.value, interpolated: false };
}

/** Every property's value at `asOf`. Properties not yet acquired are omitted. */
export function propertyValues(db: DB, asOf?: string): PropertyValue[] {
  const on = asOf ?? ledgerToday();
  const out: PropertyValue[] = [];
  for (const p of allProperties(db)) {
    if (on < p.acquired_date) continue;
    const vals = valuations(db, p.id);
    const v = propertyValueAt(vals, on);
    if (!v) continue;
    out.push({
      property: p,
      value: v.value,
      interpolated: v.interpolated,
      basis: v.interpolated ? t('兩次估值之間，直線內插') : (vals.find((x) => x.date <= on)?.source ?? ''),
    });
  }
  return out;
}
