import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const includeExtendedE2e = process.env.OPENCLI_E2E === '1';
const includeAxChromeE2e = process.env.OPENCLI_AX_E2E === '1';

// Files that mutate module cache, globals, timers, or process state must stay isolated;
// pure adapter parser/command tests share worker module graphs for ~4-5x faster runs.
const NEEDS_ISOLATION_RE = /\b(?:vi\.(?:mock|doMock|resetModules|useFakeTimers|stubGlobal|stubEnv)|process\.(?:env|chdir|exitCode)|globalThis\s*[.[])|vi\.spyOn\s*\(\s*(?:process|console|globalThis|Date|Math)\b/;

function collectAdapterTestPartition(): { pure: string[]; isolated: string[] } {
  const clisDir = path.join(ROOT, 'clis');
  const pure: string[] = [];
  const isolated: string[] = [];

  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.test\.(?:js|ts)$/.test(entry.name)) {
        const rel = path.relative(ROOT, full).replace(/\\/g, '/');
        const src = fs.readFileSync(full, 'utf8');
        if (NEEDS_ISOLATION_RE.test(src)) {
          isolated.push(rel);
        } else {
          pure.push(rel);
        }
      }
    }
  };

  if (fs.existsSync(clisDir)) walk(clisDir);
  return { pure, isolated };
}

const adapterTests = collectAdapterTestPartition();

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['src/**/*.test.ts'],
          exclude: ['clis/**/*.test.{ts,js}'],
          sequence: { groupOrder: 0 },
        },
      },
      {
        test: {
          name: 'extension',
          pool: 'threads',
          include: ['extension/src/**/*.test.ts'],
          sequence: { groupOrder: 0 },
        },
      },
      {
        test: {
          name: 'adapter',
          pool: 'threads',
          isolate: false,
          include: adapterTests.pure,
          sequence: { groupOrder: 0 },
        },
      },
      ...(adapterTests.isolated.length > 0
        ? [{
            test: {
              name: 'adapter-isolated',
              pool: 'threads',
              isolate: true,
              include: adapterTests.isolated,
              sequence: { groupOrder: 0 },
            },
          }]
        : []),
      {
        test: {
          name: 'e2e-fixed-port',
          include: ['tests/e2e/browser-tabs.test.ts', 'tests/e2e/daemon-transport.test.ts'],
          fileParallelism: false,
          sequence: { groupOrder: 1 },
        },
      },
      {
        test: {
          name: 'e2e',
          include: [
            'tests/e2e/auth-contract.test.ts',
            'tests/e2e/local-commands.test.ts',
            'tests/e2e/management.test.ts',
            ...(includeAxChromeE2e ? ['tests/e2e/browser-ax-chrome.test.ts', 'tests/e2e/site-slots-chrome.test.ts'] : []),
            ...(process.env.OPENCLI_P0_E2E === '1' ? ['tests/e2e/browser-p0-chrome.test.ts'] : []),
            // Live sites require an authenticated browser; keep them out of offline E2E.
            //   OPENCLI_E2E=1 npx vitest run
            ...(includeExtendedE2e ? ['tests/e2e/browser-public.test.ts', 'tests/e2e/douban.test.ts', 'tests/e2e/article-download-pipeline.test.ts'] : []),
          ],
          sequence: { groupOrder: 2 },
        },
      },
      {
        test: {
          name: 'smoke',
          include: ['tests/smoke/**/*.test.ts'],
          sequence: { groupOrder: 3 },
        },
      },
    ],
  },
});
