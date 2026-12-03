import { cli, Strategy } from '@jackwener/opencli/registry';
import { readRenderedGeekConversation } from './geek-inbox-dom.js';
import { readPositiveInteger, readRequiredString, requirePage } from './utils.js';

cli({
    site: 'boss',
    name: 'chatmsg-dom',
    access: 'read',
    description: 'Read the currently loaded BOSS job-seeker conversation by contact, company, and job',
    domain: 'www.zhipin.com',
    strategy: Strategy.UI,
    navigateBefore: false,
    browser: true,
    defaultWindowMode: 'background',
    args: [
        { name: 'contact', positional: true, required: true, help: 'Exact contact name from the inbox' },
        { name: 'company', required: true, help: 'Exact company name from the inbox' },
        { name: 'job', required: true, help: 'Exact job title shown in the conversation header' },
        { name: 'account', help: 'Optional exact name shown for the signed-in job seeker' },
        { name: 'limit', type: 'int', default: 20, help: 'Maximum number of currently loaded messages' },
    ],
    columns: ['account', 'company', 'contact', 'job', 'message_id', 'direction', 'type', 'time', 'text', 'status'],
    func: async (page, args) => {
        requirePage(page);
        return readRenderedGeekConversation(page, {
            contact: readRequiredString(args.contact, 'chatmsg-dom contact'),
            company: readRequiredString(args.company, 'chatmsg-dom --company'),
            job: readRequiredString(args.job, 'chatmsg-dom --job'),
            account: args.account,
            limit: readPositiveInteger(args.limit, 'chatmsg-dom --limit', 20, 100),
        });
    },
});
