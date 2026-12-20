import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserCliCommand } from '../registry.js';

const executeCommandMock = vi.hoisted(() => vi.fn());

vi.mock('../execution.js', () => ({
  executeCommand: executeCommandMock,
}));

import { collectAuthRefresh, collectAuthStatus } from './auth.js';
import { AuthRequiredError } from '../errors.js';
import { cli, getRegistry, Strategy } from '../registry.js';

function registerWhoami(site: string, opts: {
  quick?: boolean;
  quickLoggedIn?: boolean;
  refresh?: 'touched' | 'refreshed';
  identity?: Record<string, unknown>;
} = {}): void {
  cli({
    site,
    name: 'whoami',
    access: 'read',
    description: `${site} whoami`,
    strategy: Strategy.COOKIE,
    browser: true,
    domain: `${site}.example.com`,
    navigateBefore: false,
    args: [],
    columns: ['logged_in', 'site', 'username'],
    authStatus: {
      ...(opts.quick ? { quickCheck: async () => ({ logged_in: opts.quickLoggedIn ?? false }) } : {}),
      ...(opts.refresh ? { refresh: async () => ({ status: opts.refresh }) } : {}),
    },
    func: async () => opts.identity ?? { logged_in: true, site, username: site },
  });
}

function registerLogin(site: string): void {
  cli({
    site,
    name: 'login',
    access: 'write',
    description: `${site} login`,
    strategy: Strategy.COOKIE,
    browser: true,
    domain: `${site}.example.com`,
    navigateBefore: false,
    args: [],
    columns: ['status'],
    func: async () => ({ status: 'login_complete' }),
  });
}

async function tempStatePath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'opencli-auth-refresh-test-'));
  return join(dir, 'auth-refresh.json');
}

beforeEach(() => {
  getRegistry().clear();
  executeCommandMock.mockReset();
  executeCommandMock.mockImplementation(async (cmd: BrowserCliCommand, kwargs: Record<string, unknown>) => {
    if (!cmd.func) return {};
    return cmd.func({ goto: vi.fn(), wait: vi.fn() } as never, kwargs);
  });
});

describe('auth status collection', () => {
  it('uses quickCheck by default and does not run full whoami', async () => {
    registerWhoami('alpha', { quick: true, quickLoggedIn: true, identity: { username: 'full-alpha' } });

    const rows = await collectAuthStatus({ sites: 'alpha' });

    expect(rows).toEqual([
      { site: 'alpha', status: 'logged_in', logged_in: true, identity: '', checked: 'quick', error: '' },
    ]);
    expect(executeCommandMock).toHaveBeenCalledTimes(1);
    expect(executeCommandMock.mock.calls[0]?.[0]).toMatchObject({
      site: 'alpha',
      name: 'whoami',
      navigateBefore: false,
      siteSession: 'ephemeral',
      defaultWindowMode: 'background',
    });
  });

  it('marks sites without quickCheck as unknown unless --full is used', async () => {
    registerWhoami('beta');

    const rows = await collectAuthStatus({ sites: 'beta' });

    expect(rows).toEqual([
      {
        site: 'beta',
        status: 'unknown',
        logged_in: '',
        identity: '',
        checked: 'skipped',
        error: 'quickCheck not implemented; use --full to run whoami',
      },
    ]);
    expect(executeCommandMock).not.toHaveBeenCalled();
  });

  it('runs full whoami with --full and returns a safe identity summary', async () => {
    registerWhoami('gamma', {
      identity: {
        logged_in: true,
        site: 'gamma',
        email: 'hidden@example.com',
        username: 'public-handle',
      },
    });

    const rows = await collectAuthStatus({ sites: 'gamma', full: true });

    expect(rows).toEqual([
      { site: 'gamma', status: 'logged_in', logged_in: true, identity: 'public-handle', checked: 'full', error: '' },
    ]);
  });

  it('converts AuthRequiredError into not_logged_in rows', async () => {
    registerWhoami('delta', { quick: true });
    executeCommandMock.mockRejectedValueOnce(new AuthRequiredError('delta.example.com'));

    const rows = await collectAuthStatus({ sites: 'delta' });

    expect(rows).toEqual([
      { site: 'delta', status: 'not_logged_in', logged_in: false, identity: '', checked: 'quick', error: '' },
    ]);
  });
});

