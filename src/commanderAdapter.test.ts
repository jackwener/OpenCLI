import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { cli, collectRegistrations, type CliCommand } from './registry.js';
import { attachTraceReceipt, EmptyResultError, selectorError } from './errors.js';

const { mockExecuteCommand, mockRenderOutput } = vi.hoisted(() => ({
  mockExecuteCommand: vi.fn(),
  mockRenderOutput: vi.fn(),
}));

vi.mock('./execution.js', async () => {
  const actual = await vi.importActual<typeof import('./execution.js')>('./execution.js');
  return {
    ...actual,
    executeCommand: mockExecuteCommand,
  };
});

vi.mock('./output.js', () => ({
  render: mockRenderOutput,
}));

import { registerAllCommands, registerCommandToProgram } from './commanderAdapter.js';
import { commandHelpData, formatCommandHelpText } from './help.js';
import { serializeAdapterCatalog } from './commands/list.js';

describe('commanderAdapter arg passing', () => {
  const cmd: CliCommand = {
    site: 'paperreview',
    name: 'submit', access: 'read',
    description: 'Submit a PDF',
    browser: false,
    args: [
      { name: 'pdf', positional: true, required: true, help: 'Path to the paper PDF' },
      { name: 'dry-run', type: 'bool', default: false, help: 'Validate only' },
      { name: 'prepare-only', type: 'bool', default: false, help: 'Prepare only' },
    ],
    func: vi.fn(),
  };

  beforeEach(() => {
    mockExecuteCommand.mockReset();
    mockExecuteCommand.mockResolvedValue([]);
    mockRenderOutput.mockReset();
    delete process.env.OPENCLI_VERBOSE;
    process.exitCode = undefined;
  });

  it('rejects an unknown format before executing the command', async () => {
    const program = new Command();
    registerCommandToProgram(program.command('paperreview'), { ...cmd, access: 'write' });
    await expect(program.parseAsync(['node', 'opencli', 'paperreview', 'submit', './paper.pdf', '-f', 'bogus']))
      .rejects.toMatchObject({ code: 'ARGUMENT', exitCode: 2 });
    expect(mockExecuteCommand).not.toHaveBeenCalled();
  });

  it('passes bool flag values through to executeCommand for coercion', async () => {
    const program = new Command();
    const siteCmd = program.command('paperreview');
    registerCommandToProgram(siteCmd, cmd);

    await program.parseAsync(['node', 'opencli', 'paperreview', 'submit', './paper.pdf', '--dry-run', 'false']);

    expect(mockExecuteCommand).toHaveBeenCalled();
    const kwargs = mockExecuteCommand.mock.calls[0][1];
    expect(kwargs.pdf).toBe('./paper.pdf');
    expect(kwargs).toHaveProperty('dry-run');
  });

  it('passes valueless bool flags as true to executeCommand', async () => {
    const program = new Command();
    const siteCmd = program.command('paperreview');
    registerCommandToProgram(siteCmd, cmd);

    await program.parseAsync(['node', 'opencli', 'paperreview', 'submit', './paper.pdf', '--prepare-only']);

    expect(mockExecuteCommand).toHaveBeenCalled();
    const kwargs = mockExecuteCommand.mock.calls[0][1];
    expect(kwargs.pdf).toBe('./paper.pdf');
    expect(kwargs['prepare-only']).toBe(true);
  });

  it('passes option value sources through for adapters that need explicit-vs-default semantics', async () => {
    const program = new Command();
    const siteCmd = program.command('paperreview');
    registerCommandToProgram(siteCmd, cmd);

    await program.parseAsync(['node', 'opencli', 'paperreview', 'submit', './paper.pdf', '--prepare-only']);

    expect(mockExecuteCommand).toHaveBeenCalled();
    const kwargs = mockExecuteCommand.mock.calls[0][1];
    expect(kwargs.__opencliOptionSources).toMatchObject({
      'prepare-only': 'cli',
    });
  });

  it('passes explicit trace mode to executeCommand', async () => {
    const program = new Command();
    const siteCmd = program.command('paperreview');
    registerCommandToProgram(siteCmd, cmd);

    await program.parseAsync(['node', 'opencli', 'paperreview', 'submit', './paper.pdf', '--trace', 'retain-on-failure']);

    expect(mockExecuteCommand).toHaveBeenCalledWith(
      expect.objectContaining({ site: 'paperreview', name: 'submit' }),
      expect.objectContaining({ pdf: './paper.pdf' }),
      false,
      { prepared: true, trace: 'retain-on-failure' },
    );
  });

  it('rejects invalid bool values before calling executeCommand', async () => {
    const program = new Command();
    const siteCmd = program.command('paperreview');
    registerCommandToProgram(siteCmd, cmd);

    await program.parseAsync(['node', 'opencli', 'paperreview', 'submit', './paper.pdf', '--dry-run', 'maybe']);

    // prepareCommandArgs validates bools before dispatch; executeCommand should not be reached
    expect(mockExecuteCommand).not.toHaveBeenCalled();
  });
});

