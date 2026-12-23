#!/usr/bin/env node
import { runGates } from './check-conventions.mjs';

await runGates({
  only: 'typed-error-lint',
  update: process.argv.includes('--update-baseline'),
});