describe('auth refresh collection', () => {
  it('touches sites through persistent sessions and writes last_touched_at on success', async () => {
    registerWhoami('alpha', { quick: true, quickLoggedIn: true });
    const statePath = await tempStatePath();
    const now = new Date('2026-06-06T12:00:00.000Z');

    const rows = await collectAuthRefresh({ sites: 'alpha', statePath, now });

    expect(rows).toEqual([
      {
        site: 'alpha',
        status: 'touched',
        last_touched_at: now.toISOString(),
        next_refresh_at: '2026-06-07T12:00:00.000Z',
        error: '',
      },
    ]);
    expect(executeCommandMock).toHaveBeenCalledTimes(1);
    expect(executeCommandMock.mock.calls[0]?.[0]).toMatchObject({
      site: 'alpha',
      name: 'whoami',
      navigateBefore: false,
      siteSession: 'persistent',
      defaultWindowMode: 'background',
    });
    expect(executeCommandMock.mock.calls[0]?.[3]).toMatchObject({
      siteSession: 'persistent',
      keepTab: 'true',
      windowMode: 'background',
    });
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    expect(state.sites.alpha).toMatchObject({
      last_touched_at: now.toISOString(),
      last_attempt_at: now.toISOString(),
      last_status: 'touched',
    });
  });

  it('uses adapter refresh hooks when present and records refreshed', async () => {
    registerWhoami('beta', { refresh: 'refreshed' });
    const statePath = await tempStatePath();

    const rows = await collectAuthRefresh({
      sites: 'beta',
      statePath,
      now: new Date('2026-06-06T12:00:00.000Z'),
    });

    expect(rows[0]?.status).toBe('refreshed');
    expect(executeCommandMock).toHaveBeenCalledTimes(1);
  });

  it('skips sites touched within the hidden 24h throttle', async () => {
    registerWhoami('gamma', { quick: true, quickLoggedIn: true });
    const statePath = await tempStatePath();
    await collectAuthRefresh({
      sites: 'gamma',
      statePath,
      now: new Date('2026-06-06T12:00:00.000Z'),
    });
    executeCommandMock.mockClear();

    const rows = await collectAuthRefresh({
      sites: 'gamma',
      statePath,
      now: new Date('2026-06-07T11:59:00.000Z'),
    });

    expect(rows).toEqual([
      {
        site: 'gamma',
        status: 'skipped',
        last_touched_at: '2026-06-06T12:00:00.000Z',
        next_refresh_at: '2026-06-07T12:00:00.000Z',
        error: '',
      },
    ]);
    expect(executeCommandMock).not.toHaveBeenCalled();
  });

  it('lets --all bypass the 24h throttle', async () => {
    registerWhoami('delta', { quick: true, quickLoggedIn: true });
    const statePath = await tempStatePath();
    await collectAuthRefresh({
      sites: 'delta',
      statePath,
      now: new Date('2026-06-06T12:00:00.000Z'),
    });
    executeCommandMock.mockClear();

    const rows = await collectAuthRefresh({
      sites: 'delta',
      all: true,
      statePath,
      now: new Date('2026-06-07T11:59:00.000Z'),
    });

    expect(rows[0]?.status).toBe('touched');
    expect(rows[0]?.last_touched_at).toBe('2026-06-07T11:59:00.000Z');
    expect(executeCommandMock).toHaveBeenCalledTimes(1);
  });

  it('does not throttle not_logged_in results', async () => {
    registerWhoami('epsilon', { quick: true, quickLoggedIn: true });
    const statePath = await tempStatePath();
    executeCommandMock.mockRejectedValueOnce(new AuthRequiredError('epsilon.example.com'));

    const rows = await collectAuthRefresh({
      sites: 'epsilon',
      statePath,
      now: new Date('2026-06-06T12:00:00.000Z'),
    });

    expect(rows).toEqual([
      { site: 'epsilon', status: 'not_logged_in', last_touched_at: '', next_refresh_at: '', error: '' },
    ]);
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    expect(state.sites.epsilon).toMatchObject({
      last_attempt_at: '2026-06-06T12:00:00.000Z',
      last_status: 'not_logged_in',
    });
    expect(state.sites.epsilon.last_touched_at).toBeUndefined();

    executeCommandMock.mockClear();
    await collectAuthRefresh({
      sites: 'epsilon',
      statePath,
      now: new Date('2026-06-06T12:01:00.000Z'),
    });
    expect(executeCommandMock).toHaveBeenCalledTimes(1);
  });

  it('does not update last_touched_at for generic errors', async () => {
    registerWhoami('zeta', { quick: true, quickLoggedIn: true });
    const statePath = await tempStatePath();
    executeCommandMock.mockRejectedValueOnce(new Error('network down'));

    const rows = await collectAuthRefresh({
      sites: 'zeta',
      statePath,
      now: new Date('2026-06-06T12:00:00.000Z'),
    });

    expect(rows).toEqual([
      { site: 'zeta', status: 'error', last_touched_at: '', next_refresh_at: '', error: 'network down' },
    ]);
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    expect(state.sites.zeta).toMatchObject({
      last_attempt_at: '2026-06-06T12:00:00.000Z',
      last_status: 'error',
    });
    expect(state.sites.zeta.last_touched_at).toBeUndefined();
  });

  it('marks sites without quickCheck or refresh hook as unsupported instead of running DOM whoami fallback', async () => {
    registerWhoami('eta');
    const statePath = await tempStatePath();

    const rows = await collectAuthRefresh({
      sites: 'eta',
      statePath,
      now: new Date('2026-06-06T12:00:00.000Z'),
    });

    expect(rows).toEqual([
      {
        site: 'eta',
        status: 'unsupported',
        last_touched_at: '',
        next_refresh_at: '',
        error: 'refresh probe is not available for this site',
      },
    ]);
    expect(executeCommandMock).not.toHaveBeenCalled();
  });
});

