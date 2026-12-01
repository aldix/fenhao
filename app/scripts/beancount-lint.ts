/**
 * Used by `npm test` (check.ts) on the Beancount export. Kept in its own file
 * so it can be run on any export by hand:
 *
 *   npx tsx scripts/beancount-lint.ts ledger.beancount
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as Dec from '../src/decimal.js';

/**
 * A structural check of a Beancount file, since bean-check is not a
 * dependency: syntax of every line, account and commodity names, accounts
 * opened (with their currency constraint) before use, commodities declared,
 * every transaction balancing per currency (exactly, for postings whose weight
 * is known), at most one elided posting, lots never going negative, and every
 * balance assertion equal to the running total of the postings.
 */
export function checkBeancount(text: string, D: typeof import('../src/decimal.js')): string[] {
  const errors: string[] = [];
  const err = (n: number, msg: string) => errors.length < 20 && errors.push(`line ${n}: ${msg}`);
  // Each component starts with an upper-case letter or digit (bean-check rejects a
  // leading CJK character), then letters of any script, digits or '-'.
  const ACCOUNT = /^(Assets|Liabilities|Equity|Income|Expenses)(:[\p{Lu}\p{Nd}][\p{L}\p{Nd}\p{M}-]*)+$/u;
  const COMMODITY = /^[A-Z][A-Z0-9'._-]{0,22}[A-Z0-9]$/;
  const NUM = '(-?\\d+(?:\\.\\d+)?)';
  const opened = new Map<string, { date: string; currencies: string[] | null }>();
  const commodities = new Set<string>();
  const units = new Map<string, bigint>(); // account|currency -> plain units
  const lots = new Map<string, bigint>(); // account|symbol -> units held
  const lines = text.split('\n');
  let tx: { line: number; date: string; postings: Array<{ line: number; account: string; amount: string }> } | null = null;

  const useAccount = (n: number, account: string, date: string, currency: string | null) => {
    if (!ACCOUNT.test(account)) err(n, `bad account name ${account}`);
    const o = opened.get(account);
    if (!o) return err(n, `account not opened: ${account}`);
    if (o.date > date) err(n, `${account} used ${date} before it opens ${o.date}`);
    if (currency && o.currencies && !o.currencies.includes(currency)) err(n, `${currency} not allowed in ${account}`);
    if (currency && !commodities.has(currency)) err(n, `commodity not declared: ${currency}`);
  };
  const add = (m: Map<string, bigint>, k: string, v: bigint) => m.set(k, (m.get(k) ?? 0n) + v);

  const finish = () => {
    if (!tx) return;
    const sums = new Map<string, bigint>();
    let elided = 0;
    let unknown = false;
    for (const p of tx.postings) {
      if (!p.amount) {
        elided++;
        useAccount(p.line, p.account, tx.date, null);
        continue;
      }
      let m: RegExpExecArray | null;
      if ((m = new RegExp(`^${NUM} ([A-Z][A-Z0-9'._-]*) @@ ${NUM} ([A-Z][A-Z0-9'._-]*)$`).exec(p.amount))) {
        const u = D.parse(m[1]);
        useAccount(p.line, p.account, tx.date, m[2]!);
        add(units, `${p.account}|${m[2]}`, u);
        add(sums, m[4]!, u < 0n ? -D.parse(m[3]) : D.parse(m[3]));
      } else if ((m = new RegExp(`^${NUM} ([A-Z][A-Z0-9'._-]*) \\{\\{${NUM} ([A-Z]+)\\}\\}$`).exec(p.amount))) {
        const u = D.parse(m[1]);
        useAccount(p.line, p.account, tx.date, m[2]!);
        add(lots, `${p.account}|${m[2]}`, u);
        add(sums, m[4]!, u < 0n ? -D.parse(m[3]) : D.parse(m[3]));
      } else if ((m = new RegExp(`^${NUM} ([A-Z][A-Z0-9'._-]*) \\{${NUM} ([A-Z]+)\\}$`).exec(p.amount))) {
        const u = D.parse(m[1]);
        useAccount(p.line, p.account, tx.date, m[2]!);
        add(lots, `${p.account}|${m[2]}`, u);
        add(sums, m[4]!, D.mul(u, D.parse(m[3])));
      } else if ((m = new RegExp(`^${NUM} ([A-Z][A-Z0-9'._-]*) \\{\\}(?: @ ${NUM} ([A-Z]+))?$`).exec(p.amount))) {
        const u = D.parse(m[1]);
        if (u >= 0n) err(p.line, 'a {} reduction must be negative');
        useAccount(p.line, p.account, tx.date, m[2]!);
        add(lots, `${p.account}|${m[2]}`, u);
        if ((lots.get(`${p.account}|${m[2]}`) ?? 0n) < 0n) err(p.line, `lots of ${m[2]} in ${p.account} go negative`);
        unknown = true;
      } else if ((m = new RegExp(`^${NUM} ([A-Z][A-Z0-9'._-]*)$`).exec(p.amount))) {
        useAccount(p.line, p.account, tx.date, m[2]!);
        add(units, `${p.account}|${m[2]}`, D.parse(m[1]));
        add(sums, m[2]!, D.parse(m[1]));
      } else err(p.line, `unparsed posting amount: ${p.amount}`);
    }
    if (elided > 1) err(tx.line, 'more than one elided posting');
    if (unknown && !elided) err(tx.line, 'a {} reduction needs an elided posting to take the gain');
    if (!elided && !unknown) for (const [c, v] of sums) if (v !== 0n) err(tx.line, `does not balance in ${c}: ${D.toString(v)}`);
    if (tx.postings.length < 2) err(tx.line, 'fewer than two postings');
    tx = null;
  };

  lines.forEach((raw, i) => {
    const n = i + 1;
    const line = raw.replace(/\r$/, '');
    if (tx && line.startsWith('  ')) {
      if (/^  [a-z][a-zA-Z0-9_-]*: /.test(line)) return;
      const m = /^  (\S+)(?:  (.+))?$/.exec(line);
      if (!m) return err(n, `bad posting: ${line}`);
      tx.postings.push({ line: n, account: m[1]!, amount: m[2] ?? '' });
      return;
    }
    finish();
    if (!line.trim() || line.startsWith(';')) return;
    if (/^option "[a-z_]+" "[^"]*"$/.test(line)) return;
    if (/^  [a-z][a-zA-Z0-9_-]*: ("([^"\\]|\\.)*"|TRUE|FALSE|-?\d+)$/.test(line)) return;
    let m: RegExpExecArray | null;
    if ((m = /^(\d{4}-\d{2}-\d{2}) commodity (\S+)$/.exec(line))) {
      if (!COMMODITY.test(m[2]!)) err(n, `bad commodity ${m[2]}`);
      commodities.add(m[2]!);
    } else if ((m = /^(\d{4}-\d{2}-\d{2}) open (\S+)(?: (\S+))?$/.exec(line))) {
      if (!ACCOUNT.test(m[2]!)) err(n, `bad account name ${m[2]}`);
      if (opened.has(m[2]!)) err(n, `opened twice: ${m[2]}`);
      opened.set(m[2]!, { date: m[1]!, currencies: m[3] ? m[3].split(',') : null });
    } else if ((m = new RegExp(`^(\\d{4}-\\d{2}-\\d{2}) price (\\S+)  ${NUM} ([A-Z]+)$`).exec(line))) {
      if (!commodities.has(m[2]!) || !commodities.has(m[4]!)) err(n, `price for an undeclared commodity: ${line}`);
    } else if ((m = new RegExp(`^(\\d{4}-\\d{2}-\\d{2}) balance (\\S+)  ${NUM} ([A-Z]+)$`).exec(line))) {
      useAccount(n, m[2]!, m[1]!, m[4]!);
      const have = units.get(`${m[2]}|${m[4]}`) ?? 0n;
      if (have !== D.parse(m[3])) err(n, `balance ${m[2]} asserts ${m[3]}, postings sum to ${D.toString(have, 2)}`);
    } else if ((m = /^(\d{4}-\d{2}-\d{2}) \* (?:"(?:[^"\\]|\\.)*" )?"(?:[^"\\]|\\.)*"$/.exec(line))) {
      tx = { line: n, date: m[1]!, postings: [] };
    } else err(n, `unrecognised line: ${line.slice(0, 80)}`);
  });
  finish();
  return errors;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv[2]) {
  const errors = checkBeancount(readFileSync(process.argv[2], 'utf8'), Dec);
  for (const e of errors) console.log(e);
  console.log(errors.length ? `${errors.length} problem(s)` : 'no problems found');
  process.exitCode = errors.length ? 1 : 0;
}
