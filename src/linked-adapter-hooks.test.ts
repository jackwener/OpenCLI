import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  createLinkedAdapterRegistrar,
  hasTopLevelEsmSyntax,
  isPathInsideDir,
  isSymbolicLinkPath,
  normalizeFsPath,
  type BunPluginRuntime,
} from './linked-adapter-hooks.js';

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('linked-adapter-hooks path helpers', () => {
  it('accepts filenames starting with ".." inside a root while rejecting parent escapes and prefix siblings', () => {
    const root = normalizeFsPath(path.join(os.tmpdir(), 'opencli-root'));
    expect(isPathInsideDir(root, root)).toBe(true);
    expect(isPathInsideDir(normalizeFsPath(path.join(root, '..helper.js')), root)).toBe(true);
    expect(isPathInsideDir(normalizeFsPath(path.join(root, '..dir', 'mod.js')), root)).toBe(true);
    expect(isPathInsideDir(normalizeFsPath(path.join(root, '..', 'other.js')), root)).toBe(false);
    expect(isPathInsideDir(normalizeFsPath(`${root}-sibling${path.sep}mod.js`), root)).toBe(false);
  });

  it('detects symlinked/junctioned directories even with a trailing path separator', async () => {
    const root = makeTempDir('opencli-sym-trail-');
    const target = path.join(root, 'target');
    const link = path.join(root, 'link');
    const linkType: fs.symlink.Type = process.platform === 'win32' ? 'junction' : 'dir';
    fs.mkdirSync(target, { recursive: true });
    fs.symlinkSync(target, link, linkType);

    expect(await isSymbolicLinkPath(link)).toBe(true);
    expect(await isSymbolicLinkPath(`${link}${path.sep}`)).toBe(true);
    expect(await isSymbolicLinkPath(target)).toBe(false);
  });
});