describe('auth refresh cookie expiry diagnostics', () => {
  const now = new Date('2026-06-06T12:00:00.000Z');
  // Epoch seconds, as Browser Bridge and CDP report `expirationDate`.
  const BEFORE = Date.parse('2026-06-10T00:00:00.000Z') / 1000;
  const AFTER = Date.parse('2026-06-20T00:00:00.000Z') / 1000;

  function sessionCookie(expirationDate?: number, name = 'sid') {
    return {
      name,
      value: 'secret-session-value',
      domain: '.alpha.example.com',
      path: '/',
      ...(expirationDate === undefined ? {} : { expirationDate }),
    };
  }

  function registerWithSessionCookies(site: string, sessionCookies?: string[]): void {
    registerWhoami(site, { quick: true, quickLoggedIn: true });
    if (sessionCookies) getRegistry().get(`${site}/whoami`)!.authStatus!.sessionCookies = sessionCookies;
  }

  // Each getCookies call returns the next snapshot: before the touch, then after it.
  function runWithCookieSnapshots(...snapshots: Array<unknown | Error>) {
    const getCookies = vi.fn();
    for (const snapshot of snapshots) {
      if (snapshot instanceof Error) getCookies.mockRejectedValueOnce(snapshot);
      else getCookies.mockResolvedValueOnce(snapshot);
    }
    executeCommandMock.mockImplementation(async (cmd: BrowserCliCommand, kwargs: Record<string, unknown>) => {
      return cmd.func!({ goto: vi.fn(), wait: vi.fn(), getCookies } as never, kwargs);
    });
    return getCookies;
  }

  it('reports refreshed with before/after expiry when the session cookie expiry moves later', async () => {
    registerWithSessionCookies('alpha', ['sid']);
    const getCookies = runWithCookieSnapshots(
      [sessionCookie(BEFORE), { name: 'analytics', value: 'x', domain: '.alpha.example.com', expirationDate: AFTER + 1000 }],
      [sessionCookie(AFTER)],
    );
    const statePath = await tempStatePath();

    const rows = await collectAuthRefresh({ sites: 'alpha', statePath, now });

    expect(rows).toEqual([{
      site: 'alpha',
      status: 'refreshed',
      last_touched_at: now.toISOString(),
      next_refresh_at: '2026-06-07T12:00:00.000Z',
      error: '',
      cookie_expiry_before: '2026-06-10T00:00:00.000Z',
      cookie_expiry_after: '2026-06-20T00:00:00.000Z',
    }]);
    expect(getCookies).toHaveBeenCalledTimes(2);
    expect(getCookies).toHaveBeenCalledWith({ url: 'https://alpha.example.com' });
    expect(JSON.stringify(rows)).not.toContain('secret-session-value');
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    expect(state.sites.alpha.last_status).toBe('refreshed');
    expect(JSON.stringify(state)).not.toContain('cookie_expiry');
  });

  it('keeps touched when the session cookie expiry is unchanged', async () => {
    registerWithSessionCookies('alpha', ['sid']);
    runWithCookieSnapshots([sessionCookie(BEFORE)], [sessionCookie(BEFORE)]);

    const rows = await collectAuthRefresh({ sites: 'alpha', statePath: await tempStatePath(), now });

    expect(rows[0]).toMatchObject({
      status: 'touched',
      cookie_expiry_before: '2026-06-10T00:00:00.000Z',
      cookie_expiry_after: '2026-06-10T00:00:00.000Z',
    });
  });

  it('keeps touched without expiry fields when the session cookie has no expiry or is missing', async () => {
    registerWithSessionCookies('alpha', ['sid']);
    runWithCookieSnapshots([sessionCookie()], []);

    const rows = await collectAuthRefresh({ sites: 'alpha', statePath: await tempStatePath(), now });

    expect(rows[0]?.status).toBe('touched');
    expect(rows[0]).not.toHaveProperty('cookie_expiry_before');
    expect(rows[0]).not.toHaveProperty('cookie_expiry_after');
  });

  it('keeps touched when only one side of the expiry is known', async () => {
    registerWithSessionCookies('alpha', ['sid']);
    runWithCookieSnapshots([], [sessionCookie(AFTER)]);

    const rows = await collectAuthRefresh({ sites: 'alpha', statePath: await tempStatePath(), now });

    expect(rows[0]?.status).toBe('touched');
    expect(rows[0]).not.toHaveProperty('cookie_expiry_before');
    expect(rows[0]?.cookie_expiry_after).toBe('2026-06-20T00:00:00.000Z');
  });

  it('keeps touched when the cookies cannot be read', async () => {
    registerWithSessionCookies('alpha', ['sid']);
    runWithCookieSnapshots(new Error('cookies unavailable'), new Error('cookies unavailable'));

    const rows = await collectAuthRefresh({ sites: 'alpha', statePath: await tempStatePath(), now });

    expect(rows[0]).toEqual({
      site: 'alpha',
      status: 'touched',
      last_touched_at: now.toISOString(),
      next_refresh_at: '2026-06-07T12:00:00.000Z',
      error: '',
    });
  });

  it('does not read cookies for sites that declare no session cookies', async () => {
    registerWithSessionCookies('alpha');
    const getCookies = runWithCookieSnapshots([sessionCookie(BEFORE)], [sessionCookie(AFTER)]);

    const rows = await collectAuthRefresh({ sites: 'alpha', statePath: await tempStatePath(), now });

    expect(rows[0]?.status).toBe('touched');
    expect(rows[0]).not.toHaveProperty('cookie_expiry_after');
    expect(getCookies).not.toHaveBeenCalled();
  });

  it('wraps adapter refresh hooks too, and an explicit refreshed result still wins', async () => {
    registerWhoami('beta', { refresh: 'refreshed' });
    getRegistry().get('beta/whoami')!.authStatus!.sessionCookies = ['sid'];
    runWithCookieSnapshots([sessionCookie(BEFORE)], [sessionCookie(BEFORE)]);

    const rows = await collectAuthRefresh({ sites: 'beta', statePath: await tempStatePath(), now });

    expect(rows[0]).toMatchObject({
      status: 'refreshed',
      cookie_expiry_before: '2026-06-10T00:00:00.000Z',
      cookie_expiry_after: '2026-06-10T00:00:00.000Z',
    });
  });

  it('does not update last_touched_at or read expiry fields for not_logged_in', async () => {
    registerWithSessionCookies('alpha', ['sid']);
    getRegistry().get('alpha/whoami')!.authStatus!.quickCheck = async () => ({ logged_in: false });
    runWithCookieSnapshots([sessionCookie(BEFORE)], [sessionCookie(AFTER)]);

    const rows = await collectAuthRefresh({ sites: 'alpha', statePath: await tempStatePath(), now });

    expect(rows[0]?.status).toBe('not_logged_in');
    expect(rows[0]?.last_touched_at).toBe('');
    expect(rows[0]).not.toHaveProperty('cookie_expiry_after');
  });

  it('ignores non-positive cookie expiries such as CDP -1 session cookies', async () => {
    registerWithSessionCookies('alpha', ['sid']);
    runWithCookieSnapshots([sessionCookie(-1)], [sessionCookie(-1)]);

    const sessionOnly = await collectAuthRefresh({ sites: 'alpha', statePath: await tempStatePath(), now });

    expect(sessionOnly[0]?.status).toBe('touched');
    expect(sessionOnly[0]).not.toHaveProperty('cookie_expiry_before');
    expect(sessionOnly[0]).not.toHaveProperty('cookie_expiry_after');

    runWithCookieSnapshots([sessionCookie(-1)], [sessionCookie(AFTER)]);

    const becamePersistent = await collectAuthRefresh({ sites: 'alpha', statePath: await tempStatePath(), now });

    expect(becamePersistent[0]?.status).toBe('touched');
    expect(becamePersistent[0]).not.toHaveProperty('cookie_expiry_before');
    expect(becamePersistent[0]?.cookie_expiry_after).toBe('2026-06-20T00:00:00.000Z');

    runWithCookieSnapshots([sessionCookie(0)], [sessionCookie(0)]);

    const zeroExpiry = await collectAuthRefresh({ sites: 'alpha', statePath: await tempStatePath(), now });

    expect(zeroExpiry[0]?.status).toBe('touched');
    expect(zeroExpiry[0]).not.toHaveProperty('cookie_expiry_before');
    expect(zeroExpiry[0]).not.toHaveProperty('cookie_expiry_after');
  });

  it('keeps touched without throwing when getCookies returns a non-array', async () => {
    registerWithSessionCookies('alpha', ['sid']);
    runWithCookieSnapshots(null, { cookies: [sessionCookie(AFTER)] });

    const rows = await collectAuthRefresh({ sites: 'alpha', statePath: await tempStatePath(), now });

    expect(rows[0]).toEqual({
      site: 'alpha',
      status: 'touched',
      last_touched_at: now.toISOString(),
      next_refresh_at: '2026-06-07T12:00:00.000Z',
      error: '',
    });
  });

  it('reports refreshed when any declared session cookie extends its expiry despite a later unchanged cookie', async () => {
    const LATER = Date.parse('2026-12-31T00:00:00.000Z') / 1000;
    registerWithSessionCookies('alpha', ['sid', 'long_lived']);
    runWithCookieSnapshots(
      [sessionCookie(BEFORE, 'sid'), sessionCookie(LATER, 'long_lived')],
      [sessionCookie(AFTER, 'sid'), sessionCookie(LATER, 'long_lived')],
    );

    const rows = await collectAuthRefresh({ sites: 'alpha', statePath: await tempStatePath(), now });

    expect(rows[0]).toMatchObject({
      status: 'refreshed',
      cookie_expiry_before: '2026-12-31T00:00:00.000Z',
      cookie_expiry_after: '2026-12-31T00:00:00.000Z',
    });
  });

  it('keeps touched when different declared session cookies appear before and after without any cookie extending', async () => {
    registerWithSessionCookies('alpha', ['sid', 'long_lived']);
    runWithCookieSnapshots(
      [sessionCookie(BEFORE, 'sid')],
      [sessionCookie(AFTER, 'long_lived')],
    );

    const rows = await collectAuthRefresh({ sites: 'alpha', statePath: await tempStatePath(), now });

    expect(rows[0]).toMatchObject({
      status: 'touched',
      cookie_expiry_before: '2026-06-10T00:00:00.000Z',
      cookie_expiry_after: '2026-06-20T00:00:00.000Z',
    });
  });
});

