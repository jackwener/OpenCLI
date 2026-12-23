import { cli, Strategy } from '@jackwener/opencli/registry';
import { invalidResponse, readTool } from './utils.js';

cli({
    site: 'primitive-systems',
    name: 'limits',
    description: 'Check background worker runtime, network access, payload sizes and project capacity limits',
    domain: 'primitivesystems.dev',
    strategy: Strategy.PUBLIC,
    access: 'read',
    browser: false,
    columns: ['runtime', 'internet', 'native_dependencies', 'input_bytes', 'output_bytes', 'artifact_bytes',
        'timeout_seconds', 'max_attempts', 'project_concurrency', 'project_backlog'],
    func: async () => {
        const { runtime, internet, nativeDependencies, limits } = await readTool('job_limits');
        if (typeof runtime !== 'string' || !runtime.trim() || typeof internet !== 'boolean' || typeof nativeDependencies !== 'boolean'
            || !limits || ![limits.inputBytes, limits.outputBytes, limits.artifactBytes, limits.timeoutSeconds, limits.maxAttempts,
                limits.projectConcurrency, limits.projectBacklog].every(n => Number.isSafeInteger(n) && n > 0)) {
            invalidResponse();
        }
        return [{
            runtime,
            internet,
            native_dependencies: nativeDependencies,
            input_bytes: limits.inputBytes,
            output_bytes: limits.outputBytes,
            artifact_bytes: limits.artifactBytes,
            timeout_seconds: limits.timeoutSeconds,
            max_attempts: limits.maxAttempts,
            project_concurrency: limits.projectConcurrency,
            project_backlog: limits.projectBacklog,
        }];
    },
});
