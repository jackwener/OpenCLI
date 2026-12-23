#!/usr/bin/env node
/**
 * check-conventions.mjs — Single-pass CI gate for convention-audit baselines.
 *
 * Parses all adapters once via `runConventionAudit` and checks both:
 *   1. silent-column-drop  (scripts/silent-column-drop-baseline.json)
 *   2. typed-error-lint    (scripts/typed-error-lint-baseline.json)
 *
 * Individual gates remain callable via `--only=silent-column-drop` or
 * `--only=typed-error-lint` (and via the existing scripts/check-*.mjs wrappers).
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
const DIST_AUDIT = resolve(PROJECT_ROOT, 'dist', 'src', 'convention-audit.js');
const SILENT_DROP_BASELINE = resolve(__dirname, 'silent-column-drop-baseline.json');
const TYPED_ERROR_BASELINE = resolve(__dirname, 'typed-error-lint-baseline.json');
const TYPED_ERROR_RULES = new Set(['silent-clamp', 'silent-empty-fallback', 'silent-sentinel']);

function relPath(file) {
  return file.replace(`${PROJECT_ROOT}/`, '');
}

// ── silent-column-drop gate ─────────────────────────────────────────────────

function toSilentDropRecord(violation) {
  const missing = Array.isArray(violation.details?.missing)
    ? violation.details.missing.map(String).sort()
    : [];
  return {
    command: String(violation.command ?? ''),
    file: String(violation.file ?? ''),
    missing,
  };
}

function silentDropSignature(record) {
  return `${record.command}\0${record.file}\0${record.missing.join('\0')}`;
}

function sortSilentDropRecords(records) {
  return records
    .map((record) => ({
      command: String(record.command),
      file: String(record.file),
      missing: Array.isArray(record.missing) ? record.missing.map(String).sort() : [],
    }))
    .sort((a, b) => silentDropSignature(a).localeCompare(silentDropSignature(b)));
}

export function evaluateSilentColumnDrop(report, { update = false } = {}) {
  const category = report.categories.find((item) => item.rule === 'silent-column-drop');
  const current = sortSilentDropRecords((category?.violations ?? []).map(toSilentDropRecord));

  if (update) {
    writeFileSync(SILENT_DROP_BASELINE, `${JSON.stringify(current, null, 2)}\n`);
    console.log(`Updated ${relPath(SILENT_DROP_BASELINE)} with ${current.length} silent-column-drop baseline entr${current.length === 1 ? 'y' : 'ies'}.`);
    return true;
  }

  if (!existsSync(SILENT_DROP_BASELINE)) {
    console.error(`${relPath(SILENT_DROP_BASELINE)} not found. Run node scripts/check-silent-column-drop.mjs --update-baseline.`);
    return false;
  }

  const baseline = sortSilentDropRecords(JSON.parse(readFileSync(SILENT_DROP_BASELINE, 'utf-8')));
  const baselineSignatures = new Set(baseline.map(silentDropSignature));
  const currentSignatures = new Set(current.map(silentDropSignature));
  const added = current.filter((record) => !baselineSignatures.has(silentDropSignature(record)));
  const resolved = baseline.filter((record) => !currentSignatures.has(silentDropSignature(record)));

  console.log(`Silent-column-drop gate: current=${current.length}, baseline=${baseline.length}, new=${added.length}, resolved=${resolved.length}`);

  if (resolved.length > 0) {
    console.log('');
    console.log('Resolved baseline entries detected. Consider shrinking the baseline:');
    for (const record of resolved) {
      console.log(`  - ${record.command} ${record.file} missing=[${record.missing.join(', ')}]`);
    }
  }

  if (added.length === 0) {
    console.log('OK - no new silent-column-drop violations.');
    return true;
  }

  console.log('');
  console.log('New silent-column-drop violations:');
  for (const record of added) {
    console.log(`  - ${record.command} ${record.file} missing=[${record.missing.join(', ')}]`);
  }
  console.log('');
  console.log('Fix the adapter columns, or if this is an intentional baseline adoption, run:');
  console.log('  node scripts/check-silent-column-drop.mjs --update-baseline');
  return false;
}

// ── typed-error-lint gate ───────────────────────────────────────────────────

function toTypedErrorRecord(violation) {
  return {
    rule: String(violation.rule ?? ''),
    command: String(violation.command ?? ''),
    file: String(violation.file ?? ''),
    line: Number(violation.line ?? 0),
    text: String(violation.details?.text ?? ''),
  };
}

function typedErrorStableOrder(record) {
  return `${record.rule}\0${record.command}\0${record.file}\0${record.text}\0${record.line}`;
}

function typedErrorSignature(record) {
  return `${record.rule}\0${record.command}\0${record.file}\0${record.text}\0${record.occurrence}`;
}

function sortTypedErrorRecords(records) {
  return records
    .map((record) => ({
      rule: String(record.rule),
      command: String(record.command),
      file: String(record.file),
      line: Number(record.line ?? 0),
      text: String(record.text ?? ''),
      occurrence: Number(record.occurrence ?? 0),
    }))
    .sort((a, b) => typedErrorStableOrder(a).localeCompare(typedErrorStableOrder(b)));
}

function addOccurrenceIndexes(records) {
  const seen = new Map();
  return records.map((record) => {
    const key = `${record.rule}\0${record.command}\0${record.file}\0${record.text}`;
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    return { ...record, occurrence };
  });
}

export function evaluateTypedErrorLint(report, { update = false } = {}) {
  const current = addOccurrenceIndexes(sortTypedErrorRecords(report.categories
    .filter((category) => TYPED_ERROR_RULES.has(category.rule))
    .flatMap((category) => category.violations.map(toTypedErrorRecord))));

  if (update) {
    writeFileSync(TYPED_ERROR_BASELINE, `${JSON.stringify(current, null, 2)}\n`);
    console.log(`Updated ${relPath(TYPED_ERROR_BASELINE)} with ${current.length} typed-error lint baseline entr${current.length === 1 ? 'y' : 'ies'}.`);
    return true;
  }

  if (!existsSync(TYPED_ERROR_BASELINE)) {
    console.error(`${relPath(TYPED_ERROR_BASELINE)} not found. Run node scripts/check-typed-error-lint.mjs --update-baseline.`);
    return false;
  }

  const baseline = addOccurrenceIndexes(sortTypedErrorRecords(JSON.parse(readFileSync(TYPED_ERROR_BASELINE, 'utf-8'))));
  const baselineSignatures = new Set(baseline.map(typedErrorSignature));
  const currentSignatures = new Set(current.map(typedErrorSignature));
  const added = current.filter((record) => !baselineSignatures.has(typedErrorSignature(record)));
  const resolved = baseline.filter((record) => !currentSignatures.has(typedErrorSignature(record)));

  console.log(`Typed-error lint gate: current=${current.length}, baseline=${baseline.length}, new=${added.length}, resolved=${resolved.length}`);

  if (resolved.length > 0) {
    console.log('');
    console.log('Resolved baseline entries detected. Consider shrinking the baseline:');
    for (const record of resolved) {
      console.log(`  - ${record.rule} ${record.command} ${record.file}:${record.line}`);
    }
  }

  if (added.length === 0) {
    console.log('OK - no new typed-error lint violations.');
    return true;
  }

  console.log('');
  console.log('New typed-error lint violations:');
  for (const record of added) {
    console.log(`  - ${record.rule} ${record.command} ${record.file}:${record.line}`);
    if (record.text) console.log(`    ${record.text}`);
  }
  console.log('');
  console.log('Fix the silent fallback, or if this is an intentional baseline adoption, run:');
  console.log('  node scripts/check-typed-error-lint.mjs --update-baseline');
  return false;
}

export async function runGates({ only = null, update = false } = {}) {
  if (!existsSync(DIST_AUDIT)) {
    console.error('dist/src/convention-audit.js not found. Run npm run build before this check.');
    process.exit(1);
  }

  const { runConventionAudit } = await import(pathToFileURL(DIST_AUDIT).href);
  const report = runConventionAudit({ projectRoot: PROJECT_ROOT });

  let ok = true;
  if (!only || only === 'silent-column-drop') {
    ok = evaluateSilentColumnDrop(report, { update }) && ok;
  }
  if (!only || only === 'typed-error-lint') {
    ok = evaluateTypedErrorLint(report, { update }) && ok;
  }
  process.exit(ok ? 0 : 1);
}

const isEntrypoint = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isEntrypoint) {
  const update = process.argv.includes('--update-baseline');
  const onlyArg = process.argv.find((arg) => arg.startsWith('--only='));
  const only = onlyArg ? onlyArg.slice('--only='.length) : null;
  await runGates({ only, update });
}
