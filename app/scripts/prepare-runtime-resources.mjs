#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const monorepoRoot = path.resolve(root, '..');
const runtimeRoot = path.join(root, '.runtime-resources');
const output = path.join(runtimeRoot, 'node_modules');
const downloadCacheDir = path.join(root, '.cache', 'node-dist');

const options = new Map();
for (let index = 2; index < process.argv.length; index += 2) {
  const name = process.argv[index];
  const value = process.argv[index + 1];
  if (!name?.startsWith('--') || !value) {
    console.error(
      'usage: prepare-runtime-resources.mjs [--target-platform <platform> --target-arch <arch>]',
    );
    process.exit(64);
  }
  options.set(name, value);
}
const targetPlatform = options.get('--target-platform') ?? process.platform;
const targetArch = options.get('--target-arch') ?? process.arch;
for (const name of options.keys()) {
  if (name !== '--target-platform' && name !== '--target-arch') {
    console.error(`unknown option: ${name}`);
    process.exit(64);
  }
}

const targetKey = `${targetPlatform}-${targetArch}`;
const targetSpecs = new Map([
  ['darwin-arm64', { distSlug: 'darwin-arm64', archiveExt: 'tar.gz', binRel: 'bin/node', expectedMagic: 'macho-arm64' }],
  ['darwin-x64', { distSlug: 'darwin-x64', archiveExt: 'tar.gz', binRel: 'bin/node', expectedMagic: 'macho-x64' }],
  ['win32-x64', { distSlug: 'win-x64', archiveExt: 'zip', binRel: 'node.exe', expectedMagic: 'pe-x64' }],
  ['win32-arm64', { distSlug: 'win-arm64', archiveExt: 'zip', binRel: 'node.exe', expectedMagic: 'pe-arm64' }],
  ['linux-x64', { distSlug: 'linux-x64', archiveExt: 'tar.gz', binRel: 'bin/node', expectedMagic: 'elf' }],
  ['linux-arm64', { distSlug: 'linux-arm64', archiveExt: 'tar.gz', binRel: 'bin/node', expectedMagic: 'elf' }],
]);

const targetSpec = targetSpecs.get(targetKey);
if (!targetSpec) {
  console.error(`unsupported runtime target: ${targetKey}`);
  process.exit(64);
}

const nodeBinary = path.join(
  output,
  'node',
  'bin',
  targetPlatform === 'win32' ? 'node.exe' : 'node',
);
const opencliPackageDir = path.join(output, '@jackwener', 'opencli');
const opencliEntry = path.join(opencliPackageDir, 'dist', 'src', 'main.js');

const LEGACY_FRONTEND_PACKAGES = [
  '@base-ui',
  '@heroui',
  '@react-aria',
  '@tauri-apps/api',
  '@tauri-apps/plugin-updater',
  'framer-motion',
  'lucide-react',
  'react',
  'react-dom',
];

const PRUNED_DIR_NAMES = new Set([
  'test',
  'tests',
  '__tests__',
  '__fixtures__',
  '.yarn',
  '.github',
  'example',
  'examples',
]);

function isPrunedFileName(name) {
  if (/\.test\.[^.]+$/i.test(name) || /\.spec\.[^.]+$/i.test(name)) return true;
  if (/\.d\.[cm]?ts$/i.test(name) || name.endsWith('.map')) return true;
  if (
    /^\.(mocharc|eslintrc|prettierrc|npmignore|nvmrc|gitmodules|editorconfig)/i.test(name) ||
    /^(CHANGELOG|HISTORY)(\.|$)/i.test(name)
  ) {
    return true;
  }
  return false;
}

function runCommand(cmd, args, cwd, extraOpts = {}) {
  const result = spawnSync(cmd, args, {
    cwd,
    shell: process.platform === 'win32' && cmd === 'npm',
    stdio: 'inherit',
    ...extraOpts,
  });
  if (result.error) {
    console.error(`failed to launch ${cmd}: ${result.error.message}`);
  }
  return result;
}

async function exists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function assertFile(filePath, message, mode = constants.F_OK) {
  try {
    await fs.access(filePath, mode);
  } catch {
    console.error(message);
    process.exit(65);
  }
}

