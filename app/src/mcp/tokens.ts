/**
 * Who an MCP request is, and the record of what it did.
 *
 * Two kinds of principal:
 *   - `stdio`: the local user running `npm run mcp` (Claude Desktop, Claude Code
 *     and other clients that start the server as a child process). It has the
 *     file-system rights of that user anyway; writing is still off unless the
 *     process was started with `--allow-write`.
 *   - `token:<id>`: an HTTP client on `/mcp` presenting a bearer token made on
 *     the AI 代理 page, with scope `read` or `write`.
 *
 * Tokens are 32 random bytes (`fh_` + base64url). Only their SHA-256 is stored.
 * A slow hash (scrypt, argon2) protects low-entropy secrets such as passwords
 * from offline guessing; a 256-bit random token cannot be guessed either way,
 * and a plain hash can be looked up by an index in one step, where a salted slow
 * hash would have to be computed against every row on every request (and would
 * hand anyone who can reach /mcp a cheap way to burn CPU).
 */
import { createHash, randomBytes } from 'node:crypto';
import type { DB } from '../db.js';
import { t } from '../i18n/index.js';

export interface Principal {
  /** 'stdio' or 'token:<id>'. Drafts and agent batches are bound to it. */
  id: string;
  label: string;
  canWrite: boolean;
  transport: 'stdio' | 'http';
}

export type Scope = 'read' | 'write';

export const TOKEN_PREFIX = 'fh_';

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export interface TokenRow {
  id: number;
  label: string;
  scope: Scope;
  hint: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export function createToken(db: DB, label: string, scope: Scope): { ok: true; token: string; id: number } | { ok: false; error: string } {
  const l = label.trim();
  if (!l) return { ok: false, error: t('請替這個權杖取個名字（例如「Claude Desktop」），之後才認得出是誰在用') };
  if (l.length > 60) return { ok: false, error: t('名稱太長') };
  if (scope !== 'read' && scope !== 'write') return { ok: false, error: t('權限只能是唯讀或讀寫') };
  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const id = Number(
    db
      .prepare('INSERT INTO agent_tokens (label, scope, token_hash, hint, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(l, scope, hashToken(token), token.slice(-4), new Date().toISOString()).lastInsertRowid,
  );
  return { ok: true, token, id };
}

export function listTokens(db: DB): TokenRow[] {
  return (
    db
      .prepare('SELECT id, label, scope, hint, created_at, last_used_at, revoked_at FROM agent_tokens ORDER BY revoked_at IS NOT NULL, id DESC')
      .all() as Array<{ id: number; label: string; scope: Scope; hint: string; created_at: string; last_used_at: string | null; revoked_at: string | null }>
  ).map((r) => ({ id: r.id, label: r.label, scope: r.scope, hint: r.hint, createdAt: r.created_at, lastUsedAt: r.last_used_at, revokedAt: r.revoked_at }));
}

export function revokeToken(db: DB, id: number): { ok: boolean; error?: string } {
  const r = db.prepare('UPDATE agent_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(new Date().toISOString(), id);
  return r.changes ? { ok: true } : { ok: false, error: t('找不到這個權杖，或已經撤銷了') };
}

/** The principal behind an `Authorization: Bearer ...` header, or null. */
export function authenticate(db: DB, header: string | undefined): Principal | null {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  if (!m || !m[1]!.startsWith(TOKEN_PREFIX)) return null;
  const row = db
    .prepare('SELECT id, label, scope FROM agent_tokens WHERE token_hash = ? AND revoked_at IS NULL')
    .get(hashToken(m[1]!)) as { id: number; label: string; scope: Scope } | undefined;
  if (!row) return null;
  db.prepare('UPDATE agent_tokens SET last_used_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
  return { id: `token:${row.id}`, label: row.label, canWrite: row.scope === 'write', transport: 'http' };
}

/** The stdio principal: the local user, read-only unless started with --allow-write. */
export function stdioPrincipal(allowWrite: boolean): Principal {
  return { id: 'stdio', label: allowWrite ? t('stdio（可寫入）') : 'stdio', canWrite: allowWrite, transport: 'stdio' };
}

export type CallStatus = 'ok' | 'error' | 'refused';

/** One line per tool call: who, which tool, how it ended. No arguments, no amounts. */
export function logCall(db: DB, p: Principal, tool: string, status: CallStatus): void {
  db.prepare('INSERT INTO agent_calls (at, principal, label, transport, tool, status) VALUES (?, ?, ?, ?, ?, ?)').run(
    new Date().toISOString(),
    p.id,
    p.label,
    p.transport,
    tool,
    status,
  );
  // Kept to the last 90 days: it answers "what has an agent been doing lately".
  if (Math.random() < 0.02) db.prepare("DELETE FROM agent_calls WHERE at < datetime('now', '-90 days')").run();
}

export interface CallRow {
  at: string;
  principal: string;
  label: string;
  transport: string;
  tool: string;
  status: CallStatus;
}

export function recentCalls(db: DB, limit = 50): CallRow[] {
  return db.prepare('SELECT at, principal, label, transport, tool, status FROM agent_calls ORDER BY id DESC LIMIT ?').all(limit) as CallRow[];
}
