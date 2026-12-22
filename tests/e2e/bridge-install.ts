/** A disposable installation for tests that need the CLI's fixed bridge port. */
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep disposable macOS profiles off the developer's login keychain.
export const testChromeFlags = process.platform === 'darwin' ? ['--use-mock-keychain'] : ['--no-sandbox'];

const root = fileURLToPath(new URL('../../', import.meta.url));

function setPort(file: string, port: number) {
  const text = fs.readFileSync(file, 'utf8');
  const updated = text.replace(/\bconst ((?:DEFAULT_)?DAEMON_PORT) = 19825;/, `const $1 = ${port};`);
  if (updated === text) throw new Error(`Cannot isolate the bridge port in ${file}`);
  fs.writeFileSync(file, updated);
}

export async function installTestBridge(withExtension = false) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-bridge-test-'));
  const cleanup = () => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  const app = path.join(temp, 'app');
  const home = path.join(temp, 'home');
  const extension = path.join(temp, 'extension');
  const reservation = createServer();
  try {
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const addr = reservation.address();
    if (!addr || typeof addr === 'string' || addr.port === 19825) throw new Error('Expected a temporary bridge port');
    const port = addr.port;

    fs.mkdirSync(home);
    fs.mkdirSync(app);
    for (const file of ['dist', 'package.json', 'cli-manifest.json']) {
      fs.cpSync(path.join(root, file), path.join(app, file), { recursive: true });
    }
    for (const dir of ['node_modules', 'clis']) {
      fs.symlinkSync(path.join(root, dir), path.join(app, dir), process.platform === 'win32' ? 'junction' : 'dir');
    }
    setPort(path.join(app, 'dist/src/constants.js'), port);
    if (withExtension) {
      fs.mkdirSync(extension);
      for (const file of ['manifest.json', 'idle.html', 'popup.html', 'popup.js', 'icons', 'dist']) {
        fs.cpSync(path.join(root, 'extension', file), path.join(extension, file), { recursive: true });
      }
      setPort(path.join(extension, 'dist/background.js'), port);
    }
    const env = {
      HOME: home, USERPROFILE: home, OPENCLI_CONFIG_DIR: path.join(home, '.opencli'),
      OPENCLI_CACHE_DIR: path.join(temp, 'cache'), OPENCLI_NO_UPDATE_CHECK: '1',
      OPENCLI_CDP_ENDPOINT: '', OPENCLI_DAEMON_PORT: '', OPENCLI_PROFILE: '', OPENCLI_NO_DAEMON: '',
      OPENCLI_ALLOWED_EXTENSION_IDS: '',
    };
    return { temp, app, extension, port, env, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  } finally {
    if (reservation.listening) await new Promise<void>(resolve => reservation.close(() => resolve()));
  }
}

export type TestBridge = Awaited<ReturnType<typeof installTestBridge>>;