async function directorySizeBytes(dir) {
  let total = 0;
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await directorySizeBytes(entryPath);
    } else if (entry.isFile()) {
      total += (await fs.stat(entryPath)).size;
    }
  }
  return total;
}

/** Verify binary format and target architecture header so cross-build leaks fail loud. */
async function assertTargetBinaryHeader(filePath, expectedMagic) {
  const fh = await fs.open(filePath, 'r');
  try {
    const header = Buffer.alloc(1024);
    const { bytesRead } = await fh.read(header, 0, header.length, 0);
    if (bytesRead < 64) {
      console.error(`bundled Node binary is truncated (${bytesRead} bytes): ${filePath}`);
      process.exit(65);
    }

    if (expectedMagic === 'pe-x64' || expectedMagic === 'pe-arm64') {
      if (header[0] !== 0x4d || header[1] !== 0x5a) {
        console.error(
          `bundled Windows Node binary is not a PE image (got 0x${header.subarray(0, 4).toString('hex')}): ${filePath}`,
        );
        process.exit(65);
      }
      const peOffset = header.readUInt32LE(0x3c);
      if (peOffset + 6 > bytesRead || header.subarray(peOffset, peOffset + 4).toString('ascii') !== 'PE\0\0') {
        console.error(`bundled Windows Node binary has invalid PE header: ${filePath}`);
        process.exit(65);
      }
      const machine = header.readUInt16LE(peOffset + 4);
      const expectedMachine = expectedMagic === 'pe-arm64' ? 0xaa64 : 0x8664;
      if (machine !== expectedMachine) {
        console.error(
          `bundled Windows Node binary architecture mismatch: expected 0x${expectedMachine.toString(16)} (${expectedMagic}), got 0x${machine.toString(16)}`,
        );
        process.exit(65);
      }
    } else if (expectedMagic === 'macho-arm64' || expectedMagic === 'macho-x64') {
      const magic = header.readUInt32BE(0);
      const isMachO = magic === 0xcffaedfe || magic === 0xfeedfacf || magic === 0xcafebabe;
      if (!isMachO) {
        console.error(
          `bundled macOS Node binary is not Mach-O (got 0x${magic.toString(16)}): ${filePath}`,
        );
        process.exit(65);
      }
      if (magic === 0xcffaedfe) {
        const cpuType = header.readUInt32LE(4);
        const expectedCpu = expectedMagic === 'macho-arm64' ? 0x0100000c : 0x01000007;
        if (cpuType !== expectedCpu) {
          console.error(
            `bundled macOS Node binary CPU mismatch: expected 0x${expectedCpu.toString(16)} (${expectedMagic}), got 0x${cpuType.toString(16)}`,
          );
          process.exit(65);
        }
      }
    } else if (expectedMagic === 'elf') {
      if (header[0] !== 0x7f || header[1] !== 0x45 || header[2] !== 0x4c || header[3] !== 0x46) {
        console.error(`bundled Linux Node binary is not ELF: ${filePath}`);
        process.exit(65);
      }
    }
  } finally {
    await fh.close();
  }
}

async function fetchWithCheck(url, timeoutMs = 30_000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} fetching ${url}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