describe('auth recovery hints', () => {
  it('adds the site login command to quick not_logged_in rows', async () => {
    registerWhoami('alpha', { quick: true, quickLoggedIn: false });
    registerLogin('alpha');
    registerWhoami('beta', { quick: true });
    registerLogin('beta');
    executeCommandMock.mockImplementation(async (cmd: BrowserCliCommand, kwargs: Record<string, unknown>) => {
      if (cmd.site === 'beta') throw new AuthRequiredError('beta.example.com');
      return cmd.func!({ goto: vi.fn(), wait: vi.fn() } as never, kwargs);
    });

    const rows = await collectAuthStatus({});

    expect(rows).toEqual([
      { site: 'alpha', status: 'not_logged_in', logged_in: false, identity: '', checked: 'quick', error: '', recovery: 'opencli alpha login' },
      { site: 'beta', status: 'not_logged_in', logged_in: false, identity: '', checked: 'quick', error: '', recovery: 'opencli beta login' },
    ]);
  });

  it('adds the site login command to full not_logged_in rows', async () => {
    registerWhoami('gamma', { identity: { logged_in: false } });
    registerLogin('gamma');

    const rows = await collectAuthStatus({ full: true });

    expect(rows[0]).toMatchObject({ status: 'not_logged_in', recovery: 'opencli gamma login' });
  });

  it('adds the site login command to refresh not_logged_in rows, scoped to the checked profile', async () => {
    registerWhoami('delta', { quick: true, quickLoggedIn: true });
    registerLogin('delta');
    executeCommandMock.mockRejectedValue(new AuthRequiredError('delta.example.com'));

    const unprofiled = await collectAuthRefresh({ statePath: await tempStatePath() });
    const profiled = await collectAuthRefresh({ statePath: await tempStatePath(), profile: 'work' });
    const spaced = await collectAuthRefresh({ statePath: await tempStatePath(), profile: "Bob's work" });

    expect(unprofiled[0]).toMatchObject({ status: 'not_logged_in', recovery: 'opencli delta login' });
    expect(profiled[0]).toMatchObject({ status: 'not_logged_in', recovery: 'opencli --profile work delta login' });
    expect(spaced[0]?.recovery).toBe("opencli --profile 'Bob'\\''s work' delta login");
  });

  it('omits recovery when the site has no login command or the row is not not_logged_in', async () => {
    registerWhoami('epsilon', { quick: true, quickLoggedIn: false });
    registerWhoami('zeta', { quick: true, quickLoggedIn: true });
    registerLogin('zeta');
    registerWhoami('eta', { quick: true });
    registerLogin('eta');
    executeCommandMock.mockImplementation(async (cmd: BrowserCliCommand, kwargs: Record<string, unknown>) => {
      if (cmd.site === 'eta') throw new Error('network down');
      return cmd.func!({ goto: vi.fn(), wait: vi.fn() } as never, kwargs);
    });

    const rows = await collectAuthStatus({});

    expect(rows.map(row => [row.site, row.status, 'recovery' in row])).toEqual([
      ['epsilon', 'not_logged_in', false],
      ['eta', 'error', false],
      ['zeta', 'logged_in', false],
    ]);
  });
});

