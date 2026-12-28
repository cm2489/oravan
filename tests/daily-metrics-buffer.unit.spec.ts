import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// scripts/daily-metrics.mjs runs main() on import, so this reads its source.
// On 2026-12-27 the digest crashed with `spawnSync gh ENOBUFS`: the pinned
// digest issue's comment history (read whole by `gh issue view --json
// comments`) passed Node's 1 MiB default maxBuffer. Every gh/execFileSync
// call in the script must carry an explicit, large buffer.
const src = readFileSync(join(process.cwd(), 'scripts/daily-metrics.mjs'), 'utf8');

test('the digest raises the gh output buffer well past 1 MiB', () => {
  const m = src.match(/const GH_MAX_BUFFER = ([0-9* ]+);/);
  expect(m, 'GH_MAX_BUFFER constant').not.toBeNull();
  const bytes = Function(`return ${m![1]}`)() as number;
  expect(bytes).toBeGreaterThanOrEqual(64 * 1024 * 1024);
});

test('every execFileSync call in the digest passes maxBuffer', () => {
  const calls = [...src.matchAll(/execFileSync\(([^)]*)\)/g)].map((c) => c[1]);
  expect(calls.length).toBeGreaterThan(0);
  for (const args of calls) expect(args).toContain('maxBuffer');
});
