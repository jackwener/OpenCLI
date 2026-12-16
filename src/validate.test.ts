/**
 * Tests for src/validate.ts.
 *
 * Focus: regression guards for the "single source of truth" link between
 * pipeline step registry (src/pipeline/registry.ts) and validate.ts step
 * allowlist. A new step registered via `registerStep()` must automatically
 * be allowlisted by `opencli adapter check` — no parallel hand-maintained list.
 */

import { describe, it, expect } from 'vitest';
import { getRegisteredStepNames, registerStep } from './pipeline/registry.js';
import { cli, getRegistry, Strategy } from './registry.js';
import { validateClisWithTarget } from './validate.js';

describe('validate.ts pipeline step allowlist', () => {
  it('uses every step name registered in pipeline/registry.ts', () => {
    const registered = getRegisteredStepNames();
    expect(registered).toContain('navigate');
    expect(registered).toContain('click');
    expect(registered).toContain('type');
    expect(registered).toContain('fill');
    expect(registered).toContain('fetch');
    expect(registered.length).toBeGreaterThanOrEqual(15);
  });

  it('does not warn for any step name currently registered in the pipeline registry', () => {
    // Snapshot the registry before mutating it for the test.
    const reg = getRegistry();
    const original = reg.get('validate-allowlist-test/all-steps');
    if (original) reg.delete('validate-allowlist-test/all-steps');

    const allRegisteredSteps = getRegisteredStepNames();
    cli({
      site: 'validate-allowlist-test',
      name: 'all-steps',
      access: 'read',
      browser: false,
      strategy: Strategy.PUBLIC,
      args: [],
      pipeline: allRegisteredSteps.map(stepName => ({ [stepName]: {} })),
      func: async () => [],
    });

    try {
      const report = validateClisWithTarget('validate-allowlist-test/all-steps');
      const r = report.results[0];
      const unknownStepWarning = r.warnings.find(w => w.startsWith('Pipeline step '));
      expect(unknownStepWarning).toBeUndefined();
    } finally {
      reg.delete('validate-allowlist-test/all-steps');
      if (original) reg.set('validate-allowlist-test/all-steps', original);
    }
  });

  it('newly registered step automatically appears in validator allowlist', () => {
    const customStep = '__test_custom_step__';
    expect(getRegisteredStepNames()).not.toContain(customStep);

    registerStep(customStep, async (_p, _params, data) => data);

    try {
      expect(getRegisteredStepNames()).toContain(customStep);

      const reg = getRegistry();
      const original = reg.get('validate-dynamic-test/uses-custom');
      if (original) reg.delete('validate-dynamic-test/uses-custom');

      cli({
        site: 'validate-dynamic-test',
        name: 'uses-custom',
        access: 'read',
        browser: false,
        strategy: Strategy.PUBLIC,
        args: [],
        pipeline: [{ [customStep]: {} }],
        func: async () => [],
      });

      try {
        const report = validateClisWithTarget('validate-dynamic-test/uses-custom');
        const r = report.results[0];
        const unknownStepWarning = r.warnings.find(w => w.includes(customStep));
        expect(unknownStepWarning).toBeUndefined();
      } finally {
        reg.delete('validate-dynamic-test/uses-custom');
        if (original) reg.set('validate-dynamic-test/uses-custom', original);
      }
    } finally {
      // Best-effort cleanup of the test step. There is no `unregisterStep` —
      // leaving it registered is harmless because the test step name is
      // namespaced and never used outside this file.
    }
  });
});

describe('adapter check target coverage', () => {
  it('fails a missing site or command without counting a placeholder as a checked definition', () => {
    const reg = getRegistry();
    cli({ site: 'check-demo', name: 'list', aliases: ['ls'], description: 'List', access: 'read', strategy: Strategy.PUBLIC, func: async () => [] });
    try {
      for (const target of ['check-demo', 'check-demo/list', 'check-demo/ls']) {
        const report = validateClisWithTarget(target);
        expect(report).toMatchObject({ ok: true, commands: 1, results: [{ label: 'check-demo/list' }] });
      }
      for (const target of ['check-missing', 'check-demo/typo', '']) {
        expect(validateClisWithTarget(target)).toMatchObject({ ok: false, commands: 0, errors: 1 });
      }
    } finally {
      reg.delete('check-demo/list');
      reg.delete('check-demo/ls');
    }
  });

  it('does not pass an empty registry', () => {
    const reg = getRegistry();
    const saved = new Map(reg);
    reg.clear();
    try {
      expect(validateClisWithTarget()).toMatchObject({ ok: false, commands: 0, errors: 1 });
    } finally {
      saved.forEach((value, key) => reg.set(key, value));
    }
  });

  it('skips the smoke suite when no definition matched', async () => {
    const { verifyClis } = await import('./verify.js');
    const report = await verifyClis({ builtinClis: 'nonexistent-fixture/clis', userClis: '', target: 'absent/list', smoke: true });
    expect(report.smoke).toMatchObject({ requested: true, executed: false, ok: false, summary: expect.stringMatching(/validation/i) });
  });
});