describe('auth classification regressions', () => {
  it.each([undefined, null, [], {}, true, 'alice', { logged_in: null }, { logged_in: 'false' }])('does not report invalid full response %j as logged in', async result => {
    registerWhoami('alpha');
    executeCommandMock.mockResolvedValueOnce(result);
    expect((await collectAuthStatus({ full: true }))[0]?.status).toBe('error');
  });
  it('honors explicit negative full results', async () => {
    registerWhoami('alpha', { identity: { logged_in: false } });
    expect((await collectAuthStatus({ full: true }))[0]?.status).toBe('not_logged_in');
  });
  it.each([false, true])('isolates lazy import failures in full=%s', async full => {
    registerWhoami('broken', { quick: true });
    Object.assign(getRegistry().get('broken/whoami')!, { _lazy: true, _modulePath: '/missing/opencli-auth-fixture.js' });
    registerWhoami('working', { quick: true, quickLoggedIn: true });
    expect((await collectAuthStatus({ full })).map(r => [r.site, r.status])).toEqual([['broken', 'error'], ['working', 'logged_in']]);
  });
  it('does not classify unknown refresh signals as logout or success', async () => {
    registerWhoami('alpha', { quick: true });
    const cmd = getRegistry().get('alpha/whoami')!;
    cmd.authStatus!.quickCheck = async () => ({ logged_in: null });
    const rows = await collectAuthRefresh({ statePath: await tempStatePath() });
    expect(rows[0]?.status).toBe('error');
    expect(rows[0]?.last_touched_at).toBe('');
  });
  it('isolates lazy import failures during refresh', async () => {
    registerWhoami('broken', { quick: true });
    Object.assign(getRegistry().get('broken/whoami')!, { _lazy: true, _modulePath: '/missing/opencli-auth-fixture.js' });
    registerWhoami('working', { quick: true, quickLoggedIn: true });
    expect((await collectAuthRefresh({ statePath: await tempStatePath() })).map(r => r.status)).toEqual(['error', 'touched']);
  });
  it('does not share refresh throttles across explicit profiles', async () => {
    registerWhoami('alpha', { quick: true, quickLoggedIn: true });
    const statePath = await tempStatePath();
    await collectAuthRefresh({ statePath, profile: 'personal' });
    expect((await collectAuthRefresh({ statePath, profile: 'work' }))[0]?.status).toBe('touched');
    expect((await collectAuthRefresh({ statePath, profile: 'personal' }))[0]?.status).toBe('skipped');
  });
});
