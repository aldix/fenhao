/**
 * Reading a book file of either kind: the format from the first bytes (or as
 * chosen), then the matching parser. Kept apart from book-import.ts so the
 * parsers can import its types without a cycle.
 */
import type { Book } from './book-import.js';
import { parseGnucash, sniffBook } from './gnucash.js';
import { parseQif, type QifOptions } from './qif.js';
import { t } from './i18n/index.js';

export interface BookReadOptions extends QifOptions {
  format?: 'auto' | 'qif' | 'gnucash';
}

export function readBook(bytes: Uint8Array, opts: BookReadOptions = {}): Book {
  const format = !opts.format || opts.format === 'auto' ? sniffBook(bytes) : opts.format;
  if (format === 'gnucash') return parseGnucash(bytes);
  if (format === 'qif') return parseQif(bytes, opts);
  throw new Error(t('看不出這是 QIF 還是 GnuCash 檔：QIF 以 !Type 或 !Account 開頭，GnuCash 是 .gnucash（XML 或 SQLite）'));
}
