import { readFileSync, statSync } from 'node:fs';
import { ArgumentError, CliError, CommandExecutionError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { requireBoundedInteger } from '../_shared/search-adapter.js';
import { publishTwitter } from './composer.js';

export function parseThreadSegments(raw) {
    const parts = String(raw ?? '').replace(/\r\n?/g, '\n').split(/^[ \t]*---[ \t]*$/m).map(part => part.trim());
    if (parts.length < 2 || parts.some(part => !part || part.includes('\0'))) {
        throw new ArgumentError('Provide at least two non-empty posts separated by a line containing only "---".',
            'Blank lines stay inside a post. Use twitter post for one post.');
    }
    return parts;
}

function threadText({ text, file }) {
    if ((file != null) === (text != null)) throw new ArgumentError('Provide exactly one of <text> or --file.');
    if (file == null) return text;
    try {
        if (!statSync(file).isFile()) throw new ArgumentError('Expected a regular text file.');
        return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file));
    } catch {
        throw new ArgumentError('Could not read the thread file.', 'Choose a readable UTF-8 text file.');
    }
}

cli({
    site: 'twitter',
    name: 'post-thread',
    access: 'write',
    description: 'Publish one thread by replying to each verified post in order',
    domain: 'x.com',
    strategy: Strategy.UI,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'text', type: 'string', positional: true, help: 'Separate posts with a line containing only "---". Blank lines stay inside a post.' },
        { name: 'file', type: 'string', help: 'UTF-8 thread file instead of text' },
        { name: 'dry-run', type: 'bool', default: false, help: 'Show the ordered segments without opening the composer or posting' },
        { name: 'delay', type: 'int', default: 3000, help: 'Milliseconds between confirmed posts (0 to 60000)' },
        { name: 'timeout', type: 'int', default: 600, help: 'Total thread budget in seconds' },
    ],
    columns: ['status', 'index', 'id', 'url', 'text'],
    func: async (page, args) => {
        const delay = requireBoundedInteger(args.delay, 3000, 0, 60_000, '--delay');
        const seconds = Number(args.timeout ?? 600);
        if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new ArgumentError('--timeout must be a positive number of seconds.');
        const deadline = Date.now() + seconds * 1000;
        const parts = parseThreadSegments(threadText(args));
        if (args['dry-run']) return parts.map((text, i) => ({ index: i + 1, status: 'preview', text }));
        if (!page) throw new CommandExecutionError('Browser session required for twitter post-thread.');

        const rows = [];
        const ids = new Set();
        for (const [i, text] of parts.entries()) {
            const parent = rows.at(-1)?.url;
            try {
                if (parent && delay) {
                    if (Date.now() + delay >= deadline) throw new CommandExecutionError('Insufficient time for the next post.');
                    await page.sleep(delay / 1000);
                }
                if (Date.now() >= deadline) throw new CommandExecutionError('Thread deadline reached.');
                const [row] = await publishTwitter(page, parent ? 'reply' : 'post', { text, url: parent },
                    { requireReceipt: true, deadline });
                if (!row?.id || !row.url || ids.has(row.id)) {
                    throw new CliError('command_result_unknown', 'No distinct post receipt was returned.');
                }
                ids.add(row.id);
                rows.push({ index: i + 1, status: 'success', id: row.id, url: row.url, text });
            } catch (error) {
                if (!parent) throw error;
                const problem = error instanceof CliError ? error : new CommandExecutionError('Could not confirm the next post.');
                throw new CliError(problem.code, `Thread stopped at post ${i + 1} of ${parts.length}. ${problem.message}`,
                    `Last verified post: ${parent}. Check the thread before continuing. Do not rerun the entire input.`, problem.exitCode);
            }
        }
        return rows;
    },
});
