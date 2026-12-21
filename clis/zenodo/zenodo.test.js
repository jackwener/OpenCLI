import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import { requireRecordId } from './utils.js';
import './search.js';
import './record.js';
import './files.js';

const originalFetch = globalThis.fetch;
const originalToken = process.env.ZENODO_TOKEN;

afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.ZENODO_TOKEN;
    else process.env.ZENODO_TOKEN = originalToken;
});

function mockJsonFetch(payload, status = 200) {
    const fn = vi.fn(async () => new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
    }));
    globalThis.fetch = fn;
    return fn;
}

const sampleRecord = {
    id: 3901855,
    doi: '10.5281/zenodo.3901855',
    links: { self_html: 'https://zenodo.org/records/3901855' },
    metadata: {
        title: 'llondon6/nrutils_dev: origin',
        creators: [
            { name: 'Lionel London' },
            { name: 'Jonathan Thompson' },
        ],
        publication_date: '2020-06-20',
        resource_type: { type: 'software', title: 'Software' },
        access_right: 'open',
        license: { id: 'other-open' },
        keywords: ['gravitational waves', 'numerical relativity'],
        description: '<p>Waveform tools &amp; <b>analysis</b> utilities.</p>',
    },
    stats: { downloads: 31, views: 59 },
    files: [
        {
            key: 'nrutils_dev-v0.1.zip',
            size: 110465992,
            checksum: 'md5:6c9eb7154d9703fb1ba9bba2321c778b',
            links: { self: 'https://zenodo.org/api/records/3901855/files/nrutils_dev-v0.1.zip/content' },
        },
    ],
};

describe('zenodo adapters (#1943)', () => {
    it('normalizes numeric IDs, Zenodo DOIs, and zenodo.org URLs while rejecting invalid refs', () => {
        expect(requireRecordId('3901855')).toBe('3901855');
        expect(requireRecordId('10.5281/zenodo.3901855')).toBe('3901855');
        expect(requireRecordId('doi:10.5281/zenodo.3901855')).toBe('3901855');
        expect(requireRecordId('https://doi.org/10.5281/zenodo.3901855')).toBe('3901855');
        expect(requireRecordId('https://zenodo.org/records/3901855')).toBe('3901855');
        expect(requireRecordId('https://zenodo.org/record/3901855')).toBe('3901855');

        for (const bad of ['', '   ', '../secret', '10.1000/other.123', 'https://example.com/records/1']) {
            expect(() => requireRecordId(bad)).toThrow(ArgumentError);
        }
    });

    it('searches public Zenodo records with type/sort filters and optional ZENODO_TOKEN', async () => {
        process.env.ZENODO_TOKEN = 'test-token-123';
        const fetchMock = mockJsonFetch({ hits: { total: 1, hits: [sampleRecord] } });

        const rows = await getRegistry().get('zenodo/search').func({
            query: 'gravitational waves',
            limit: 5,
            type: 'software',
            sort: 'mostrecent',
        });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [calledUrl, calledInit] = fetchMock.mock.calls[0];
        expect(calledUrl).toBe('https://zenodo.org/api/records?q=gravitational+waves&size=5&sort=mostrecent&type=software');
        expect(calledInit.headers.authorization).toBe('Bearer test-token-123');
        expect(rows).toEqual([{
            rank: 1,
            id: '3901855',
            doi: '10.5281/zenodo.3901855',
            title: 'llondon6/nrutils_dev: origin',
            authors: 'Lionel London; Jonathan Thompson',
            published: '2020-06-20',
            type: 'software',
            access: 'open',
            url: 'https://zenodo.org/records/3901855',
        }]);
    });

    it('validates search arguments and throws EmptyResultError on zero hits', async () => {
        const search = getRegistry().get('zenodo/search');
        await expect(search.func({ query: '   ' })).rejects.toBeInstanceOf(ArgumentError);
        await expect(search.func({ query: 'ligo', limit: 51 })).rejects.toBeInstanceOf(ArgumentError);
        await expect(search.func({ query: 'ligo', type: 'bogus' })).rejects.toBeInstanceOf(ArgumentError);
        await expect(search.func({ query: 'ligo', sort: 'invalid' })).rejects.toBeInstanceOf(ArgumentError);

        mockJsonFetch({ hits: { total: 0, hits: [] } });
        await expect(search.func({ query: 'zz9q7nonexistent' })).rejects.toBeInstanceOf(EmptyResultError);
    });

    it('fetches single record metadata, strips HTML description, and preserves null for missing stats', async () => {
        mockJsonFetch({
            ...sampleRecord,
            stats: undefined,
            files: undefined,
        });

        const rows = await getRegistry().get('zenodo/record').func({ id: '10.5281/zenodo.3901855' });

        expect(rows).toEqual([{
            id: '3901855',
            doi: '10.5281/zenodo.3901855',
            title: 'llondon6/nrutils_dev: origin',
            authors: 'Lionel London; Jonathan Thompson',
            published: '2020-06-20',
            type: 'software',
            access: 'open',
            license: 'other-open',
            downloads: null,
            views: null,
            files_count: null,
            keywords: 'gravitational waves, numerical relativity',
            description: 'Waveform tools & analysis utilities.',
            url: 'https://zenodo.org/records/3901855',
        }]);
    });

    it('lists downloadable files and rejects untrusted non-zenodo file URLs', async () => {
        mockJsonFetch({
            ...sampleRecord,
            files: [
                sampleRecord.files[0],
                { key: 'evil.bin', size: 512, checksum: 'md5:abc', links: { self: 'javascript:alert(1)' } },
            ],
        });

        const rows = await getRegistry().get('zenodo/files').func({ id: '3901855' });

        expect(rows).toEqual([
            {
                index: 1,
                filename: 'nrutils_dev-v0.1.zip',
                size: '105 MB',
                size_bytes: 110465992,
                checksum: 'md5:6c9eb7154d9703fb1ba9bba2321c778b',
                url: 'https://zenodo.org/api/records/3901855/files/nrutils_dev-v0.1.zip/content',
            },
            {
                index: 2,
                filename: 'evil.bin',
                size: '512 B',
                size_bytes: 512,
                checksum: 'md5:abc',
                url: '',
            },
        ]);
    });

    it('maps HTTP 404, 401/403, 429, and malformed payloads to typed errors without retrying', async () => {
        mockJsonFetch({ status: 404, message: 'Not found' }, 404);
        await expect(getRegistry().get('zenodo/record').func({ id: '999999999' })).rejects.toBeInstanceOf(EmptyResultError);

        mockJsonFetch({ status: 403, message: 'Restricted' }, 403);
        await expect(getRegistry().get('zenodo/record').func({ id: '3901855' })).rejects.toBeInstanceOf(AuthRequiredError);

        const rateFetch = mockJsonFetch({ status: 429, message: 'Too many requests' }, 429);
        await expect(getRegistry().get('zenodo/search').func({ query: 'ligo' })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
        expect(rateFetch).toHaveBeenCalledTimes(1);

        mockJsonFetch({ hits: {} });
        await expect(getRegistry().get('zenodo/search').func({ query: 'ligo' })).rejects.toBeInstanceOf(CommandExecutionError);

        mockJsonFetch({ ...sampleRecord, files: [] });
        await expect(getRegistry().get('zenodo/files').func({ id: '3901855' })).rejects.toBeInstanceOf(EmptyResultError);
    });
});
