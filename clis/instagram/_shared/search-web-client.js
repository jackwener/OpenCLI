import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { instagramHandle, readInstagramWeb } from './web-client.js';

async function search({ query, next, wait, deadline }) {
    const isVisibleInput = (el) => {
        if (!el || el.hidden || el.disabled) return false;
        if (typeof el.closest === 'function' && el.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
        if (typeof window.getComputedStyle === 'function') {
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') return false;
        }
        return true;
    };
    const findInput = () => {
        const inputs = [...document.querySelectorAll('input[type="text"], input[type="search"], input:not([type])')].filter(isVisibleInput);
        return inputs.find(el => el.type === 'search' || el.closest('[role="search"]'))
            || (inputs.length === 1 ? inputs[0] : null);
    };
    let input = findInput();
    while (!input && Date.now() < deadline) {
        await wait();
        input = findInput();
    }
    if (!input || location.pathname !== '/explore/search/') throw 'route';
    input.focus();
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, query);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const { data } = await next();
    const users = data.xdt_api__v1__fbsearch__topsearch_connection?.users;
    if (!Array.isArray(users)) throw 'malformed';
    return users.map(item => {
        const user = item?.user ?? item;
        if (!user?.username) throw 'malformed';
        const { username, full_name, is_verified, is_private, profile_pic_url } = user;
        return { username, full_name, is_verified, is_private, profile_pic_url };
    });
}

export async function searchInstagramUsers(page, rawQuery, { timeoutMs = 20000 } = {}) {
    const query = String(rawQuery ?? '').trim();
    if (!query) throw new ArgumentError('Instagram search query must not be empty');
    const users = await readInstagramWeb(page, { operation: 'PolarisSearchBoxRefetchableQuery', query, timeoutMs }, search);
    if (users.some(user => typeof user?.username !== 'string' || !instagramHandle.test(user.username))) {
        throw new CommandExecutionError('Instagram returned an invalid account name.', 'Verify the search results on Instagram.');
    }
    return users;
}

export function mapInstagramSearchRow(user, index) {
    const username = typeof user?.username === 'string' ? user.username : '';
    return {
        rank: index + 1,
        username,
        name: typeof user?.full_name === 'string' ? user.full_name : '',
        verified: user.is_verified === true ? 'Yes' : user.is_verified === false ? 'No' : '',
        // The search box query does not return is_private; leave it blank rather than guess.
        private: user?.is_private === true ? 'Yes' : user?.is_private === false ? 'No' : '',
        url: 'https://www.instagram.com/' + username,
        // Signed CDN URL: expires after a while, so download it rather than hotlink it.
        avatar_url: typeof user?.profile_pic_url === 'string' && user.profile_pic_url.startsWith('https://') ? user.profile_pic_url : '',
    };
}
