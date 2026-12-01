/**
 * `FENHAO_OFFLINE=1`: never touch the network.
 *
 * For the demo ledger, CI and screenshots. Quotes, rates and dividend
 * announcements all come from public endpoints; in offline mode every fetch
 * fails immediately with a clear message instead, so a test can never pass or
 * fail because of what some exchange returned that day.
 */
export function offline(): boolean {
  const v = process.env.FENHAO_OFFLINE ?? '';
  return v !== '' && v !== '0' && v.toLowerCase() !== 'false';
}

/** Replace `fetch` with one that refuses, when offline. Idempotent. */
export function blockNetworkIfOffline(): void {
  if (!offline()) return;
  globalThis.fetch = (async (input: unknown) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : '(request)';
    throw new Error(`FENHAO_OFFLINE is set: refusing to fetch ${url}`);
  }) as typeof fetch;
}
