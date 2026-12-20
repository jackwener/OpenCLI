import { AsyncLocalStorage } from 'node:async_hooks';
import { CliError } from '../errors.js';

export interface DaemonRunContext {
  runId: string;
  command: string;
  access: 'read' | 'write';
}

interface BrowserCommandScope {
  lease: DaemonRunContext | null;
  timeout: number | null;
  expired: boolean;
}

const runs = new AsyncLocalStorage<BrowserCommandScope>();
// Standalone clients (e.g. doctor) do not enter the adapter executor.
const standalone: BrowserCommandScope = { lease: null, timeout: null, expired: false };

export function browserCommandScope(): BrowserCommandScope {
  return runs.getStore() ?? standalone;
}

export function assertBrowserDispatch(): void {
  if (browserCommandScope().expired) {
    throw new CliError('command_expired', 'The adapter finished before this request could be sent.',
      'Check the page for any earlier actions before retrying.');
  }
}

/** A timeout stops future dispatch. It cannot recall an in-flight request. */
export function withBrowserCommand<T>(action: () => Promise<T>): Promise<T> {
  assertBrowserDispatch();
  const scope: BrowserCommandScope = { lease: null, timeout: null, expired: false };
  return runs.run(scope, async () => {
    try { return await action(); }
    finally { scope.expired = true; }
  });
}
