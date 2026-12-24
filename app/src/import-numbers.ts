/**
 * The number that each entry and schedule of an AceMoney file gets here.
 *
 * tools/convert.py counts the entries of a file, so one that is added or deleted
 * in AceMoney moves all that follow. What was edited here stays under the number
 * it has, and what an agent deleted can come back under its own. So:
 *
 *   - what the last import wrote, and the file still has, keeps its number here;
 *   - what is new gets the number it has in the file, or the next one after all
 *     others when that is in use;
 *   - before either of these, the trades of a day stand in the order of the file,
 *     and on the right side of those that stay.
 *
 * The last is about money. A sale takes its units out at the average cost of what
 * came before it (heldCost in performance.ts), and within a day that goes by the
 * number. A sale that gets past a buy, or a buy past a sale, changes the cost of
 * what is left, and nothing else shows it: the cash and the units are the same.
 *
 * All of it is worked out before anything is written, from what is given here and
 * nothing else, and numbers are found whenever there are any.
 */

/** An entry or a schedule: one of the file, or one that the last import wrote here. */
export interface Numbered {
  /** Its number in the file, or here. */
  id: number;
  /** What tells it from all others: a uid of its own, or for a template its schedule. Null when nothing does. */
  name: string | null;
  /** All that it says, the name too. One without a name is known by that: first by all of it, then without what can be from here. */
  says: [all: string, less: string];
  trade: Traded | null;
}
/** Of a trade that moves units: its day, account and security, and whether it takes them out. */
export interface Traded {
  day: string;
  out: boolean;
}
/** A trade that no import touches, for it was changed here. */
export interface Stays {
  id: number;
  trade: Traded;
  /** The same one as the file has it. Not there when the file has it no more. */
  inFile?: Numbered | undefined;
}

/**
 * `numbers` by the number in the file. Or why there are none: nothing says which
 * of `item` and `beside` came first, or no number is left that `item` can have.
 */
export type Numbering = { numbers: Map<number, number> } | { item: Numbered; beside: Stays | null };

function grouped<T>(items: Iterable<T>, key: (i: T) => string | null | undefined): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const i of items) {
    const k = key(i);
    if (k == null) continue;
    const g = m.get(k);
    if (g) g.push(i);
    else m.set(k, [i]);
  }
  return m;
}

/** Which of `here` each of `file` is. Of two that say the same, one is as good as the other. */
function recognise(file: Numbered[], here: Numbered[]): Map<Numbered, Numbered> {
  const was = new Map<Numbered, Numbered>();
  const found = new Set<Numbered>();
  const by = (key: (i: Numbered) => string | null, one: boolean) => {
    const left = grouped(here.filter((h) => !found.has(h)), key);
    for (const [k, items] of grouped(file.filter((i) => !was.has(i)), key)) {
      const same = left.get(k) ?? [];
      if (one && (items.length > 1 || same.length > 1)) continue;
      for (const [n, h] of same.slice(0, items.length).entries()) {
        was.set(items[n]!, h);
        found.add(h);
      }
    }
  };
  // A name that two have is none.
  by((i) => i.name, true);
  by((i) => i.says[0], false);
  by((i) => i.says[1], false);
  return was;
}

/**
 * `file` is what is to be written and `here` what the last import wrote, both in
 * the order of their numbers. `inUse` are the numbers that none of the file can
 * have, those of `stays` among them, and neither can it have `end` or a higher one.
 */
export function numbersFor(file: Numbered[], here: Numbered[], stays: Stays[], inUse: Iterable<number>, end: number): Numbering {
  const was = recognise(file, here);

  // Which numbers a trade can have: one after all that stay and came before it,
  // and before all that came after it. The trades of a day follow each other, so
  // what one has to come after, the next has too. All else can have any.
  const between = new Map<Numbered, [after: number, before: number]>();
  const range = (i: Numbered) => between.get(i) ?? [0, end];
  const days = grouped(file, (i) => i.trade?.day);
  const beside = grouped(stays, (s) => s.trade.day);
  for (const [day, trades] of days) {
    let after = 0;
    for (const i of trades) {
      let before = end;
      for (const s of beside.get(day) ?? []) {
        // Two that put units in cost the same in either order.
        if (!i.trade!.out && !s.trade.out) continue;
        // The file says which was first, or if it has not both of them on that day, the numbers they had here.
        const old = was.get(i);
        const first = s.inFile?.trade?.day === day ? s.inFile.id < i.id : old?.trade?.day === day ? s.id < old.id : null;
        if (first === null) return { item: i, beside: s };
        if (first) after = Math.max(after, s.id);
        else before = Math.min(before, s.id);
      }
      between.set(i, [after, before]);
    }
    let before = end;
    for (const i of [...trades].reverse()) {
      const b = between.get(i)!;
      before = b[1] = Math.min(before, b[1]);
    }
  }

  /** Who has a number; null is what stays here. */
  const at = new Map<number, Numbered | null>();
  for (const n of inUse) at.set(n, null);
  const number = new Map<Numbered, number>();
  const give = (i: Numbered, n: number): true => {
    at.set(n, i);
    number.set(i, n);
    return true;
  };
  const can = (i: Numbered, n: number) => {
    const [after, before] = range(i);
    return !at.has(n) && n > after && n < before;
  };
  for (const [i, h] of was) if (can(i, h.id)) give(i, h.id);
  for (const i of file) if (!number.has(i) && can(i, i.id)) give(i, i.id);

  let last = 0;
  for (const n of at.keys()) if (n < end && n > last) last = n;
  /** After all others where it can stand there. Else on a free number, or on that of another one which can have a different one. */
  const place = (i: Numbered, tried: Set<number>): boolean => {
    const [after, before] = range(i);
    if (before === end && after <= last && last + 1 < end) return give(i, ++last);
    for (let n = before - 1; n > after; n--) if (!at.has(n)) return give(i, n);
    for (let n = before - 1; n > after; n--) {
      const other = at.get(n);
      if (!other || tried.has(n)) continue;
      tried.add(n);
      if (place(other, tried)) return give(i, n);
    }
    return false;
  };
  for (const i of file) if (!number.has(i) && !place(i, new Set())) return { item: i, beside: null };

  // Each has a number that it can have, and so it has when those of a day are dealt out in order.
  for (const trades of days.values()) {
    const theirs = trades.map((i) => number.get(i)!).sort((a, b) => a - b);
    for (const [k, i] of trades.entries()) number.set(i, theirs[k]!);
  }
  return { numbers: new Map(file.map((i) => [i.id, number.get(i)!])) };
}
