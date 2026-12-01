/**
 * Personal seed data, read from outside the source tree.
 *
 * Terms the ledger cannot know by itself -- a loan's rate, a bond's maturity, a
 * policy's statement value -- are written down once by the owner and seeded
 * into the database. They live in `$LEDGER_HOME/seed/<module>.json`, never in
 * code, so the engine can be shared without anyone's finances in it.
 *
 * `LEDGER_HOME` defaults to `app/data/` (gitignored), next to the rest of the
 * instance's state (see paths.ts); point it anywhere else to keep personal data
 * outside the checkout entirely.
 *
 * A missing file means "nothing to seed" and yields the module's empty value.
 * A present file that does not match the schema is an error naming the file
 * and the offending path -- a typo must never quietly seed nothing.
 *
 * Money and rates stay strings in JSON (`"0.0525"`, `"1000000"`) and are checked
 * with `D.parse`, so no value ever passes through a float. Integer minor units
 * (`principal`, `face_value`) are JSON integers and must be safe integers.
 *
 * Keys starting with `_` are comments and are ignored.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as D from './decimal.js';
import { ledgerHome } from './paths.js';

export { ledgerHome };

export function seedPath(module: string): string {
  return join(ledgerHome(), 'seed', `${module}.json`);
}

/** Whether the owner has written a seed file for this module at all. */
export function hasSeed(module: string): boolean {
  return existsSync(seedPath(module));
}

export class SeedFileError extends Error {}

/** A validator: returns the typed value or throws with the JSON path. */
export type Spec<T> = (v: unknown, at: string) => T;

function fail(at: string, want: string, v: unknown): never {
  const got = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
  throw new SeedFileError(`${at}: expected ${want}, got ${got}`);
}

export const str: Spec<string> = (v, at) => (typeof v === 'string' ? v : fail(at, 'string', v));

export const date: Spec<string> = (v, at) =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : fail(at, 'date YYYY-MM-DD', v);

export const int: Spec<number> = (v, at) =>
  typeof v === 'number' && Number.isSafeInteger(v) ? v : fail(at, 'integer', v);

export const bool: Spec<boolean> = (v, at) => (typeof v === 'boolean' ? v : fail(at, 'boolean', v));

/** A decimal written as a string. Kept as the string; validated with D.parse. */
export const dec: Spec<string> = (v, at) => {
  if (typeof v !== 'string' || v.trim() === '') return fail(at, 'decimal string such as "12.34"', v);
  try {
    D.parse(v);
  } catch {
    return fail(at, 'decimal string such as "12.34"', v);
  }
  return v;
};

export function nullable<T>(spec: Spec<T>): Spec<T | null> {
  return (v, at) => (v === null ? null : spec(v, at));
}

export function array<T>(spec: Spec<T>): Spec<T[]> {
  return (v, at) => (Array.isArray(v) ? v.map((x, i) => spec(x, `${at}[${i}]`)) : fail(at, 'array', v));
}

export function record<T>(spec: Spec<T>): Spec<Record<string, T>> {
  return (v, at) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return fail(at, 'object', v);
    const out: Record<string, T> = {};
    // defineProperty, so a key such as `__proto__` stays a plain own key.
    for (const [k, x] of Object.entries(v))
      if (!k.startsWith('_'))
        Object.defineProperty(out, k, { value: spec(x, `${at}.${k}`), enumerable: true, writable: true, configurable: true });
    return out;
  };
}

/** Marks a field that may be left out. Absent stays absent -- no `undefined` key is created. */
export interface Optional<T> {
  optional: Spec<T>;
}
export function optional<T>(spec: Spec<T>): Optional<T> {
  return { optional: spec };
}

type Field = Spec<unknown> | Optional<unknown>;
type Shape = Record<string, Field>;
type RequiredPart<S extends Shape> = { [K in keyof S as S[K] extends Spec<unknown> ? K : never]: S[K] extends Spec<infer T> ? T : never };
type Opt<S extends Shape> = { [K in keyof S as S[K] extends Optional<unknown> ? K : never]?: S[K] extends Optional<infer T> ? T : never };
export type Infer<S extends Shape> = RequiredPart<S> & Opt<S>;

/** An object with exactly these keys: unknown keys are rejected, because a misspelt one would otherwise vanish. */
export function object<S extends Shape>(shape: S): Spec<Infer<S>> {
  return (v, at) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return fail(at, 'object', v);
    const src = v as Record<string, unknown>;
    for (const k of Object.keys(src)) {
      if (!k.startsWith('_') && !(k in shape)) throw new SeedFileError(`${at}.${k}: unknown field`);
    }
    const out: Record<string, unknown> = {};
    for (const [k, f] of Object.entries(shape)) {
      if (typeof f === 'function') {
        if (!(k in src)) throw new SeedFileError(`${at}.${k}: missing (use null if unknown)`);
        out[k] = f(src[k], `${at}.${k}`);
      } else if (k in src) {
        out[k] = f.optional(src[k], `${at}.${k}`);
      }
    }
    return out as Infer<S>;
  };
}

const cache = new Map<string, { mtimeMs: number; size: number; value: unknown }>();

/**
 * Read `$LEDGER_HOME/seed/<module>.json`, or return `empty` when it does not exist.
 *
 * Parsed once per file version (mtime + size), because some callers ask on every
 * month of the net-worth curve. Treat the result as read-only: it is shared.
 */
export function loadSeed<T>(module: string, spec: Spec<T>, empty: T): T {
  const path = seedPath(module);
  if (!existsSync(path)) return empty;
  const st = statSync(path);
  const hit = cache.get(path);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value as T;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new SeedFileError(`${path}: not valid JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  let value: T;
  try {
    value = spec(raw, '$');
  } catch (e) {
    if (e instanceof SeedFileError) throw new SeedFileError(`${path}: ${e.message}`);
    throw e;
  }
  cache.set(path, { mtimeMs: st.mtimeMs, size: st.size, value });
  return value;
}
