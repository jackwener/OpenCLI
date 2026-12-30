import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError } from '@jackwener/opencli/errors';
import { invalidResponse, readTool } from './utils.js';

cli({
    site: 'primitive-systems',
    name: 'estimate',
    description: 'Estimate background job charges and the per-run credit hold in USD without starting a job',
    domain: 'primitivesystems.dev',
    strategy: Strategy.PUBLIC,
    access: 'read',
    browser: false,
    args: [
        { name: 'seconds', positional: true, required: true, help: 'Elapsed seconds per attempt in one run, e.g. 600,20 for one retry' },
        { name: 'job-timeout', type: 'int', required: true, help: 'Configured timeout per attempt in seconds (1-3600)' },
        { name: 'max-attempts', type: 'int', required: true, help: 'Configured launch cap per run, including the first attempt (1-3)' },
        { name: 'runs', type: 'int', default: 1, help: 'Runs with the same attempt durations (1-1000000)' },
    ],
    columns: ['runs', 'billed_seconds_per_run', 'charge_usd_per_run', 'hold_usd_per_run', 'total_usd_before_credits_and_tax'],
    func: async ({ seconds, 'job-timeout': timeoutSeconds, 'max-attempts': maxAttempts, runs = 1 }) => {
        for (const [key, value, max] of [['job-timeout', timeoutSeconds, 3600], ['max-attempts', maxAttempts, 3], ['runs', runs, 1000000]]) {
            if (!Number.isInteger(value) || value < 1 || value > max) {
                throw new ArgumentError(`Invalid --${key}.`, `Supply an integer from 1 to ${max}.`);
            }
        }
        const values = String(seconds).split(',');
        if (values.length > maxAttempts || values.some(s => !/^[0-9]+$/.test(s) || Number(s) < 1 || Number(s) > timeoutSeconds + 60)) {
            throw new ArgumentError('Invalid attempt durations.', `Use up to ${maxAttempts} comma-separated whole seconds, each from 1 to ${timeoutSeconds + 60} including launch time.`);
        }
        const result = await readTool('estimate_job', {
            timeoutSeconds, maxAttempts, runs, attemptSeconds: values.map(Number),
        });
        const { billedSecondsPerRun, chargeUsdPerRun, holdUsdPerRun, totalUsdBeforeCreditsAndTax } = result;
        if (result.currency !== 'USD' || result.runs !== runs || !Number.isSafeInteger(billedSecondsPerRun) || billedSecondsPerRun < 1
            || ![chargeUsdPerRun, holdUsdPerRun, totalUsdBeforeCreditsAndTax].every(n => Number.isFinite(n) && n >= 0)) {
            invalidResponse();
        }
        return [{
            runs,
            billed_seconds_per_run: billedSecondsPerRun,
            charge_usd_per_run: chargeUsdPerRun,
            hold_usd_per_run: holdUsdPerRun,
            total_usd_before_credits_and_tax: totalUsdBeforeCreditsAndTax,
        }];
    },
});
