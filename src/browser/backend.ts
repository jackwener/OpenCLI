import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ConfigError, getErrorMessage } from '../errors.js';
import type { IBrowserFactory } from '../runtime.js';

export type BrowserBackend = new () => IBrowserFactory;
export const BACKEND_API_VERSION = 1;

export function backendModule(): string | undefined {
  return process.env.OPENCLI_BACKEND_MODULE?.trim() || undefined;
}

export function checkBackendConflict(): void {
  if (backendModule() && process.env.OPENCLI_CDP_ENDPOINT) {
    throw new ConfigError('OPENCLI_BACKEND_MODULE conflicts with OPENCLI_CDP_ENDPOINT.');
  }
}

/** Metadata only. Shared by doctor and the execution path before import. */
export function checkBackendFile(file: string): void {
  checkBackendConflict();
  if (!isAbsolute(file)) {
    throw new ConfigError('OPENCLI_BACKEND_MODULE must be an absolute path to a trusted module.');
  }
  try {
    if (statSync(file).isFile()) return;
  } catch {
    // Missing or inaccessible paths are invalid too.
  }
  throw new ConfigError('OPENCLI_BACKEND_MODULE must point to an accessible regular file.');
}

/** The user explicitly trusts this code. Never load it during discovery or diagnostics. */
export async function loadBrowserBackend(file: string): Promise<BrowserBackend> {
  checkBackendFile(file);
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
  if (provider.apiVersion !== BACKEND_API_VERSION) {
    throw new ConfigError(`Expected browser backend static apiVersion = ${BACKEND_API_VERSION}.`);
  }
  return provider;
}

export function requireBrowserBridge(operation: string): void {
  if (backendModule()) {
    throw new ConfigError(`${operation} requires Browser Bridge and cannot use OPENCLI_BACKEND_MODULE.`);
  }
}
