/**
 * /agents (AI 代理): connect your own AI agent to the ledger over MCP.
 *
 * Tokens for HTTP clients (made here, shown once, stored as a hash), setup
 * snippets for the common clients, the batches agents have written (each with
 * an undo button) and the recent tool calls. The tool layer is in src/mcp/.
 */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { DB } from '../db.js';
import { APP_DIR, ledgerHome } from '../paths.js';
import { agentBatches, DRAFT_TTL_MINUTES, openDrafts } from '../mcp/drafts.js';
import { listTokens, recentCalls } from '../mcp/tokens.js';
import { MCP_PATH, RATE_PER_MINUTE } from '../mcp/http.js';
import { esc } from './charts.js';
import { card, note } from './layout.js';
import { t, tc, tn } from '../i18n/index.js';

/**
 * A new token, held in memory for one page view. The POST that makes it
 * redirects to /agents?created=<nonce> (POST/redirect/GET, so a reload never
 * makes a second token); the nonce, not the token, is what lands in the URL and
 * the access log, and it works once.
 */
const fresh = new Map<string, { token: string; label: string; scope: string; at: number }>();

export function stashToken(token: string, label: string, scope: string): string {
  for (const [k, v] of fresh) if (Date.now() - v.at > 10 * 60_000) fresh.delete(k);
  const nonce = randomBytes(12).toString('hex');
  fresh.set(nonce, { token, label, scope, at: Date.now() });
  return nonce;
}

function takeToken(nonce: string | null): { token: string; label: string; scope: string } | null {
  if (!nonce) return null;
  const v = fresh.get(nonce);
  fresh.delete(nonce);
  return v && Date.now() - v.at <= 10 * 60_000 ? v : null;
}

function table(head: string[], rows: string[][], aligns: string[] = []): string {
  return (
    '<div class="wrap"><table><thead><tr>' +
    head.map((h, i) => `<th class="${aligns[i] === 'r' ? 'num' : ''}">${esc(h)}</th>`).join('') +
    '</tr></thead><tbody>' +
    rows.map((r) => '<tr>' + r.map((c, i) => `<td class="${aligns[i] === 'r' ? 'num' : ''}">${c}</td>`).join('') + '</tr>').join('') +
    '</tbody></table></div>'
  );
}

const pre = (text: string) =>
  `<pre style="white-space:pre-wrap;word-break:break-all;font-size:12px;background:var(--plane);border:1px solid var(--rule);border-radius:8px;padding:10px 12px;margin:6px 0 12px;user-select:all">${esc(text)}</pre>`;
const when = (iso: string | null) => (iso ? `<span class="tiny nb">${esc(iso.slice(0, 16).replace('T', ' '))}</span>` : '<span class="dim">—</span>');

/** What a client needs to start the stdio server against this ledger. */
export function stdioCommand(): { command: string; args: string[]; env: Record<string, string> } {
  return {
    command: join(APP_DIR, 'node_modules', '.bin', 'tsx'),
    args: [join(APP_DIR, 'src', 'mcp', 'stdio.ts')],
    env: { LEDGER_HOME: ledgerHome() },
  };
}