describe('createLinkedAdapterRegistrar', () => {
  it('installs Bun.plugin resolver when running under Bun and resolves linked importers against host root', async () => {
    const root = makeTempDir('opencli-bun-hook-');
    const externalSite = path.join(root, 'ext', 'demo');
    fs.mkdirSync(externalSite, { recursive: true });

    let capturedCallback: ((args: { path: string; importer: string }) => { path: string } | undefined | void) | null = null;
    const resolveSync = vi.fn((specifier: string, parent: string) => `${parent}::${specifier}`);
    const fakeBun: BunPluginRuntime = {
      plugin(def) {
        def.setup({
          onResolve(_opts, cb) {
            capturedCallback = cb;
          },
        });
      },
      resolveSync,
    };

    const registrar = createLinkedAdapterRegistrar({
      packageRoot: process.cwd(),
      bunRuntime: fakeBun,
      registerHooks: undefined,
      register: undefined,
    });
    try {
      await registrar.registerRoot(externalSite);
      expect(registrar.getMode()).toBe('bun');
      expect(capturedCallback).toBeTypeOf('function');

      const linkedFile = path.join(fs.realpathSync(externalSite), 'hello.js');
      const outsideFile = path.join(root, 'outside', 'hello.js');

      expect(capturedCallback!({ path: '@jackwener/opencli/registry', importer: linkedFile })).toEqual({
        path: `${process.cwd()}::@jackwener/opencli/registry`,
      });
      expect(capturedCallback!({ path: '@jackwener/opencli/registry', importer: outsideFile })).toBeUndefined();
      expect(resolveSync).toHaveBeenCalledTimes(1);
    } finally {
      registrar.dispose();
    }
  });

  it('deduplicates concurrent async registrations and balances port ref/unref across multiple roots', async () => {
    const root = makeTempDir('opencli-async-race-');
    const dirA = path.join(root, 'a');
    const dirB = path.join(root, 'b');
    const dirC = path.join(root, 'c');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.mkdirSync(dirC, { recursive: true });

    const workerState: { port: MessagePort | null } = { port: null };
    const receivedMessages: Array<{ root: string; ackId: number }> = [];
    const registerMock = vi.fn((_specifier: unknown, options?: { data?: { port?: MessagePort } }) => {
      workerState.port = options?.data?.port ?? null;
      workerState.port?.addEventListener('message', (event: MessageEvent) => {
        const msg = event.data as { root: string; ackId: number };
        receivedMessages.push(msg);
      });
      workerState.port?.start?.();
    });

    const registrar = createLinkedAdapterRegistrar({
      packageRoot: process.cwd(),
      bunRuntime: undefined,
      registerHooks: undefined,
      register: registerMock as unknown as typeof import('node:module').register,
    });

    try {
      // Initial root initializes the async hook synchronously via `data.roots`.
      await registrar.registerRoot(dirA);
      expect(registrar.getMode()).toBe('async');
      expect(registerMock).toHaveBeenCalledTimes(1);

      // Register dirB concurrently twice + dirC once; all callers must wait for their ACK.
      let b1Done = false;
      let b2Done = false;
      let cDone = false;
      const pB1 = registrar.registerRoot(dirB).then(() => { b1Done = true; });
      const pB2 = registrar.registerRoot(dirB).then(() => { b2Done = true; });
      const pC = registrar.registerRoot(dirC).then(() => { cDone = true; });

      await vi.waitFor(() => {
        expect(receivedMessages).toHaveLength(2);
      });
      expect(b1Done).toBe(false);
      expect(b2Done).toBe(false);
      expect(cDone).toBe(false);

      // Ack dirB first: both dirB waiters resolve, dirC stays pending.
      const bMsg = receivedMessages.find((m) => m.root === normalizeFsPath(fs.realpathSync(dirB)))!;
      const cMsg = receivedMessages.find((m) => m.root === normalizeFsPath(fs.realpathSync(dirC)))!;
      workerState.port!.postMessage({ ackId: bMsg.ackId });
      await Promise.all([pB1, pB2]);
      expect(b1Done).toBe(true);
      expect(b2Done).toBe(true);
      expect(cDone).toBe(false);

      // Ack dirC: resolves cleanly.
      workerState.port!.postMessage({ ackId: cMsg.ackId });
      await pC;
      expect(cDone).toBe(true);
    } finally {
      workerState.port?.close();
      registrar.dispose();
    }
  });

  it('classifies top-level ESM syntax accurately via AST without regex false positives', () => {
    expect(hasTopLevelEsmSyntax("import { cli } from '@jackwener/opencli/registry';\n// require('x') module.exports\nconst pageScript = `window.require('chunk'); module.exports = 1;`;\n")).toBe(true);
    expect(hasTopLevelEsmSyntax("export const ok = 1;\n")).toBe(true);
    expect(hasTopLevelEsmSyntax("module.exports = { note: \"import x from 'y'\" };\n")).toBe(false);
    expect(hasTopLevelEsmSyntax("const a = require('node:fs');\nexports.a = a;\n")).toBe(false);
  });

  it('loads linked ESM adapters with CJS helpers and node_modules CJS deps via both sync and async Node hooks', () => {
    const builtHooksPath = path.join(process.cwd(), 'dist', 'src', 'linked-adapter-hooks.js');
    if (!fs.existsSync(builtHooksPath)) return;

    const root = makeTempDir('opencli-node-hook-e2e-');
    const ext1 = path.join(root, 'ext1', 'demo1');
    const ext2 = path.join(root, 'ext2', 'demo2');
    const cjsPkgDir = path.join(ext1, 'node_modules', 'demo-cjs-dep');
    fs.mkdirSync(cjsPkgDir, { recursive: true });
    fs.mkdirSync(ext2, { recursive: true });

    fs.writeFileSync(path.join(cjsPkgDir, 'package.json'), JSON.stringify({ name: 'demo-cjs-dep', main: 'index.js' }));
    fs.writeFileSync(path.join(cjsPkgDir, 'index.js'), 'module.exports = { pkgValue: 42 };\n');
    fs.writeFileSync(path.join(ext1, 'cjs-helper.js'), 'module.exports = { helperValue: 7 };\n');
    fs.writeFileSync(path.join(ext1, '..dotdot.js'), "import { CommandExecutionError } from '@jackwener/opencli/errors';\nexport const errName = new CommandExecutionError('ok').name;\n");
    fs.writeFileSync(path.join(ext1, 'hello.js'), [
      "import { Strategy } from '@jackwener/opencli/registry';",
      "import cjsHelper from './cjs-helper.js';",
      "import cjsDep from 'demo-cjs-dep';",
      "import { errName } from './..dotdot.js';",
      "// Browser evaluation strings frequently mention require() or module.exports.",
      "const evalSnippet = \"window.require('chunk'); module.exports = 1;\";",
      'export const result = { strategy: Strategy.PUBLIC, helper: cjsHelper.helperValue, pkg: cjsDep.pkgValue, errName, hasSnippet: evalSnippet.includes("require") };',
    ].join('\n'));
    fs.writeFileSync(path.join(ext2, 'second.js'), [
      "import { CommandExecutionError } from '@jackwener/opencli/errors';",
      "export const second = new CommandExecutionError('two').name;",
    ].join('\n'));

    const nodeBin = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined' ? 'node' : process.execPath;
    for (const forceAsync of [false, true]) {
      const script = `
        import * as nodeModule from 'node:module';
        import { pathToFileURL } from 'node:url';
        import { createLinkedAdapterRegistrar } from ${JSON.stringify(pathToFileURL(builtHooksPath).href)};
        const reg = createLinkedAdapterRegistrar(${forceAsync ? '{ bunRuntime: undefined, registerHooks: undefined }' : '{ bunRuntime: undefined }'});
        await reg.registerRoot(${JSON.stringify(ext1)});
        await Promise.all([reg.registerRoot(${JSON.stringify(ext2)}), reg.registerRoot(${JSON.stringify(ext2)})]);
        const m1 = await import(${JSON.stringify(pathToFileURL(path.join(ext1, 'hello.js')).href)});
        const m2 = await import(${JSON.stringify(pathToFileURL(path.join(ext2, 'second.js')).href)});
        const expectedMode = ${forceAsync ? "'async'" : "typeof nodeModule.registerHooks === 'function' ? 'sync' : 'async'"};
        console.log(JSON.stringify({ mode: reg.getMode(), expectedMode, r1: m1.result, r2: m2.second }));
        reg.dispose();
      `;
      const raw = execFileSync(nodeBin, ['--input-type=module', '-e', script], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      const parsed = JSON.parse(raw);
      expect(parsed).toEqual({
        mode: parsed.expectedMode,
        expectedMode: forceAsync ? 'async' : parsed.expectedMode,
        r1: { strategy: 'public', helper: 7, pkg: 42, errName: 'CommandExecutionError', hasSnippet: true },
        r2: 'CommandExecutionError',
      });
    }
  });
});