async function writeFileAtomic(targetPath, data) {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(tmpPath, data);
    await fs.rename(tmpPath, targetPath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function downloadAndVerifyNodeArchive(nodeVersion, spec) {
  const fileName = `node-v${nodeVersion}-${spec.distSlug}.${spec.archiveExt}`;
  const cachedPath = path.join(downloadCacheDir, fileName);
  const shasumsPath = path.join(downloadCacheDir, `SHASUMS256-v${nodeVersion}.txt`);
  await fs.mkdir(downloadCacheDir, { recursive: true });

  let shasumsText;
  if (await exists(shasumsPath)) {
    shasumsText = await fs.readFile(shasumsPath, 'utf8');
  } else {
    const shasumsBuf = await fetchWithCheck(
      `https://nodejs.org/dist/v${nodeVersion}/SHASUMS256.txt`,
      30_000,
    );
    shasumsText = shasumsBuf.toString('utf8');
    await writeFileAtomic(shasumsPath, shasumsText);
  }

  const expectedLine = shasumsText
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.endsWith(`  ${fileName}`) || l.endsWith(` ${fileName}`));
  if (!expectedLine) {
    throw new Error(`SHASUMS256.txt for Node v${nodeVersion} does not list ${fileName}`);
  }
  const expectedSha = expectedLine.split(/\s+/)[0].toLowerCase();

  let archiveBytes;
  if (await exists(cachedPath)) {
    archiveBytes = await fs.readFile(cachedPath);
    const cachedSha = crypto.createHash('sha256').update(archiveBytes).digest('hex');
    if (cachedSha !== expectedSha) {
      await fs.rm(cachedPath, { force: true });
      archiveBytes = null;
    }
  }
  if (!archiveBytes) {
    console.log(`Downloading official Node.js runtime: ${fileName}`);
    archiveBytes = await fetchWithCheck(
      `https://nodejs.org/dist/v${nodeVersion}/${fileName}`,
      120_000,
    );
    const actualSha = crypto.createHash('sha256').update(archiveBytes).digest('hex');
    if (actualSha !== expectedSha) {
      throw new Error(`SHA-256 mismatch for ${fileName}: expected ${expectedSha}, got ${actualSha}`);
    }
    await writeFileAtomic(cachedPath, archiveBytes);
  }
  return cachedPath;
}

async function extractNodeBinaryFromArchive(archivePath, nodeVersion, spec, destBinaryPath) {
  const extractDir = path.join(runtimeRoot, '.node-extract');
  await fs.rm(extractDir, { force: true, recursive: true });
  await fs.mkdir(extractDir, { recursive: true });

  const innerDir = `node-v${nodeVersion}-${spec.distSlug}`;
  const memberPath = `${innerDir}/${spec.binRel}`;

  if (spec.archiveExt === 'tar.gz') {
    const res = runCommand('tar', ['-xzf', archivePath, '-C', extractDir, memberPath], runtimeRoot);
    if (res.status !== 0) {
      throw new Error(`tar failed extracting ${memberPath}`);
    }
  } else if (process.platform === 'win32') {
    // Prefer Windows' built-in bsdtar (extracts only node.exe, avoids PowerShell 5.1/7
    // Microsoft.PowerShell.Archive module overload conflicts on GitHub Actions runners).
    const tarRes = runCommand('tar', ['-xf', archivePath, '-C', extractDir, memberPath], runtimeRoot);
    if (tarRes.status !== 0) {
      await fs.rm(extractDir, { force: true, recursive: true });
      await fs.mkdir(extractDir, { recursive: true });
      const ps = runCommand(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${archivePath.replace(/'/g, "''")}', '${extractDir.replace(/'/g, "''")}')`,
        ],
        runtimeRoot,
      );
      if (ps.status !== 0) {
        throw new Error(`Zip extraction failed for ${archivePath}`);
      }
    }
  } else {
    const res = runCommand('unzip', ['-q', '-o', archivePath, memberPath, '-d', extractDir], runtimeRoot);
    if (res.status !== 0) {
      throw new Error(`unzip failed extracting ${memberPath}`);
    }
  }

  const extractedBinary = path.join(extractDir, innerDir, ...spec.binRel.split('/'));
  await assertFile(extractedBinary, `missing extracted Node binary at ${extractedBinary}`);
  await fs.mkdir(path.dirname(destBinaryPath), { recursive: true });
  await fs.copyFile(extractedBinary, destBinaryPath);
  if (targetPlatform !== 'win32') {
    await fs.chmod(destBinaryPath, 0o755);
  }
  await fs.rm(extractDir, { force: true, recursive: true });
}

/** Prune non-runtime test suites, fixtures, type definitions, and source maps (#2412). */
const STRICT_PRUNED_DIR_NAMES = new Set(['__tests__', '__fixtures__']);
const opencliGenericProtectedSubdirs = [
  path.join(opencliPackageDir, 'clis'),
  path.join(opencliPackageDir, 'skills'),
];