describe('commanderAdapter short option aliases', () => {
  const cmd: CliCommand = {
    site: 'demo',
    name: 'list', access: 'read',
    description: 'List things',
    browser: false,
    args: [
      { name: 'limit', short: 'l', type: 'int', default: 20, help: 'Max items' },
      { name: 'output', short: 'o', type: 'str', help: 'Output file' },
    ],
    func: vi.fn(),
  };

  beforeEach(() => {
    mockExecuteCommand.mockReset();
    mockExecuteCommand.mockResolvedValue([]);
    mockRenderOutput.mockReset();
    process.exitCode = undefined;
  });

  it.each([['-l', '-o'], ['--limit', '--output']])('maps %s and %s to canonical argument names', async (limit, output) => {
    const program = new Command();
    registerCommandToProgram(program.command('demo'), cmd);
    await program.parseAsync(['node', 'opencli', 'demo', 'list', limit, '10', output, 'out.json']);
    const kwargs = mockExecuteCommand.mock.calls[0][1];
    expect(Number(kwargs.limit)).toBe(10);
    expect(kwargs.output).toBe('out.json');
    expect(kwargs).not.toHaveProperty('l');
  });

  it('advertises the same alias in text, structured help and catalog output', () => {
    expect(formatCommandHelpText(cmd)).toContain('-l, --limit');
    const option = expect.objectContaining({ name: 'limit', short: 'l' });
    expect(commandHelpData(cmd).command_options).toContainEqual(option);
    expect(serializeAdapterCatalog([cmd])[0].args).toContainEqual(option);
  });
});

describe('commanderAdapter boolean alias support', () => {
  const cmd: CliCommand = {
    site: 'reddit',
    name: 'save', access: 'read',
    description: 'Save a post',
    browser: false,
    args: [
      { name: 'post-id', positional: true, required: true, help: 'Post ID' },
      { name: 'undo', type: 'boolean', default: false, help: 'Unsave instead of save' },
    ],
    func: vi.fn(),
  };

  beforeEach(() => {
    mockExecuteCommand.mockReset();
    mockExecuteCommand.mockResolvedValue([]);
    mockRenderOutput.mockReset();
    delete process.env.OPENCLI_VERBOSE;
    process.exitCode = undefined;
  });

  it('coerces default false for boolean args to a real boolean', async () => {
    const program = new Command();
    const siteCmd = program.command('reddit');
    registerCommandToProgram(siteCmd, cmd);

    await program.parseAsync(['node', 'opencli', 'reddit', 'save', 't3_abc123']);

    expect(mockExecuteCommand).toHaveBeenCalled();
    const kwargs = mockExecuteCommand.mock.calls[0][1];
    expect(kwargs['post-id']).toBe('t3_abc123');
    expect(kwargs.undo).toBe(false);
  });

  it('coerces explicit false for boolean args to a real boolean', async () => {
    const program = new Command();
    const siteCmd = program.command('reddit');
    registerCommandToProgram(siteCmd, cmd);

    await program.parseAsync(['node', 'opencli', 'reddit', 'save', 't3_abc123', '--undo', 'false']);

    expect(mockExecuteCommand).toHaveBeenCalled();
    const kwargs = mockExecuteCommand.mock.calls[0][1];
    expect(kwargs.undo).toBe(false);
  });
});

