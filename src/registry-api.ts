/**
 * Public registration API for OpenCLI adapters (`@jackwener/opencli/registry`).
 *
 * Re-exports ONLY the core command registration API — no serialization,
 * no transitive side-effects — to avoid circular dependency deadlocks when
 * adapters are dynamically imported during discovery.
 */

export { cli, Strategy, getRegistry, fullName, registerCommand } from './registry.js';
export type { CliCommand, Arg, CliOptions, CommandArgs, SiteSessionMode } from './registry.js';
export type { IPage } from './types.js';
