import { MODEL_ID, THINKING_LEVELS } from './model-picker.js';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import {
  GEMINI_DOMAIN,
  getCurrentGeminiModel,
  readGeminiSnapshot,
  selectGeminiModel,
  selectGeminiThinking,
  sendGeminiMessage,
  startNewGeminiChat,
  waitForGeminiResponse,
  waitForGeminiSubmission,
} from './utils.js';
import { discoverGeminiModels } from './models.js';
function normalizeBooleanFlag(value) {
    if (typeof value === 'boolean')
        return value;
    const normalized = String(value ?? '').trim().toLowerCase();
    return normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on';
}

/**
 * Validate a --model value for gemini ask.
 * Throws ArgumentError for short aliases or invalid formats.
 */
function validateAskModelValue(value) {
    if (!value) {
        throw new ArgumentError(
            '--model requires a canonical model id (e.g. "2.5-flash"). ' +
            'Use "opencli gemini models" to list available values.'
        );
    }
    if (MODEL_ID.test(value)) return;
    // Reject short aliases like "pro", "flash", "flash-lite" that lack a version number.
    if (!/\d+/.test(value)) {
        throw new ArgumentError(
            '--model "' + value + '" is not accepted. ' +
            'Short aliases like "pro", "flash", or "flash-lite" are not supported. ' +
            'Use a canonical model id (e.g. "2.5-flash"). ' +
            'Use "opencli gemini models" to list available values.'
        );
    }
    throw new ArgumentError(
        '--model "' + value + '" is not a valid canonical model id. ' +
        'Expected format: version-variant (e.g. "2.5-flash", "3.1-pro"). ' +
        'Use "opencli gemini models" to list available values.'
    );
}

export const __test__ = {
    validateAskModelValue,
};

export const askCommand = cli({
    site: 'gemini',
    name: 'ask',
    access: 'write',
    description: 'Send a prompt to Gemini and return only the assistant response',
    domain: GEMINI_DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    siteSession: 'persistent',
    navigateBefore: false,
    defaultFormat: 'plain',
    args: [
        { name: 'prompt', required: true, positional: true, help: 'Prompt to send' },
        { name: 'model', type: 'string', required: false, help: 'Gemini model to use (e.g. "2.5-flash"). Use "opencli gemini models" to list available values.' },
        { name: 'timeout', type: 'int', required: false, help: 'Max seconds to wait (default: 60)', default: 60 },
        { name: 'new', required: false, help: 'Start a new chat first (true/false, default: false)', default: 'false' },
        { name: 'thinking', required: false, help: 'Thinking level: low, medium, high, standard or extended (omitted = leave unchanged)', default: null },
    ],
    columns: ['response'],
    func: async (page, kwargs) => {
        const prompt = kwargs.prompt;
        if (typeof prompt !== 'string' || !prompt.trim()) throw new ArgumentError('A non-empty prompt is required');
        const timeout = kwargs.timeout;
        if (!Number.isInteger(timeout) || timeout < 1) {
            throw new ArgumentError('--timeout must be a positive integer (seconds)');
        }

        // ── Early validation: model format & thinking value ────────────
        const hasModel = kwargs.model !== undefined && kwargs.model !== null;
        const hasThinking = kwargs.thinking != null;

        let modelValue = null;
        if (hasModel) {
            modelValue = String(kwargs.model).trim();
            validateAskModelValue(modelValue);
        }

        const thinkingRaw = String(kwargs.thinking ?? '').trim();
        const thinkingValue = thinkingRaw.toLowerCase();
        if (hasThinking && !Object.hasOwn(THINKING_LEVELS, thinkingValue)) {
            throw new ArgumentError(
                `--thinking must be 'low', 'medium', 'high', 'standard' or 'extended', got '${thinkingRaw}'`,
                'Run `opencli gemini models` to see available thinking levels.',
            );
        }

        if (normalizeBooleanFlag(kwargs.new)) await startNewGeminiChat(page);

        const discoveredModels = hasModel || hasThinking ? await discoverGeminiModels(page) : [];

        // ── Model selection ──────────────────────────────────────────────
        if (hasModel) {
            if (!discoveredModels.length) {
                throw new CommandExecutionError(
                    'Gemini model discovery returned no selectable models. Gemini Web may have changed its model selector UI.'
                );
            }
            const availableIds = discoveredModels.map(row => row.model);
            if (!availableIds.includes(modelValue)) {
                throw new ArgumentError(
                    'Unknown model "' + modelValue + '". ' +
                    'Available models: ' + availableIds.join(', ') + '. ' +
                    'Use "opencli gemini models" to see available values.'
                );
            }
        }

        // Check known incompatibilities before changing the current model.
        const hints = [];
        if (hasThinking) {
            const target = modelValue ?? await getCurrentGeminiModel(page);
            const supported = discoveredModels.find(row => row.model === target)?.thinkingValues;
            const available = supported?.length ? [...supported] : [...new Set(discoveredModels.flatMap(row => row.thinkingValues))];
            if (available.length) {
                const names = available.sort().join(', ');
                hints.push(supported?.length ? `Model '${target}' supports: ${names}.` : `Available thinking values: ${names}.`);
                if (!available.includes(thinkingValue)) {
                    throw new ArgumentError(supported?.length
                        ? `--thinking '${thinkingValue}' is not available for the ${hasModel ? 'selected' : 'current'} model ('${target}')`
                        : `--thinking '${thinkingValue}' is not currently available`,
                        hints[0] + ' Run `opencli gemini models` for details.');
                }
            }
        }
        if (hasModel) await selectGeminiModel(page, modelValue);
        if (hasThinking && !await selectGeminiThinking(page, thinkingValue)) {
            hints.push('Run `opencli gemini models` for details.');
            throw new ArgumentError(`Could not select thinking level '${thinkingValue}' in the Gemini web UI`, hints.join(' '));
        }

        const before = await readGeminiSnapshot(page);
        await sendGeminiMessage(page, prompt);
        const submissionStartedAt = Date.now();
        const submitted = await waitForGeminiSubmission(page, before, timeout);
        if (!submitted) {
            throw new TimeoutError('Gemini reply', timeout,
                'Your message may already be submitted. Check "opencli gemini read" before sending again. For future requests, use --timeout 120.');
        }
        const remainingTimeoutSeconds = Math.max(0, timeout - Math.ceil((Date.now() - submissionStartedAt) / 1000));
        const response = await waitForGeminiResponse(page, submitted, prompt, remainingTimeoutSeconds);
        if (!response) {
            throw new TimeoutError('Gemini reply', timeout,
                'Your message may already be submitted. Check "opencli gemini read" before sending again. For future requests, use --timeout 120.');
        }
        return [{ response: `💬 ${response}` }];
    },
});
