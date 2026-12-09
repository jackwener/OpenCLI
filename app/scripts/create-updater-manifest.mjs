#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

function parseArgs(argv) {
  const args = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${key}`);
    }
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) {
      throw new Error(`Missing value for ${key}`);
    }
    args.set(key.slice(2), value);
    i += 1;
  }
  return args;
}

function required(args, key, envKey) {
  const value = args.get(key) ?? process.env[envKey];
  if (!value) {
    throw new Error(`Missing --${key} or ${envKey}`);
  }
  return value;
}

function optional(args, key, envKey, fallback) {
  return args.get(key) ?? process.env[envKey] ?? fallback;
}

function readSignature(filePath) {
  const signature = fs.readFileSync(filePath, 'utf8').trim();
  if (!signature) {
    throw new Error(`Signature file is empty: ${filePath}`);
  }
  return signature;
}

function readExistingManifest(filePath) {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || !parsed.platforms || typeof parsed.platforms !== 'object') {
    throw new Error(`Existing manifest is not a Tauri updater manifest: ${filePath}`);
  }
  return parsed;
}

try {
  const args = parseArgs(process.argv.slice(2));
  const platform = optional(args, 'platform', 'BROWSERBRIDGE_UPDATER_PLATFORM', 'darwin-aarch64');
  const version = optional(args, 'version', 'BROWSERBRIDGE_UPDATER_VERSION', pkg.version);
  const notes = optional(args, 'notes', 'BROWSERBRIDGE_UPDATER_NOTES', `OpenCLIApp ${version}`);
  const pubDate = optional(args, 'pub-date', 'BROWSERBRIDGE_UPDATER_PUB_DATE', new Date().toISOString());
  const output = optional(args, 'output', 'BROWSERBRIDGE_UPDATER_MANIFEST', 'latest.json');
  const artifactUrl = required(args, 'url', 'BROWSERBRIDGE_UPDATER_URL');
  const signaturePath = required(args, 'signature-file', 'BROWSERBRIDGE_UPDATER_SIGNATURE_FILE');

  const existingManifest = readExistingManifest(output);
  const manifest = {
    version,
    notes,
    pub_date: pubDate,
    platforms: {
      ...(existingManifest?.platforms ?? {}),
      [platform]: {
        signature: readSignature(signaturePath),
        url: artifactUrl,
      },
    },
  };

  fs.writeFileSync(output, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Wrote updater manifest: ${output}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
