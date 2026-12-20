import { Command, InvalidArgumentError } from 'commander';
import { ArgumentError } from '../errors.js';
import { normalizeOutputFormat, OUTPUT_FORMAT_HELP } from '../output-format.js';
import { render } from '../output.js';
import { fullName, getRegistry, snapshotCanonicalCommands, type CliCommand } from '../registry.js';

function integer(value: string): number {
  if (!/^\d+$/.test(value)) throw new InvalidArgumentError('Expected a non-negative integer.');
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new InvalidArgumentError('Integer is too large.');
  return number;
}

export function serializeAdapterCatalog(adapters: Iterable<CliCommand>, siteFilter?: string, query?: string) {
  const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  const unique = [...new Set(adapters)];
  return unique
    .filter(cmd => !siteFilter || cmd.site === siteFilter)
    .filter(cmd => {
      if (!terms.length) return true;
      const hay = `${cmd.site} ${cmd.name} ${(cmd.aliases ?? []).join(' ')} ${cmd.description ?? ''} ${cmd.domain ?? ''}`.toLowerCase();
      return terms.every(term => hay.includes(term));
    })
    .sort((a, b) => a.site.localeCompare(b.site) || a.name.localeCompare(b.name))
    .map(cmd => ({
      site: cmd.site,
      name: cmd.name,
      ...(cmd.aliases?.length ? { aliases: cmd.aliases } : {}),
      description: cmd.description ?? '',
      access: cmd.access,
      ...(cmd.example ? { example: cmd.example } : {}),
      ...(cmd.domain ? { domain: cmd.domain } : {}),
      strategy: (cmd.strategy ?? 'public').toString().toLowerCase(),
      browser: cmd.browser ?? true,
      args: (cmd.args ?? []).map(arg => ({
        name: arg.name,
        ...(arg.short ? { short: arg.short } : {}),
        type: arg.type ?? 'str',
        ...(arg.default !== undefined ? { default: arg.default } : {}),
        required: !!arg.required,
        ...(arg.valueRequired ? { valueRequired: true } : {}),
        ...(arg.positional ? { positional: true } : {}),
        help: arg.help ?? '',
        ...(arg.choices ? { choices: arg.choices } : {}),
      })),
      ...(cmd.columns?.length ? { columns: cmd.columns } : {}),
      ...(cmd.defaultFormat ? { defaultFormat: cmd.defaultFormat } : {}),
      ...(cmd.siteSession ? { siteSession: cmd.siteSession } : {}),
      ...(cmd.defaultWindowMode ? { defaultWindowMode: cmd.defaultWindowMode } : {}),
      origin: cmd.origin ?? 'builtin',
    }));
}

export function registerListCommand(program: Command): void {
  program.command('list').argument('[query]', 'Filter command names and descriptions')
    .description('Find available capabilities; inspect a command with --help -f json')
    .option('--site <site>', 'Only adapters for this site')
    .option('--catalog', 'Emit full machine-readable adapter catalog including user/plugin adapters')
    .option('--limit <n>', 'Maximum results (1–100)', integer, 25)
    .option('--offset <n>', 'Start offset from the previous result', integer, 0)
    .option('-f, --format <fmt>', OUTPUT_FORMAT_HELP, normalizeOutputFormat, 'json')
    .action((query, opts, cmdObj: Command) => {
      if (opts.catalog) {
        if (cmdObj.getOptionValueSource('limit') === 'cli' || cmdObj.getOptionValueSource('offset') === 'cli') {
          throw new ArgumentError(
            '--catalog emits the complete adapter catalog and cannot be combined with --limit or --offset.',
            'Remove --limit/--offset, or drop --catalog for paginated list output.',
          );
        }
        if (opts.format !== 'json' && opts.format !== 'jsonl' && opts.format !== 'yaml') {
          throw new ArgumentError(
            '--catalog only supports structured formats: json, jsonl, yaml.',
            'Re-run with -f json, -f jsonl, or -f yaml.',
          );
        }
        const entries = serializeAdapterCatalog(snapshotCanonicalCommands(getRegistry()).values(), opts.site, query);
        render(entries, { fmt: opts.format, fmtExplicit: true });
        return;
      }
      if (opts.limit < 1 || opts.limit > 100) {
        throw new ArgumentError('--limit must be between 1 and 100.', 'Choose a --limit value from 1 to 100.');
      }
      const adapters = [...snapshotCanonicalCommands(getRegistry()).values()];
      const sites = new Set(adapters.map(cmd => cmd.site));
      const rows: Array<{ command: string; description: string; access?: string }> = adapters
        .filter(cmd => !opts.site || cmd.site === opts.site)
        .map(cmd => ({ command: fullName(cmd).replace('/', ' '), description: cmd.description, access: cmd.access }));
      if (!opts.site) {
        const walk = (cmd: Command, prefix: string[]) => {
          if (cmd === program) { for (const child of cmd.commands) if (!sites.has(child.name())) walk(child, []); return; }
          const names = [...prefix, cmd.name()];
          if (cmd.commands.length) { for (const child of cmd.commands) walk(child, names); }
          else rows.push({ command: names.join(' '), description: cmd.description() });
        };
        walk(program, []);
      }
      const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
      const matches = rows.filter(row => terms.every(term => `${row.command} ${row.description}`.toLowerCase().includes(term)))
        .sort((a, b) => a.command.localeCompare(b.command));
      const commands = matches.slice(opts.offset, opts.offset + opts.limit);
      const nextOffset = opts.offset + commands.length < matches.length ? opts.offset + commands.length : undefined;
      render(opts.format === 'json' ? {
        commands, total: matches.length,
        ...(nextOffset !== undefined ? { nextOffset } : {})
      } : commands,
        { fmt: opts.format, fmtExplicit: true });
      // Only the JSON envelope carries total/nextOffset; tell other formats the page is partial.
      if (opts.format !== 'json' && nextOffset !== undefined) {
        process.stderr.write(`Showing ${opts.offset + 1}-${nextOffset} of ${matches.length} commands; rerun with --offset ${nextOffset} for more.\n`);
      }
    });
}
