import { describe, expect, it, vi } from 'vitest';
import { extractJsonAssignmentFromHtml, extractSubscriptionChannel, prepareYoutubeApiPage, readYoutubeSapisid } from './utils.js';
describe('youtube utils', () => {
    it('extractJsonAssignmentFromHtml parses bootstrap objects with nested braces in strings', () => {
        const html = `
      <script>
        var ytInitialPlayerResponse = {
          "title": "brace { inside } string",
          "nested": { "count": 2, "text": "quote \\"value\\"" }
        };
      </script>
    `;
        expect(extractJsonAssignmentFromHtml(html, 'ytInitialPlayerResponse')).toEqual({
            title: 'brace { inside } string',
            nested: { count: 2, text: 'quote "value"' },
        });
    });
    it('extractJsonAssignmentFromHtml supports window assignments', () => {
        const html = `
      <script>
        window["ytInitialData"] = {"contents":{"items":[1,2,3]}};
      </script>
    `;
        expect(extractJsonAssignmentFromHtml(html, 'ytInitialData')).toEqual({
            contents: { items: [1, 2, 3] },
        });
    });
    it('prepareYoutubeApiPage loads the quiet API bootstrap page', async () => {
        const page = {
            goto: vi.fn().mockResolvedValue(undefined),
            wait: vi.fn().mockResolvedValue(undefined),
        };
        await expect(prepareYoutubeApiPage(page)).resolves.toBeUndefined();
        expect(page.goto).toHaveBeenCalledWith('https://www.youtube.com', { waitUntil: 'none' });
        expect(page.wait).toHaveBeenCalledWith(2);
    });
    it('readYoutubeSapisid reads URL-scoped cookies and prefers secure SAPISID', async () => {
        const page = {
            getCookies: vi.fn().mockResolvedValue([
                { name: 'SAPISID', value: 'legacy' },
                { name: '__Secure-3PAPISID', value: 'secure' },
            ]),
        };
        await expect(readYoutubeSapisid(page)).resolves.toBe('secure');
        expect(page.getCookies).toHaveBeenCalledWith({ url: 'https://www.youtube.com' });
    });
    it('readYoutubeSapisid falls back to legacy SAPISID', async () => {
        const page = {
            getCookies: vi.fn().mockResolvedValue([{ name: 'SAPISID', value: 'legacy' }]),
        };
        await expect(readYoutubeSapisid(page)).resolves.toBe('legacy');
    });
    it('extractSubscriptionChannel prefers explicit handle and subscriber count fields', () => {
        expect(extractSubscriptionChannel({
            title: { simpleText: 'OpenAI' },
            channelHandleText: { runs: [{ text: '@openai' }] },
            subscriberCountText: { simpleText: '1.23M subscribers' },
            videoCountText: { simpleText: '123 videos' },
            navigationEndpoint: { browseEndpoint: { canonicalBaseUrl: '/channel/UC123' } },
            channelId: 'UC123',
        })).toEqual({
            name: 'OpenAI',
            handle: '@openai',
            subscribers: '1.23M subscribers',
            url: 'https://www.youtube.com/channel/UC123',
        });
    });
    it('extractSubscriptionChannel falls back when handle/count fields are overloaded', () => {
        expect(extractSubscriptionChannel({
            title: {
                runs: [{ text: 'OpenAI' }],
            },
            subscriberCountText: { simpleText: '@openai' },
            videoCountText: { simpleText: '1.23M subscribers' },
            navigationEndpoint: { browseEndpoint: { canonicalBaseUrl: '/@openai' } },
            channelId: 'UC123',
        })).toEqual({
            name: 'OpenAI',
            handle: '@openai',
            subscribers: '1.23M subscribers',
            url: 'https://www.youtube.com/@openai',
        });
    });
});

describe('parseYoutubeCount', () => {
    it('parses subscriber / video display text into integers', async () => {
        const { parseYoutubeCount } = await import('./utils.js');
        expect(parseYoutubeCount('1.2M subscribers')).toBe(1200000);
        expect(parseYoutubeCount('12K views')).toBe(12000);
        expect(parseYoutubeCount('1.5M subscribers')).toBe(1500000);
        expect(parseYoutubeCount('2.3B')).toBe(2300000000);
        expect(parseYoutubeCount('345 videos')).toBe(345);
        expect(parseYoutubeCount('12.5K')).toBe(12500);
        expect(parseYoutubeCount('1,234 subscribers')).toBe(1234);
        expect(parseYoutubeCount('1,234,567 views')).toBe(1234567);
        expect(parseYoutubeCount('1.2万位订阅者')).toBe(12000);
        expect(parseYoutubeCount(7)).toBe(7);
    });

    it('parses European decimal commas and Portuguese/Spanish mil suffix', async () => {
        const { parseYoutubeCount } = await import('./utils.js');
        expect(parseYoutubeCount('1,2 M')).toBe(1200000);
        expect(parseYoutubeCount('1,25 M')).toBe(1250000);
        expect(parseYoutubeCount('1,5万')).toBe(15000);
        expect(parseYoutubeCount('200 mil')).toBe(200000);
        expect(parseYoutubeCount('200 mil visualizações')).toBe(200000);
        expect(parseYoutubeCount('1,5 mil inscritos')).toBe(1500);
    });

    it('does not treat word prefixes (members / miles / Beiträge) as unit multipliers', async () => {
        const { parseYoutubeCount } = await import('./utils.js');
        expect(parseYoutubeCount('50 members')).toBe(50);
        expect(parseYoutubeCount('500 Beiträge')).toBe(500);
        expect(parseYoutubeCount('200 miles')).toBe(200);
    });

    it('returns null when no number is present or text is a relative timestamp', async () => {
        const { parseYoutubeCount } = await import('./utils.js');
        expect(parseYoutubeCount('')).toBeNull();
        expect(parseYoutubeCount('No videos')).toBeNull();
        expect(parseYoutubeCount(undefined)).toBeNull();
        expect(parseYoutubeCount('2 months ago')).toBeNull();
        expect(parseYoutubeCount('10 minutes ago')).toBeNull();
        expect(parseYoutubeCount('3天前')).toBeNull();
    });
});
