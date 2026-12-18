import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ConfigError, getErrorMessage } from '../errors.js';
import type { IBrowserFactory } from '../runtime.js';

export type { IBrowserFactory, BrowserSurface, BrowserWindowMode } from '../runtime.js';
export type { IPage } from '../types.js';

export type BrowserBackend = new () => IBrowserFactory;

/** An explicitly selected module is trusted code. Never search the working directory. */
export async function loadBrowserBackend(file: string): Promise<BrowserBackend> {
  if (process.env.OPENCLI_CDP_ENDPOINT) {
    throw new ConfigError('OPENCLI_BACKEND_MODULE conflicts with OPENCLI_CDP_ENDPOINT.');
  }
  if (!isAbsolute(file)) {
    throw new ConfigError('OPENCLI_BACKEND_MODULE must be an absolute path to a trusted module.');
  }

  let provider;
  try {
    provider = (await import(pathToFileURL(file).href)).default;
  } catch (error) {
    throw new ConfigError(`Cannot load OPENCLI_BACKEND_MODULE: ${getErrorMessage(error)}`);
  }
  if (typeof provider !== 'function' || typeof provider.prototype?.connect !== 'function'
      || typeof provider.prototype?.close !== 'function') {
    throw new ConfigError('Expected a default export class with connect() and close() methods.');
  }
  return provider;
}

export function requireBrowserBridge(operation: string): void {
  if (process.env.OPENCLI_BACKEND_MODULE) {
    throw new ConfigError(`${operation} requires Browser Bridge and cannot use OPENCLI_BACKEND_MODULE.`);
  }
}
