import { AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { registerSiteAuthCommands } from '../_shared/site-auth.js';

async function hasClaudeSessionCookie(page) {
  const cookies = await page.getCookies({ url: 'https://claude.ai' });
  return cookies.some(c => c.name === 'sessionKey' && c.value);
}

const CLAUDE_ORIGIN = 'https://claude.ai';

async function isOnClaudeOrigin(page) {
  try {
    return await page.evaluate('location.origin') === CLAUDE_ORIGIN;
  } catch {
    return false;
  }
}

async function verifyClaudeIdentity(page) {
  // Fast path: an already-open https://claude.ai tab answers the probe
  // without reloading an active chat. Anything else keeps navigate+wait.
  if (!await isOnClaudeOrigin(page)) {
    await page.goto('https://claude.ai/');
    await page.wait(2);
  }
  const result = await page.evaluate(`(async () => {
    try {
      const res = await fetch('/api/organizations', { credentials: 'include' });
      if (res.status === 401 || res.status === 403) {
        return { kind: 'auth', detail: 'Claude /api/organizations HTTP ' + res.status };
      }
      if (!res.ok) return { kind: 'http', httpStatus: res.status, endpoint: '/api/organizations' };
      const d = await res.json();
      if (!Array.isArray(d) || d.length === 0) {
        return { kind: 'auth', detail: 'Claude /api/organizations empty' };
      }
      // ajs_user_id is an analytics cookie and is often absent; read the account endpoint instead.
      const accountRes = await fetch('/api/account', { credentials: 'include' });
      if (accountRes.status === 401 || accountRes.status === 403) {
        return { kind: 'auth', detail: 'Claude /api/account HTTP ' + accountRes.status };
      }
      if (!accountRes.ok) return { kind: 'http', httpStatus: accountRes.status, endpoint: '/api/account' };
      const account = await accountRes.json();
      const userId = (account && (account.uuid || account.user_id || (account.user && account.user.uuid))) || '';
      if (!userId) return { kind: 'exception', detail: 'Claude /api/account response has no user id' };
      const activeOrgCookie = (document.cookie.split('; ').find(c => c.startsWith('lastActiveOrg=')) || '').split('=')[1] || '';
      const activeOrg = d.find(o => o.uuid === activeOrgCookie) || d[0];
      return { ok: true, user_id: userId, org_name: activeOrg.name || '', org_uuid: activeOrg.uuid || '' };
    } catch (e) {
      return { kind: 'exception', detail: String(e && e.message || e) };
    }
  })()`);
  if (result?.kind === 'auth') throw new AuthRequiredError('claude.ai', result.detail);
  if (result?.kind === 'http') throw new CommandExecutionError(`HTTP ${result.httpStatus} from ${result.endpoint || '/api/organizations'}`);
  if (result?.kind === 'exception') throw new CommandExecutionError(`Claude whoami failed: ${result.detail}`);
  if (!result?.ok) throw new CommandExecutionError(`Unexpected Claude probe: ${JSON.stringify(result)}`);
  return { user_id: String(result.user_id || ''), org_name: String(result.org_name), org_uuid: String(result.org_uuid) };
}

registerSiteAuthCommands({
  site: 'claude',
  domain: 'claude.ai',
  loginUrl: 'https://claude.ai/login',
  columns: ['user_id', 'org_name', 'org_uuid'],
  quickCheck: hasClaudeSessionCookie,
  verify: verifyClaudeIdentity,
  poll: async (page) => {
    if (!await hasClaudeSessionCookie(page)) {
      throw new AuthRequiredError('claude.ai', 'Waiting for Claude sessionKey cookie');
    }
    return verifyClaudeIdentity(page);
  },
});
