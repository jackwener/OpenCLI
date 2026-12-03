import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import {
    requirePage, navigateToChat, navigateToGeekChat,
    fetchFriendList, fetchGeekFriendLabelList, fetchGeekFriendInfoList,
    readEncryptSystemId, assertOk, IDENTITY_MISMATCH_CODE,
    readPositiveInteger,
} from './utils.js';

function formatMsgTime(ms) {
    if (!ms) return '';
    return new Date(ms).toLocaleString('zh-CN');
}

function mapBossRow(f) {
    return {
        name: f.name || '',
        company: '',
        job: f.jobName || '',
        title: '',
        last_msg: f.lastMessageInfo?.text || '',
        last_time: f.lastTime || '',
        uid: f.encryptUid || '',
        security_id: f.securityId || '',
    };
}

async function buildGeekRows(page, limit) {
    const encryptSystemId = await readEncryptSystemId(page);
    const labelList = await fetchGeekFriendLabelList(page, { encryptSystemId });
    if (labelList.length === 0) {
        return [];
    }
    const slicedLabels = labelList.slice(0, limit);
    const friendIds = slicedLabels.map((f) => f.friendId).filter(Boolean);
    const enriched = await fetchGeekFriendInfoList(page, friendIds);
    const enrichMap = new Map(enriched.map((f) => [String(f.friendId ?? f.uid), f]));
    return slicedLabels.map((f) => {
        const e = enrichMap.get(String(f.friendId)) || {};
        return {
            name: e.name || f.name || '',
            company: e.brandName || f.brandName || '',
            job: e.jobName || f.jobName || '',
            title: e.bossTitle || f.bossTitle || '',
            last_msg: e.lastMessageInfo?.showText || e.lastMsg || f.lastMsg || '',
            last_time: e.lastTime || formatMsgTime(e.lastMessageInfo?.msgTime) || formatMsgTime(f.updateTime) || '',
            uid: e.encryptUid || f.encryptFriendId || String(e.uid ?? e.friendId ?? f.friendId ?? ''),
            security_id: e.securityId || '',
        };
    });
}

function readRenderedGeekChats(limit) {
    const { origin, pathname } = window.location;
    if (origin !== 'https://www.zhipin.com') return { state: 'unexpected-page' };
    if (/^\/web\/user(?:\/|$)/.test(pathname)) return { state: 'login' };
    if (/^\/web\/passport(?:\/|$)/.test(pathname) || pathname === '/web/common/security/blocktip.html') {
        return { state: 'verification' };
    }
    if (pathname !== '/web/geek/chat') return { state: 'unexpected-page' };

    const text = (root, selector) => {
        const element = root.querySelector(selector);
        return (element?.innerText ?? element?.textContent ?? '').trim();
    };
    if (!text(document, '.nav-figure') || !text(document, 'li.selected .label-name').startsWith('全部')) {
        return { state: 'pending' };
    }
    const rows = [];
    for (const row of document.querySelectorAll('.user-list-content .friend-content')) {
        const name = text(row, '.title-box .name-text');
        if (!name) continue;
        rows.push({
            name,
            company: '',
            job: '',
            title: '',
            last_msg: text(row, '.last-msg-text'),
            last_time: text(row, '.time'),
            uid: '',
            security_id: '',
        });
        if (rows.length === limit) break;
    }
    if (rows.length) return { state: 'ready', rows };
    if (text(document, '.no-data .no-setting-text') === '30天内暂无联系人') {
        return { state: 'empty' };
    }
    return { state: 'pending' };
}

async function buildRenderedGeekRows(page, limit) {
    await navigateToGeekChat(page);
    for (let attempt = 0; attempt < 5; attempt++) {
        const result = await page.evaluate(readRenderedGeekChats, limit);
        switch (result?.state) {
        case 'ready':
            return result.rows;
        case 'login':
            throw new AuthRequiredError('www.zhipin.com', 'BOSS redirected the inbox to its sign-in page');
        case 'verification':
            throw new AuthRequiredError('www.zhipin.com', 'BOSS requires security verification',
                'Complete verification on the official BOSS site or app before retrying');
        case 'empty':
            throw new EmptyResultError('boss chatlist', 'The rendered inbox shows no contacts in the last 30 days');
        case 'pending':
            if (attempt < 4) await page.wait({ time: 1 });
            break;
        default:
            throw new CommandExecutionError('BOSS did not open the expected job-seeker inbox');
        }
    }
    throw new CommandExecutionError('BOSS inbox did not render the All conversations list');
}

cli({
    site: 'boss',
    name: 'chatlist',
    access: 'read',
    description: 'BOSS直聘查看聊天列表（招聘端/求职端）',
    domain: 'www.zhipin.com',
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    browser: true,
    args: [
        { name: 'page', type: 'int', default: 1, help: 'Page number' },
        { name: 'limit', type: 'int', default: 20, help: 'Number of results' },
        { name: 'job-id', default: '0', help: 'Filter by job ID (0=all, boss side only)' },
        { name: 'side', default: 'auto', choices: ['auto', 'boss', 'geek'], help: 'Identity side: auto (default), boss (recruiter), or geek (job-seeker)' },
        { name: 'source', default: 'api', choices: ['api', 'dom'], help: 'Read from the API or the rendered job-seeker inbox (DOM requires --side geek)' },
    ],
    columns: ['name', 'company', 'job', 'title', 'last_msg', 'last_time', 'uid', 'security_id'],
    func: async (page, kwargs) => {
        requirePage(page);
        const limit = readPositiveInteger(kwargs.limit, 'chatlist --limit', 20, 100);
        const pageNum = readPositiveInteger(kwargs.page, 'chatlist --page', 1);
        const side = kwargs.side || 'auto';

        if (kwargs.source === 'dom') {
            if (side !== 'geek' || pageNum !== 1 || String(kwargs['job-id'] ?? '0') !== '0') {
                throw new ArgumentError('boss chatlist --source dom requires --side geek, --page 1, and no job filter');
            }
            return buildRenderedGeekRows(page, limit);
        }

        if (side === 'boss') {
            await navigateToChat(page);
            const friends = await fetchFriendList(page, {
                pageNum,
                jobId: kwargs['job-id'] || '0',
            });
            if (friends.length === 0)
                throw new EmptyResultError('boss chatlist', 'No recruiter-side chat sessions were returned.');
            return friends.slice(0, limit).map(mapBossRow);
        }

        if (side === 'geek') {
            await navigateToGeekChat(page);
            const rows = await buildGeekRows(page, limit);
            if (rows.length === 0)
                throw new EmptyResultError('boss chatlist', 'No job-seeker-side chat sessions were returned.');
            return rows;
        }

        // auto: try recruiter first, fall back to geek on identity mismatch
        await navigateToChat(page);
        const bossResult = await fetchFriendList(page, {
            pageNum,
            jobId: kwargs['job-id'] || '0',
            allowNonZero: true,
        });
        if (Array.isArray(bossResult)) {
            if (bossResult.length === 0)
                throw new EmptyResultError('boss chatlist', 'No recruiter-side chat sessions were returned.');
            return bossResult.slice(0, limit).map(mapBossRow);
        }
        if (bossResult.code === IDENTITY_MISMATCH_CODE) {
            await navigateToGeekChat(page);
            const rows = await buildGeekRows(page, limit);
            if (rows.length === 0)
                throw new EmptyResultError('boss chatlist', 'No job-seeker-side chat sessions were returned.');
            return rows;
        }
        assertOk(bossResult);
        throw new CommandExecutionError('Boss chatlist returned an unexpected response');
    },
});
