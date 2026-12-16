import { AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { navigateToGeekChat } from './utils.js';

function inspectGeekInbox(action, options) {
    const { origin, pathname } = window.location;
    if (origin !== 'https://www.zhipin.com') return { state: 'unexpected-page' };
    if (/^\/web\/user(?:\/|$)/.test(pathname)) return { state: 'login' };
    if (/^\/web\/passport(?:\/|$)/.test(pathname) || pathname === '/web/common/security/blocktip.html') {
        return { state: 'verification' };
    }
    if (pathname !== '/web/geek/chat') return { state: 'unexpected-page' };

    const text = (root, selector) => {
        const element = root?.querySelector(selector);
        return (element?.innerText ?? element?.textContent ?? '').trim();
    };
    const account = text(document, '.nav-figure');
    if (!account) return { state: 'pending' };
    if (options.account && account !== options.account) return { state: 'account-mismatch' };

    const panel = document.querySelector('.chat-conversation');
    const contact = text(panel, '.user-info .base-info .name-content .name-text');
    const company = text(panel, '.user-info .base-info .name-content + span');
    const job = text(panel, '.position-content .position-name');
    const verifiedContact = contact === options.contact && company === options.company;
    const lastId = Array.from(panel?.querySelectorAll('.message-item[data-mid]') ?? []).at(-1)?.dataset.mid;
    if (action === 'history') {
        // The header can update before the previous conversation's messages are replaced.
        if (!verifiedContact || !lastId || lastId === options.previousId) return { state: 'pending' };
        if (!job) return { state: 'pending' };
        if (job !== options.job) return { state: 'job-mismatch' };
        const rows = Array.from(panel.querySelectorAll('.message-item')).slice(-options.limit).map(item => {
            const direction = item.classList.contains('item-myself') ? 'outgoing'
                : item.classList.contains('item-friend') ? 'incoming' : 'system';
            const messageText = text(item, '.text-content');
            return {
                account, company, contact, job,
                message_id: item.dataset.mid || '',
                direction,
                type: messageText ? 'text' : direction === 'system' ? 'system' : 'other',
                time: text(item, '.item-time .time'),
                text: messageText || text(item, '.message-content') || (item.innerText ?? item.textContent ?? '').trim(),
                status: direction === 'outgoing' ? text(item, '.message-status') : '',
            };
        });
        return { state: 'ready', rows };
    }

    if (!text(document, 'li.selected .label-name').startsWith('全部')) return { state: 'pending' };
    const contacts = Array.from(document.querySelectorAll('.user-list-content .friend-content')).flatMap(element => {
        const name = text(element, '.title-box .name-text');
        return name ? [{
            element, name,
            company: text(element, '.title-box .name-text + span'),
            job: text(element, '.position-name'),
            title: text(element, '.title-box .vline + span'),
        }] : [];
    });
    if (!contacts.length) {
        return { state: text(document, '.no-data .no-setting-text') === '30天内暂无联系人' ? 'empty' : 'pending' };
    }
    if (action === 'list') {
        const rows = contacts.slice(0, options.limit).map(({ element, ...row }) => ({
            ...row,
            last_msg: text(element, '.last-msg-text'),
            last_time: text(element, '.time'),
            uid: '',
            security_id: '',
        }));
        return { state: 'ready', rows };
    }

    const matches = contacts.filter(row =>
        row.name === options.contact && row.company === options.company && (!row.job || row.job === options.job));
    if (matches.length === 0) return { state: 'not-loaded' };
    if (matches.length > 1) return { state: 'ambiguous' };
    if (verifiedContact && job === options.job) return { state: 'opened' };
    // Resolve and open the exact row in one evaluation so a reordering list can't move the target.
    matches[0].element.click();
    return { state: 'opened', previousId: lastId || '' };
}

async function waitForInbox(page, action, options, command) {
    for (let attempt = 0; attempt < 5; attempt++) {
        const result = await page.evaluate(inspectGeekInbox, action, options);
        switch (result?.state) {
        case 'ready':
        case 'opened':
            return result;
        case 'login':
            throw new AuthRequiredError('www.zhipin.com', 'BOSS redirected the inbox to its sign-in page');
        case 'verification':
            throw new AuthRequiredError('www.zhipin.com', 'BOSS requires security verification',
                'Complete verification on the official BOSS site or app before retrying');
        case 'account-mismatch':
            throw new AuthRequiredError('www.zhipin.com', 'The rendered BOSS account does not match --account');
        case 'empty':
            throw new EmptyResultError(command, 'The rendered inbox shows no contacts in the last 30 days');
        case 'not-loaded':
            throw new EmptyResultError(command, 'The exact contact and company were not found in the loaded rows');
        case 'ambiguous':
            throw new CommandExecutionError('Multiple currently loaded conversations match the contact and company');
        case 'job-mismatch':
            throw new CommandExecutionError('The displayed job does not match --job');
        case 'pending':
            if (attempt < 4) await page.wait({ time: 1 });
            break;
        default:
            throw new CommandExecutionError('BOSS did not open the expected job-seeker inbox');
        }
    }
    throw new CommandExecutionError(action === 'history'
        ? 'BOSS did not render a verified conversation with fresh message IDs'
        : 'BOSS inbox did not render the All conversations list');
}

export async function buildRenderedGeekRows(page, limit) {
    await navigateToGeekChat(page);
    const { rows } = await waitForInbox(page, 'list', { limit }, 'boss chatlist');
    return rows;
}

export async function readRenderedGeekConversation(page, target) {
    await navigateToGeekChat(page);
    const command = 'boss chatmsg-dom';
    const { previousId } = await waitForInbox(page, 'open', target, command);
    const { rows } = await waitForInbox(page, 'history', { ...target, previousId }, command);
    return rows;
}
