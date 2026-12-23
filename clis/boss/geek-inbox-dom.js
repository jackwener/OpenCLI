import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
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
    const isVisible = element => {
        for (let node = element; node; node = node.parentElement) {
            if (node.hidden || node.getAttribute?.('aria-hidden') === 'true'
                || node.style?.display === 'none' || node.style?.visibility === 'hidden') {
                return false;
            }
        }
        return true;
    };
    const itemText = item => text(item, '.text-content')
        || text(item, '.message-content')
        || (item.innerText ?? item.textContent ?? '').trim();
    const normalize = value => value.replace(/\s+/g, ' ').trim();

    const account = text(document, '.nav-figure');
    if (!account) return { state: 'pending' };
    const expectedAccount = typeof options.account === 'string' ? options.account.trim() : '';
    const expectedJob = typeof options.job === 'string' ? options.job.trim() : '';
    if (expectedAccount && account !== expectedAccount) return { state: 'account-mismatch' };

    const panel = document.querySelector('.chat-conversation');
    const contact = text(panel, '.user-info .base-info .name-content .name-text');
    const company = text(panel, '.user-info .base-info .name-content + span');
    const job = text(panel, '.position-content .position-name');
    const verifiedContact = contact === options.contact && company === options.company;
    const visibleItems = Array.from(panel?.querySelectorAll('.message-item') ?? []).filter(isVisible);
    const lastMid = visibleItems.map(item => (item.dataset?.mid || '').trim()).filter(Boolean).at(-1) || '';
    const lastItem = visibleItems.at(-1);
    const lastText = lastItem ? normalize(itemText(lastItem)) : '';
    const lastTime = lastItem ? normalize(text(lastItem, '.item-time .time')) : '';
    const fingerprint = lastMid
        ? `mid:${lastMid}:${visibleItems.length}:${lastText}`
        : (visibleItems.length > 0 && (lastText || lastTime)
            ? `dom:${visibleItems.length}:${lastTime}:${lastText}`
            : '');

    const readContacts = () => Array.from(document.querySelectorAll('.user-list-content .friend-content')).flatMap(element => {
        const name = text(element, '.title-box .name-text');
        return name ? [{
            element, name,
            company: text(element, '.title-box .name-text + span'),
            job: text(element, '.position-name'),
            title: text(element, '.title-box .vline + span'),
        }] : [];
    });
    const matchesTarget = row =>
        row.name === options.contact
        && row.company === options.company
        && (!expectedJob || !row.job || row.job === expectedJob);

    if (action === 'history') {
        // The header can update before the previous conversation's messages are replaced.
        if (!verifiedContact || !fingerprint || (options.previousFingerprint && fingerprint === options.previousFingerprint)) {
            return { state: 'pending' };
        }
        if (expectedJob) {
            if (!job) return { state: 'pending' };
            if (job !== expectedJob) return { state: 'job-mismatch' };
        }
        // More contacts can load between the click and the first readable messages.
        if (readContacts().filter(matchesTarget).length > 1) return { state: 'ambiguous' };
        const rows = visibleItems.slice(-options.limit).map(item => {
            const direction = item.classList.contains('item-myself') ? 'outgoing'
                : item.classList.contains('item-friend') ? 'incoming' : 'system';
            const messageText = text(item, '.text-content');
            return {
                account, company, contact, job,
                message_id: item.dataset.mid || '',
                direction,
                type: messageText ? 'text' : direction === 'system' ? 'system' : 'other',
                time: text(item, '.item-time .time'),
                text: itemText(item),
                status: direction === 'outgoing' ? text(item, '.message-status') : '',
            };
        });
        return { state: 'ready', rows };
    }

    if (!text(document, 'li.selected .label-name').startsWith('全部')) return { state: 'pending' };
    const contacts = readContacts();
    if (!contacts.length) {
        return { state: /暂无联系人/.test(text(document, '.no-data .no-setting-text')) ? 'empty' : 'pending' };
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

    const matches = contacts.filter(matchesTarget);
    if (matches.length === 0) return { state: 'not-loaded' };
    if (matches.length > 1) return { state: 'ambiguous' };
    if (verifiedContact && (!expectedJob || job === expectedJob)) return { state: 'opened' };
    // Resolve and open the exact row in one evaluation so a reordering list can't move the target.
    matches[0].element.click();
    return { state: 'opened', previousFingerprint: fingerprint };
}

async function waitForInbox(page, action, options, command) {
    for (let attempt = 0; attempt < 5; attempt++) {
        const result = await page.evaluate(inspectGeekInbox, action, options);
        switch (result?.state) {
        case 'ready':
        case 'opened':
            return result;
        case 'login':
            throw new AuthRequiredError(
                'www.zhipin.com',
                'BOSS redirected the inbox to its sign-in page',
                'Run: opencli boss login',
            );
        case 'verification':
            throw new AuthRequiredError(
                'www.zhipin.com',
                'BOSS requires security verification',
                'Complete verification on the official BOSS site or app, or run: opencli boss login',
            );
        case 'account-mismatch':
            throw new AuthRequiredError(
                'www.zhipin.com',
                'The rendered BOSS account does not match --account',
                'Run: opencli boss login (or pass the active account name to --account)',
            );
        case 'empty':
            throw new EmptyResultError(command, 'The rendered inbox shows no contacts');
        case 'not-loaded':
            throw new EmptyResultError(
                command,
                'The exact contact and company were not found in the loaded rows. Run `opencli boss chatlist --side geek --source dom` to inspect loaded contacts.',
            );
        case 'ambiguous':
            if (!options.job) {
                throw new ArgumentError(
                    'Multiple currently loaded conversations match the contact and company',
                    'Pass --job "<exact job title>" to disambiguate which conversation to open.',
                );
            }
            throw new CommandExecutionError(
                'Multiple currently loaded conversations match the contact and company',
                'Open the target conversation in BOSS directly, or use `opencli boss chatmsg` with API IDs.',
            );
        case 'job-mismatch':
            throw new CommandExecutionError(
                'The displayed job does not match --job',
                'Check the exact job title in the conversation header, or omit --job when contact and company uniquely identify the thread.',
            );
        case 'pending':
            if (attempt < 4) await page.wait({ time: 1 });
            break;
        default:
            throw new CommandExecutionError(
                'BOSS did not open the expected job-seeker inbox',
                'Verify Chrome is signed into a job-seeker account on https://www.zhipin.com/web/geek/chat, or run: opencli boss login',
            );
        }
    }
    throw new CommandExecutionError(
        action === 'history'
            ? 'BOSS did not render a verified conversation with fresh visible messages'
            : 'BOSS inbox did not render the All conversations list',
        action === 'history'
            ? 'Wait for the conversation messages to finish loading in BOSS and retry.'
            : 'Open https://www.zhipin.com/web/geek/chat in Chrome, confirm the "全部" tab is loaded, and retry.',
    );
}

export async function buildRenderedGeekRows(page, limit) {
    await navigateToGeekChat(page);
    const { rows } = await waitForInbox(page, 'list', { limit }, 'boss chatlist');
    return rows;
}

export async function readRenderedGeekConversation(page, target) {
    await navigateToGeekChat(page);
    const command = 'boss chatmsg-dom';
    const { previousFingerprint } = await waitForInbox(page, 'open', target, command);
    const { rows } = await waitForInbox(page, 'history', { ...target, previousFingerprint }, command);
    return rows;
}