describe('commanderAdapter options whose name starts with no-', () => {
  const cmd: CliCommand = {
    site: 'weread-official',
    name: 'book', access: 'read',
    description: 'Book details',
    browser: false,
    args: [
      { name: 'no-chapters', type: 'boolean', default: false, help: 'Skip the chapters' },
      { name: 'no-progress', type: 'boolean', help: 'Skip the reading progress' },
      { name: 'progress', help: 'An option of its own' },
    ],
    func: vi.fn(),
  };

  beforeEach(() => {
    mockExecuteCommand.mockReset();
    mockExecuteCommand.mockResolvedValue([]);
    mockRenderOutput.mockReset();
    delete process.env.OPENCLI_VERBOSE;
    process.exitCode = undefined;
  });

  it.each([
    { argv: [], kwargs: { 'no-chapters': false } },
    { argv: ['--no-chapters'], kwargs: { 'no-chapters': true } },
    { argv: ['--no-chapters', 'false'], kwargs: { 'no-chapters': false } },
    { argv: ['--no-progress', '--progress', '50'], kwargs: { 'no-chapters': false, 'no-progress': true, progress: '50' } },
  ])('passes $argv to the adapter', async ({ argv, kwargs }) => {
    const program = new Command();
    const siteCmd = program.command('weread-official');
    registerCommandToProgram(siteCmd, cmd);

    await program.parseAsync(['node', 'opencli', 'weread-official', 'book', ...argv]);

    const { __opencliOptionSources: sources, ...passed } = mockExecuteCommand.mock.calls[0][1];
    expect(passed).toEqual(kwargs);
    expect(Object.keys(sources ?? {})).toEqual(argv.filter(arg => arg.startsWith('--')).map(arg => arg.slice(2)));
  });
});

describe('commanderAdapter value-required optional options', () => {
  const cmd: CliCommand = {
    site: 'instagram',
    name: 'post', access: 'read',
    description: 'Post to Instagram',
    browser: true,
    args: [
      { name: 'image', valueRequired: true, help: 'Single image path' },
      { name: 'images', valueRequired: true, help: 'Comma-separated image paths' },
      { name: 'content', positional: true, required: false, help: 'Caption text' },
    ],
    validateArgs: (kwargs) => {
      if (!kwargs.image && !kwargs.images) {
        throw new Error('media required');
      }
    },
    func: vi.fn(),
  };

  beforeEach(() => {
    mockExecuteCommand.mockReset();
    mockExecuteCommand.mockResolvedValue([]);
    mockRenderOutput.mockReset();
    delete process.env.OPENCLI_VERBOSE;
    process.exitCode = undefined;
  });

  it('requires a value when --image is present', async () => {
    const program = new Command();
    program.exitOverride();
    const siteCmd = program.command('instagram');
    registerCommandToProgram(siteCmd, cmd);

    await expect(
      program.parseAsync(['node', 'opencli', 'instagram', 'post', '--image']),
    ).rejects.toMatchObject({ code: 'commander.optionMissingArgument' });
    expect(mockExecuteCommand).not.toHaveBeenCalled();
  });

  it('runs validateArgs before executeCommand so missing media does not dispatch the browser command', async () => {
    const program = new Command();
    const siteCmd = program.command('instagram');
    registerCommandToProgram(siteCmd, cmd);

    await program.parseAsync(['node', 'opencli', 'instagram', 'post', 'caption only']);

    expect(mockExecuteCommand).not.toHaveBeenCalled();
    expect(process.exitCode).toBeDefined();
  });
});

describe('commanderAdapter command aliases', () => {
  const cmd: CliCommand = {
    site: 'notebooklm',
    name: 'get',
    access: 'read',
    aliases: ['metadata'],
    description: 'Get notebook metadata',
    browser: false,
    args: [],
    func: vi.fn(),
  };

  beforeEach(() => {
    mockExecuteCommand.mockReset();
    mockExecuteCommand.mockResolvedValue([]);
    mockRenderOutput.mockReset();
    delete process.env.OPENCLI_VERBOSE;
    process.exitCode = undefined;
  });

  it('builds only the selected site, with the same aliases and fresh options on repeated dispatch', async () => {
    await collectRegistrations(async () => {
      cli({ ...cmd, browser: false, args: [{ name: 'max-items', short: 'm', type: 'int', default: 7 }] });
      cli({ ...cmd, browser: false, site: 'other' });
      const program = new Command().option('--profile <name>').enablePositionalOptions().exitOverride();
      expect(registerAllCommands(program)).toEqual(['notebooklm', 'other']);
      const [first, second] = program.commands;
      expect(second.helpInformation()).toContain('Get notebook metadata');
      expect(program.commands.map(site => site.commands.length)).toEqual([0, 0]);

      await program.parseAsync(['--profile', 'demo', 'notebooklm', 'metadata', '-m9'], { from: 'user' });
      expect(first.commands.map(child => child.name())).toEqual(['get']);
      expect(second.commands).toHaveLength(0);
      expect(mockExecuteCommand).toHaveBeenLastCalledWith(expect.objectContaining({ site: 'notebooklm' }),
        expect.objectContaining({ 'max-items': 9 }), false, { prepared: true, profile: 'demo' });

      await program.parseAsync(['notebooklm', 'get'], { from: 'user' });
      expect(first.commands).toHaveLength(1);
      expect(mockExecuteCommand).toHaveBeenLastCalledWith(expect.objectContaining({ site: 'notebooklm' }),
        { 'max-items': 7 }, false, { prepared: true });
      await program.parseAsync(['other', 'metadata'], { from: 'user' });
      expect(mockExecuteCommand).toHaveBeenCalledTimes(3);
      expect(second.commands).toHaveLength(1);
    });
  });

  it('registers aliases with Commander so compatibility names execute the same command', async () => {
    const program = new Command();
    const siteCmd = program.command('notebooklm');
    registerCommandToProgram(siteCmd, cmd);

    await program.parseAsync(['node', 'opencli', 'notebooklm', 'metadata']);

    expect(mockExecuteCommand).toHaveBeenCalledWith(cmd, {}, false, { prepared: true });
  });
});

