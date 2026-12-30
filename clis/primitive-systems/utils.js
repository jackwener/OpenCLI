import { CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';

// This public MCP endpoint is stateless and returns JSON, including for tools/call.
// A single deadline covers negotiation and the read. Never forward server prose to agents.
const endpoint = 'https://primitivesystems.dev/mcp';
const version = '2025-11-25';
const timeout = 12;
const retry = 'Retry the public read later. No login or project key is required.';

export function invalidResponse() {
    throw new CommandExecutionError('Unexpected Primitive Systems response.', 'Check the public MCP tool contract before using these figures.');
}

export async function readTool(name, args = {}) {
    const signal = AbortSignal.timeout(timeout * 1000);
    async function send(method, params, id) {
        let response;
        let body;
        try {
            response = await fetch(endpoint, {
                method: 'POST',
                headers: {
                    accept: 'application/json, text/event-stream',
                    'content-type': 'application/json',
                    ...(method === 'initialize' ? {} : { 'mcp-protocol-version': version }),
                },
                body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
                signal, credentials: 'omit', redirect: 'error',
            });
            if (response.status === 200 && id !== undefined) body = await response.json();
            else await response.body?.cancel();
        } catch {
            if (signal.aborted) throw new TimeoutError('Primitive Systems', timeout, retry);
            throw new CommandExecutionError('Could not read the Primitive Systems response.', retry);
        }
        if (response.status !== (id === undefined ? 202 : 200)) {
            throw new CommandExecutionError(`Primitive Systems returned HTTP ${response.status}.`, retry);
        }
        if (id === undefined) return;
        if (body?.jsonrpc !== '2.0' || body.id !== id || body.error || !body.result) invalidResponse();
        return body.result;
    }

    const hello = await send('initialize', {
        protocolVersion: version,
        capabilities: {},
        clientInfo: { name: 'opencli', version: '1.0' },
    }, 1);
    if (hello.protocolVersion !== version) invalidResponse();
    await send('notifications/initialized', {});
    const result = await send('tools/call', { name, arguments: args }, 2);
    if (result.isError || !result.structuredContent) invalidResponse();
    return result.structuredContent;
}
