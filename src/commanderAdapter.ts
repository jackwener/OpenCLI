/**
 * Commander adapter: bridges Registry commands to Commander subcommands.
 *
 * This is a THIN adapter — it only handles:
 * 1. Commander arg/option registration
 * 2. Collecting kwargs from Commander's action args
 * 3. Calling executeCommand (which handles browser sessions, validation, etc.)
 * 4. Rendering output and errors
 *
 * All execution logic lives in execution.ts.
 */

import { Command, Option } from 'commander';
import { loadLazyCommand } from './adapter-loader.js';
import { emitFailure } from './command-output.js';
import {
  commandHelpData,
  formatCommandOptionTerm,
  formatCommandHelpText,
  formatSiteCommandDescription,
  formatSiteHelpText,
  getRequestedHelpFormat,
  renderStructuredHelp,
  siteHelpData,
} from './help.js';
import { log } from './logger.js';
import { normalizeOutputFormat, OUTPUT_FORMAT_HELP } from './output-format.js';
import { render as renderOutput } from './output.js';
import { type CliCommand, fullName, getRegistry } from './registry.js';

/**
 * Register a single CliCommand as a Commander subcommand.
 */
export function registerCommandToProgram(siteCmd: Command, cmd: CliCommand): void {
  if (siteCmd.commands.some((c: Command) => c.name() === cmd.name)) return;

  const subCmd = siteCmd.command(cmd.name).description(formatSiteCommandDescription(cmd));
  if (cmd.aliases?.length) subCmd.aliases(cmd.aliases);

  // Register positional args first, then named options
  const positionalArgs: typeof cmd.args = [];
  for (const arg of cmd.args) {
    if (arg.positional) {
      const bracket = arg.required ? `<${arg.name}>` : `[${arg.name}]`;
      subCmd.argument(bracket, arg.help ?? '');
      positionalArgs.push(arg);
    } else {
      const option = new Option(formatCommandOptionTerm(arg), arg.help ?? '');
      // Commander takes `--no-x` for the opposite of `--x` and would store it as `x`.
      option.negate = false;
      if (arg.required) option.makeOptionMandatory();
      else if (arg.default != null) option.default(String(arg.default));
      subCmd.addOption(option);
    }
  }
  subCmd
    .option('-f, --format <fmt>', OUTPUT_FORMAT_HELP, normalizeOutputFormat, 'json')
    .option('--trace <mode>', 'Trace capture: off, on, retain-on-failure', 'off')
    .option('-v, --verbose', 'Debug output', false);
  if (cmd.browser) {
    subCmd
      .option('--window <mode>', 'Browser window mode: foreground or background')
      .option('--site-session <mode>', 'Adapter site session lifecycle: ephemeral or persistent')
      .option('--keep-tab <bool>', 'Keep the browser tab lease after the command finishes');
  }

  subCmd.helpInformation = () => {
    const format = getRequestedHelpFormat();
    return format ? renderStructuredHelp(commandHelpData(cmd), format) : formatCommandHelpText(cmd);
  };

  subCmd.action(async (...actionArgs: unknown[]) => {
    const actionOpts = actionArgs[positionalArgs.length] ?? {};
    const optionsRecord = typeof actionOpts === 'object' && actionOpts !== null ? actionOpts as Record<string, unknown> : {};
    const startTime = Date.now();

    // ── Execute + render ────────────────────────────────────────────────
    try {
      // ── Collect kwargs ────────────────────────────────────────────────
      const rawKwargs: Record<string, unknown> = {};
      for (let i = 0; i < positionalArgs.length; i++) {
        const v = actionArgs[i];
        if (v !== undefined) rawKwargs[positionalArgs[i].name] = v;
      }
      const optionSources: Record<string, string> = {};
      for (const arg of cmd.args) {
        if (arg.positional) continue;
        const camelName = arg.name.replace(/-([a-z])/g, (_m, ch: string) => ch.toUpperCase());
        const v = optionsRecord[arg.name] ?? optionsRecord[camelName];
        if (v !== undefined) rawKwargs[arg.name] = v;
        const source = subCmd.getOptionValueSource(camelName) ?? subCmd.getOptionValueSource(arg.name);
        if (source === 'cli') optionSources[arg.name] = source;
      }
      if (Object.keys(optionSources).length > 0) {
        rawKwargs.__opencliOptionSources = optionSources;
      }
      const { executeCommand, prepareCommandArgs } = await import('./execution.js');
      const resolved = await loadLazyCommand(cmd);
      const kwargs = prepareCommandArgs(resolved, rawKwargs);

      const verbose = optionsRecord.verbose === true;
      const format = typeof optionsRecord.format === 'string' ? optionsRecord.format : 'json';
      const formatExplicit = subCmd.getOptionValueSource('format') === 'cli';
      if (verbose) process.env.OPENCLI_VERBOSE = '1';
      const globals = typeof subCmd.optsWithGlobals === 'function' ? subCmd.optsWithGlobals() as Record<string, unknown> : {};
      const result = await executeCommand(resolved, kwargs, verbose, {
        prepared: true,
        ...(typeof globals.profile === 'string' && globals.profile.trim() ? { profile: globals.profile.trim() } : {}),
        ...(typeof optionsRecord.trace === 'string' && optionsRecord.trace !== 'off' ? { trace: optionsRecord.trace } : {}),
        ...(cmd.browser && typeof optionsRecord.window === 'string' ? { windowMode: optionsRecord.window } : {}),
        ...(cmd.browser && typeof optionsRecord.siteSession === 'string' ? { siteSession: optionsRecord.siteSession } : {}),
        ...(cmd.browser && typeof optionsRecord.keepTab === 'string' ? { keepTab: optionsRecord.keepTab } : {}),
      });
      if (result === null || result === undefined) {
        // Explicit content streaming has already written stdout (e.g. web read --stdout).
        if (kwargs.stdout !== true) renderOutput(null, { fmt: format, fmtExplicit: formatExplicit });
        return;
      }

      if (verbose && (!result || (Array.isArray(result) && result.length === 0))) {
        log.warn('Command returned an empty result.');
      }
      renderOutput(result, {
        fmt: format,
        fmtExplicit: formatExplicit,
        columns: resolved.columns,
        title: `${resolved.site}/${resolved.name}`,
        elapsed: (Date.now() - startTime) / 1000,
        source: fullName(resolved),
        footerExtra: resolved.footerExtra?.(kwargs),
      });
    } catch (err) {
      renderError(err, optionsRecord.verbose === true);
    }
  });
}

/** Emit a machine-readable failure and optional stderr stack. */
function renderError(err: unknown, verbose: boolean): void {
  emitFailure(err);
  if (verbose && err instanceof Error && err.stack) process.stderr.write(err.stack + '\n');
}

// Metadata is enough for root and site help. Let Commander select the site
// (including global options and aliases) before constructing its leaf parsers.
export function registerAllCommands(program: Command): string[] {
  const bySite = new Map<string, CliCommand[]>();
  for (const cmd of new Set(getRegistry().values())) {
    const group = bySite.get(cmd.site) ?? [];
    group.push(cmd);
    bySite.set(cmd.site, group);
  }
  for (const [site, commands] of bySite) {
    const group = program.command(site);
    group.helpInformation = () => {
      const format = getRequestedHelpFormat();
      return format ? renderStructuredHelp(siteHelpData(site, commands), format) : formatSiteHelpText(site, commands);
    };
  }
  program.hook('preSubcommand', (_, group) => {
    const commands = bySite.get(group.name());
    if (!commands) return;
    for (const cmd of commands) registerCommandToProgram(group, cmd);
    bySite.delete(group.name());
  });
  return [...bySite.keys()].sort((a, b) => a.localeCompare(b));
}
