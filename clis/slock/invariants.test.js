// invariants.test.js — Consolidated single-pass drift checks for clis/slock.
//
// Reads all non-test clis/slock/*.js files once and verifies:
//   1. Split-origin API base (SLOCK_API_BASE, no hardcoded '/api/...' literals)
//   2. Server override resolution via authHeadersFragment (no hand-rolled sid copies)
//   3. No raw `${...}` interpolation inside quoted detail:/where: error envelopes
//   4. Short-id resolution via resolveShortIdFragment (while keeping --after anchor flow)
//   5. Persistent siteSession on every cookie/browser slock command

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { getRegistry } from '@jackwener/opencli/registry';

const DIR = path.dirname(fileURLToPath(import.meta.url));

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
}

const SLOCK_FILES = readdirSync(DIR)
  .filter((f) => f.endsWith('.js') && !f.endsWith('.test.js'))
  .sort()
  .map((name) => {
    const src = readFileSync(path.join(DIR, name), 'utf8');
    return { name, src, noComments: stripComments(src) };
  });

const RAW_INTERPOLATION = /\$\{(?!SLOCK_API_BASE\})/;

function quotedSpans(line) {
  const spans = [];
  let i = 0;
  while (i < line.length) {
    const escapedTick = line[i] === '\\' && line[i + 1] === '`';
    if (!escapedTick && line[i] !== "'" && line[i] !== '"' && line[i] !== '`') {
      i += 1;
      continue;
    }
    const close = escapedTick ? '\\`' : line[i];
    let j = i + (escapedTick ? 2 : 1);
    let span = '';
    while (j < line.length) {
      if (close === '\\`' && line[j] === '\\' && line[j + 1] === '`') break;
      if (line[j] === '\\') { span += line.slice(j, j + 2); j += 2; continue; }
      if (close !== '\\`' && line[j] === close) break;
      span += line[j]; j += 1;
    }
    spans.push(span);
    i = j + close.length;
  }
  return spans;
}

function findRawErrorDetailOffenders(noComments) {
  const offenders = [];
  for (const line of noComments.split('\n')) {
    if (!/\b(detail|where)\s*:/.test(line)) continue;
    for (const span of quotedSpans(line)) {
      if (RAW_INTERPOLATION.test(span)) offenders.push(`raw interpolation in: ${span.slice(0, 60)}`);
    }
  }
  return offenders;
}

describe('slock adapter invariants', () => {
  it('routes all fetches through absolute SLOCK_API_BASE with no hardcoded "/api/..." literals', async () => {
    const offenders = [];
    for (const { name, noComments } of SLOCK_FILES) {
      if (name === 'shared.js') continue;
      const hits = noComments.match(/(['"`])\/api\//g) || [];
      if (hits.length) offenders.push(`${name} (${hits.length} hardcoded '/api/...' literal${hits.length === 1 ? '' : 's'})`);
    }
    expect(offenders).toEqual([]);

    const { SLOCK_API_BASE } = await import('./shared.js');
    expect(SLOCK_API_BASE.startsWith('https://')).toBe(true);
    expect(SLOCK_API_BASE.endsWith('/api')).toBe(true);
  });

  it('routes X-Server-Id and /servers/ resolution through authHeadersFragment', () => {
    const offenders = [];
    for (const { name, noComments } of SLOCK_FILES) {
      if (name === 'in-page.js' || name === 'shared.js') continue;
      if (/let\s+sid\s*=[^;]*;\s*if\s*\(\s*!\s*sid\s*\)/s.test(noComments)) {
        offenders.push(`${name} (inline \`let sid = ...; if (!sid)\` copy)`);
      }
      if (/['"]x-server-id['"]\s*:/.test(noComments)) {
        offenders.push(`${name} (hand-crafted 'x-server-id' header in source)`);
      }
      if (
        name !== 'server-use.js'
        && name !== 'server-list.js'
        && name !== 'unread-summary.js'
        && /\/servers\//.test(noComments)
        && !/authHeadersFragment/.test(noComments)
      ) {
        offenders.push(`${name} touches /servers/ without authHeadersFragment`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('forbids raw ${...} interpolation inside quoted detail:/where: error envelopes', () => {
    const offenders = [];
    for (const { name, noComments } of SLOCK_FILES) {
      for (const hit of findRawErrorDetailOffenders(noComments)) {
        offenders.push(`${name} → ${hit}`);
      }
    }
    expect(offenders).toEqual([]);

    // Self-check against vulnerable and safe patterns.
    expect(findRawErrorDetailOffenders("return { detail: 'no channel matches ${channel}' };").length).toBeGreaterThan(0);
    expect(findRawErrorDetailOffenders('return { detail: "bad ${x}" };').length).toBeGreaterThan(0);
    expect(findRawErrorDetailOffenders('return { detail: \\`no channel matches ${channel}\\` };').length).toBeGreaterThan(0);
    expect(findRawErrorDetailOffenders("return { detail: 'no channel matches ' + ${JSON.stringify(channel)} };")).toEqual([]);
    expect(findRawErrorDetailOffenders("return { where: '${SLOCK_API_BASE}/channels/' };")).toEqual([]);
    expect(findRawErrorDetailOffenders("return { detail: 'short id \"' + ${shortIdVar} + '\" not found' };")).toEqual([]);
  });

  it('centralizes short-id resolution in resolveShortIdFragment while preserving --after anchor lookup', () => {
    const offenders = [];
    for (const { name, noComments } of SLOCK_FILES) {
      if (name === 'in-page.js' || name === 'shared.js') continue;
      if (/(?<![=!])=\s*cxd\.targetMessageId/.test(noComments)) {
        offenders.push(`${name} (assigns from cxd.targetMessageId — should call resolveShortIdFragment)`);
      }
    }
    expect(offenders).toEqual([]);

    for (const consumer of ['message-read.js', 'message-send.js', 'task-convert.js']) {
      const entry = SLOCK_FILES.find((f) => f.name === consumer);
      expect(entry?.src, `${consumer} missing resolveShortIdFragment`).toMatch(/resolveShortIdFragment/);
    }

    const messageRead = SLOCK_FILES.find((f) => f.name === 'message-read.js')?.src ?? '';
    expect(messageRead).toMatch(/\/messages\/context\/'?\s*\+\s*encodeURIComponent\(afterSeq\)/);
    expect(messageRead).toMatch(/cxd\.messages/);
    expect(messageRead).toMatch(/===\s*cxd\.targetMessageId/);
  });

  it('marks every cookie/browser slock command with siteSession="persistent"', async () => {
    await Promise.all(
      SLOCK_FILES.map(({ name }) => import(pathToFileURL(path.join(DIR, name)).href)),
    );
    const slock = [...getRegistry().entries()].filter(([k]) => k.startsWith('slock/'));
    expect(slock.length).toBeGreaterThan(40);

    const offenders = slock
      .filter(([, cmd]) => cmd.strategy === 'cookie' && cmd.browser)
      .filter(([, cmd]) => cmd.siteSession !== 'persistent')
      .map(([k, cmd]) => `${k} (siteSession=${cmd.siteSession ?? 'unset'})`);
    expect(offenders).toEqual([]);
  });
});
