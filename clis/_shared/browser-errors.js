import { pageLifetimeCode } from '@jackwener/opencli/browser/utils';
import { CliError, CommandExecutionError } from '@jackwener/opencli/errors';

// Preserve browser lifetime signals without attaching raw request diagnostics.
export function pageReadError(error, message, hint) {
    const code = pageLifetimeCode(error);
    return code ? new CliError(code, message, hint) : new CommandExecutionError(message, hint);
}
