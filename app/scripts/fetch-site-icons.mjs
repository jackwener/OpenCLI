import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = path.join(root, 'node_modules/@jackwener/opencli/cli-manifest.json');
const outputDir = path.join(root, 'src/assets/site-icons');

function isFetchableDomain(domain) {
  if (!domain) return false;
  const value = domain.toLowerCase();
  if (value === 'localhost' || value.endsWith('.localhost')) return false;
  if (value.startsWith('127.') || value.startsWith('0.0.0.0')) return false;
  return value.includes('.');
}

async function exists(file) {
  try {
    await readFile(file);
    return true;
  } catch {
    return false;
  }
}

const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const siteDomains = new Map();

for (const entry of manifest) {
  if (!siteDomains.has(entry.site) && isFetchableDomain(entry.domain)) {
    siteDomains.set(entry.site, entry.domain);
  }
}

await mkdir(outputDir, { recursive: true });

let saved = 0;
let skipped = 0;
let failed = 0;

for (const [site, domain] of [...siteDomains.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  const file = path.join(outputDir, `${site}.png`);
  if (await exists(file)) {
    skipped += 1;
    continue;
  }

  const url = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=64`;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);

    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length < 100) throw new Error(`too small: ${bytes.length} bytes`);

    await writeFile(file, bytes);
    saved += 1;
  } catch (error) {
    failed += 1;
    console.warn(`${site} ${domain}: ${error.message}`);
  }
}

console.log(JSON.stringify({ saved, skipped, failed, total: siteDomains.size }, null, 2));
