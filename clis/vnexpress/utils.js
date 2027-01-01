// Shared reader for VnExpress's public RSS feeds (https://vnexpress.net/rss).
import { CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { readPublicFeed, searchLimit } from '../_shared/public-feed.js';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Decode one level of entities. Unknown or invalid ones stay as they are. */
function decodeEntities(value) {
    return value.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (entity, hex, decimal, name) => {
        if (name) return ENTITIES[name.toLowerCase()] ?? entity;
        const code = hex ? parseInt(hex, 16) : Number(decimal);
        return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    });
}

/** Read a tag's content with the XML layer removed: CDATA is literal, other text is escaped. */
function readTag(item, tag) {
    const raw = item.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`))?.[1] ?? '';
    const cdata = raw.match(/^\s*<!\[CDATA\[([\s\S]*)\]\]>\s*$/);
    return (cdata ? cdata[1] : decodeEntities(raw)).trim();
}

/**
 * Titles and descriptions hold HTML, so entities are decoded again after the
 * tags are gone. NFC joins Vietnamese letters that some editors send as a base
 * letter plus separate accents, which would otherwise not match a search.
 */
function htmlToText(html) {
    const text = html.replace(/<\/?br\b[^>]*>/gi, ' ').replace(/<\/?[a-z][^>]*>/gi, '');
    return decodeEntities(text).normalize('NFC').replace(/\s+/g, ' ').trim();
}

/** `Fri, 01 Jan 2027 00:30:00 +0700` -> `2027-01-01T00:30:00+07:00`, keeping the publisher's own day. */
function toIsoDate(pubDate) {
    if (!pubDate) return null;
    const match = pubDate.match(/^(?:[a-z]{3}, )?(\d{1,2}) ([a-z]{3}) (\d{4}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2})$/i);
    if (match) {
        const [, day, monthName, year, time, offsetHours, offsetMinutes] = match;
        const month = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
            .indexOf(monthName.toLowerCase()) + 1;
        const iso = `${year}-${String(month).padStart(2, '0')}-${day.padStart(2, '0')}T${time}${offsetHours}:${offsetMinutes}`;
        if (!Number.isNaN(Date.parse(iso))) return iso;
    }
    throw new CommandExecutionError(`VnExpress returned an unreadable date: ${pubDate}`);
}

/** Return the raw items, refusing anything that is not one complete RSS document. */
function rssItems(xml) {
    const channel = xml.match(/^\s*(?:<\?xml[^>]*>\s*)?<rss\b[^>]*>\s*<channel\b[^>]*>([\s\S]*)<\/channel>\s*<\/rss>\s*$/)?.[1];
    if (channel === undefined) {
        // A feed that no longer exists redirects to the homepage with HTTP 200.
        throw new CommandExecutionError('VnExpress did not return a complete RSS feed', 'Retry. If it keeps failing, the feed may have moved: see https://vnexpress.net/rss');
    }
    const items = Array.from(channel.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/g), match => match[1]);
    if (items.length * 2 !== (channel.match(/<\/?item\b/g) ?? []).length) {
        throw new CommandExecutionError('VnExpress returned incomplete RSS items');
    }
    return items;
}

/** Read one feed and return up to `limit` rows in the publisher's order. */
export async function readNews(topic, rawLimit) {
    const limit = searchLimit(rawLimit);
    const xml = await readPublicFeed(`https://vnexpress.net/rss/${topic}.rss`, {
        label: 'VnExpress RSS', seconds: 10, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; opencli/1.0)' },
    });
    const items = rssItems(xml);
    if (!items.length) throw new EmptyResultError('vnexpress', `The VnExpress feed "${topic}" has no articles right now.`);
    return items.slice(0, limit).map((item, index) => {
        const title = htmlToText(readTag(item, 'title'));
        const url = readTag(item, 'link');
        if (!title || !url) throw new CommandExecutionError('VnExpress returned an article without a title or link');
        return {
            rank: index + 1,
            title,
            description: htmlToText(readTag(item, 'description')) || null,
            published_at: toIsoDate(readTag(item, 'pubDate')),
            url,
        };
    });
}
