#!/usr/bin/env node
import { runGates } from './check-conventions.mjs';

await runGates({
  only: 'silent-column-drop',
  update: process.argv.includes('--update-baseline'),
});
