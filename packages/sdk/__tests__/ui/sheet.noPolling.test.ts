import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';

test('the sheet reads once, then only on a push or the payer returning: no interval, no loop', async () => {
  const process = Bun.spawn(
    ['bun', fileURLToPath(new URL('../support/sheetNoPolling.tsx', import.meta.url))],
    { stdout: 'pipe', stderr: 'pipe' },
  );
  const [exit, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' });
  expect(stdout).toContain('Sheet without polling: passed');
}, 30_000);
