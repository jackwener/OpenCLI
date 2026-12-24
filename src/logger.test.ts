import { afterEach, describe, expect, it, vi } from 'vitest';
import { log } from './logger.js';

function verboseOutput(value: string | undefined): string {
  vi.stubEnv('OPENCLI_VERBOSE', value);
  const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  log.verbose('hello');
  const out = write.mock.calls.map((call) => String(call[0])).join('');
  write.mockRestore();
  return out;
}

describe('log.verbose', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([undefined, '', 'false', 'FALSE', '0', 'no', 'off', ' false '])(
    'stays quiet when OPENCLI_VERBOSE=%j',
    (value) => {
      expect(verboseOutput(value)).toBe('');
    },
  );

  it.each(['1', 'true', 'yes', 'on'])('prints when OPENCLI_VERBOSE=%j', (value) => {
    expect(verboseOutput(value)).toBe('[verbose] hello\n');
  });
});
