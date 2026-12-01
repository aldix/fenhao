/**
 * Fixed-point decimals on BigInt, scaled to 9 fractional digits.
 *
 * Floats are what put `2268.109999999999979` and `0.8100000000000001` into
 * AceMoney's own export. Share counts here run to 9 dp (3589.145647481), so 9
 * is the scale that holds every value in the source data exactly.
 */
export const SCALE = 9;
const UNIT = 10n ** BigInt(SCALE);

export type Dec = bigint;

export const ZERO: Dec = 0n;

export function parse(v: string | number | null | undefined): Dec {
  if (v === null || v === undefined || v === '') return ZERO;
  const s = String(v).trim().replace(/,/g, '');
  const m = /^(-?)(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m) throw new Error(`not a decimal: ${JSON.stringify(v)}`);
  const [, sign, int = '', frac = ''] = m;
  const padded = (frac ?? '').slice(0, SCALE).padEnd(SCALE, '0');
  const n = BigInt((int || '0') + padded);
  return sign === '-' ? -n : n;
}

/** Integer minor units (cents) -> Dec. */
export function fromMinor(cents: number | bigint, minorUnits = 2): Dec {
  return (BigInt(cents) * UNIT) / 10n ** BigInt(minorUnits);
}

/** Dec -> integer minor units, half-up. */
export function toMinor(d: Dec, minorUnits = 2): bigint {
  const div = 10n ** BigInt(SCALE - minorUnits);
  return roundDiv(d, div);
}

export function mul(a: Dec, b: Dec): Dec {
  return roundDiv(a * b, UNIT);
}

export function div(a: Dec, b: Dec): Dec {
  if (b === 0n) throw new Error('division by zero');
  return roundDiv(a * UNIT, b);
}

/**
 * a / b truncated to `dp` places, exactly (no intermediate rounding): the most
 * units a budget of `a` buys at price `b`, so that units x b never exceeds a.
 * Rounding the quotient half-up instead overspends whenever the next digit is
 * 5 or more, which depends on the price and so on the date.
 */
export function divDown(a: Dec, b: Dec, dp: number): Dec {
  if (b === 0n) throw new Error('division by zero');
  if (dp > SCALE) throw new Error(`divDown: dp ${dp} > ${SCALE}`);
  const step = 10n ** BigInt(SCALE - dp);
  // a and b share the scale, so a/b is the plain quotient; scale it to dp places.
  const n = a * 10n ** BigInt(dp);
  let q = n / b; // BigInt division truncates toward zero
  if ((n % b !== 0n) && (n < 0n) !== (b < 0n)) q -= 1n; // floor, for the negative case
  return q * step;
}

export function sum(xs: Iterable<Dec>): Dec {
  let t = 0n;
  for (const x of xs) t += x;
  return t;
}

export function isZero(d: Dec): boolean {
  return d === 0n;
}

export function toString(d: Dec, dp = SCALE): string {
  const q = dp >= SCALE ? d : roundDiv(d, 10n ** BigInt(SCALE - dp));
  const neg = q < 0n;
  const digits = (neg ? -q : q).toString().padStart(dp + 1, '0');
  const int = digits.slice(0, digits.length - dp) || '0';
  const frac = dp > 0 ? '.' + digits.slice(digits.length - dp) : '';
  return (neg ? '-' : '') + int + frac;
}

/** Thousands-separated, fixed dp -- for terminal and UI output. */
export function format(d: Dec, dp = 2): string {
  const s = toString(d, dp);
  const [int = '0', frac] = s.replace('-', '').split('.');
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (d < 0n ? '-' : '') + grouped + (frac ? '.' + frac : '');
}

/** Half-away-from-zero division, so -0.5 rounds to -1 like every ledger expects. */
function roundDiv(n: bigint, d: bigint): bigint {
  const neg = n < 0n !== d < 0n;
  const an = n < 0n ? -n : n;
  const ad = d < 0n ? -d : d;
  const q = an / ad;
  const r = an % ad;
  const rounded = r * 2n >= ad ? q + 1n : q;
  return neg ? -rounded : rounded;
}
