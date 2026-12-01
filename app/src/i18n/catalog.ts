/**
 * The translation catalogue: every `i18n/<locale>/*.json` file, merged per locale.
 *
 * Found by listing the directory, so a new module's dictionary is a new file and
 * nothing else -- no shared index for parallel work to collide in. Each file is
 * named after the source module whose strings it holds (`web-quick.json` for
 * `web/quick.ts`) and maps the Chinese source text to the translation (a string,
 * or `{ "one": ..., "other": ... }` for tn()). JSON rather than TypeScript so it
 * loads synchronously whatever imports it. Two files giving the same key
 * different translations is reported by `npm run i18n:missing`; here the file
 * that sorts last wins.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Dict, Entry, Locale } from './index.js';

export const I18N_DIR = dirname(fileURLToPath(import.meta.url));

/** One locale's dictionaries, by file name without `.json`. */
export function catalogFiles(l: Locale): Map<string, Dict> {
  const dir = join(I18N_DIR, l);
  const files = new Map<string, Dict>();
  let names: string[] = [];
  try {
    names = readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort();
  } catch {
    return files; // no directory: everything falls back to the source text
  }
  for (const f of names) {
    const path = join(dir, f);
    try {
      files.set(f.replace(/\.json$/, ''), JSON.parse(readFileSync(path, 'utf8')) as Dict);
    } catch (e) {
      throw new Error(`${path}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return files;
}

const loaded: Partial<Record<Locale, Map<string, Entry>>> = {};

/** The merged dictionary of a locale, loaded on first use. */
export function catalog(l: Locale): Map<string, Entry> {
  let m = loaded[l];
  if (!m) {
    m = new Map();
    for (const dict of catalogFiles(l).values()) for (const [k, v] of Object.entries(dict)) m.set(k, v);
    loaded[l] = m;
  }
  return m;
}
