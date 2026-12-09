/**
 * Synthetic TDCC passbook files for `npm test`: the `pdftotext -bbox` HTML of
 * a holdings (庫存資料) and a movements (登摺資料) export, laid out like the
 * real ones (column positions, right-aligned numbers, ROC dates, a running
 * 累計市值 per page, a credit section) and covered in a fake watermark: more
 * words than the body text, in taller boxes, some on the body rows' lines.
 * Every code, name, broker and number here is invented.
 */

const H = 11.99;

function word(x1: number, y0: number, text: string, align: 'left' | 'right' = 'left', h = H): string {
  // Digits and ASCII are 6 points wide, CJK 12.
  const width = [...text].reduce((w, c) => w + (/[\x20-\x7e]/.test(c) ? 6 : 12), 0);
  const x0 = align === 'right' ? x1 - width : x1;
  const xMax = align === 'right' ? x1 : x1 + width;
  const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `    <word xMin="${x0.toFixed(6)}" yMin="${y0.toFixed(6)}" xMax="${xMax.toFixed(6)}" yMax="${(y0 + h).toFixed(6)}">${esc}</word>`;
}

/** Watermark: digit tiles in rotated-glyph boxes (17.6 / 35.2 / 52.9 high), more of them than body words. */
function watermark(seed: number): string[] {
  const out: string[] = [];
  let s = seed;
  const next = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
  const heights = [17.62, 35.25, 52.87];
  for (let i = 0; i < 140; i++) {
    const h = heights[Math.floor(next() * 3)]!;
    const y = 30 + next() * 520;
    const x = 40 + next() * 780;
    out.push(`    <word xMin="${x.toFixed(6)}" yMin="${y.toFixed(6)}" xMax="${(x + 45).toFixed(6)}" yMax="${(y + h).toFixed(6)}">${Math.floor(next() * 90 + 10)}</word>`);
  }
  return out;
}

const page = (words: string[], seed: number) =>
  `  <page width="841.880000" height="595.280000">\n${[...words, ...watermark(seed)].join('\n')}\n  </page>`;

const doc = (pages: string[]) =>
  `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd"><html xmlns="http://www.w3.org/1999/xhtml">\n<head>\n<title></title>\n</head>\n<body>\n<doc>\n${pages.join('\n')}\n</doc>\n</body>\n</html>\n`;

/** A number as printed; a string is printed as given (a damaged figure). */
const comma = (n: number | string) => (typeof n === 'string' ? n : n.toLocaleString('en-US'));

export interface FixtureHolding {
  code: string;
  name: string;
  qty: number;
  price: string;
  /** A string is printed as is and left out of the running total. */
  value: number | string;
}

function headerWords(title: string, generated: string, extra: string[]): string[] {
  return [
    word(349.24, 38.99, title),
    word(48, 66, `檔案產製時間：${generated}`),
    word(216, 66, '10:00'),
    word(336, 66, '證券商名稱：範例證券總公司'),
    word(560, 81, '證商代號：9Z99'),
    ...extra,
    word(720, 135, '頁次：1'),
  ];
}

/**
 * Holdings, `perPage` rows a page, a running 累計市值 under each page's rows,
 * then a credit section with 無庫存. `printedTotals` overrides the printed
 * totals (a tampered file); `items` overrides the 項次 numbers.
 */
