/**
 * The numbers that the entries of an AceMoney file get here (src/import-numbers.ts),
 * against every way there is to give them.
 *
 * Small files are made up, with hardly more numbers than entries. Some of the
 * entries are here already, some were changed here and stay under their number,
 * some are new, and they stand in any order. What has to be true of the numbers is
 * worked out anew below. Then the numbers given have to be right; where it says
 * that nothing tells which of two came first, nothing may; and where it says that
 * no number is left, none of all the ways to give them out may be right.
 *
 *   npx tsx scripts/check-import-numbers.ts [first seed] [how many]
 *
 * alone; it opens no ledger. The same seed makes the same file again.
 */
import { fileURLToPath } from 'node:url';
import { mulberry32 } from '../src/demo.js';
import { numbersFor, type Numbered, type Stays } from '../src/import-numbers.js';

interface Case {
  file: Numbered[];
  here: Numbered[];
  stays: Stays[];
  inUse: number[];
  end: number;
}
/** Whether numbers are right in one respect. */
type Rule = (n: Map<Numbered, number>) => boolean;

function made(seed: number): Case {
  const rnd = mulberry32(seed);
  const int = (n: number) => Math.floor(rnd() * n);
  const some = (p: number) => rnd() < p;
  const end = 5 + int(6);
  // Here a number can also be one that none of the file may have.
  const numbers = Array.from({ length: end + 1 }, (_, k) => k + 1);
  const number = () => numbers.splice(int(numbers.length), 1)[0]!;
  const trade = () => (some(0.7) ? { day: some(0.8) ? 'A' : 'B', out: some(0.45) } : null);
  const says = (n: number, i: Omit<Numbered, 'id' | 'says'>): Numbered['says'] => [JSON.stringify([n, i]), JSON.stringify([n >> 1, i])];
  const one = (id: number, name: string | null): Numbered => {
    const i = { name, trade: trade() };
    return { id, ...i, says: says(int(6), i) };
  };
  /** Some have no name, and some the same one. */
  const named = (name: string) => (some(0.65) ? name : some(0.6) ? null : 'twin');
  const stays = Array.from({ length: int(3) }, (): Stays => ({ id: number(), trade: trade() ?? { day: 'A', out: true } }));
  const here = Array.from({ length: int(5) }, (_, k) => one(number(), named(`u${k}`))).sort((a, b) => a.id - b.id);
  const inUse = [...stays.map((s) => s.id), ...(some(0.3) && numbers.length ? [number()] : [])];

  // Of what is here the file has most, and of that most as it was.
  const file: Numbered[] = [];
  for (const h of here) if (some(0.75)) file.push(some(0.9) ? { ...h } : one(0, h.name));
  for (const s of stays) if (some(0.6)) file.push((s.inFile = { ...one(0, 'changed here'), trade: some(0.8) ? s.trade : trade() }));
  for (let k = int(4); k > 0; k--) file.push(one(0, named(`new ${k}`)));
  for (let k = file.length - 1; k > 0; k--) {
    const o = some(0.5) ? int(k + 1) : k;
    [file[k], file[o]] = [file[o]!, file[k]!];
  }
  let last = 0;
  for (const i of file) i.id = last += some(0.8) ? 1 : 2;
  return { file: file.filter((i) => !stays.some((s) => s.inFile === i)), here, stays, inUse, end };
}

/** Which one here each of the file is: by the name if no other one has it, then the first that says the same. */
function same({ file, here }: Case): Map<Numbered, Numbered> {
  const is = new Map<Numbered, Numbered>();
  const named = (all: Numbered[], name: string) => all.filter((i) => i.name === name);
  for (const i of file) if (i.name !== null && named(file, i.name).length === 1 && named(here, i.name).length === 1) is.set(i, named(here, i.name)[0]!);
  for (const all of [0, 1] as const)
    for (const i of file) {
      const h = is.has(i) ? undefined : here.find((o) => o.says[all] === i.says[all] && ![...is.values()].includes(o));
      if (h) is.set(i, h);
    }
  return is;
}

