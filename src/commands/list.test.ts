import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArgumentError } from '../errors.js';
import { registerListCommand, serializeAdapterCatalog } from './list.js';
import {
  getRegistry,
  registerCommand,
  snapshotCanonicalCommands,
  stampDiscoveredOrigins,
  Strategy,
  type CliCommand,
} from '../registry.js';

describe('serializeAdapterCatalog', () => {
  it('serializes builtin, user, override, and plugin adapters with args, example, and origin', () => {
    const builtinCmd: CliCommand = {
      site: 'hackernews',
      name: 'top',
      description: 'Top stories',
      access: 'read',
      browser: false,
      example: 'opencli hackernews top --limit 10',
      strategy: Strategy.PUBLIC,
      origin: 'builtin',
      args: [{ name: 'limit', type: 'int', default: 10, help: 'Story count' }],
    };
    const overrideCmd: CliCommand = {
      site: 'wttr',
      name: 'current',
      aliases: ['now'],
      description: 'Local override weather',
      access: 'read',
      browser: false,
      example: 'opencli wttr current Tokyo',
      strategy: Strategy.PUBLIC,
      origin: 'override',
      args: [{ name: 'city', type: 'str', positional: true, required: true, help: 'City name' }],
    };
    const userCmd: CliCommand = {
      site: 'privateprobe',
      name: 'ping',
      description: 'Custom private adapter',
      access: 'write',
      browser: true,
      domain: 'example.com',
      strategy: Strategy.COOKIE,
      origin: 'user',
      args: [{ name: 'count', type: 'int', default: 1, help: 'Ping count' }],
    };
    const pluginCmd: CliCommand = {
      site: 'acme',
      name: 'tickets',
      description: 'Plugin adapter',
      access: 'read',
      browser: false,
      strategy: Strategy.PUBLIC,
      origin: 'plugin',
      args: [],
    };

    // Include duplicate alias reference to verify deduplication.
    const result = serializeAdapterCatalog([overrideCmd, overrideCmd, userCmd, builtinCmd, pluginCmd]);
    expect(result).toHaveLength(4);
    expect(result.map(r => `${r.site}/${r.name}:${r.origin}`)).toEqual([
      'acme/tickets:plugin',
      'hackernews/top:builtin',
      'privateprobe/ping:user',
      'wttr/current:override',
    ]);
    expect(result[1]).toMatchObject({
      example: 'opencli hackernews top --limit 10',
      origin: 'builtin',
    });
    expect(result[3]).toMatchObject({
      aliases: ['now'],
      example: 'opencli wttr current Tokyo',
      origin: 'override',
    });
  });

  it('filters by site, aliases, and query terms', () => {
    const commands: CliCommand[] = [
      { site: 'alpha', name: 'one', aliases: ['first-alias'], description: 'First', access: 'read', browser: false, args: [] },
      { site: 'beta', name: 'two', description: 'Second', access: 'read', browser: false, args: [] },
    ];
    expect(serializeAdapterCatalog(commands, 'beta')).toHaveLength(1);
    expect(serializeAdapterCatalog(commands, undefined, 'first')).toHaveLength(1);
    expect(serializeAdapterCatalog(commands, undefined, 'first-alias')).toHaveLength(1);
  });
});

