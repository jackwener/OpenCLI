/**
 * Regression tests for package exports.
 *
 * Ensures adapter files use @jackwener/opencli/... package imports
 * (not fragile relative paths) and that all declared exports resolve
 * to real files. Prevents regressions like #788 / #791.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLIS_DIR = path.join(ROOT, 'clis');

/** Recursively collect all JS/TS adapter files in a directory. */
function collectAdapterFiles(dir: string, opts?: { excludeTests?: boolean }): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectAdapterFiles(full, opts));
    } else if (
      (entry.name.endsWith('.js') || entry.name.endsWith('.ts'))
      && !entry.name.endsWith('.d.js')
      && !entry.name.endsWith('.d.ts')
    ) {
      if (
        opts?.excludeTests
        && (
          entry.name.endsWith('.test.js')
          || entry.name.endsWith('.test.ts')
          || entry.name.endsWith('.spec.js')
          || entry.name.endsWith('.spec.ts')
          || entry.name.startsWith('test-')
        )
      ) {
        continue;
      }
      results.push(full);
    }
  }
  return results;
}

function parseAdapterSource(file: string, source: string): ts.SourceFile {
  const kind = file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
}

function isPageReceiver(expr: ts.Expression): boolean {
  let target = expr;
  while (
    ts.isParenthesizedExpression(target)
    || ts.isNonNullExpression(target)
    || ts.isAsExpression(target)
  ) {
    target = target.expression;
  }
  if (ts.isIdentifier(target) && target.text === 'page') return true;
  if (
    ts.isPropertyAccessExpression(target)
    && ts.isIdentifier(target.expression)
    && target.expression.text === 'ctx'
    && target.name.text === 'page'
  ) {
    return true;
  }
  return false;
}

function extractNumericLiteral(node: ts.Node): number | null {
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (
    ts.isPrefixUnaryExpression(node)
    && node.operator === ts.SyntaxKind.MinusToken
    && ts.isNumericLiteral(node.operand)
  ) {
    return -Number(node.operand.text);
  }
  return null;
}

const KNOWN_PAGE_METHODS = new Set([
  // Current IPage / BasePage / CDPBasePage / Page surface
  'goto',
  'evaluate',
  'evaluateOnce',
  'evaluateWithArgs',
  'fetchJson',
  'getCookies',
  'snapshot',
  'click',
  'clickWithQuads',
  'locatorClick',
  'dblClick',
  'hover',
  'focus',
  'setChecked',
  'uploadFiles',
  'pasteFiles',
  'drag',
  'typeText',
  'fillText',
  'pressKey',
  'scrollTo',
  'getFormState',
  'wait',
  'sleep',
  'waitForDownload',
  'tabs',
  'closeTab',
  'newTab',
  'selectTab',
  'networkRequests',
  'consoleMessages',
  'scroll',
  'autoScroll',
  'installInterceptor',
  'getInterceptedRequests',
  'waitForCapture',
  'screenshot',
  'annotatedScreenshot',
  'startNetworkCapture',
  'readNetworkCapture',
  'setFileInput',
  'insertText',
  'closeWindow',
  'getCurrentUrl',
  'getActivePage',
  'setActivePage',
  'cdp',
  'handleJavaScriptDialog',
  'frames',
  'evaluateInFrame',
  'evaluateWithoutDebugger',
  'nativeClick',
  'nativeType',
  'nativeKeyPress',
  // Wave 2 Playwright-aligned Locator & Page methods
  'locator',
  'getByRole',
  'getByText',
  'getByLabel',
  'getByPlaceholder',
  'getByAltText',
  'getByTitle',
  'getByTestId',
  'getByRef',
  'frameLocator',
  'fill',
  'type',
  'press',
  'dblclick',
  'check',
  'uncheck',
  'selectOption',
  'setInputFiles',
  'ariaSnapshot',
  'title',
  'content',
  'url',
  'waitForSelector',
  'waitForURL',
  'waitForFunction',
  'waitForLoadState',
  'waitForResponse',
  'createLocator',
  'clear',
  'handleDialog',
  'finishSession',
  'locatorInteract',
]);

const ALLOWED_BARE_IMPORTS = new Set([
  '@jackwener/opencli',
  ...builtinModules.flatMap((name) => name.startsWith('node:')
    ? [name, name.slice(5)]
    : [name, `node:${name}`]),
]);

function isAllowedImport(specifier: string): boolean {
  return specifier.startsWith('./')
    || specifier.startsWith('../')
    || specifier.startsWith('/')
    || specifier.startsWith('@jackwener/opencli/')
    || ALLOWED_BARE_IMPORTS.has(specifier);
}

/** Forbidden relative import patterns that should have been replaced.
 * Uses (?:\.\./)+ to catch any depth of ../ traversal.
 * Covers: import/export from, vi.mock(), vi.importActual(). */
