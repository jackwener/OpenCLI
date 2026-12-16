import { normalizeInstagramUsername, readInstagramWeb } from './web-client.js';

async function profile({ username, next }) {
    const { data, target } = await next();
    const user = data.user;
    if (user === null && target.username) throw 'empty';
    if (typeof user?.username !== 'string' || user.username.toLowerCase() !== username.toLowerCase()) throw 'route';
    const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
    const pictures = [user.profile_pic_url_hd, user.hd_profile_pic_url_info?.url, user.profile_pic_url];
    return [{
        username: user.username,
        name: typeof user.full_name === 'string' ? user.full_name : '',
        followers: count(user.follower_count ?? user.edge_followed_by?.count),
        following: count(user.following_count ?? user.edge_follow?.count),
        posts: count(user.media_count ?? user.edge_owner_to_timeline_media?.count),
        verified: user.is_verified === true ? 'Yes' : user.is_verified === false ? 'No' : '',
        bio: typeof user.biography === 'string' ? user.biography.replace(/[\r\n]+/g, ' ').slice(0, 120) : '',
        avatar_url: pictures.find(url => typeof url === 'string' && url.startsWith('https://')) || '',
    }];
}

export async function readInstagramProfile(page, value) {
    return readInstagramWeb(page, {
        operation: 'PolarisProfilePageContentQuery', username: normalizeInstagramUsername(value),
    }, profile);
}
