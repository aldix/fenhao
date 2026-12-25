/** Local-only static export. Always build a fresh synthetic ledger, never accept one. */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import Database from 'better-sqlite3';
import { routePaths, entityUrls } from './crawl-paths.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');
/** The first story snapshot: the missing TWD 99 purchase. Public links point here. */
const ENTRY = 'statement-demo.html';
/** The invented entry the 記一筆 pages show, dated the household's last day. */
const LUNCH = { amount: '185', category: '飲食:餐廳', payee: 'Lucky Noodle House', date: '2026-11-06', comment: '午餐（示範）' };
const args = process.argv.slice(2);
const check = args.includes('--check');
const prefix = args.includes('--base-path') ? args[args.indexOf('--base-path') + 1]! : '/fenhao-demo/';
if (!/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(prefix)) throw new Error('Use a base path such as / or /fenhao-demo/');

/** Links to the published demo in a Markdown or HTML text, and those whose path is not exactly one of `files`. */
function demoLinks(text: string, files: string[]): { links: string[]; loose: string[] } {
  const links = [...text.matchAll(/https?:\/\/aldix\.github\.io\/fenhao-demo[^\s"'<>()]*/gi)].map(m => m[0]);
  const paths = new Set(files.map(file => `/fenhao-demo/${file}`));
  return { links, loose: links.filter(link => !paths.has(new URL(link).pathname)) };
}

/** A wrong link must fail in both forms a README uses; a query or fragment is fine. */
function testDemoLinks(): void {
  const site = 'https://aldix.github.io/fenhao-demo';
  for (const wrap of [(u: string) => `[x](${u})`, (u: string) => `<a href="${u}"><img src="x.png"></a>`]) {
    for (const [tail, ok] of [['/spending.html', true], ['/spending.html?a=1', true], ['/spending.html#top', true],
      ['/spending.html/extra', false], ['/spending.html%20', false], ['/spending.htmlx', false], ['/page-16.html', false], ['/', false], ['', false]] as const) {
      const { links, loose } = demoLinks(wrap(site + tail), ['spending.html']);
      if (links.length !== 1 || links[0] !== site + tail || (loose.length === 0) !== ok) throw new Error(`Demo link check is wrong about ${wrap(site + tail)}`);
    }
  }
}

/**
 * Controls become spans (static-demo-html.py), so the two entry forms get back the
 * look the input and :checked rules gave them. Other pages' filters stay plain text.
 */
const FORM_CSS = `
/* Static export only: entry forms as filled-in pictures of themselves. */
.entry-grid .demo-field,.quick .f>.demo-field{display:block;min-height:1.5em;box-sizing:content-box;font-size:15px;padding:9px 11px;border:1px solid var(--rule);border-radius:9px;background:var(--surface);color:var(--ink)}
.quick .f>.demo-field{font-size:17px;padding:11px 12px;border-radius:10px}
.q-amount .demo-field{flex:1;font-size:34px;font-weight:600;padding:6px 0;color:var(--bad)}
.seg-btn .demo-checkbox,.q-seg .demo-checkbox,.q-chip .demo-checkbox{display:none}
.seg-btn span,.q-seg span,.q-chip span{cursor:default}
.seg-btn .demo-checkbox[aria-label=已選]+span,.q-seg .demo-checkbox[aria-label=已選]+span,.q-chip .demo-checkbox[aria-label=已選]+span{background:var(--ink);color:var(--plane);border-color:var(--ink);font-weight:600}
/* The example is an expense, so only the expense categories show, as in the app. */
.quick .q-only-income{display:none}
.quick-wrap .quick{align-items:stretch;flex-wrap:nowrap}
.quick .demo-field:empty{display:none}
.demo-nosave{margin:0 0 4px;font-size:15px}
.demo-nosave~strong{display:block;margin-top:12px}
`;

async function main(): Promise<void> {
  testDemoLinks();
  const root = mkdtempSync(join(tmpdir(), 'fenhao-static-'));
  const home = mkdtempSync(join(tmpdir(), 'fenhao-story-'));
  const controller = new AbortController();
  const localFetch: typeof fetch = (input, init) => fetch(input, { ...init, signal: controller.signal });
  let server: ReturnType<typeof spawn> | undefined;
  const staticServers = new Set<ReturnType<typeof createServer>>();
  let complete = false;
  let interrupted = false;
  let cleaning: Promise<void> | undefined;
  const cleanup = () => cleaning ??= (async () => {
    controller.abort();
    for (const s of staticServers) {
      s.closeAllConnections();
      await new Promise<void>(resolve => s.close(() => resolve()));
    }
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      const child = server;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        child.kill('SIGTERM');
      });
    }
    rmSync(home, { recursive: true, force: true });
    if (!complete || interrupted || check) rmSync(root, { recursive: true, force: true });
  })();
  const onInterrupt = () => { interrupted = true; void cleanup().then(() => process.exit(130)); };
  const onTerminate = () => { interrupted = true; void cleanup().then(() => process.exit(143)); };
  process.on('SIGINT', onInterrupt); process.on('SIGTERM', onTerminate);
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, FENHAO_OFFLINE: '1', HOST: '127.0.0.1' };
    for (const key of ['LEDGER_HOME', 'LEDGER_DB', 'BACKUP_DIR', 'LEDGER_PASSCODE']) delete env[key];
    const { buildStatementStory } = await import('./demo-statement.js');
    await buildStatementStory(home);
    const story = JSON.parse(readFileSync(join(home, 'story.json'), 'utf8')) as { accountId: number; last4: string; file: string; category: string };
    // PORT=0: the server binds a free port itself and prints it. Reserving one
    // here and handing it over left a window in which another process could take it.
    server = spawn(process.execPath, ['--import', 'tsx', 'src/web/server.ts'], { cwd: APP, env: { ...env, LEDGER_HOME: home, PORT: '0' }, stdio: 'pipe' });
    let log = '';
    server.stdout?.on('data', b => { log += String(b); });
    server.stderr?.on('data', b => { log += String(b); });
    let port = 0;
    for (let attempt = 0; ; attempt++) {
      port ||= Number(/http:\/\/localhost:(\d+)/.exec(log)?.[1] ?? 0);
      if (port) {
        try { const response = await localFetch(`http://127.0.0.1:${port}`); if (response.status === 200) break; } catch { /* booting */ }
      }
      if (attempt >= 100 || server.exitCode !== null) throw new Error(`Local demo did not start: ${log}`);
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    const base = `http://127.0.0.1:${port}`;
    console.log(`Static capture ready: ${JSON.stringify({ root, home, port, pid: server.pid })}`);
    // Menu pages the synthetic household has something to show on. Left out: pages it has
    // no data for (/pension) and forms or setup (/import, /export, /agents, /roles,
    // /settings, /prices). /new and /quick are in, filled with LUNCH.
    const selected = new Set(['/', '/new', '/quick', '/structured', '/accounts', '/transactions', '/portfolio', '/recurring', '/spending', '/report', '/cards',
      '/curve', '/allocation', '/bonds', '/income', '/loans', '/property', '/insurance', '/health', '/xray', '/tax']);
    const paths = [...routePaths().filter(p => selected.has(p)), ...(await entityUrls(join(home, 'ledger.sqlite'))).filter(p => p.startsWith('/account?id='))];
    if (paths.filter(p => selected.has(p)).length !== selected.size) throw new Error('A selected route is missing');
    const raw = join(home, 'static-source'); mkdirSync(raw);
    const pages: Array<{ url: string; source: string; file: string }> = [];
    // Pages a README or post may link to keep their name when captures are added.
    const STABLE: Record<string, string> = { '/': 'index.html', '/story/before': ENTRY, '/spending': 'spending.html',
      '/recurring': 'recurring.html', '/curve': 'net-worth.html', '/portfolio': 'investments.html', '/health': 'health.html',
      '/structured': 'structured.html', '/new': 'entry.html', '/quick': 'quick.html', '/entry/after': 'entry-saved.html' };
    async function capture(url: string, request = url): Promise<void> {
      const response = await localFetch(base + request, { redirect: 'error' });
      if (response.status !== 200) throw new Error(`Capture ${url}: ${response.status}`);
      const html = await response.text();
      if (/\b(?:NaN|Infinity)\b/.test(html)) throw new Error(`Invalid figure on ${url}`);
      const file = STABLE[url] ?? `page-${pages.length}.html`;
      const source = join(raw, file); writeFileSync(source, html);
      pages.push({ url, source, file });
    }
    // The same lunch on both forms; after every other capture it is saved for real.
    const ledgerFile = join(home, 'ledger.sqlite');
    const cardA = (() => {
      const db = new Database(ledgerFile, { readonly: true });
      try {
        return {
          account: (db.prepare("SELECT id FROM accounts WHERE name = 'Card A 信用卡'").get() as { id: number }).id,
          payee: (db.prepare('SELECT id FROM payees WHERE name = ?').get(LUNCH.payee) as { id: number }).id,
        };
      } finally { db.close(); }
    })();
    const lunch = { type: 'expense', ...LUNCH };
    const filled: Record<string, string> = {
      '/new': `/new?${new URLSearchParams({ ...lunch, account: String(cardA.account) })}`,
      '/quick': `/quick?${new URLSearchParams({ t: 'expense', a: String(cardA.account), ...LUNCH })}`,
    };
    for (const path of paths) await capture(path, filled[path]);
    const upload = new FormData();
    upload.append('file', new Blob([readFileSync(join(home, story.file))]), story.file);
    upload.append('account', String(story.accountId));
    const response = await localFetch(base + '/import/statement/upload', { method: 'POST', redirect: 'manual', body: upload });
    const location = response.headers.get('location') ?? '';
    const sid = /s=([0-9a-f]{16})/.exec(location)?.[1];
    if (response.status !== 303 || !sid) throw new Error('Story upload failed');
    await capture('/story/before', location);
    const committed = await localFetch(base + '/import/statement/commit', { method: 'POST', redirect: 'manual', body: new URLSearchParams({ s: sid, [`acct_${story.last4}`]: String(story.accountId), take: '2', cat_2: story.category }) });
    const done = committed.headers.get('location') ?? '';
    const batch = /done=(\d+)/.exec(done)?.[1];
    if (committed.status !== 303 || !batch) throw new Error('Story commit failed');
    await capture('/story/after', done);
    const undone = await localFetch(base + '/import/statement/undo', { method: 'POST', redirect: 'manual', body: new URLSearchParams({ batch, back: location }) });
    const undoneAt = undone.headers.get('location') ?? '';
    if (undone.status !== 303 || !/undone=/.test(undoneAt)) throw new Error('Story undo failed');
    // The page the undo lands on, with its 「已撤銷第 1 批」, not a plain re-view.
    await capture('/story/undone', undoneAt);
    // Last, so no other page shows it: save the lunch through the form's own route.
    const entered = await localFetch(base + '/new', { method: 'POST', redirect: 'manual', body: new URLSearchParams({
      type: 'expense', date: LUNCH.date, amount: LUNCH.amount, accountId: String(cardA.account), categoryName: LUNCH.category,
      payeeId: String(cardA.payee), comment: LUNCH.comment }) });
    if (entered.status !== 303 || entered.headers.get('location') !== `/new?saved=${cardA.account}`) throw new Error('Saving the example entry failed');
    await capture('/entry/after', '/transactions');
    for (const readme of ['README.md', 'README.en.md']) {
      const { links, loose } = demoLinks(readFileSync(join(APP, '..', readme), 'utf8'), Object.values(STABLE));
      if (!links.length) throw new Error(`${readme} has no demo link`);
      if (loose.length) throw new Error(`${readme} links to ${loose.join(', ')}, not a demo page with a fixed name`);
    }
    // Export no runtime code, manifests, ledger files, passwords, staging or audit logs.
    const css = readFileSync(join(APP, 'src/web/static/app.css'), 'utf8');
    if (/@import|url\s*\(/i.test(css)) throw new Error('Review stylesheet resource references before export');
    for (const exportPrefix of check ? ['/', '/fenhao-demo/'] : [prefix]) {
      const output = join(root, exportPrefix.slice(1)); mkdirSync(join(output, 'assets'), { recursive: true });
      writeFileSync(join(output, 'assets/app.css'), css.replaceAll('form.quick', '.quick-wrap .quick') + FORM_CSS + '\n/* Static export only: retain navigation layout without active links. */\na[aria-disabled]{opacity:.45;cursor:default}\n.demo-nav{display:flex;flex-wrap:wrap;gap:8px 12px;margin-top:6px}\n.demo-nav a{text-decoration:underline}\n.demo-nav span{color:var(--muted)}\n.note .sub{margin:8px 0 0}\n.demo-repo{margin:8px 0 0}\n.demo-repo a{text-decoration:underline;font-weight:600}\n');
      const manifest = join(raw, 'manifest.json'); writeFileSync(manifest, JSON.stringify({ output, prefix: exportPrefix, pages, exportedAt: new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC' }));
      const converted = spawnSync('python3', ['-I', '-E', 'scripts/static-demo-html.py', manifest], { cwd: APP, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8' } });
      if (converted.status !== 0) throw new Error(converted.stderr || converted.stdout);
      console.log(converted.stdout.trim());
      // Serve exactly the generated files to verify browser-style absolute subpath URLs.
      const files = new Map(pages.map(p => [exportPrefix + p.file, join(output, p.file)]));
      files.set(exportPrefix + 'assets/app.css', join(output, 'assets/app.css'));
      const staticServer = createServer((req, res) => {
        const file = files.get(req.url ?? '');
        if (req.method !== 'GET' || !file) { res.writeHead(404); res.end(); return; }
        res.end(readFileSync(file));
      });
      staticServers.add(staticServer);
      await new Promise<void>(resolve => staticServer.listen(0, '127.0.0.1', resolve));
      try {
        const a = staticServer.address(); if (!a || typeof a === 'string') throw new Error('No static port');
        for (const url of files.keys()) {
          if ((await localFetch(`http://127.0.0.1:${a.port}${url}`)).status !== 200) throw new Error(`Broken static URL: ${url}`);
        }
        // A reader landing on the overview reaches the curve, the allocation and the
        // monthly income and spending in one click, through the banner alone.
        const overview = await (await localFetch(`http://127.0.0.1:${a.port}${exportPrefix}index.html`)).text();
        for (const [label, title] of [['淨值曲線', '淨值曲線'], ['資產配置', '資產配置'], ['收支分析', '收支分析']] as const) {
          const href = new RegExp(`<div class="demo-nav">.*?<a href="([^"]+)">${label}</a>`).exec(overview)?.[1];
          if (!href || !files.has(href)) throw new Error(`Overview banner has no link to ${label}`);
          const page = await (await localFetch(`http://127.0.0.1:${a.port}${href}`)).text();
          if (!page.includes(`<title>${title} · 分毫</title>`)) throw new Error(`${href} is not the ${title} page`);
        }
        // Every captured menu page is a live link in the overview's menu, and the
        // number on 週期 is the number of postings its page lists as due.
        const menu = /<nav\b.*?<\/nav>/s.exec(overview)?.[0] ?? '';
        const menuLink = (file: string) => new RegExp(`<a href="${exportPrefix}${file}"[^>]*>(.*?)</a>`).exec(menu)?.[1];
        for (const { url, file } of pages) {
          if (selected.has(url) && url !== '/' && !menuLink(file)) throw new Error(`Overview menu has no link to ${url}`);
        }
        const recurring = pages.find(p => p.url === '/recurring')!.file;
        const badge = /<span class="navdot">(\d+)<\/span>/.exec(menuLink(recurring) ?? '')?.[1];
        const recurringHtml = await (await localFetch(`http://127.0.0.1:${a.port}${exportPrefix}${recurring}`)).text();
        // 該過帳了（8 筆）, or 該過帳了（7 筆已到期、1 筆快到期）, or 快到期了（1 筆）.
        const due = /<h2>(?:該過帳了|快到期了)（([^）]+)）/.exec(recurringHtml)?.[1]?.match(/\d+/g)?.reduce((n, x) => n + Number(x), 0);
        if (!due || Number(badge) !== due) throw new Error(`Menu shows ${badge} due postings, the 週期 page ${due}`);
        // Dropping the delete buttons and their instructions leaves the facts beside them:
        // how many postings are listed out of how many, and how many entries each one wrote.
        const posted = /<section class="card" id="posted">.*?<\/section>/s.exec(recurringHtml)?.[0] ?? '';
        const rows = posted.match(/<tr\b/g)?.length ?? 0;
        const ledger = new Database(join(home, 'ledger.sqlite'), { readonly: true });
        const all = (ledger.prepare('SELECT COUNT(*) AS n FROM (SELECT DISTINCT from_bill, date FROM transactions WHERE from_bill IS NOT NULL)').get() as { n: number }).n;
        ledger.close();
        if (!posted.includes(`這裡列最近 ${rows - 1} 次，總共過帳過 ${all} 次`)) throw new Error(`週期 does not say it lists ${rows - 1} of ${all} postings`);
        for (const url of ['/recurring', '/bonds', '/income', '/structured']) {
          const page = pages.find(p => p.url === url)!;
          const html = await (await localFetch(`http://127.0.0.1:${a.port}${exportPrefix}${page.file}`)).text();
          const counts = (text: string) => (text.match(/這次(?:過帳|入帳)寫了 \d+ 筆/g) ?? []).join();
          if (!counts(html) || counts(html) !== counts(readFileSync(page.source, 'utf8'))) throw new Error(`${url} lost the entry counts of its postings`);
          const left = /會一起刪|可以刪掉|可以整組刪掉|刪掉的是|刪掉後|兩個小鍵/.exec(html)?.[0];
          if (left) throw new Error(`${url} still explains a button it does not have: ${left}`);
        }
        // Both forms show the lunch and nothing to press; only the list saved after them has it.
        const textOf = async (url: string) => (await (await localFetch(`http://127.0.0.1:${a.port}${exportPrefix}${STABLE[url]}`)).text()).replace(/<[^>]+>/g, ' ');
        for (const url of ['/new', '/quick']) {
          const text = await textOf(url);
          for (const value of [LUNCH.amount, LUNCH.payee, LUNCH.date, LUNCH.comment]) if (!text.includes(value)) throw new Error(`${url} is not filled in: ${value}`);
          // The save request below is built separately, so the type, account and category are checked as chosen here.
          const form = readFileSync(join(output, STABLE[url]!), 'utf8');
          const chosen = (label: string) => new RegExp(`aria-label="已選">✓</span>(?:<span>)?\\s*${label}<`).test(form);
          const field = (value: string) => form.includes(`<span class="demo-field">${value}</span>`);
          if (!chosen('支出') || chosen('收入')) throw new Error(`${url} does not show an expense`);
          if (!field('Card A 信用卡（TWD）')) throw new Error(`${url} does not show the card`);
          if (url === '/new' ? !field(LUNCH.category) : !chosen(LUNCH.category.split(':')[1]!)) throw new Error(`${url} does not show the category`);
          const left = /按 Enter|儲存修改|點一下就帶入|轉入帳戶|投資交易明細|整理選單/.exec(text)?.[0];
          if (left) throw new Error(`${url} still offers ${left}`);
        }
        const firstRow = /<tbody>\s*<tr\b.*?<\/tr>/s.exec(readFileSync(join(output, STABLE['/entry/after']!), 'utf8'))?.[0] ?? '';
        for (const value of [`-${LUNCH.amount}`, LUNCH.payee, LUNCH.comment]) if (!firstRow.includes(value)) throw new Error(`The saved entry is not the first row: ${value}`);
        const others = pages.filter(p => !['/new', '/quick', '/entry/after'].includes(p.url) && readFileSync(join(output, p.file), 'utf8').includes(LUNCH.comment));
        if (others.length) throw new Error(`The example entry leaked into ${others[0]!.url}`);
        // The notes on the 結構型 page tell apart: one safe, one near its conversion price.
        const notes = await textOf('/structured');
        for (const value of ['DEMO-FCN-A', 'DEMO-FCN-B', 'DEMO-RA-1', '安全', '接近轉換價']) if (!notes.includes(value)) throw new Error(`/structured does not show ${value}`);
        // A reader landing on the stable entry walks the story through the banner
        // links alone, and the difference they see goes 99 → 0 → 99.
        let at = exportPrefix + ENTRY;
        for (const [n, link, difference] of [[1, '2. 補記後對上', '99'], [2, '3. 撤銷', '0'], [3, '', '99']] as const) {
          const response = await localFetch(`http://127.0.0.1:${a.port}${at}`);
          const html = await response.text();
          if (response.status !== 200 || !html.includes(`第 ${n} 張（共 3 張）`)) throw new Error(`${at} is not story snapshot ${n}`);
          const shown = /<div class="tile-label">差額<\/div><div class="tile-num [a-z]+">([^<]+)<\/div>/.exec(html)?.[1];
          if (shown !== difference) throw new Error(`Snapshot ${n} shows difference ${shown}, expected ${difference}`);
          if (!link) break;
          const next = new RegExp(`<div class="demo-nav">.*?<a href="([^"]+)">${link}</a>`).exec(html)?.[1];
          if (!next || !files.has(next)) throw new Error(`Snapshot ${n} has no banner link to ${link}`);
          at = next;
        }
      } finally { await new Promise<void>((resolve, reject) => staticServer.close(e => e ? reject(e) : resolve())); staticServers.delete(staticServer); }
    }
    writeFileSync(join(root, '.nojekyll'), '');
    writeFileSync(join(root, 'README.txt'), 'Synthetic Fenhao static demo. No ledger or server required. Serve this directory locally. No publication has occurred.\n');
    complete = true;
    console.log(check ? 'Root and subpath static exports passed; artifacts will be removed.' : `Static demo root: ${root}\nLocal preview: python3 -m http.server 4400 --bind 127.0.0.1 --directory '${root}'\nOpen http://127.0.0.1:4400${prefix}index.html (story: ${prefix}${ENTRY})\nRemove this generated directory after review. Nothing was published.`);
  } finally {
    await cleanup();
    process.off('SIGINT', onInterrupt); process.off('SIGTERM', onTerminate);
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