/** What has to be true of the numbers, and the pairs of which nothing says which was first. */
function rules({ file, stays, inUse, end }: Case, is: Map<Numbered, Numbered>): [Rule[], Array<[Numbered, Stays]>] {
  const all: Rule[] = [
    (n) => new Set(n.values()).size === file.length,
    (n) => [...n.values()].every((x) => Number.isInteger(x) && x > 0 && x < end && !inUse.includes(x)),
  ];
  const unknown: Array<[Numbered, Stays]> = [];
  for (const [k, i] of file.entries()) {
    const day = i.trade?.day;
    if (!day) continue;
    for (const o of file.slice(k + 1)) if (o.trade?.day === day) all.push((n) => n.get(i)! < n.get(o)!);
    for (const s of stays) {
      // It makes no difference which of two purchases was first.
      if (s.trade.day !== day || !(i.trade!.out || s.trade.out)) continue;
      const was = is.get(i);
      if (s.inFile?.trade?.day === day) all.push((n) => n.get(i)! > s.id === i.id > s.inFile!.id);
      else if (was?.trade?.day === day) all.push((n) => n.get(i)! > s.id === was.id > s.id);
      else unknown.push([i, s]);
    }
  }
  return [all, unknown];
}

/** Whether any way to give out the numbers is right. */
function anyWay({ file, inUse, end }: Case, right: (n: Map<Numbered, number>) => boolean): boolean {
  const free = Array.from({ length: end - 1 }, (_, k) => k + 1).filter((n) => !inUse.includes(n));
  const n = new Map<Numbered, number>();
  const from = (k: number): boolean => {
    if (k === file.length) return right(n);
    return free.some((x) => {
      if ([...n.values()].includes(x)) return false;
      n.set(file[k]!, x);
      return from(k + 1) || (n.delete(file[k]!), false);
    });
  };
  return from(0);
}

/** What is wrong with the numbers of this one. */
function wrong(c: Case, tally: (what: string) => void): string | null {
  const { file, here, stays, inUse, end } = c;
  const is = same(c);
  const [all, unknown] = rules(c, is);
  const right = (n: Map<Numbered, number>) => all.every((r) => r(n));
  const got = numbersFor(file, here, stays, inUse, end);
  if (!('numbers' in got)) {
    tally(got.beside ? 'unknown' : 'none');
    if (got.beside) return unknown.some(([i, s]) => i === got.item && s === got.beside) ? null : `nothing says whether ${got.item.id} or ${got.beside.id} was first, and something does`;
    return unknown.length || anyWay(c, right) ? `no number for ${got.item.id}, and there is one` : null;
  }
  tally('given');
  const n = new Map(file.map((i) => [i, got.numbers.get(i.id)!]));
  if (unknown.length) return `numbers, though nothing says whether ${unknown[0]![0].id} or ${unknown[0]![1].id} was first`;
  if (!right(n)) return 'wrong numbers';
  // When all of the file is here, and can stay under the numbers it has, it does. When none of it is, it can have those of the file.
  const had = new Map([...is].map(([i, h]) => [i, h.id]));
  if (had.size === file.length && right(had) && file.some((i) => n.get(i) !== had.get(i))) return 'other numbers than those here, without need';
  if (!had.size && right(new Map(file.map((i) => [i, i.id]))) && file.some((i) => n.get(i) !== i.id)) return 'other numbers than those of the file, without need';
  // So the same file once more changes nothing: what is under a number says the same as before.
  const now = file.map((i) => ({ ...i, id: n.get(i)! })).sort((a, b) => a.id - b.id);
  const again = numbersFor(file, now, stays, inUse, end);
  const is2 = 'numbers' in again && file.map((i) => ({ ...i, id: again.numbers.get(i.id)! })).sort((a, b) => a.id - b.id);
  return JSON.stringify(is2) === JSON.stringify(now) ? null : 'something else the second time';
}

export function checkImportNumbers(fail: (what: string) => void, from = 1, runs = 4000): void {
  console.log('\n▸ The numbers of an AceMoney file, against every way there is');
  const tally: Record<string, number> = { given: 0, unknown: 0, none: 0 };
  let problems = 0;
  for (let seed = from; seed < from + runs; seed++) {
    const c = made(seed);
    const what = wrong(c, (k) => tally[k]!++);
    if (what && ++problems <= 5) fail(`numbers of a file: seed ${seed} (npx tsx scripts/check-import-numbers.ts ${seed} 1): ${what}\n      ${JSON.stringify(c)}`);
  }
  if (problems) return void fail(`numbers of a file: ${problems} of ${runs} are wrong`);
  console.log(`  ✓ ${runs} small files: ${tally.given} got numbers, each free and on the right side of the others of its day; for ${tally.none} there are none, by any way; for ${tally.unknown} nothing says which of two trades was first`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [from, runs] = process.argv.slice(2).map(Number);
  checkImportNumbers((what) => ((process.exitCode = 1), console.error(`  ✗ ${what}`)), from, runs);
}