export function holdingsFixture(
  holdings: FixtureHolding[],
  opts: { generated?: string; perPage?: number; printedTotals?: number[]; items?: number[] } = {},
): string {
  const generated = opts.generated ?? '119年07月15日';
  const perPage = opts.perPage ?? 2;
  const pages: string[] = [];
  let running = 0;
  for (let p = 0; p * perPage < holdings.length; p++) {
    const words = headerWords('證券存摺庫存資料', generated, [word(48, 99, '帳號：9Z99-0000000')]);
    words.push(
      word(275, 183, '餘額/債劵本'),
      word(451, 183, '受控管數額/'),
      word(55, 189, '項次'),
      word(89, 189, '證券代號'),
      word(181, 189, '證券名稱'),
      word(357, 189, '借入控管數額'),
      word(540, 189, '幣別'),
      word(583, 189, '收盤價'),
      word(635, 189, '收盤價日期'),
      word(730, 189, '市值'),
      word(290, 198, '金餘額'),
      word(442, 198, '債券附條件餘額'),
    );
    let y = 219;
    holdings.slice(p * perPage, (p + 1) * perPage).forEach((h, i) => {
      const index = p * perPage + i;
      const item = opts.items?.[index] ?? index + 1;
      words.push(
        word(item < 10 ? 70 : 73, y, String(item), 'right'),
        word(101, y, h.code),
        word(143, y, h.name),
        word(345, y, comma(h.qty), 'right'),
        word(628, y, h.price, 'right'),
        word(639, y, '2030/07/14'),
        word(783, y, comma(h.value), 'right'),
      );
      if (typeof h.value === 'number') running += h.value;
      y += 15;
    });
    words.push(word(663, y + 12, '累計市值:'), word(777, y + 12, comma(opts.printedTotals?.[p] ?? running), 'right'));
    pages.push(page(words, 7 + p));
  }
  // The credit section, empty.
  pages.push(
    page(
      [
        ...headerWords('證券存摺庫存資料', generated, []),
        word(55, 189, '項次'),
        word(89, 189, '證券代號'),
        word(181, 189, '證券名稱'),
        word(260, 189, '授信別'),
        word(320, 189, '信用類別'),
        word(400, 189, '信用餘額'),
        word(540, 189, '幣別'),
        word(583, 189, '收盤價'),
        word(635, 189, '收盤價日期'),
        word(730, 189, '市值'),
        word(380, 219, '無庫存'),
        word(663, 240, '累計市值:'),
        word(777, 240, '0', 'right'),
      ],
      99,
    ),
  );
  return doc(pages);
}

export interface FixtureMovement {
  /** ROC date, e.g. '119/03/02'. */
  date: string;
  code: string;
  name: string;
  memo: string;
  out?: number | string;
  in?: number | string;
  balance: number | string;
}

/** Movements as listed (the real file is newest first), `perPage` rows a page. */
export function movementsFixture(rows: FixtureMovement[], opts: { generated?: string; period?: string; perPage?: number } = {}): string {
  const generated = opts.generated ?? '119年07月15日';
  const perPage = opts.perPage ?? 4;
  const pages: string[] = [];
  for (let p = 0; p === 0 || p * perPage < rows.length; p++) {
    const words = headerWords('證券存摺登摺資料', generated, [
      word(48, 81, `交易明細查詢期間：${opts.period ?? '119年01月01日至119年07月15日'}`),
    ]);
    words.push(
      word(135, 174, '證券代號'),
      word(60, 180, '交易日期'),
      word(225, 180, '證券名稱'),
      word(323, 180, '摘要'),
      word(386, 180, '提出數額'),
      word(461, 180, '存入數額'),
      word(604, 180, '餘額'),
      word(729, 180, '備註'),
    );
    let y = 213;
    for (const r of rows.slice(p * perPage, (p + 1) * perPage)) {
      const [yy, mm, dd] = r.date.split('/');
      words.push(
        word(57, y, yy!),
        word(81, y, mm!),
        word(99, y, dd!),
        word(147, y, r.code),
        word(219, y, r.name),
        word(323, y, r.memo),
        ...(r.out !== undefined ? [word(446, y, comma(r.out), 'right')] : []),
        ...(r.in !== undefined ? [word(521, y, comma(r.in), 'right')] : []),
        word(653, y, comma(r.balance), 'right'),
      );
      y += 15;
    }
    pages.push(page(words, 31 + p));
  }
  return doc(pages);
}
