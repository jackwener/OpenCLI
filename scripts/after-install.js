#!/usr/bin/env node

/**
 * npm runs this after install. It starts both scripts from Node, because a list
 * such as `a || true; b || true` never reaches `b` in cmd.exe, the shell that
 * npm uses on Windows. A script that fails does not fail the install.
 */

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

for (const script of ['postinstall.js', 'fetch-adapters.js']) {
  spawnSync(process.execPath, [join(import.meta.dirname, script)], { stdio: 'inherit' });
}
