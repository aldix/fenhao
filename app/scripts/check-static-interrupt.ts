/** Interrupt the real exporter after its local server is ready; no fake cleanup. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const APP = join(dirname(fileURLToPath(import.meta.url)), '..');

export async function checkStaticInterrupt(env: NodeJS.ProcessEnv): Promise<void> {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/export-static-demo.ts', '--check'], { cwd: APP, env, stdio: 'pipe' });
    let output = '';
    let marker: { root: string; home: string; port: number; pid: number } | undefined;
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.on('error', reject);
        child.on('exit', resolve);
        child.stdout.on('data', b => {
          output += String(b);
          if (!marker) {
            const match = /Static capture ready: (\{[^\n]+\})/.exec(output);
            if (match) { marker = JSON.parse(match[1]!); child.kill(signal); }
          }
        });
        child.stderr.on('data', b => { output += String(b); });
      });
      assert(marker, output);
      assert.equal(code, signal === 'SIGINT' ? 130 : 143, output);
      assert(!existsSync(marker.home), `${signal}: synthetic ledger left behind`);
      assert(!existsSync(marker.root), `${signal}: output left behind`);
      assert.throws(() => process.kill(marker!.pid, 0), (e: NodeJS.ErrnoException) => e.code === 'ESRCH');
      await assert.rejects(fetch(`http://127.0.0.1:${marker.port}/`, { signal: AbortSignal.timeout(2000) }));
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      if (marker) {
        // Cleanup even on a failed assertion; these paths came from this child only.
        try { process.kill(marker.pid, 'SIGKILL'); } catch { /* already stopped */ }
        rmSync(marker.home, { recursive: true, force: true });
        rmSync(marker.root, { recursive: true, force: true });
      }
    }
  }
  console.log('  ✓ SIGINT and SIGTERM remove both temporary directories and stop the local server');
}
