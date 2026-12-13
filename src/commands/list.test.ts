import { describe, expect, it } from 'vitest';
import { serializeAdapterCatalog } from './list.js';
import { Strategy, type CliCommand } from '../registry.js';

describe('serializeAdapterCatalog', () => {
  it('serializes builtin, user, override, and plugin adapters with args and origin', () => {
    const commands: CliCommand[] = [
      {
        site: 'wttr',
        name: 'current',
        description: 'Local override weather',
        access: 'read',
        browser: false,
        strategy: Strategy.PUBLIC,
        origin: 'override',
        args: [
          { name: 'city', type: 'str', positional: true, required: true, help: 'City name' },
        ],
      },
      {
        site: 'privateprobe',
        name: 'ping',
        description: 'Custom private adapter',
        access: 'write',
        browser: true,
        domain: 'example.com',
        strategy: Strategy.COOKIE,
        origin: 'user',
        args: [
          { name: 'count', type: 'int', default: 1, help: 'Ping count' },
        ],
      },
    ];

    const result = serializeAdapterCatalog(commands);
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      site: 'privateprobe',
      name: 'ping',
      access: 'write',
      browser: true,
      origin: 'user',
      args: [{ name: 'count', type: 'int', default: 1, required: false, help: 'Ping count' }],
    });
    expect(result[1]).toMatchObject({
      site: 'wttr',
      name: 'current',
      access: 'read',
      browser: false,
      origin: 'override',
      args: [{ name: 'city', type: 'str', positional: true, required: true, help: 'City name' }],
    });
  });

  it('filters by site and query terms', () => {
    const commands: CliCommand[] = [
      { site: 'alpha', name: 'one', description: 'First', access: 'read', browser: false, args: [] },
      { site: 'beta', name: 'two', description: 'Second', access: 'read', browser: false, args: [] },
    ];
    expect(serializeAdapterCatalog(commands, 'beta')).toHaveLength(1);
    expect(serializeAdapterCatalog(commands, undefined, 'first')).toHaveLength(1);
  });
});
