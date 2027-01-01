import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { readInstagramPages } from './rest.js';
import { readInstagramUserId } from './user-id.js';

const PAGE_SIZE = 50;

/** Read `followers` or `following` of an account, in the order Instagram returns them. */
export async function readInstagramFriendships(page, list, { username, limit }) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new ArgumentError('--limit must be a positive integer.');
    const label = `Instagram ${list}`;
    const id = await readInstagramUserId(page, username);
    const rows = [];
    const seen = new Set();
    const request = { path: `/api/v1/friendships/${id}/${list}/`, params: { count: String(PAGE_SIZE) }, limit };
    await readInstagramPages(page, label, request, ({ users }) => {
        if (!Array.isArray(users)) throw new CommandExecutionError(`${label} returned malformed users payload`);
        for (const user of users) {
            const pk = String(user?.pk_id ?? user?.pk ?? user?.id ?? '');
            const name = typeof user?.username === 'string' ? user.username.trim() : '';
            if (!/^\d+$/.test(pk) || !name) throw new CommandExecutionError(`${label} returned malformed user row`);
            if (seen.has(pk)) continue;
            seen.add(pk);
            rows.push({
                rank: rows.length + 1,
                username: name,
                name: typeof user.full_name === 'string' ? user.full_name : '',
                verified: user.is_verified ? 'Yes' : 'No',
                private: user.is_private ? 'Yes' : 'No',
            });
            if (rows.length === limit) break;
        }
        return rows.length;
    });
    return rows;
}
