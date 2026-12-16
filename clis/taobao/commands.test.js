import { describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import './search.js';
import './detail.js';
import './reviews.js';
import './cart.js';
import './add-cart.js';
import { createPageMock } from '../test-utils.js';

describe('taobao command safety', () => {
    it('rejects invalid numeric ids before evaluating page scripts', async () => {
        const page = createPageMock();
        const detail = getRegistry().get('taobao/detail');
        await expect(detail.func(page, { id: 'bad-id' })).rejects.toMatchObject({
            name: 'ArgumentError',
            code: 'ARGUMENT',
        });
        expect(page.goto).not.toHaveBeenCalled();
        expect(page.evaluate).not.toHaveBeenCalled();
    });
});
