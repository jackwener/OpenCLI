// ohpm search — search the OpenHarmony OHPM third-party package registry.
//
// Hits the public `oh-package/openapi/v1/search` endpoint used by
// https://ohpm.openharmony.cn/ and returns package rows that round-trip into
// `ohpm package`.
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
    searchPackages,
    dateFromMs,
    normalizeText,
    packageUrl,
    packageStats,
    requireBoundedInt,
    requireSort,
    requireString,
} from './utils.js';

cli({
    site: 'ohpm',
    name: 'search',
    access: 'read',
    description: 'Search OpenHarmony OHPM third-party packages by keyword',
    domain: 'ohpm.openharmony.cn',
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'query', positional: true, required: true, help: 'Package keyword (e.g. "axios", "json")' },
        { name: 'limit', type: 'int', default: 20, help: 'Max results (1-50)' },
        { name: 'sort', type: 'string', default: 'relevancy', help: 'Sort: relevancy, likes, latest' },
    ],
    columns: [
        'rank', 'name', 'latest_version', 'description', 'license', 'keywords',
        'likes', 'points', 'popularity', 'publisher', 'org', 'published', 'url',
    ],
    func: async (args) => {
        const query = requireString(args.query, 'query');
        const limit = requireBoundedInt(args.limit, 20, 50);
        const sort = requireSort(args.sort);
        const rows = await searchPackages(query, limit, sort);
        return rows.slice(0, limit).map((item, i) => {
            const name = normalizeText(item.name);
            return {
                rank: i + 1,
                name,
                latest_version: normalizeText(item.latestVersion),
                description: normalizeText(item.description),
                license: normalizeText(item.license),
                keywords: Array.isArray(item.keywords) ? item.keywords.join(', ') : '',
                ...packageStats(item),
                publisher: normalizeText(item.publisherName || item.authorName),
                org: normalizeText(item.org),
                published: dateFromMs(item.latestPublishTime),
                url: packageUrl(name),
            };
        });
    },
});
