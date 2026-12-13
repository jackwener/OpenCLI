import { describe, expect, it } from 'vitest';

import {
  isLoopbackHost,
  isRemoteDaemonUrl,
  resolveDaemonBindHost,
  resolveDaemonToken,
  resolveDaemonUrl,
} from './constants.js';
import {
  COMMAND_RESULT_UNKNOWN_CODE,
  COMMAND_RESULT_UNKNOWN_HINT,
  buildCommandDispatchFailure,
  buildCommandTimeoutFailure,
  buildExtensionDisconnectFailure,
  commandResultUnknownMessage,
  getResponseCorsHeaders,
  isAuthorizedBearerToken,
  isAuthorizedWsRequest,
  resolveProfileRoute,
  validateDaemonBindSecurity,
} from './daemon-utils.js';

describe('getResponseCorsHeaders', () => {
  it('allows the Browser Bridge extension origin to read /ping', () => {
    expect(getResponseCorsHeaders('/ping', 'chrome-extension://abc123')).toEqual({
      'Access-Control-Allow-Origin': 'chrome-extension://abc123',
      Vary: 'Origin',
    });
  });

  it('does not add CORS headers for ordinary web origins', () => {
    expect(getResponseCorsHeaders('/ping', 'https://example.com')).toBeUndefined();
  });

  it('does not add CORS headers when origin is absent', () => {
    expect(getResponseCorsHeaders('/ping')).toBeUndefined();
  });

  it('does not add CORS headers for command endpoints even from the extension origin', () => {
    expect(getResponseCorsHeaders('/command', 'chrome-extension://abc123')).toBeUndefined();
  });
});

describe('daemon command dispatch', () => {
  it('uses a distinct command_result_unknown contract for ambiguous dispatched commands', () => {
    expect(COMMAND_RESULT_UNKNOWN_CODE).toBe('command_result_unknown');
    expect(commandResultUnknownMessage('navigate')).toContain('navigate command was dispatched');
    expect(COMMAND_RESULT_UNKNOWN_HINT).toContain('Inspect the browser/session state');
    expect(COMMAND_RESULT_UNKNOWN_HINT).toContain('Do not blindly retry write commands');
  });

  it('classifies dispatched extension disconnects as command_result_unknown', () => {
    expect(buildExtensionDisconnectFailure({
      contextId: 'work',
      action: 'navigate',
      dispatched: true,
    })).toEqual({
      message: 'Browser connection dropped after the navigate command was dispatched; it may have completed.',
      errorCode: 'command_result_unknown',
      errorHint: COMMAND_RESULT_UNKNOWN_HINT,
      status: 503,
      countAsCommandResultUnknown: true,
    });
  });

  it('classifies pre-dispatch extension disconnects as profile_disconnected', () => {
    expect(buildExtensionDisconnectFailure({
      contextId: 'work',
      action: 'navigate',
      dispatched: false,
    })).toMatchObject({
      message: 'Browser profile "work" disconnected before command dispatch',
      errorCode: 'profile_disconnected',
      status: 503,
      countAsCommandResultUnknown: false,
    });
  });

  it('classifies ws.send dispatch failures as profile_disconnected', () => {
    expect(buildCommandDispatchFailure('work')).toMatchObject({
      message: 'Browser profile "work" disconnected before command dispatch',
      errorCode: 'profile_disconnected',
      status: 503,
      countAsCommandResultUnknown: false,
    });
  });

  it('routes a REQUESTED profile strictly — fails loud when offline, even with one live profile', () => {
    expect(resolveProfileRoute({ requestedContextId: 'zvypsyje', connectedContextIds: ['pavmrekj'] })).toMatchObject({
      ok: false,
      errorCode: 'profile_disconnected',
    });
    expect(resolveProfileRoute({ requestedContextId: 'pavmrekj', connectedContextIds: ['pavmrekj'] })).toEqual({
      ok: true,
      contextId: 'pavmrekj',
    });
  });

  it('uses a PREFERRED profile when connected', () => {
    expect(resolveProfileRoute({ preferredContextId: 'zvypsyje', connectedContextIds: ['zvypsyje', 'other'] })).toEqual({
      ok: true,
      contextId: 'zvypsyje',
    });
  });

  it('falls back to the only connected profile when the preferred one is stale', () => {
    expect(resolveProfileRoute({ preferredContextId: 'zvypsyje', connectedContextIds: ['pavmrekj'] })).toEqual({
      ok: true,
      contextId: 'pavmrekj',
      fallbackFrom: 'zvypsyje',
    });
  });

  it('asks the user to choose when the preferred profile is stale and multiple are connected', () => {
    const route = resolveProfileRoute({ preferredContextId: 'zvypsyje', connectedContextIds: ['a', 'b'] });
    expect(route).toMatchObject({ ok: false, errorCode: 'profile_required' });
    if (!route.ok) {
      expect(route.error).toContain('zvypsyje');
      expect(route.errorHint).toContain('opencli profile use');
    }
  });

  it('keeps the legacy no-selection behavior: single auto-use, multiple ask, none error', () => {
    expect(resolveProfileRoute({ connectedContextIds: ['only'] })).toEqual({ ok: true, contextId: 'only' });
    expect(resolveProfileRoute({ connectedContextIds: ['a', 'b'] })).toMatchObject({ ok: false, errorCode: 'profile_required' });
    expect(resolveProfileRoute({ connectedContextIds: [] })).toMatchObject({ ok: false, errorCode: 'extension_not_connected' });
    expect(resolveProfileRoute({ preferredContextId: 'gone', connectedContextIds: [] })).toMatchObject({ ok: false, errorCode: 'extension_not_connected' });
  });

  it('classifies daemon-side command timeouts as command_result_unknown with a 408', () => {
    expect(buildCommandTimeoutFailure('navigate', 120_000)).toEqual({
      message: 'Browser navigate command timed out after 120s; it may still complete in the browser.',
      errorCode: 'command_result_unknown',
      errorHint: COMMAND_RESULT_UNKNOWN_HINT,
      status: 408,
      countAsCommandResultUnknown: true,
    });
  });
});

