import { CliError, CommandExecutionError, EXIT_CODES } from '@jackwener/opencli/errors';

const RECOMMENDATIONS_URL = 'https://maimai.cn/community/home/recommended';
const TIMEOUT_CODES = new Set([
  'ETIMEDOUT',
  'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

function isCliError(error) {
  return error instanceof CliError
    || (error !== null && typeof error === 'object'
      && typeof error.code === 'string'
      && typeof error.message === 'string'
      && typeof error.exitCode === 'number');
}

function isTimeoutLike(error) {
  return error?.name === 'TimeoutError'
    || error?.name === 'AbortError'
    || TIMEOUT_CODES.has(error?.code);
}

export async function initializeMaimaiPage(page) {
  try {
    await page.goto(RECOMMENDATIONS_URL, { waitUntil: 'load' });
  } catch (error) {
    if (isCliError(error)) throw error;
    if (isTimeoutLike(error)) {
      throw new CliError(
        'TIMEOUT',
        'Maimai navigation timed out',
        'Try again after checking Browser Bridge and the Maimai login state.',
        EXIT_CODES.TEMPFAIL,
      );
    }
    throw new CommandExecutionError(
      'Maimai navigation failed',
      'Verify Browser Bridge and the current Maimai login state, then retry.',
    );
  }
}
