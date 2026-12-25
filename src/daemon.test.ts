import { describe, expect, it } from 'vitest';

import { OFFICIAL_EXTENSION_ID } from './constants.js';
import {
  COMMAND_RESULT_UNKNOWN_CODE,
  COMMAND_RESULT_UNKNOWN_HINT,
  DAEMON_BUSY_CODE,
  buildCommandDispatchFailure,
  buildCommandTimeoutFailure,
  buildDaemonBusyFailure,
  buildExtensionDisconnectFailure,
  commandResultUnknownMessage,
  formatDaemonOccupantsSummary,
  getResponseCorsHeaders,
  isAllowedExtensionOrigin,
  isDaemonStatusBusy,
  parseChromeExtensionOrigin,
  resolveProfileRoute,
} from './daemon-utils.js';

const OFFICIAL_ORIGIN = `chrome-extension://${OFFICIAL_EXTENSION_ID}`;
const OTHER_EXTENSION_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER_ORIGIN = `chrome-extension://${OTHER_EXTENSION_ID}`;

describe('extension origin validation', () => {
  it('parses valid 32-character a-p Chromium extension origins', () => {
    expect(parseChromeExtensionOrigin(OFFICIAL_ORIGIN)).toEqual({
      origin: OFFICIAL_ORIGIN,
      extensionId: OFFICIAL_EXTENSION_ID,
    });
  });

  it.each([
    undefined,
    '',
    'null',
    'https://example.com',
    'chrome-extension://',
    'chrome-extension://abc123',
    'chrome-extension://ildkmabpimmkaediidaifkhjpohdnifk/',
    'chrome-extension://ILDKMABPIMMKAEDIIDAIFKHJPOHDNIFK',
    'chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz',
    'chrome-extension://ildkmabpimmkaediidaifkhjpohdnifk/page.html',
  ])('rejects missing or malformed origin: %s', (origin) => {
    expect(parseChromeExtensionOrigin(origin)).toBeNull();
    expect(isAllowedExtensionOrigin(origin)).toBe(false);
  });

  it('allows any valid extension origin when no allowlist is configured, and enforces opt-in allowlists', () => {
    expect(isAllowedExtensionOrigin(OFFICIAL_ORIGIN)).toBe(true);
    expect(isAllowedExtensionOrigin(OTHER_ORIGIN)).toBe(true);
    expect(isAllowedExtensionOrigin(OTHER_ORIGIN, new Set())).toBe(true);

    const pinned = new Set([OFFICIAL_EXTENSION_ID]);
    expect(isAllowedExtensionOrigin(OFFICIAL_ORIGIN, pinned)).toBe(true);
    expect(isAllowedExtensionOrigin(OTHER_ORIGIN, pinned)).toBe(false);
  });
});

describe('getResponseCorsHeaders', () => {
  it('allows a valid Browser Bridge extension origin to read /ping', () => {
    expect(getResponseCorsHeaders('/ping', OFFICIAL_ORIGIN)).toEqual({
      'Access-Control-Allow-Origin': OFFICIAL_ORIGIN,
      Vary: 'Origin',
    });
  });

  it('enforces allowedExtensionIds on /ping CORS headers when configured', () => {
    const pinned = new Set([OFFICIAL_EXTENSION_ID]);
    expect(getResponseCorsHeaders('/ping', OFFICIAL_ORIGIN, pinned)).toEqual({
      'Access-Control-Allow-Origin': OFFICIAL_ORIGIN,
      Vary: 'Origin',
    });
    expect(getResponseCorsHeaders('/ping', OTHER_ORIGIN, pinned)).toBeUndefined();
  });

  it('does not add CORS headers for ordinary web or malformed extension origins', () => {
    expect(getResponseCorsHeaders('/ping', 'https://example.com')).toBeUndefined();
    expect(getResponseCorsHeaders('/ping', 'chrome-extension://abc123')).toBeUndefined();
  });

  it('does not add CORS headers when origin is absent', () => {
    expect(getResponseCorsHeaders('/ping')).toBeUndefined();
  });

  it('does not add CORS headers for command endpoints even from the extension origin', () => {
    expect(getResponseCorsHeaders('/command', OFFICIAL_ORIGIN)).toBeUndefined();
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

  it('detects active daemon occupancy and formats actionable daemon_busy failures', () => {
    expect(isDaemonStatusBusy(null)).toBe(false);
    expect(isDaemonStatusBusy({ pending: 0, sessionLeases: [], siteSlots: [] })).toBe(false);
    expect(isDaemonStatusBusy({ pending: 0, siteSlots: [{ runId: null, waiting: 0 }] })).toBe(false);
    expect(isDaemonStatusBusy({ pending: 1 })).toBe(true);
    expect(isDaemonStatusBusy({ pending: 0, sessionLeases: [{ key: 'k' }] })).toBe(true);
    expect(isDaemonStatusBusy({ pending: 0, siteSlots: [{ runId: 'run_1', waiting: 0 }] })).toBe(true);

    const occupants = [
      { kind: 'pending' as const, id: 'cmd_1', contextId: 'work', action: 'exec', command: 'midjourney/generate', pid: 8188, ageMs: 12_000 },
      { kind: 'slot' as const, key: 'work\u241fmidjourney', contextId: 'work', slot: 0, runId: 'run_8188_1', pid: 8188, waiting: 1 },
    ];
    expect(formatDaemonOccupantsSummary(occupants)).toContain('midjourney/generate');
    expect(formatDaemonOccupantsSummary(occupants)).toContain('pid=8188');
    const failure = buildDaemonBusyFailure(occupants);
    expect(failure).toMatchObject({
      status: 409,
      errorCode: DAEMON_BUSY_CODE,
      occupants,
    });
    expect(failure.errorHint).toContain('--wait');
    expect(failure.errorHint).toContain('--force');
  });
});
