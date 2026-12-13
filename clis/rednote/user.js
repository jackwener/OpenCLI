/**
 * Rednote user — delegates to the shared profile runner in
 * `../xiaohongshu/user.js`, pinned to www.rednote.com.
 *
 * Inherits hydration polling, login-wall AUTH_REQUIRED detection, bounded
 * lazy pagination merged by note ID, timeout budgets, and shortfall warnings
 * (#2902, #2903).
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { runUser } from '../xiaohongshu/user.js';

const WEB_HOST = 'www.rednote.com';
const REDNOTE_USER_SITE = {
    site: 'rednote',
    displayName: 'Rednote',
    webHost: WEB_HOST,
    cookieRoot: 'rednote.com',
    emptyMessage: 'No public notes found for this rednote user.',
};

export const command = cli({
    site: 'rednote',
    name: 'user',
    access: 'read',
    description: 'Get public notes from a rednote user profile',
    domain: WEB_HOST,
    strategy: Strategy.COOKIE,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'id', type: 'str', required: true, positional: true, help: 'User id or profile URL' },
        { name: 'limit', type: 'int', default: 15, help: 'Number of notes to return (1-1000)' },
        { name: 'timeout', type: 'int', default: 300, help: 'Maximum loading time in seconds (1-1800)' },
    ],
    columns: ['id', 'title', 'type', 'likes', 'url'],
    func: async (page, kwargs) => runUser(page, kwargs, REDNOTE_USER_SITE),
});