function snippets(token: string | null): string {
  const s = stdioCommand();
  const port = process.env.PORT ?? '4321';
  const url = `http://localhost:${port}${MCP_PATH}`;
  const tok = token ?? '<token>';
  const desktop = JSON.stringify({ mcpServers: { fenhao: { command: s.command, args: s.args, env: s.env } } }, null, 2);
  const desktopWrite = JSON.stringify({ mcpServers: { fenhao: { command: s.command, args: [...s.args, '--allow-write'], env: s.env } } }, null, 2);
  const q = (v: string) => (/^[\w@%+=:,./-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);
  return (
    `<h3>${t('Claude Desktop（本機，stdio）')}</h3>
     <p class="tiny dim">${t('貼進 <code>claude_desktop_config.json</code>（設定 → 開發者 → 編輯設定）。這樣是唯讀；要讓它提出記帳草稿，用第二段（多一個 <code>--allow-write</code>）。')}</p>
     ${pre(desktop)}${pre(desktopWrite)}
     <h3>Claude Code</h3>
     ${pre(`claude mcp add fenhao -e LEDGER_HOME=${q(s.env.LEDGER_HOME!)} -- ${q(s.command)} ${s.args.map(q).join(' ')}`)}
     ${pre(`claude mcp add --transport http fenhao ${url} --header ${q(`Authorization: Bearer ${tok}`)}`)}
     <h3>${t('其他 Streamable HTTP 客戶端（Cursor、ChatGPT 連接器、本機 LLM 工具）')}</h3>
     ${pre(`URL: ${url}\nHeader: Authorization: Bearer ${tok}`)}
     <p class="tiny dim">${t('從手機或其他機器連，要用 <code>HOST=0.0.0.0</code>（需要通行碼）或反向代理，網址換成那台機器的位址；\n       ChatGPT 之類雲端服務要連得到你的機器，必須另外架 HTTPS 通道，請先讀 docs/agents.md。')}</p>`
  );
}

export function agentsPage(db: DB, q: URLSearchParams): string {
  const created = takeToken(q.get('created'));
  const msg = q.get('error')
    ? note(`<b>${esc(q.get('error')!)}</b>`)
    : q.get('revoked')
      ? note(t('權杖已撤銷，用它的客戶端從現在起會被拒絕。'))
      : q.get('undone')
        ? note(t('第 {batch} 批已撤銷，刪除 {n} 筆。', { batch: esc(q.get('undone')!), n: esc(q.get('removed') ?? '0') }))
        : '';
  const createdCard = created
    ? card(
        t('新權杖：{label}（{scope}）', { label: esc(created.label), scope: created.scope === 'write' ? t('讀寫') : t('唯讀') }),
        `<p>${t('<b>只顯示這一次。</b>分毫只存它的雜湊值，離開這頁就再也看不到；弄丟了就撤銷、重做一個。')}</p>
         ${pre(created.token)}
         ${snippets(created.token)}`,
      )
    : '';

  const tokens = listTokens(db);
  const tokenCard = card(
    t('HTTP 權杖'),
    `<form method="post" action="/agents/token/create" class="entry">
       <div class="entry-grid">
         <label>${t('名稱')}<input name="label" maxlength="60" placeholder="${esc(t('例如 Claude Desktop、筆電上的 Cursor'))}" required></label>
         <label>${t('權限')}<select name="scope"><option value="read">${t('唯讀：查詢帳戶、交易、淨資產')}</option>
           <option value="write">${t('讀寫：另外可以提出記帳草稿（仍要你確認）')}</option></select></label>
       </div>
       <button type="submit">${t('建立權杖')}</button>
     </form>` +
      (tokens.length
        ? table(
            [t('名稱'), t('權限'), t('結尾'), t('建立（UTC）'), t('最後使用（UTC）'), ''],
            tokens.map((k) => [
              esc(k.label),
              k.scope === 'write' ? t('讀寫') : t('唯讀'),
              `<code>…${esc(k.hint)}</code>`,
              when(k.createdAt),
              when(k.lastUsedAt),
              k.revokedAt
                ? `<span class="dim tiny">${tc('token', '已撤銷 {date}', { date: esc(k.revokedAt.slice(0, 10)) })}</span>`
                : `<form method="post" action="/agents/token/revoke" style="display:inline"
                     data-confirm="${esc(t('撤銷「{label}」？用它的客戶端會立刻被拒絕。', { label: k.label }))}">
                     <input type="hidden" name="id" value="${k.id}"><button type="submit" class="rowact">${tc('token', '撤銷')}</button></form>`,
            ]),
          )
        : `<p class="dim tiny">${t('還沒有權杖。stdio（Claude Desktop、Claude Code 在本機啟動）不需要權杖。')}</p>`),
    t('給走 HTTP 的客戶端用（{path}）。只存雜湊值；每個權杖每分鐘最多 {n} 次請求', { path: esc(MCP_PATH), n: RATE_PER_MINUTE }),
  );

  const batches = agentBatches(db, null, 30);
  const batchCard = card(
    t('AI 寫入的批次'),
    batches.length
      ? table(
          ['#', t('時間（UTC）'), t('誰'), t('筆數'), ''],
          batches.map((b) => [
            String(b.batch_id),
            when(b.created_at),
            esc(b.by ?? ''),
            b.undone_at ? `<span class="dim">${b.rows}</span>` : `${b.remaining}${b.remaining !== b.rows ? ` <span class="dim tiny">/ ${b.rows}</span>` : ''}`,
            b.undone_at
              ? `<span class="dim tiny">${t('已撤銷 {date}', { date: esc(b.undone_at.slice(0, 10)) })}</span>`
              : b.remaining
                ? `<form method="post" action="/agents/undo" style="display:inline"
                     data-confirm="${esc(
                       b.kind === 'edit'
                         ? t('撤銷第 {batch} 批？這筆修改會還原成修改前的樣子。', { batch: b.batch_id })
                         : b.kind === 'delete'
                           ? t('撤銷第 {batch} 批？刪掉的 {n} 筆會原樣放回（同一個編號）。', { batch: b.batch_id, n: b.remaining })
                           : t('撤銷第 {batch} 批？會刪除這批仍在帳上的 {n} 筆（包括之後改過的）。', { batch: b.batch_id, n: b.remaining }),
                     )}">
                     <input type="hidden" name="batch" value="${b.batch_id}"><button type="submit" class="rowact">${t('撤銷')}</button></form>`
                : `<span class="dim tiny">${t('已全部刪除')}</span>`,
          ]),
          ['', '', '', 'r', ''],
        )
      : `<p class="dim tiny">${t('還沒有 AI 寫入過任何一筆。')}</p>`,
    t('每次確認的草稿是一批；撤銷：新增的刪掉、修改的還原、刪除的原樣放回；收付款人保留'),
  );

  const calls = recentCalls(db, 40);
  const pending = openDrafts(db);
  const callCard = card(
    t('最近的工具呼叫'),
    calls.length
      ? table(
          [t('時間（UTC）'), t('誰'), t('工具'), t('結果')],
          calls.map((c) => [
            when(c.at),
            esc(c.label),
            `<code>${esc(c.tool)}</code>`,
            c.status === 'ok' ? t('成功') : c.status === 'refused' ? `<span class="warnish">${t('拒絕')}</span>` : `<span class="neg">${t('錯誤')}</span>`,
          ]),
        )
      : `<p class="dim tiny">${t('還沒有呼叫紀錄。')}</p>`,
    t('只記誰、哪個工具、結果；不記參數與金額。') +
      (pending ? tn('目前有 {n} 份草稿等待確認（{ttl} 分鐘後失效）。', pending, { ttl: DRAFT_TTL_MINUTES }) : ''),
    undefined,
    calls.length > 15,
  );

  return `<h1>${t('AI 代理')}</h1>
    <p class="sub">${t('讓你自己的 AI（Claude Desktop、Claude Code、Cursor、ChatGPT、本機模型）透過 MCP 查帳，並在你同意後幫你記帳。\n      <b>AI 讀得到你的帳，但改不壞它：</b>寫入一律先產生草稿（用和記帳表單同一套規則驗證、什麼都不寫），你確認後才寫入；\n      每次寫入是一個可撤銷的批次，寫入時同一個交易裡跑基準驗證，驗證不過就整批取消。預設唯讀。')}</p>
    ${msg}${createdCard}
    <div class="grid g2">${tokenCard}${batchCard}</div>
    ${created ? '' : card(t('連線設定'), snippets(null), t('本機用 stdio 最簡單：不必開 HTTP、不需要權杖'))}
    ${callCard}`;
}