describe('stampDiscoveredOrigins', () => {
  it('classifies canonical commands accurately even with added or colliding aliases', () => {
    const registry = new Map<string, CliCommand>();

    // Built-in phase: wttr/current and guazi/browse (with alias guazi/list)
    const builtinWttr: CliCommand = {
      site: 'wttr',
      name: 'current',
      description: 'Built-in wttr',
      access: 'read',
      browser: false,
      args: [],
    };
    const builtinGuazi: CliCommand = {
      site: 'guazi',
      name: 'browse',
      aliases: ['list'],
      description: 'Built-in guazi',
      access: 'read',
      browser: false,
      args: [],
    };
    registry.set('wttr/current', builtinWttr);
    registry.set('guazi/browse', builtinGuazi);
    registry.set('guazi/list', builtinGuazi);
    stampDiscoveredOrigins(registry, new Map(), 'builtin');
    const builtinCanonical = snapshotCanonicalCommands(registry);

    // User phase:
    // 1. Override wttr/current AND add brand-new alias wttr/now -> MUST stay 'override'
    const overrideWttr: CliCommand = {
      site: 'wttr',
      name: 'current',
      aliases: ['now'],
      description: 'User override wttr',
      access: 'read',
      browser: false,
      args: [],
    };
    registry.set('wttr/current', overrideWttr);
    registry.set('wttr/now', overrideWttr);

    // 2. Brand-new user command guazi/custom whose alias collides with built-in alias guazi/list -> MUST stay 'user'
    const userGuazi: CliCommand = {
      site: 'guazi',
      name: 'custom',
      aliases: ['list'],
      description: 'Custom guazi command',
      access: 'read',
      browser: false,
      args: [],
    };
    registry.set('guazi/custom', userGuazi);
    registry.set('guazi/list', userGuazi);
    stampDiscoveredOrigins(registry, builtinCanonical, 'user');

    // Plugin phase
    const beforePlugins = snapshotCanonicalCommands(registry);
    const pluginCmd: CliCommand = {
      site: 'acme',
      name: 'search',
      aliases: ['find'],
      description: 'Plugin search',
      access: 'read',
      browser: false,
      args: [],
    };
    registry.set('acme/search', pluginCmd);
    registry.set('acme/find', pluginCmd);
    stampDiscoveredOrigins(registry, beforePlugins, 'plugin');

    expect(builtinGuazi.origin).toBe('builtin');
    expect(overrideWttr.origin).toBe('override');
    expect(userGuazi.origin).toBe('user');
    expect(pluginCmd.origin).toBe('plugin');
  });
});

describe('registerCommand alias/canonical collision handling', () => {
  afterEach(() => {
    getRegistry().clear();
  });

  it('preserves remaining aliases when a new canonical command collides with one alias', () => {
    registerCommand({
      site: 'guazi',
      name: 'browse',
      aliases: ['list', 'ls'],
      description: 'Built-in guazi',
      access: 'read',
      browser: false,
      args: [],
    });
    registerCommand({
      site: 'guazi',
      name: 'list',
      description: 'User guazi list',
      access: 'read',
      browser: false,
      args: [],
    });

    const registry = getRegistry();
    expect(registry.get('guazi/browse')?.aliases).toEqual(['ls']);
    expect(registry.get('guazi/ls')?.name).toBe('browse');
    expect(registry.get('guazi/list')?.name).toBe('list');
  });

  it('removes shadowed canonical command aliases so --catalog does not leak shadowed builtins', () => {
    registerCommand({
      site: 'wttr',
      name: 'current',
      aliases: ['now'],
      description: 'Built-in wttr',
      access: 'read',
      browser: false,
      args: [],
    });
    registerCommand({
      site: 'wttr',
      name: 'local',
      aliases: ['current'],
      description: 'User wttr local',
      access: 'read',
      browser: false,
      args: [],
    });

    const registry = getRegistry();
    expect(registry.has('wttr/now')).toBe(false);
    expect([...snapshotCanonicalCommands(registry).keys()]).toEqual(['wttr/local']);
  });
});

describe('list --catalog argument validation', () => {
  function build() {
    const program = new Command().exitOverride();
    registerListCommand(program);
    return program;
  }

  it('emits a catalog entry without the success envelope in JSON Lines mode', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const registry = getRegistry();
    try {
      registerCommand({ site: 'example-jsonl', name: 'one', description: 'One', access: 'read', browser: false, args: [] });
      await build().parseAsync(['node', 'opencli', 'list', '--catalog', '--site', 'example-jsonl', '-f', 'jsonl']);
      expect(log).toHaveBeenCalledTimes(1);
      expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ site: 'example-jsonl', name: 'one' });
    } finally {
      log.mockRestore();
      registry.delete('example-jsonl/one');
    }
  });

  it('rejects pagination and tabular formats for the full catalog', async () => {
    await expect(
      build().parseAsync(['node', 'opencli', 'list', '--catalog', '--limit', '5']),
    ).rejects.toThrow(ArgumentError);

    await expect(
      build().parseAsync(['node', 'opencli', 'list', '--catalog', '-f', 'table']),
    ).rejects.toThrow(ArgumentError);
  });
});
