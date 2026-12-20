import { AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { BROWSER_JSON_SNIFF_FN, throwIfLoginWall } from '@jackwener/opencli/utils';

export async function ensureLinuxDoHome(page) {
    if (!page)
        throw new CommandExecutionError('Browser page required');
    await page.goto('https://linux.do');
    await page.wait(2);
}
export async function fetchLinuxDoJson(page, apiPath, options = {}) {
    if (!options.skipNavigate) {
        await ensureLinuxDoHome(page);
    }
    if (!page)
        throw new CommandExecutionError('Browser page required');
    const result = await page.evaluate(`(async () => {
    ${BROWSER_JSON_SNIFF_FN}
    try {
      const payload = await fetchJsonOrLoginWall(${JSON.stringify(apiPath)}, { credentials: 'include' });
      if (payload?.__loginWall) return { kind: 'login-wall', sentinel: payload };
      if (payload?.error) return { kind: 'http', status: payload.error };
      return { kind: 'ok', data: payload };
    } catch {
      return { kind: 'exception' };
    }
  })()`);
    if (!result) {
        throw new CommandExecutionError('linux.do returned an empty browser response');
    }
    if (result.kind === 'login-wall') {
        throwIfLoginWall(result.sentinel, { url: apiPath });
    }
    if (result.kind === 'http') {
        if (typeof result.status !== 'number') {
            throw new CommandExecutionError('linux.do response reported a non-numeric HTTP status.');
        }
        if (result.status === 401 || result.status === 403) {
            throw new AuthRequiredError('linux.do', `linux.do returned HTTP ${result.status}`);
        }
        const hint = result.status === 429
            ? 'Stop retrying this channel and wait for the channel cooldown.'
            : undefined;
        throw new CommandExecutionError(`linux.do request failed: HTTP ${result.status}`, hint);
    }
    if (result.kind === 'exception') {
        throw new CommandExecutionError('The browser could not read linux.do JSON.', 'Check the current linux.do session and network connection.');
    }
    if (result.kind !== 'ok' || result.data == null) {
        throw new CommandExecutionError('Unexpected linux.do response.', 'Verify that the requested page returns JSON.');
    }
    return result.data;
}
