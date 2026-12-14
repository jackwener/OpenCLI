import { MODEL_ID, readMenuModelsScript } from './model-picker.js';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import { GEMINI_DOMAIN, ensureGeminiPage, requireGeminiArrayResult, withOpenModelMenu } from './utils.js';

export async function discoverGeminiModels(page) {
    await ensureGeminiPage(page);
    return withOpenModelMenu(page, async menuId => {
        const result = requireGeminiArrayResult(await page.evaluate(readMenuModelsScript(menuId)), 'Gemini model discovery');
        for (const row of result) {
            if (typeof row?.model !== 'string' || !MODEL_ID.test(row.model)
                || !Array.isArray(row.thinkingValues) || row.thinkingValues.some(value => typeof value !== 'string' || !value.trim())) {
                throw new CommandExecutionError('Gemini model discovery returned a malformed row');
            }
        }
        return result;
    });
}

export const modelsCommand = cli({
    site: 'gemini',
    name: 'models',
    access: 'read',
    description: 'List available Gemini models from the web UI',
    domain: GEMINI_DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    siteSession: 'persistent',
    navigateBefore: false,
    args: [],
    columns: ['model', 'thinkingValues'],
    func: discoverGeminiModels,
});
