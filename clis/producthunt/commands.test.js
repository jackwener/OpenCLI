import { describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import './hot.js';
import './browse.js';

function pageWithCards() {
    return {
        installInterceptor: vi.fn().mockResolvedValue(undefined),
        goto: vi.fn().mockResolvedValue(undefined),
        waitForCapture: vi.fn().mockRejectedValue(new Error('No capture within 5s')),
        evaluate: vi.fn().mockResolvedValue([
            { name: 'Example', url: 'https://www.producthunt.com/products/example', voteCandidates: [{ text: '42' }] },
        ]),
    };
}

describe('producthunt DOM commands', () => {
    it.each(['hot', 'browse'])('%s still reads rendered cards when no API response is captured', async (name) => {
        const page = pageWithCards();
        const rows = await getRegistry().get(`producthunt/${name}`).func(page, { limit: 5, category: 'ai' });
        expect(page.waitForCapture).toHaveBeenCalled();
        expect(rows[0]).toMatchObject({ rank: 1, name: 'Example' });
    });
});