function isInsideGenericProtectedOpencliTree(candidatePath) {
  return opencliGenericProtectedSubdirs.some(
    (protectedDir) =>
      candidatePath === protectedDir || candidatePath.startsWith(`${protectedDir}${path.sep}`),
  );
}

async function pruneNonRuntimeArtifacts(dir, stats = { files: 0, dirs: 0 }) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Never prune OpenCLI's bundled skills/ root, and never prune generic
      // names (like "test" or "example") inside clis/ or skills/; still prune
      // __tests__ / __fixtures__ everywhere so validators and pruner stay aligned.
      if (STRICT_PRUNED_DIR_NAMES.has(entry.name)) {
        await fs.rm(entryPath, { force: true, recursive: true });
        stats.dirs += 1;
        continue;
      }
      if (!isInsideGenericProtectedOpencliTree(entryPath) && PRUNED_DIR_NAMES.has(entry.name)) {
        await fs.rm(entryPath, { force: true, recursive: true });
        stats.dirs += 1;
        continue;
      }
      await pruneNonRuntimeArtifacts(entryPath, stats);
    } else if (entry.isFile() && isPrunedFileName(entry.name)) {
      await fs.rm(entryPath, { force: true });
      stats.files += 1;
    }
  }
  return stats;
}

// 1. Read app + monorepo package metadata.
const appPackageJson = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const nodeVersion = appPackageJson.opencliRuntime?.nodeVersion ?? appPackageJson.dependencies?.node;
if (!/^\d+\.\d+\.\d+$/.test(nodeVersion ?? '')) {
  console.error(`app/package.json must pin an exact Node version (opencliRuntime.nodeVersion); got ${nodeVersion}`);
  process.exit(65);
}

const monorepoPkgPath = path.join(monorepoRoot, 'package.json');
if (!(await exists(monorepoPkgPath))) {
  console.error(`expected monorepo root package.json at ${monorepoPkgPath}`);
  process.exit(65);
}
const monorepoPkg = JSON.parse(await fs.readFile(monorepoPkgPath, 'utf8'));

// 2. Stage clean runtime directory with monorepo OpenCLI production dependencies.
await fs.rm(runtimeRoot, { force: true, recursive: true });
await fs.mkdir(runtimeRoot, { recursive: true });

// Install monorepo root's production dependencies only (never frontend devDependencies).
await fs.copyFile(monorepoPkgPath, path.join(runtimeRoot, 'package.json'));
const monorepoLockPath = path.join(monorepoRoot, 'package-lock.json');
if (await exists(monorepoLockPath)) {
  await fs.copyFile(monorepoLockPath, path.join(runtimeRoot, 'package-lock.json'));
  const ciRes = runCommand('npm', ['ci', '--omit=dev', '--ignore-scripts'], runtimeRoot);
  if (ciRes.status !== 0) {
    process.exit(ciRes.status ?? 1);
  }
} else {
  const installRes = runCommand(
    'npm',
    ['install', '--omit=dev', '--ignore-scripts', '--package-lock=false'],
    runtimeRoot,
  );
  if (installRes.status !== 0) {
    process.exit(installRes.status ?? 1);
  }
}

// 3. Pack the local monorepo @jackwener/opencli package (honoring root `files` allowlist)
//    and unpack into .runtime-resources/node_modules/@jackwener/opencli.
//    Note: `npm pack` invokes root `prepare` -> `npm run build`, so do NOT pass
//    `--ignore-scripts` (which suppresses `prebuild-manifest` inside `prepare`)
//    and read the resulting `.tgz` directly from the clean `packDir` instead of
//    parsing stdout.
const packDir = path.join(runtimeRoot, '.pack');
await fs.rm(packDir, { force: true, recursive: true });
await fs.mkdir(packDir, { recursive: true });
const packRes = runCommand(
  'npm',
  ['pack', '--silent', '--pack-destination', packDir],
  monorepoRoot,
);
if (packRes.status !== 0) {
  console.error('npm pack failed for monorepo @jackwener/opencli');
  process.exit(packRes.status ?? 1);
}
const tarballs = (await fs.readdir(packDir)).filter((name) => name.endsWith('.tgz'));
if (tarballs.length !== 1) {
  console.error(`expected exactly 1 tarball in ${packDir}, found ${tarballs.length}: ${tarballs.join(', ')}`);
  process.exit(65);
}
const tarballPath = path.join(packDir, tarballs[0]);
await fs.rm(opencliPackageDir, { force: true, recursive: true });
await fs.mkdir(opencliPackageDir, { recursive: true });
const unpackRes = runCommand(
  'tar',
  ['-xzf', tarballPath, '--strip-components=1', '-C', opencliPackageDir],
  runtimeRoot,
);
if (unpackRes.status !== 0) {
  console.error(`failed to unpack ${tarballPath}`);
  process.exit(unpackRes.status ?? 1);
}
await fs.rm(packDir, { force: true, recursive: true });