describe('commanderAdapter validation preparation', () => {
  beforeEach(() => {
    mockExecuteCommand.mockReset();
    mockExecuteCommand.mockResolvedValue([]);
    mockRenderOutput.mockReset();
    delete process.env.OPENCLI_VERBOSE;
    process.exitCode = undefined;
  });

  it('prepares args once before dispatching to executeCommand', async () => {
    const validateArgs = vi.fn();
    const program = new Command();
    const siteCmd = program.command('test');

    registerCommandToProgram(siteCmd, {
      site: 'test',
      name: 'run', access: 'read',
      description: 'Run test command',
      browser: false,
      args: [{ name: 'count', default: '1', help: 'Count' }],
      validateArgs,
      func: vi.fn(),
    });

    await program.parseAsync(['node', 'opencli', 'test', 'run']);

    expect(validateArgs).toHaveBeenCalledTimes(1);
    expect(mockExecuteCommand).toHaveBeenCalledWith(
      expect.objectContaining({ site: 'test', name: 'run' }),
      { count: '1' },
      false,
      { prepared: true },
    );
  });
});

describe('commanderAdapter default formats', () => {
  const cmd: CliCommand = {
    site: 'gemini',
    name: 'ask', access: 'read',
    description: 'Ask Gemini',
    browser: false,
    args: [],
    columns: ['response'],
    defaultFormat: 'plain',
    func: vi.fn(),
  };

  beforeEach(() => {
    mockExecuteCommand.mockReset();
    mockExecuteCommand.mockResolvedValue([{ response: 'hello' }]);
    mockRenderOutput.mockReset();
    delete process.env.OPENCLI_VERBOSE;
    process.exitCode = undefined;
  });

  it('defaults to JSON regardless of adapter presentation preferences', async () => {
    const program = new Command();
    const siteCmd = program.command('gemini');
    registerCommandToProgram(siteCmd, cmd);

    await program.parseAsync(['node', 'opencli', 'gemini', 'ask']);

    expect(mockRenderOutput).toHaveBeenCalledWith(
      [{ response: 'hello' }],
      expect.objectContaining({ fmt: 'json' }),
    );
  });

  it('emits null for an empty adapter result', async () => {
    mockExecuteCommand.mockResolvedValue(null);
    const program = new Command();
    registerCommandToProgram(program.command('gemini'), cmd);
    await program.parseAsync(['node', 'opencli', 'gemini', 'ask']);
    expect(mockRenderOutput).toHaveBeenCalledWith(null, expect.objectContaining({ fmt: 'json' }));
  });

  it('preserves an explicit raw stdout export without appending JSON', async () => {
    mockExecuteCommand.mockResolvedValue(null);
    const program = new Command();
    registerCommandToProgram(program.command('gemini'), { ...cmd, args: [{ name: 'stdout', type: 'boolean', default: false }] });
    await program.parseAsync(['node', 'opencli', 'gemini', 'ask', '--stdout', 'true']);
    expect(mockRenderOutput).not.toHaveBeenCalled();
  });

  it('respects an explicit user format over the command defaultFormat', async () => {
    const program = new Command();
    const siteCmd = program.command('gemini');
    registerCommandToProgram(siteCmd, cmd);

    await program.parseAsync(['node', 'opencli', 'gemini', 'ask', '--format', 'json']);

    expect(mockRenderOutput).toHaveBeenCalledWith(
      [{ response: 'hello' }],
      expect.objectContaining({ fmt: 'json' }),
    );
  });
});

