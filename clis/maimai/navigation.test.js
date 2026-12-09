import { describe, expect, it, vi } from 'vitest';
import { AuthRequiredError, CliError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { initializeMaimaiPage } from './navigation.js';

describe('maimai shared navigation', () => {
  it('uses the fixed recommendations page with the expected wait mode', async () => {
    const page = { goto: vi.fn().mockResolvedValue(undefined) };
    await initializeMaimaiPage(page);
    expect(page.goto).toHaveBeenCalledExactlyOnceWith('https://maimai.cn/community/home/recommended', { waitUntil: 'load' });
  });

  it('maps a raw navigation exception to a safe typed command error', async () => {
    const page = { goto: vi.fn().mockRejectedValue(new Error('SECRET cookie and browser URL')) };
    await expect(initializeMaimaiPage(page)).rejects.toMatchObject({
      name: 'CommandExecutionError',
      code: 'COMMAND_EXEC',
      message: 'Maimai navigation failed',
    });
    await expect(initializeMaimaiPage(page)).rejects.not.toThrow('SECRET');
  });

  it.each([
    new AuthRequiredError('maimai.cn'),
    new TimeoutError('Maimai navigation', 15),
    new CommandExecutionError('Maimai navigation failed: browser unavailable', 'Check Browser Bridge.'),
    new CliError('BROWSER_CONNECT', 'Browser is disconnected', undefined, 69),
  ])('preserves an existing typed CliError: %s', async failure => {
    const page = { goto: vi.fn().mockRejectedValue(failure) };
    let observed;
    try { await initializeMaimaiPage(page); } catch (error) { observed = error; }
    expect(observed).toBe(failure);
  });

  it.each([
    Object.assign(new Error('SECRET connect timeout'), { code: 'ETIMEDOUT' }),
    Object.assign(new Error('SECRET undici timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
    Object.assign(new Error('SECRET aborted'), { name: 'AbortError' }),
    Object.assign(new Error('SECRET timeout-like failure'), { name: 'TimeoutError' }),
  ])('classifies timeout-like raw failures without inventing elapsed seconds: %s', async failure => {
    const page = { goto: vi.fn().mockRejectedValue(failure) };
    await expect(initializeMaimaiPage(page)).rejects.toMatchObject({
      name: 'CliError',
      code: 'TIMEOUT',
      message: 'Maimai navigation timed out',
      exitCode: 75,
    });
    await expect(initializeMaimaiPage(page)).rejects.not.toThrow('SECRET');
  });
});
