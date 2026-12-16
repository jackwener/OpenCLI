// ohpm package — fetch a single OpenHarmony OHPM package's metadata.
//
// Hits `oh-package/openapi/v1/detail/<name>/<version?>`. The latest version is
// returned when --version is omitted.
import { cli, Strategy } from '@jackwener/opencli/registry';
import { log } from '@jackwener/opencli/logger';
import {
    packageDetail,
    dateFromMs,
    normalizeText,
    searchPackages,
    packageUrl,
} from './utils.js';

async function latestDescription(item) {
    try {
        const rows = await searchPackages(item.name, 10, 'relevancy');
        return normalizeText(rows.find(row => row.name === item.name && row.latestVersion === item.version)?.description);
    } catch {
        log.warn('OHPM search metadata unavailable. The package detail has no description.');
        return null;
    }
}

cli({
    site: 'ohpm',
    name: 'package',
    access: 'read',
    description: 'Single OHPM package metadata (version, downloads, license, repository)',
    domain: 'ohpm.openharmony.cn',
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'name', positional: true, required: true, help: 'OHPM package name (e.g. "@ohos/axios")' },
        { name: 'version', type: 'string', required: false, help: 'Package version; omit for latest' },
    ],
    columns: [
        'name', 'version', 'description', 'license', 'downloads', 'likes', 'points',
        'popularity', 'file_size', 'file_count', 'repository', 'keywords', 'publisher',
        'org', 'dependencies', 'dev_dependencies', 'dependents', 'versions', 'published', 'url',
    ],
    func: async (args) => {
        const item = await packageDetail(args, 'ohpm package');
        const description = normalizeText(item.description) || (!args.version ? await latestDescription(item) : null);
        return [{
            name: normalizeText(item.name),
            version: normalizeText(item.version),
            description,
            license: normalizeText(item.license),
            downloads: item.downloads != null ? Number(item.downloads) : null,
            likes: item.likes != null ? Number(item.likes) : null,
            points: item.points != null ? Number(item.points) : null,
            popularity: item.popularity != null ? Number(item.popularity) : null,
            file_size: item.fileSize != null ? Number(item.fileSize) : null,
            file_count: item.fileNums != null ? Number(item.fileNums) : null,
            repository: normalizeText(item.repository),
            keywords: Array.isArray(item.keywords) ? item.keywords.join(', ') : '',
            publisher: normalizeText(item.publisherName || item.authorName),
            org: normalizeText(item.org),
            dependencies: item.dependencies?.total != null ? Number(item.dependencies.total) : null,
            dev_dependencies: item.devDependencies?.total != null ? Number(item.devDependencies.total) : null,
            dependents: item.dependent?.total != null ? Number(item.dependent.total) : null,
            versions: item.versions && typeof item.versions === 'object' ? Object.keys(item.versions).length : null,
            published: dateFromMs(item.publishTime),
            url: packageUrl(item.name),
        }];
    },
});
