import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';

import { CommandExecutionError } from '@jackwener/opencli/errors';

const { mapConnection } = await import('./connections.js').then((m) => m.__test__);

const conn = (id) => ({
    createdAt: 1700000000000 + id,
    miniProfile: { firstName: 'First' + id, lastName: 'Last' + id, occupation: 'Job ' + id, publicIdentifier: 'user' + id },
});

describe('linkedin connections', () => {
    it('requests recent connections first on every page and stops at the requested limit', async () => {
        const calls = [];
        const page = {
            goto: async () => {},
            wait: async () => {},
            getCookies: async () => [{ name: 'JSESSIONID', value: 'fixture' }],
            evaluate: async script => {
                if (!script.includes('/voyager/api/relationships/connections')) return false;
                return runInNewContext(script, {
                    URL, location: { origin: 'https://www.linkedin.com' },
                    fetch: async (path, init) => {
                        expect(init).toMatchObject({ redirect: 'error', credentials: 'same-origin', mode: 'same-origin' });
                        const params = new URL(path, 'https://www.linkedin.com').searchParams;
                        calls.push(Object.fromEntries(params));
                        const elements = Array.from({ length: Number(params.get('count')) },
                            (_, i) => conn(100 - Number(params.get('start')) - i));
                        return { ok: true, json: async () => ({ elements }) };
                    },
                });
            },
        };
        const rows = await getRegistry().get('linkedin/connections').func(page, { limit: 42 });
        expect(calls).toEqual([
            { start: '0', count: '40', sortType: 'RECENTLY_ADDED' },
            { start: '40', count: '2', sortType: 'RECENTLY_ADDED' },
        ]);
        expect(rows.at(-1)).toMatchObject({ rank: 42, public_id: 'user59' });
    });

    it('stops before dispatch if the tab has left LinkedIn', async () => {
        let requests = 0;
        const page = {
            goto: async () => {},
            wait: async () => {},
            getCookies: async () => [{ name: 'JSESSIONID', value: 'fixture' }],
            evaluate: async script => {
                if (!script.includes('/voyager/api/relationships/connections')) return false;
                return runInNewContext(script, {
                    URL, location: { origin: 'https://other.example' },
                    fetch: async () => {
                        requests++;
                        return { ok: true, json: async () => ({ elements: [conn(1)] }) };
                    },
                });
            },
        };
        await expect(getRegistry().get('linkedin/connections').func(page, { limit: 1 })).rejects.toThrow();
        expect(requests).toBe(0);
    });

    it('maps a connection element to a row', () => {
        expect(mapConnection(conn(1), 0)).toEqual({
            rank: 1,
            name: 'First1 Last1',
            occupation: 'Job 1',
            public_id: 'user1',
            connected_at: 1700000000001,
            url: 'https://www.linkedin.com/in/user1',
        });
    });

    it('throws when an element has no miniProfile', () => {
        expect(() => mapConnection({ createdAt: 1 }, 0)).toThrow(CommandExecutionError);
    });

    it('requires a stable public profile identity for every row', () => {
        expect(() => mapConnection({
            createdAt: 1,
            miniProfile: { firstName: 'Only', lastName: 'Name', occupation: 'No id' },
        }, 0)).toThrow(CommandExecutionError);
        expect(() => mapConnection({
            createdAt: 1,
            miniProfile: { firstName: 'Bad', lastName: 'Id', publicIdentifier: 'bad/id' },
        }, 0)).toThrow(CommandExecutionError);
    });

    it('fails closed for malformed miniProfile scalar fields', () => {
        expect(() => mapConnection({
            createdAt: 1,
            miniProfile: { firstName: { text: 'Alice' }, lastName: 'Example', publicIdentifier: 'alice' },
        }, 0)).toThrow(CommandExecutionError);
    });

});
