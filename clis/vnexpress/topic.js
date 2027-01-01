import { cli, Strategy } from '@jackwener/opencli/registry';
import { readNews } from './utils.js';

// Feeds listed on https://vnexpress.net/rss.
const TOPICS = [
    'tin-moi-nhat',
    'tin-noi-bat',
    'tin-xem-nhieu',
    'thoi-su',
    'the-gioi',
    'kinh-doanh',
    'khoa-hoc-cong-nghe',
    'giai-tri',
    'the-thao',
    'phap-luat',
    'giao-duc',
    'suc-khoe',
    'gia-dinh',
    'du-lich',
    'bat-dong-san',
    'oto-xe-may',
    'goc-nhin',
    'y-kien',
    'tam-su',
    'thu-gian',
    'vne-go',
    'spotlight',
];

cli({
    site: 'vnexpress',
    name: 'topic',
    access: 'read',
    description: 'VnExpress headlines for one topic (RSS)',
    domain: 'vnexpress.net',
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'topic', positional: true, required: true, choices: TOPICS, help: 'RSS feed slug from https://vnexpress.net/rss' },
        { name: 'limit', type: 'int', default: 20, help: 'Max headlines (1-50)' },
    ],
    columns: ['rank', 'title', 'description', 'published_at', 'url'],
    func: async (args) => readNews(args.topic, args.limit),
});
