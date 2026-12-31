// Runs in the page context; redditFetchJson (./api.js) is injected by the caller.
export async function fetchRankedRedditSearch(query, subreddit, sort, time, limit, legacyPath) {
    const origin = 'https://www.reddit.com';
    const params = new URLSearchParams({ q: query, type: 'posts', sort, t: time });
    if (subreddit) params.set('restrict_sr', '1');
    let next = `${subreddit ? '/r/' + encodeURIComponent(subreddit) : ''}/search/?${params}`;
    const matchesFilters = url => ['q', 'sort', 't', 'type'].every(key =>
        url.searchParams.getAll(key).every(value => value === params.get(key)));
    const seenPages = new Set();
    const listingRows = new Map();
    const wall = response => ({ kind: 'login-wall', sentinel: {
        __loginWall: true, status: response.status, url: '/search/',
        contentType: response.headers.get('content-type') || '', bodyPreview: '',
    } });
    const blocked = (response, url) => ({ kind: 'fetch-failed', where: '/search/',
        failure: { reason: 'blocked', status: response.status, url: response.url || url } });
    // These fields have already been returned. Retain only the fields that can
    // be tied to one ranked post, without holding on to entire DOM documents.
    function readCard(unit, id, context) {
        const community = context?.subreddit?.name;
        if (typeof community !== 'string' || !/^[a-z0-9_]+$/i.test(community)) return;
        const prefix = '/r/' + community + '/comments/' + id.slice(3);
        const link = Array.from(unit.querySelectorAll('a[href*="/comments/"]')).find(a => {
            const href = a.getAttribute('href');
            if (!href.startsWith('/r/') || /[\\\s]/.test(href)) return false;
            const rawPath = href.split(/[?#]/)[0];
            const path = new URL(href, origin).pathname;
            let samePath = path === rawPath;
            if (!samePath) {
                try { samePath = decodeURI(path) === decodeURI(rawPath); } catch {}
            }
            return samePath && (path === prefix || path.startsWith(prefix + '/'));
        });
        if (!link) return;
        const title = typeof context.post.title === 'string' && context.post.title.trim()
            || link.matches('[data-testid="post-title-text"], [data-testid="post-title"]') && link.textContent.trim();
        const created = Date.parse(unit.querySelector('time[datetime]')?.getAttribute('datetime')
            || unit.querySelector('faceplate-timeago[ts]')?.getAttribute('ts') || '');
        const group = unit.querySelector('[data-testid="search-counter-row"]') || unit;
        const counters = group.querySelectorAll('faceplate-number[number]');
        if (!title || !Number.isFinite(created) || counters.length !== 2) return;
        if (group === unit && (!/\b(?:votes?|points?|upvotes?)\b/i.test(counters[0].parentElement.textContent)
            || !/\bcomments?\b/i.test(counters[1].parentElement.textContent))) return;
        const score = counters[0].getAttribute('number');
        const comments = counters[1].getAttribute('number');
        if (!/^-?\d+$/.test(score) || !/^\d+$/.test(comments)
            || !Number.isSafeInteger(Number(score)) || !Number.isSafeInteger(Number(comments))) return;
        return { kind: 't3', data: {
            id: id.slice(3), name: id, title, subreddit_name_prefixed: 'r/' + community,
            author: typeof context.profile?.name === 'string' ? context.profile.name : '',
            score: Number(score), num_comments: Number(comments), created_utc: created / 1000,
            permalink: new URL(link.getAttribute('href'), origin).pathname,
        } };
    }
    async function listing(url, where) {
        const result = await redditFetchJson(url);
        if (!result.ok) return { kind: 'fetch-failed', failure: result.failure, where };
        const payload = result.data;
        if (!Array.isArray(payload?.data?.children)) return { kind: 'malformed', detail: 'payload is missing data.children' };
        return { kind: 'ok', rows: payload.data.children };
    }
    for (let page = 0; next && listingRows.size < limit && page < 10; page++) {
        if (seenPages.has(next)) return { kind: 'malformed', detail: 'web search repeated its pagination cursor' };
        seenPages.add(next);
        const response = await fetch(next, { credentials: 'include' });
        const text = await response.text();
        if (response.status === 429) return { kind: 'fetch-failed', where: '/search/', failure: { reason: 'rate-limited', status: 429, url: response.url || next } };
        const html = /text\/html/i.test(response.headers.get('content-type') || '');
        if (html && !response.ok && /blocked by network security/i.test(text)) return blocked(response, next);
        if (!response.ok) {
            if ([401, 403].includes(response.status) && html) return wall(response);
            return { kind: 'http', status: response.status };
        }
        const landed = new URL(response.url || next, origin);
        if (landed.origin !== origin || /\/login\/?$|\/account\/login|\/challenge\/?$/.test(landed.pathname)) return wall(response);
        const requested = new URL(next, origin);
        if (landed.pathname !== requested.pathname || !matchesFilters(landed)
            || landed.searchParams.get('cursor') !== requested.searchParams.get('cursor')
            || (page === 0 && (landed.searchParams.get('q') !== query
                || (landed.searchParams.get('sort') ?? 'relevance') !== sort
                || (landed.searchParams.get('t') ?? 'all') !== time))) {
            return { kind: 'malformed', detail: 'web search landed on a different page or changed its filters' };
        }
        const doc = new DOMParser().parseFromString(text, 'text/html');
        const units = Array.from(doc.querySelectorAll('[data-testid="search-post-unit"], [data-testid="sdui-post-unit"]'));
        if (!units.length && /blocked by network security/i.test(doc.body?.textContent || '')) return blocked(response, next);
        if ((!units.length && /^(?:log in|login|access denied|blocked|security verification|just a moment)/i.test(doc.title))
            || (!units.length && /whoa there, pardner|you.ve been blocked/i.test(doc.body?.textContent || ''))
            || (!units.length && doc.querySelector('form[action*="/login"], #loginForm, #challenge-form, iframe[src*="recaptcha"], iframe[src*="hcaptcha"]'))) return wall(response);
        for (const unit of units) {
            const unitIds = new Set();
            let context;
            for (const tracker of unit.querySelectorAll('search-telemetry-tracker[data-faceplate-tracking-context]')) {
                try {
                    const tracking = JSON.parse(tracker.getAttribute('data-faceplate-tracking-context'));
                    const id = tracking?.post?.id;
                    if (typeof id === 'string' && /^t3_[a-z0-9]+$/.test(id)) {
                        unitIds.add(id);
                        if (!context || tracking.subreddit?.name) context = tracking;
                    }
                } catch { /* Ignore non-post telemetry, never execute page scripts. */ }
            }
            if (unitIds.size !== 1) return { kind: 'malformed', detail: 'web search result has missing or ambiguous post identity' };
            const id = [...unitIds][0];
            if (!listingRows.get(id)) listingRows.set(id, readCard(unit, id, context));
            if (listingRows.size === limit) break;
        }
        if (listingRows.size >= limit) { next = ''; break; }
        // Only markup incompatibility on the first page can use the legacy API.
        // Auth, rate limits, transport failures and partial-page failures are terminal.
        if (!units.length) {
            if (/no (?:results|posts) found|couldn.t find any results/i.test(doc.body?.textContent || '')) {
                if (page === 0) return { kind: 'ok', rows: [] };
                next = '';
                break;
            }
            if (page > 0) return { kind: 'malformed', detail: 'unrecognized search pagination response' };
            const legacy = await listing(legacyPath, legacyPath.split('?')[0]);
            return legacy.kind === 'ok' ? { ...legacy, fallback: true } : legacy;
        }
        const cursors = new Set();
        for (const partial of doc.querySelectorAll('faceplate-partial[src]')) {
            const raw = partial.getAttribute('src');
            let url;
            try { url = new URL(raw, origin); } catch { continue; }
            if (!/^\/svc\/shreddit\/search(?:\/|$)/.test(url.pathname)) continue;
            if (url.origin !== origin || url.username || url.password) return { kind: 'malformed', detail: 'web search returned an unsafe pagination URL' };
            if (!url.searchParams.get('cursor')) continue;
            if (!matchesFilters(url)) return { kind: 'malformed', detail: 'web search pagination changed filters' };
            cursors.add(url.pathname + url.search);
        }
        if (cursors.size > 1) return { kind: 'malformed', detail: 'web search has ambiguous pagination cursors' };
        next = [...cursors][0] || '';
    }
    const ids = [...listingRows.keys()];
    const byName = new Map();
    for (let offset = 0; offset < ids.length; offset += 100) {
        const result = await listing('/by_id/' + ids.slice(offset, offset + 100).join(',') + '.json?raw_json=1', '/by_id post hydration');
        if (result.kind !== 'ok') {
            if (result.kind !== 'fetch-failed' || result.failure?.reason !== 'blocked') return result;
            const rows = ids.map(id => byName.get(id) || listingRows.get(id));
            if (rows.some(row => !row)) return result;
            return { kind: 'ok', rows, listingFallback: true, capped: Boolean(next && ids.length < limit) };
        }
        for (const row of result.rows) {
            const name = row?.data?.name || (row?.data?.id ? 't3_' + row.data.id : '');
            if ((row.kind === undefined || row.kind === 't3') && listingRows.has(name) && !byName.has(name)) {
                if (!/^[a-z0-9]+$/.test(row?.data?.id || '') || name !== 't3_' + row.data.id) return { kind: 'malformed', detail: 'hydrated post identity does not match its fullname' };
                byName.set(name, row);
            }
        }
    }
    const rows = ids.map(id => byName.get(id)).filter(Boolean);
    if (ids.length && !rows.length) return { kind: 'malformed', detail: 'no ranked posts could be hydrated' };
    return { kind: 'ok', rows, missing: ids.length - rows.length, capped: Boolean(next && ids.length < limit) };
}
