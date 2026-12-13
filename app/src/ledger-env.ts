/**
 * The ledger environment as a shell prefix, for a printed next step: a demo made
 * under LEDGER_HOME and/or LEDGER_DB and then started without them opens another
 * ledger (and another passcode, session secret, backups and exports).
 *
 * Each non-empty variable is repeated as given, quoted on its own; which one picks
 * the database stays db.ts's rule. '' when neither is set.
 */
export function ledgerEnvPrefix(env: NodeJS.ProcessEnv = process.env): string {
  const quote = (v: string) => (/^[A-Za-z0-9_./:@%+=,-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);
  return (['LEDGER_HOME', 'LEDGER_DB'] as const)
    .filter((k) => env[k])
    .map((k) => `${k}=${quote(env[k]!)} `)
    .join('');
}
