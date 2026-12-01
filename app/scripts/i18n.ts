/**
 * Translation bookkeeping (docs/i18n.md).
 *
 *   npm run i18n:missing                 keys used in code with no English entry, per source module,
 *                                        then string literals with CJK text that no t() wraps yet
 *   npm run i18n:missing -- --stub       also add the missing keys to each module's dictionary with ""
 *                                        (an empty entry still falls back to the Chinese)
 *   npm run i18n:missing -- --summary    counts only
 *   npm run i18n:missing -- FILE...      only these source files (paths relative to app/src)
 *   npm run i18n:unused                  English entries no code uses, and keys translated differently in two files
 *
 * A key is found only as the first argument of t( / tn( / N_( written as one string
 * literal ('...', "..." or a template without ${}). Dictionary files are named
 * after the source module: web/quick.ts -> src/i18n/en/web-quick.json.
 * Exits 0 always: these are reports. `npm test` fails on a conflict (conflictingKeys)
 * and on Chinese left on an English page (the crawl).
 */
import { readdirSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(APP, 'src');
const EN = join(SRC, 'i18n', 'en');
const CJK = /[㐀-鿿豈-﫿　-〿！-｠]/;

const args = process.argv.slice(2);
const mode = args[0] === 'unused' ? 'unused' : 'missing';
const stub = args.includes('--stub');
const summaryOnly = args.includes('--summary');
const only = args.slice(1).filter((a) => !a.startsWith('--'));

export function dictName(rel: string): string {
  return rel.replace(/\.ts$/, '').replace(/[\\/]/g, '-');
}

/** Not scanned: frozen migrations match the names old ledgers carry (and are never edited). */
const SKIP = new Set(['migrations.ts']);

function walk(dir: string, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) {
      if (p !== join(SRC, 'i18n')) walk(p, out);
    } else if (f.endsWith('.ts') && !SKIP.has(relative(SRC, p))) out.push(p);
  }
  return out;
}

interface Lit {
  text: string;
  /** Raw source of the literal, quotes included. */
  raw: string;
  start: number;
  /** A template literal with ${} in it. */
  dynamic: boolean;
}

/**
 * String and template literals of a TypeScript file, comments skipped, regex
 * literals skipped by a heuristic (a slash after an operator or an opening bracket).
 * Template chunks around ${} come back as one literal with `dynamic` set, and
 * the expressions inside are scanned too.
 */