// 4. Download, SHA-256 verify, and stage the exact target Node.js binary.
const archivePath = await downloadAndVerifyNodeArchive(nodeVersion, targetSpec);
await extractNodeBinaryFromArchive(archivePath, nodeVersion, targetSpec, nodeBinary);
await assertTargetBinaryHeader(nodeBinary, targetSpec.expectedMagic);

await fs.writeFile(
  path.join(output, 'node', 'package.json'),
  `${JSON.stringify(
    {
      name: 'node',
      version: nodeVersion,
      bin: { node: targetPlatform === 'win32' ? 'bin/node.exe' : 'bin/node' },
    },
    null,
    2,
  )}\n`,
);

// 5. Prune test suites, fixtures, type definitions, and source maps (#2412).
const pruneStats = await pruneNonRuntimeArtifacts(output);

// 6. Verify required entrypoints & zero frontend leaks.
const executableCheck = targetPlatform === 'win32' ? constants.F_OK : constants.X_OK;
await assertFile(nodeBinary, `missing runtime Node binary in ${nodeBinary}`, executableCheck);
await assertFile(opencliEntry, `missing OpenCLI runtime entry in ${opencliEntry}`);

// Collect both direct AND transitive production dependencies of the monorepo
// runtime so a shared transitive dep never triggers a false frontend-leak failure.
const runtimeDepNames = new Set(Object.keys(monorepoPkg.dependencies ?? {}));
const stagedLockPath = path.join(runtimeRoot, 'package-lock.json');
if (await exists(stagedLockPath)) {
  try {
    const lockJson = JSON.parse(await fs.readFile(stagedLockPath, 'utf8'));
    for (const [pkgPath, meta] of Object.entries(lockJson.packages ?? {})) {
      if (!pkgPath.startsWith('node_modules/') || meta?.dev === true) continue;
      const pkgName = pkgPath.slice('node_modules/'.length).split('node_modules/').pop();
      if (pkgName) runtimeDepNames.add(pkgName);
    }
  } catch {
    // Fall back to direct dependencies if lockfile cannot be parsed.
  }
}
const frontendPackages = Array.from(
  new Set([
    ...LEGACY_FRONTEND_PACKAGES,
    ...Object.keys(appPackageJson.dependencies ?? {}),
    ...Object.keys(appPackageJson.devDependencies ?? {}),
  ]),
).filter((pkg) => !runtimeDepNames.has(pkg));

for (const packageName of frontendPackages) {
  const packagePath = path.join(output, ...packageName.split('/'));
  if (await exists(packagePath)) {
    if (
      packageName.startsWith('@') &&
      !packageName.includes('/') &&
      (await fs.readdir(packagePath)).length === 0
    ) {
      await fs.rmdir(packagePath);
      continue;
    }
    console.error(`frontend package leaked into runtime resources: ${packagePath}`);
    process.exit(66);
  }
}

const sizeMiB = (await directorySizeBytes(runtimeRoot)) / (1024 * 1024);
console.log(
  `Prepared runtime resources for ${targetKey} (OpenCLI v${monorepoPkg.version}, Node v${nodeVersion}, pruned ${pruneStats.dirs} test dirs / ${pruneStats.files} files): ${Math.round(sizeMiB)}M`,
);
