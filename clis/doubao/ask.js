import { cli, Strategy } from '@jackwener/opencli/registry';
import { DOUBAO_DOMAIN } from './utils.js';
import { submitDoubao } from './submit.js';

export async function askDoubao(page, kwargs) {
    const response = await submitDoubao(page, kwargs, true);
    return [{ Role: 'User', Text: kwargs.text }, { Role: 'Assistant', Text: response }];
}

export const askCommand = cli({
    site: 'doubao',
    name: 'ask',
    access: 'write',
    description: 'Send a prompt in the selected Doubao mode and wait for a completed response',
    domain: DOUBAO_DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    siteSession: 'persistent',
    navigateBefore: false,
    defaultWindowMode: 'foreground',
    args: [
        { name: 'text', required: true, positional: true, help: 'Prompt to send' },
        { name: 'timeout', type: 'int', default: 60, help: 'Max seconds to wait for the response (default: 60)' },
        { name: 'mode', default: 'current', choices: ['current', 'fast', 'expert'], help: 'Keep the current mode, or select fast/expert through the page menu' },
    ],
    columns: ['Role', 'Text'],
    func: askDoubao,
});