const FORBIDDEN_PATTERNS = [
  /(?:from|mock|importActual)\s*\(?['"](?:\.\.\/)+src\//,
  /(?:from|mock|importActual)\s*\(?['"](?:\.\.\/)+browser\//,
  /(?:from|mock|importActual)\s*\(?['"](?:\.\.\/)+download\//,
  /(?:from|mock|importActual)\s*\(?['"](?:\.\.\/)+pipeline\//,
];

const VALID_WAIT_KEYS = new Set(['text', 'selector', 'state', 'time', 'timeout']);
const WAIT_CONDITION_KEYS = new Set(['text', 'selector', 'time']);

function findPageWaitViolations(source: string, relPath: string, fileForKind = relPath, parsed?: ts.SourceFile): string[] {
  if (!source.includes('wait')) return [];
  const violations: string[] = [];
  const module = parsed ?? parseAdapterSource(fileForKind, source);
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'wait'
      && isPageReceiver(node.expression.expression)
    ) {
      const line = module.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      let reason: string | null = null;

      if (node.arguments.length !== 1) {
        reason = `expected 1 argument, got ${node.arguments.length}`;
      } else {
        const arg = node.arguments[0];
        const directNum = extractNumericLiteral(arg);
        if (ts.isStringLiteralLike(arg) || ts.isTemplateExpression(arg)) {
          reason = `string first argument (${arg.getText(module)}) is a silent no-op`;
        } else if (directNum !== null && (directNum > 30 || directNum < 0)) {
          reason = `numeric wait ${directNum} must be in 0..30 seconds`;
        } else if (ts.isObjectLiteralExpression(arg)) {
          const hasSpread = arg.properties.some((p) => ts.isSpreadAssignment(p));
          const propEntries: Array<{ name: string; initializer?: ts.Expression }> = [];
          for (const prop of arg.properties) {
            if (ts.isPropertyAssignment(prop)) {
              const rawName = prop.name.getText(module).replace(/^['"]|['"]$/g, '');
              propEntries.push({ name: rawName, initializer: prop.initializer });
            } else if (ts.isShorthandPropertyAssignment(prop)) {
              propEntries.push({ name: prop.name.text, initializer: prop.name });
            }
          }
          const unknownKey = propEntries.find((p) => !VALID_WAIT_KEYS.has(p.name));
          if (unknownKey) {
            reason = `unsupported WaitOptions key "${unknownKey.name}"`;
          } else if (!hasSpread && !propEntries.some((p) => WAIT_CONDITION_KEYS.has(p.name))) {
            reason = 'object wait requires time, selector, or text';
          } else {
            for (const prop of propEntries) {
              const val = prop.initializer ? extractNumericLiteral(prop.initializer) : null;
              if (prop.name === 'time' && val !== null && (val > 30 || val < 0)) {
                reason = `WaitOptions.time ${val} must be in 0..30 seconds`;
                break;
              }
              if (prop.name === 'timeout' && val !== null && (val >= 1000 || val <= 0)) {
                reason = `WaitOptions.timeout ${val} must be positive seconds (< 1000)`;
                break;
              }
            }
          }
        }
      }

      if (reason) {
        violations.push(`${relPath}:${line} (${reason})`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(module);
  return violations;
}

function findUnknownPageMethodViolations(source: string, relPath: string, fileForKind = relPath, parsed?: ts.SourceFile): string[] {
  if (!source.includes('page')) return [];
  const violations: string[] = [];
  const module = parsed ?? parseAdapterSource(fileForKind, source);
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      let method: string | null = null;
      if (ts.isPropertyAccessExpression(node.expression) && isPageReceiver(node.expression.expression)) {
        method = node.expression.name.text;
      } else if (
        ts.isElementAccessExpression(node.expression)
        && isPageReceiver(node.expression.expression)
        && ts.isStringLiteralLike(node.expression.argumentExpression)
      ) {
        method = node.expression.argumentExpression.text;
      }
      if (method && !KNOWN_PAGE_METHODS.has(method)) {
        const line = module.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        violations.push(`${relPath}:${line} page.${method}()`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(module);
  return violations;
}

describe('adapter use of public APIs', () => {
  const adapterFiles = collectAdapterFiles(CLIS_DIR);
  const runtimeAdapterFiles = collectAdapterFiles(CLIS_DIR, { excludeTests: true });
  let parsedRuntimeAdapters: Array<{ file: string; relPath: string; source: string; ast: ts.SourceFile }> | null = null;
  const getParsedRuntimeAdapters = () => {
    if (!parsedRuntimeAdapters) {
      parsedRuntimeAdapters = runtimeAdapterFiles.map((file) => {
        const source = fs.readFileSync(file, 'utf-8');
        return {
          file,
          relPath: path.relative(ROOT, file),
          source,
          ast: parseAdapterSource(file, source),
        };
      });
    }
    return parsedRuntimeAdapters;
  };

  it('found adapter files to check', () => {
    expect(adapterFiles.length).toBeGreaterThan(100);
  });

  it('no adapter uses relative imports to src/, browser/, download/, or pipeline/', () => {
    const violations: string[] = [];
    for (const file of adapterFiles) {
      const content = fs.readFileSync(file, 'utf-8');
      for (const pattern of FORBIDDEN_PATTERNS) {
        if (pattern.test(content)) {
          const rel = path.relative(ROOT, file);
          const match = content.match(pattern)?.[0];
          violations.push(`${rel}: ${match}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('uses seconds and a real wait condition in adapter page.wait calls', () => {
    const violations: string[] = [];
    for (const { file, relPath, source, ast } of getParsedRuntimeAdapters()) {
      violations.push(...findPageWaitViolations(source, relPath, file, ast));
    }
    expect(violations).toEqual([]);
  });

  it('only calls known Page / IPage methods on adapter page instances', () => {
    const violations: string[] = [];
    for (const { file, relPath, source, ast } of getParsedRuntimeAdapters()) {
      violations.push(...findUnknownPageMethodViolations(source, relPath, file, ast));
    }
    expect(violations).toEqual([]);
  });

  it('rejects malformed page.wait calls and unknown page methods in AST validators', () => {
    const badWaitSample = [
      'export async function run(page, ctx) {',
      "  await page.wait('networkidle');",
      "  await page.wait('selector', '[data-testid=card]', { timeoutMs: 20000 });",
      '  await page.wait(250);',
      '  await page.wait({ timeout: 20 });',
      "  await ctx.page.wait({ selector: '.ready', timeout: 5000 });",
      '}',
    ].join('\n');
    expect(findPageWaitViolations(badWaitSample, 'clis/demo/bad.js')).toEqual([
      "clis/demo/bad.js:2 (string first argument ('networkidle') is a silent no-op)",
      'clis/demo/bad.js:3 (expected 1 argument, got 3)',
      'clis/demo/bad.js:4 (numeric wait 250 must be in 0..30 seconds)',
      'clis/demo/bad.js:5 (object wait requires time, selector, or text)',
      'clis/demo/bad.js:6 (WaitOptions.timeout 5000 must be positive seconds (< 1000))',
    ]);

    const goodWaitSample = [
      'export async function run(page, ctx) {',
      '  await page.wait(3);',
      '  await page.wait(30);',
      "  await page.wait({ selector: '[data-testid=card]', timeout: 20 });",
      "  await ctx.page.wait({ text: 'Loaded', timeout: 15 });",
      '}',
    ].join('\n');
    expect(findPageWaitViolations(goodWaitSample, 'clis/demo/good.js')).toEqual([]);

    const methodSample = [
      'export async function run(page, ctx) {',
      '  await page.waitForTimeout(5000);',
      "  await page?.keys('Escape');",
      '  await (ctx.page).nonExistentHelper();',
      "  await page.pressKey('Escape');",
      "  await page.locator('button').click();",
      '}',
    ].join('\n');
    expect(findUnknownPageMethodViolations(methodSample, 'clis/demo/methods.js')).toEqual([
      'clis/demo/methods.js:2 page.waitForTimeout()',
      'clis/demo/methods.js:3 page.keys()',
      'clis/demo/methods.js:4 page.nonExistentHelper()',
    ]);
  });

  it('non-test adapters only import node builtins, relative modules, or opencli public APIs', () => {
    const violations: Array<{ file: string; specifier: string }> = [];

    for (const { relPath, ast: module } of getParsedRuntimeAdapters()) {
      for (const stmt of module.statements) {
        if (!ts.isImportDeclaration(stmt) && !ts.isExportDeclaration(stmt)) continue;
        const specifier = stmt.moduleSpecifier?.getText(module).slice(1, -1);
        if (specifier && !isAllowedImport(specifier)) {
          violations.push({
            file: relPath,
            specifier,
          });
        }
      }
    }

    expect(violations).toEqual([]);
  });
});

describe('package.json exports resolve to real files', () => {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
  const exports = pkgJson.exports as Record<string, string>;

  for (const [exportPath, target] of Object.entries(exports)) {
    it(`export "${exportPath}" → ${target} has a source file`, () => {
      // Export targets point to dist/ (compiled). Verify the source .ts exists.
      // dist/src/foo.js → src/foo.ts
      const sourcePath = target
        .replace(/^\.\/dist\//, './')
        .replace(/\.js$/, '.ts');
      const fullPath = path.join(ROOT, sourcePath);
      expect(fs.existsSync(fullPath), `Missing source: ${sourcePath}`).toBe(true);
    });
  }
});