export function literals(src: string): Lit[] {
  const out: Lit[] = [];
  let i = 0;
  const n = src.length;
  const prevSignificant = (k: number) => {
    let j = k - 1;
    while (j >= 0 && /\s/.test(src[j]!)) j--;
    return j >= 0 ? src[j]! : '';
  };
  const readQuoted = (q: string) => {
    const s = i;
    i++;
    while (i < n && src[i] !== q) {
      if (src[i] === '\\') i++;
      else if (src[i] === '\n') break;
      i++;
    }
    i++;
    const raw = src.slice(s, i);
    out.push({ text: unquote(raw), raw, start: s, dynamic: false });
  };
  const readTemplate = () => {
    const s = i;
    i++;
    let text = '';
    let dynamic = false;
    while (i < n && src[i] !== '`') {
      if (src[i] === '\\') {
        text += src[i]! + (src[i + 1] ?? '');
        i += 2;
      } else if (src[i] === '$' && src[i + 1] === '{') {
        dynamic = true;
        text += '${…}';
        i += 2;
        scan('}');
        i++;
      } else text += src[i++];
    }
    i++;
    out.push({ text: dynamic ? text : unquote('`' + text + '`'), raw: src.slice(s, i), start: s, dynamic });
  };
  const scan = (until?: string) => {
    let depth = 0;
    while (i < n) {
      const c = src[i]!;
      if (until && depth === 0 && c === until) return;
      if (c === '/' && src[i + 1] === '/') {
        while (i < n && src[i] !== '\n') i++;
      } else if (c === '/' && src[i + 1] === '*') {
        const e = src.indexOf('*/', i + 2);
        i = e < 0 ? n : e + 2;
      } else if (c === '/' && /^[(,=:[!&|?{};+\-*%<>~^]?$/.test(prevSignificant(i)) && !/\w/.test(prevSignificant(i))) {
        // A regex literal.
        i++;
        let cls = false;
        while (i < n && src[i] !== '\n' && (cls || src[i] !== '/')) {
          if (src[i] === '\\') i++;
          else if (src[i] === '[') cls = true;
          else if (src[i] === ']') cls = false;
          i++;
        }
        i++;
      } else if (c === "'" || c === '"') readQuoted(c);
      else if (c === '`') readTemplate();
      else {
        if (c === '{') depth++;
        else if (c === '}') depth--;
        i++;
      }
    }
  };
  scan();
  return out;
}

function unquote(raw: string): string {
  try {
    return new Function(`return ${raw}`)() as string;
  } catch {
    return raw.slice(1, -1);
  }
}

const CALL = /\b(?:t|tn|N_)\(\s*$/;

/**
 * `// i18n-ignore` on a literal's line (or the line above) marks Chinese that is
 * not UI text: data matched against an imported ledger, a log line, a parser's
 * pattern for a Chinese statement. `// i18n-ignore-start` / `// i18n-ignore-end`
 * mark a block (a table of names), `// i18n-ignore-file` a whole file.
 */
function ignored(src: string, at: number): boolean {
  if (src.includes('// i18n-ignore-file')) return true;
  // Inside a `// i18n-ignore-start` ... `// i18n-ignore-end` block.
  const start = src.lastIndexOf('// i18n-ignore-start', at);
  if (start >= 0 && src.lastIndexOf('// i18n-ignore-end', at) < start) return true;
  const lineStart = src.lastIndexOf('\n', at - 1) + 1;
  const prevStart = src.lastIndexOf('\n', lineStart - 2) + 1;
  const lineEnd = src.indexOf('\n', at);
  return src.slice(prevStart, lineEnd < 0 ? undefined : lineEnd).includes('i18n-ignore');
}

interface FileScan {
  rel: string;
  keys: Set<string>;
  /** CJK literals not passed to t()/tn()/N_(). */
  raw: Lit[];
}

function scanFile(path: string): FileScan {
  const src = readFileSync(path, 'utf8');
  const keys = new Set<string>();
  const raw: Lit[] = [];
  const lits = literals(src);
  for (let i = 0; i < lits.length; i++) {
    const l = lits[i]!;
    const before = src.slice(Math.max(0, l.start - 12), l.start);
    // tc('context', 'zh'): the key is context|zh, the context literal is not text.
    if (/\btc\(\s*$/.test(before) && lits[i + 1]) {
      const z = lits[i + 1]!;
      if (/^\s*,\s*$/.test(src.slice(l.start + l.raw.length, z.start))) {
        keys.add(`${l.text}|${z.text}`);
        i++;
        continue;
      }
    }
    if (CALL.test(before) && !l.dynamic) keys.add(l.text);
    else if (CJK.test(l.text) && !ignored(src, l.start) && !l.raw.includes('i18n-ignore')) raw.push(l);
  }
  return { rel: relative(SRC, path), keys, raw };
}

type Entry = string | { one: string; other: string };

function loadDicts(): Map<string, Record<string, Entry>> {
  const m = new Map<string, Record<string, Entry>>();
  if (!existsSync(EN)) return m;
  for (const f of readdirSync(EN).filter((x) => x.endsWith('.json')).sort())
    m.set(f.replace(/\.json$/, ''), JSON.parse(readFileSync(join(EN, f), 'utf8')) as Record<string, Entry>);
  return m;
}

/**
 * Keys two dictionary files translate differently. The catalogue is merged, so
 * the file that sorts last would win everywhere; `npm test` fails on any.
 * Use tc() where one Chinese word genuinely needs two English forms.
 */
export function conflictingKeys(dicts: Map<string, Record<string, Entry>> = loadDicts()): string[] {
  const seen = new Map<string, { file: string; v: string }>();
  const out: string[] = [];
  for (const [name, d] of dicts)
    for (const [k, v] of Object.entries(d)) {
      if (!filled(v)) continue;
      const s = JSON.stringify(v);
      const prev = seen.get(k);
      if (prev && prev.v !== s) out.push(`${JSON.stringify(k)} is ${prev.v} in ${prev.file}.json and ${s} in ${name}.json`);
      else if (!prev) seen.set(k, { file: name, v: s });
    }
  return out;
}

const filled = (e: Entry | undefined) => (typeof e === 'string' ? e !== '' : !!e && !!e.one && !!e.other);

function main(): void {
  const files = walk(SRC)
    .filter((p) => !only.length || only.includes(relative(SRC, p)))
    .map(scanFile)
    .sort((a, b) => a.rel.localeCompare(b.rel));
  const dicts = loadDicts();
  const merged = new Map<string, Entry>();
  for (const d of dicts.values()) for (const [k, v] of Object.entries(d)) if (filled(v)) merged.set(k, v);

  if (mode === 'unused') {
    const used = new Set(walk(SRC).flatMap((p) => [...scanFile(p).keys]));
    let n = 0;
    for (const [name, d] of dicts) {
      const unused = Object.keys(d).filter((k) => !used.has(k));
      if (!unused.length) continue;
      n += unused.length;
      console.log(`\n${name}.json: ${unused.length} unused`);
      for (const k of unused) console.log(`  ${JSON.stringify(k)}`);
    }
    const conflicts = conflictingKeys(dicts);
    for (const c of conflicts) console.log(`conflict: ${c}`);
    console.log(`\n${n} unused entr${n === 1 ? 'y' : 'ies'}, ${conflicts.length} conflicting key${conflicts.length === 1 ? '' : 's'}`);
    return;
  }

  let missingTotal = 0;
  let rawTotal = 0;
  const rows: Array<{ rel: string; missing: number; raw: number }> = [];
  for (const f of files) {
    const missing = [...f.keys].filter(
      (k) => CJK.test(k) && !merged.has(k) && !(k.includes('|') && merged.has(k.slice(k.indexOf('|') + 1))),
    );
    missingTotal += missing.length;
    rawTotal += f.raw.length;
    if (missing.length || f.raw.length) rows.push({ rel: f.rel, missing: missing.length, raw: f.raw.length });
    if (!missing.length && (!f.raw.length || summaryOnly)) continue;
    if (!summaryOnly) {
      console.log(`\n${f.rel} -> i18n/en/${dictName(f.rel)}.json`);
      for (const k of missing) console.log(`  missing  ${JSON.stringify(k)}`);
      for (const l of f.raw) {
        const line = readFileSync(join(SRC, f.rel), 'utf8').slice(0, l.start).split('\n').length;
        console.log(`  raw:${line}  ${l.text.replace(/\s+/g, ' ').slice(0, 100)}`);
      }
    }
    if (stub && missing.length) {
      const name = dictName(f.rel);
      const d = dicts.get(name) ?? {};
      for (const k of missing) if (!(k in d)) d[k] = '';
      writeFileSync(join(EN, `${name}.json`), JSON.stringify(d, null, 2) + '\n');
    }
  }
  console.log('\nsource module                               missing  unwrapped CJK literals');
  for (const r of rows) console.log(`  ${r.rel.padEnd(42)} ${String(r.missing).padStart(6)}  ${String(r.raw).padStart(6)}`);
  console.log(`\n${missingTotal} key(s) without an English entry, ${rawTotal} CJK literal(s) not wrapped in t() yet`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