describe('remote daemon config and token auth', () => {
  it('identifies loopback hosts accurately', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
    expect(isLoopbackHost('host.docker.internal')).toBe(false);
  });

  it('resolves bind host, token, and daemon URL with defaults and validation', () => {
    expect(resolveDaemonBindHost(undefined)).toBe('127.0.0.1');
    expect(resolveDaemonBindHost(' 0.0.0.0 ')).toBe('0.0.0.0');
    expect(resolveDaemonToken('   ')).toBeUndefined();
    expect(resolveDaemonToken(' secret ')).toBe('secret');
    expect(resolveDaemonUrl(undefined)).toBe('http://127.0.0.1:19825');
    expect(resolveDaemonUrl('http://host.docker.internal:19825/')).toBe('http://host.docker.internal:19825');
    expect(() => resolveDaemonUrl('ws://host.docker.internal:19825')).toThrow(/protocol must be http: or https:/);
    expect(() => resolveDaemonUrl('not a url')).toThrow(/Invalid OPENCLI_DAEMON_URL/);
    expect(isRemoteDaemonUrl('http://127.0.0.1:19825')).toBe(false);
    expect(isRemoteDaemonUrl('http://host.docker.internal:19825')).toBe(true);
  });

  it('requires OPENCLI_DAEMON_TOKEN when binding to a non-loopback host', () => {
    expect(validateDaemonBindSecurity('127.0.0.1', undefined)).toEqual({ ok: true });
    expect(validateDaemonBindSecurity('0.0.0.0', 'secret')).toEqual({ ok: true });
    expect(validateDaemonBindSecurity('0.0.0.0', undefined)).toMatchObject({ ok: false });
  });

  it('verifies HTTP bearer tokens and WS upgrade requests', () => {
    expect(isAuthorizedBearerToken(undefined, undefined)).toBe(true);
    expect(isAuthorizedBearerToken(undefined, 'secret')).toBe(false);
    expect(isAuthorizedBearerToken('Bearer wrong', 'secret')).toBe(false);
    expect(isAuthorizedBearerToken('Bearer secret', 'secret')).toBe(true);
    expect(isAuthorizedBearerToken('bearer secret', 'secret')).toBe(true);

    expect(isAuthorizedWsRequest('/ext', undefined, undefined)).toBe(true);
    expect(isAuthorizedWsRequest('/ext', undefined, 'secret')).toBe(false);
    expect(isAuthorizedWsRequest('/ext?token=wrong', undefined, 'secret')).toBe(false);
    expect(isAuthorizedWsRequest('/ext?token=secret', undefined, 'secret')).toBe(true);
    expect(isAuthorizedWsRequest('/ext', 'Bearer secret', 'secret')).toBe(true);
  });
});
