import { ArgumentError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';

export function requireLimit(limit, maximum) {
    if (!Number.isInteger(limit) || limit < 1 || limit > maximum) {
        throw new ArgumentError(`--limit must be an integer from 1 to ${maximum}`);
    }
}

export async function readBoard(path, field, command) {
    let response;
    try {
        response = await fetch(`https://api.battle.training/api/${path}`, {
            headers: { accept: 'application/json' },
            signal: AbortSignal.timeout(15000),
            redirect: 'error',
        });
    } catch (error) {
        throw new CommandExecutionError(`battle.training request failed: ${error.message}`,
            'Check that api.battle.training is reachable and try again.');
    }
    if (response.status === 404 && field === 'matches') {
        throw new EmptyResultError(command, 'Check the bot name with opencli battle-training ladder.');
    }
    if (!response.ok) {
        throw new CommandExecutionError(`battle.training returned HTTP ${response.status}`,
            response.status === 429 ? 'Wait before retrying the public API.' : 'Check the battle.training API status.');
    }
    let body;
    try {
        body = await response.json();
    } catch {
        throw new CommandExecutionError('battle.training returned invalid JSON.', 'Retry the request later.');
    }
    if (!Array.isArray(body?.[field])) {
        throw new CommandExecutionError(`Missing battle.training ${field} array.`, 'Check the public API response format.');
    }
    if (!body[field].length) {
        throw new EmptyResultError(command, `No ${field} are currently available.`);
    }
    return body;
}
