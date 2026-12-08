/**
 * Host-package ESM resolution for symlinked and Windows-junctioned user adapters.
 *
 * When ~/.opencli/clis/<site> (or ~/.opencli/clis itself) is a symlink or NTFS
 * junction pointing outside ~/.opencli/, Node.js and Bun dereference the path
 * before walking up for `node_modules/@jackwener/opencli`. Installing a lazy,
 * root-scoped resolver hook lets those linked adapters resolve
 * `@jackwener/opencli` / `@jackwener/opencli/*` against the running host
 * package without writing `node_modules` into the external adapter directory.
 */

import * as fs from 'node:fs';
import * as nodeModule from 'node:module';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse as parseAcorn } from 'acorn';
import { findPackageRoot } from './package-paths.js';

const PACKAGE_ROOT = findPackageRoot(fileURLToPath(import.meta.url));
const HOST_PACKAGE_JSON_URL = pathToFileURL(path.join(PACKAGE_ROOT, 'package.json')).href;
const ASYNC_ACK_TIMEOUT_MS = 5000;

export function normalizeFsPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isPathInsideDir(childPath: string, rootDir: string): boolean {
  const rel = path.relative(rootDir, childPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function isHostOpencliSpecifier(specifier: string): boolean {
  return specifier === '@jackwener/opencli' || specifier.startsWith('@jackwener/opencli/');
}

/** Check if targetPath itself is a symlink or junction (stripping any trailing separator). */
export async function isSymbolicLinkPath(targetPath: string): Promise<boolean> {
  try {
    return (await fs.promises.lstat(path.resolve(targetPath))).isSymbolicLink();
  } catch {
    return false;
  }
}

export type BunPluginRuntime = {
  plugin?: (plugin: {
    name: string;
    setup(build: {
      onResolve(
        options: { filter: RegExp },
        callback: (args: { path: string; importer: string }) => { path: string } | undefined | void,
      ): void;
    }): void;
  }) => void;
  resolveSync?: (specifier: string, parent: string) => string;
};

export interface LinkedAdapterRegistrarDeps {
  packageRoot?: string;
  registerHooks?: typeof nodeModule.registerHooks;
  register?: typeof nodeModule.register;
  bunRuntime?: BunPluginRuntime;
}

export interface LinkedAdapterRegistrar {
  registerRoot(targetPath: string): Promise<void>;
  getMode(): 'none' | 'bun' | 'sync' | 'async' | 'unavailable';
  dispose(): void;
}

/**
 * Detect genuine top-level ESM import/export declarations using Acorn AST
 * parsing, avoiding false positives/negatives from comments, string literals,
 * or browser snippets mentioning `require(` / `module.exports`.
 */
export function hasTopLevelEsmSyntax(source: string): boolean {
  try {
    const ast = parseAcorn(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
    return ast.body.some((node) => (
      node.type === 'ImportDeclaration' ||
      node.type === 'ExportNamedDeclaration' ||
      node.type === 'ExportDefaultDeclaration' ||
      node.type === 'ExportAllDeclaration'
    ));
  } catch {
    return false;
  }
}

const ASYNC_LINKED_ADAPTER_HOOK_SOURCE = `
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

let hostPkgUrl = '';
let acornParse = null;
const roots = new Set();
const NODE_MODULES_RE = /(?:^|[\\\\/])node_modules(?:[\\\\/]|$)/i;

const normalize = (p) => {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

function getAcornParse() {
  if (acornParse !== null) return acornParse;
  try {
    acornParse = createRequire(hostPkgUrl)('acorn').parse;
  } catch {
    acornParse = undefined;
  }
  return acornParse;
}

function hasTopLevelEsmSyntax(source) {
  const parse = getAcornParse();
  if (typeof parse !== 'function') return false;
  try {
    const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
    return ast.body.some((node) => (
      node.type === 'ImportDeclaration' ||
      node.type === 'ExportNamedDeclaration' ||
      node.type === 'ExportDefaultDeclaration' ||
      node.type === 'ExportAllDeclaration'
    ));
  } catch {
    return false;
  }
}

export function initialize(data) {
  hostPkgUrl = data.hostPkgUrl;
  for (const r of data.roots) roots.add(normalize(r));
  data.port.on('message', (msg) => {
    if (msg && typeof msg.root === 'string') {
      roots.add(normalize(msg.root));
    }
    if (msg && msg.ackId !== undefined) {
      data.port.postMessage({ ackId: msg.ackId });
    }
  });
  data.port.unref?.();
}

function isInsideLinkedRoot(fileUrl) {
  if (!fileUrl || !fileUrl.startsWith('file:')) return false;
  try {
    const filePath = normalize(fileURLToPath(fileUrl));
    for (const root of roots) {
      const rel = path.relative(root, filePath);
      if (rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))) return true;
    }
  } catch {}
  return false;
}

function nearestPackageTypeState(filePath) {
  let dir = path.dirname(filePath);
  while (true) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
        return pkg?.type === 'module' || pkg?.type === 'commonjs' ? 'explicit' : 'typeless';
      } catch {
        return 'invalid';
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return 'typeless';
    dir = parent;
  }
}

export async function resolve(specifier, context, nextResolve) {
  if (
    (specifier === '@jackwener/opencli' || specifier.startsWith('@jackwener/opencli/'))
    && isInsideLinkedRoot(context.parentURL)
  ) {
    return nextResolve(specifier, { ...context, parentURL: hostPkgUrl });
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (loaded.format !== 'commonjs' || !url.startsWith('file:') || !isInsideLinkedRoot(url)) {
    return loaded;
  }
  try {
    const filePath = fileURLToPath(url);
    if (path.extname(filePath).toLowerCase() !== '.js' || NODE_MODULES_RE.test(filePath)) {
      return loaded;
    }
    if (nearestPackageTypeState(filePath) !== 'typeless') {
      return loaded;
    }
    const source = fs.readFileSync(filePath, 'utf-8');
    if (hasTopLevelEsmSyntax(source)) {
      return nextLoad(url, { ...context, format: 'module' });
    }
  } catch {}
  return loaded;
}
`;

export function createLinkedAdapterRegistrar(deps: LinkedAdapterRegistrarDeps = {}): LinkedAdapterRegistrar {
  const packageRoot = deps.packageRoot ?? PACKAGE_ROOT;
  const hostPkgUrl = pathToFileURL(path.join(packageRoot, 'package.json')).href;
  const linkedRoots = new Set<string>();
  const rootReadiness = new Map<string, Promise<void>>();
  let mode: 'none' | 'bun' | 'sync' | 'async' | 'unavailable' = 'none';
  let asyncPort: MessagePort | null = null;
  let ackSeq = 0;
  let pendingAsyncAcks = 0;
  let syncHandle: { deregister(): void } | null = null;

  function isLocationInsideLinkedRoots(location: string | undefined): boolean {
    if (!location) return false;
    // Reject non-file URL schemes (e.g. data:, node:, http:) while allowing
    // absolute Windows drive paths (C:\... or C:/...).
    if (!location.startsWith('file:') && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(location) && !/^[a-zA-Z]:[\\/]/.test(location)) {
      return false;
    }
    try {
      const rawPath = location.startsWith('file:') ? fileURLToPath(location) : location;
      const normalized = normalizeFsPath(rawPath);
      for (const root of linkedRoots) {
        if (isPathInsideDir(normalized, root)) return true;
      }
      const realNormalized = normalizeFsPath(fs.realpathSync(rawPath));
      if (realNormalized !== normalized) {
        for (const root of linkedRoots) {
          if (isPathInsideDir(realNormalized, root)) return true;
        }
      }
    } catch { /* ignore non-file, missing, or malformed URLs */ }
    return false;
  }

  function postRootToAsyncHook(port: MessagePort, root: string): Promise<void> {
    const ackId = ++ackSeq;
    const refPort = port as unknown as { ref?: () => void; unref?: () => void };
    if (pendingAsyncAcks === 0) {
      refPort.ref?.();
    }
    pendingAsyncAcks += 1;

    return new Promise<void>((resolve) => {
      let settled = false;
      const finalize = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        port.removeEventListener('message', onMessage);
        port.removeEventListener('messageerror', finalize);
        port.removeEventListener('close', finalize);
        pendingAsyncAcks = Math.max(0, pendingAsyncAcks - 1);
        if (pendingAsyncAcks === 0) {
          refPort.unref?.();
        }
        resolve();
      };
      const onMessage = (event: MessageEvent) => {
        if ((event.data as { ackId?: number } | undefined)?.ackId === ackId) {
          finalize();
        }
      };
      const timer = setTimeout(finalize, ASYNC_ACK_TIMEOUT_MS);
      (timer as unknown as { unref?: () => void }).unref?.();
      port.addEventListener('message', onMessage);
      port.addEventListener('messageerror', finalize);
      port.addEventListener('close', finalize);
      port.start?.();
      port.postMessage({ root, ackId });
    });
  }

  function installHookIfNeeded(): void {
    if (mode !== 'none') return;

    const bun = 'bunRuntime' in deps
      ? deps.bunRuntime
      : (globalThis as { Bun?: BunPluginRuntime }).Bun;
    if (typeof bun?.plugin === 'function' && typeof bun?.resolveSync === 'function') {
      try {
        bun.plugin({
          name: 'opencli-linked-adapters',
          setup(build) {
            build.onResolve({ filter: /^@jackwener\/opencli(?:\/.*)?$/ }, (args) => {
              if (!isLocationInsideLinkedRoots(args.importer)) return undefined;
              return { path: bun.resolveSync!(args.path, packageRoot) };
            });
          },
        });
        mode = 'bun';
        return;
      } catch {
        // Fall through to Node hooks if Bun.plugin is unavailable or rejected.
      }
    }

    const registerHooks = 'registerHooks' in deps
      ? deps.registerHooks
      : (nodeModule as { registerHooks?: typeof nodeModule.registerHooks }).registerHooks;
    if (typeof registerHooks === 'function') {
      try {
        // Node >= 22.15 already enables native ESM/CJS syntax detection by default,
        // so only resolve() needs to redirect host package imports.
        syncHandle = registerHooks({
          resolve(specifier, context, nextResolve) {
            if (isHostOpencliSpecifier(specifier) && context.parentURL?.startsWith('file:') && isLocationInsideLinkedRoots(context.parentURL)) {
              return nextResolve(specifier, { ...context, parentURL: hostPkgUrl });
            }
            return nextResolve(specifier, context);
          },
        });
        mode = 'sync';
        return;
      } catch {
        // Fall through to async register() or no-op.
      }
    }

    const register = 'register' in deps
      ? deps.register
      : (nodeModule as { register?: typeof nodeModule.register }).register;
    if (typeof register === 'function') {
      try {
        const { port1, port2 } = new MessageChannel();
        register(`data:text/javascript,${encodeURIComponent(ASYNC_LINKED_ADAPTER_HOOK_SOURCE)}`, {
          parentURL: import.meta.url,
          data: {
            hostPkgUrl,
            roots: [...linkedRoots],
            port: port2,
          },
          transferList: [port2],
        });
        (port1 as unknown as { unref?: () => void }).unref?.();
        asyncPort = port1;
        mode = 'async';
        return;
      } catch {
        mode = 'unavailable';
        return;
      }
    }

    mode = 'unavailable';
  }

  return {
    async registerRoot(targetPath: string): Promise<void> {
      let realDir: string;
      try {
        const resolved = await fs.promises.realpath(path.resolve(targetPath));
        const stat = await fs.promises.stat(resolved);
        realDir = normalizeFsPath(stat.isDirectory() ? resolved : path.dirname(resolved));
      } catch {
        return;
      }

      const existingReady = rootReadiness.get(realDir);
      if (existingReady) {
        await existingReady;
        return;
      }

      linkedRoots.add(realDir);
      const wasUninitialized = mode === 'none';
      installHookIfNeeded();

      const readyPromise = !wasUninitialized && mode === 'async' && asyncPort
        ? postRootToAsyncHook(asyncPort, realDir)
        : Promise.resolve();
      rootReadiness.set(realDir, readyPromise);
      await readyPromise;
    },

    getMode() {
      return mode;
    },

    dispose() {
      syncHandle?.deregister();
      syncHandle = null;
      asyncPort?.close();
      asyncPort = null;
      linkedRoots.clear();
      rootReadiness.clear();
      pendingAsyncAcks = 0;
      mode = 'none';
    },
  };
}

const defaultRegistrar = createLinkedAdapterRegistrar({ packageRoot: PACKAGE_ROOT });

/**
 * Ensure symlinked/junctioned user adapters outside ~/.opencli/ can resolve
 * `@jackwener/opencli/*` imports against the running host package without
 * mutating the external target directory.
 */
export function registerLinkedAdapterRoot(targetPath: string): Promise<void> {
  return defaultRegistrar.registerRoot(targetPath);
}

export { HOST_PACKAGE_JSON_URL };