describe('commanderAdapter error envelope output', () => {
  const cmd: CliCommand = {
    site: 'xiaohongshu',
    name: 'note', access: 'read',
    description: 'Read one note',
    browser: false,
    args: [
      { name: 'note-id', positional: true, required: true, help: 'Note ID' },
    ],
    func: vi.fn(),
  };

  beforeEach(() => {
    mockExecuteCommand.mockReset();
    mockRenderOutput.mockReset();
    delete process.env.OPENCLI_VERBOSE;
    process.exitCode = undefined;
  });

  it('outputs JSON error envelope with adapter hint to stdout', async () => {
    const program = new Command();
    const siteCmd = program.command('xiaohongshu');
    registerCommandToProgram(siteCmd, cmd);

    const stderrSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mockExecuteCommand.mockRejectedValueOnce(
      new EmptyResultError(
        'xiaohongshu/note',
        'Pass the full search_result URL with xsec_token instead of a bare note ID.',
      ),
    );

    await program.parseAsync(['node', 'opencli', 'xiaohongshu', 'note', '69ca3927000000001a020fd5']);

    const output = stderrSpy.mock.calls.map(c => String(c[0])).join('');
    expect(output).toContain('"ok":false');
    expect(output).toContain('"code":"EMPTY_RESULT"');
    expect(output).toContain('xsec_token');

    stderrSpy.mockRestore();
  });

  it('outputs JSON error envelope for selector errors', async () => {
    const program = new Command();
    const siteCmd = program.command('xiaohongshu');
    registerCommandToProgram(siteCmd, cmd);

    const stderrSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mockExecuteCommand.mockRejectedValueOnce(
      selectorError('.note-title', 'The note title selector no longer matches the current page.'),
    );

    await program.parseAsync(['node', 'opencli', 'xiaohongshu', 'note', '69ca3927000000001a020fd5']);

    const output = stderrSpy.mock.calls.map(c => String(c[0])).join('');
    expect(output).toContain('"ok":false');
    expect(output).toContain('"code":"SELECTOR"');
    expect(output).toContain('selector no longer matches');

    stderrSpy.mockRestore();
  });

  it('does not add an AutoFix rerun hint when trace is already enabled', async () => {
    const program = new Command();
    const siteCmd = program.command('xiaohongshu');
    registerCommandToProgram(siteCmd, cmd);

    const stderrSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mockExecuteCommand.mockRejectedValueOnce(selectorError('.note-title'));

    await program.parseAsync([
      'node',
      'opencli',
      'xiaohongshu',
      'note',
      '69ca3927000000001a020fd5',
      '--trace',
      'retain-on-failure',
    ]);

    const output = stderrSpy.mock.calls.map(c => String(c[0])).join('');
    expect(output).toContain('"code":"SELECTOR"');
    expect(output).not.toContain('AutoFix: re-run');

    stderrSpy.mockRestore();
  });

  it('includes trace metadata from the error envelope when execution attached it', async () => {
    const program = new Command();
    const siteCmd = program.command('xiaohongshu');
    registerCommandToProgram(siteCmd, cmd);

    const stderrSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = selectorError('.note-title');
    attachTraceReceipt(err, {
      schemaVersion: 1,
      opencliVersion: '1.7.8',
      traceId: 'trace-1',
      traceDir: '/tmp/opencli/profiles/default/traces/trace-1',
      summaryPath: '/tmp/opencli/profiles/default/traces/trace-1/summary.md',
      receiptPath: '/tmp/opencli/profiles/default/traces/trace-1/receipt.json',
      status: 'failure',
      createdAt: '2026-05-03T00:00:00.000Z',
      error: { code: 'SELECTOR', message: 'Could not find element: .note-title' },
    });
    mockExecuteCommand.mockRejectedValueOnce(err);

    await program.parseAsync([
      'node',
      'opencli',
      'xiaohongshu',
      'note',
      '69ca3927000000001a020fd5',
      '--trace',
      'retain-on-failure',
    ]);

    const output = stderrSpy.mock.calls.map(c => String(c[0])).join('');
    expect(JSON.parse(output).trace.traceId).toBe('trace-1');
    expect(output).toContain('/tmp/opencli/profiles/default/traces/trace-1');
    expect(output).toContain('/tmp/opencli/profiles/default/traces/trace-1/summary.md');
    expect(output).toContain('/tmp/opencli/profiles/default/traces/trace-1/receipt.json');

    stderrSpy.mockRestore();
  });
});
