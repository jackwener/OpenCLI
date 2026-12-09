import { describe, expect, it } from 'vitest';
import { DAEMON_HOST, DAEMON_PORT, buildDaemonEndpoints } from './protocol';

describe('buildDaemonEndpoints', () => {
  it('defaults to the loopback daemon address when unconfigured', () => {
    expect(buildDaemonEndpoints()).toEqual({
      baseUrl: `http://${DAEMON_HOST}:${DAEMON_PORT}`,
      pingUrl: `http://${DAEMON_HOST}:${DAEMON_PORT}/ping`,
      statusUrl: `http://${DAEMON_HOST}:${DAEMON_PORT}/status`,
      wsUrl: `ws://${DAEMON_HOST}:${DAEMON_PORT}/ext`,
    });
  });

  it('supports custom host, https/wss upgrade, and bearer token query param', () => {
    expect(buildDaemonEndpoints('https://daemon.example.com:8443/', 'abc+123')).toEqual({
      baseUrl: 'https://daemon.example.com:8443',
      pingUrl: 'https://daemon.example.com:8443/ping',
      statusUrl: 'https://daemon.example.com:8443/status',
      wsUrl: 'wss://daemon.example.com:8443/ext?token=abc%2B123',
      token: 'abc+123',
    });
  });

  it('prepends http:// when scheme is omitted and falls back on invalid URLs', () => {
    expect(buildDaemonEndpoints('192.168.1.50:19825')).toMatchObject({
      baseUrl: 'http://192.168.1.50:19825',
      wsUrl: 'ws://192.168.1.50:19825/ext',
    });
    expect(buildDaemonEndpoints(':::invalid')).toMatchObject({
      baseUrl: `http://${DAEMON_HOST}:${DAEMON_PORT}`,
    });
  });
});
