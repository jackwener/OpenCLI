import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { parseTweetUrl, resolveTwitterQueryId, describeTwitterApiError, unwrapBrowserResult } from './shared.js';
import { TWITTER_BEARER_TOKEN } from './utils.js';
const TWEET_RESULT_BY_REST_ID_QUERY_ID = '7xflPyRiUxGVbJd4uWmbfg';

function isPlainObject(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function parseArticleSource(input) {
    const value = String(input ?? '').trim();
    if (/^\d+$/.test(value)) return { tweetId: value };
    const url = URL.canParse(value) && new URL(value);
    if (url && !url.username && !url.password && !url.port && url.protocol === 'https:'
        && /^(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/.test(url.hostname)) {
        const article = url.pathname.match(/^\/i\/article\/(\d+)\/?$/);
        if (article) return { articleId: article[1] };
        if (/^\/[A-Za-z0-9_]{1,15}\/status\/\d+\/?$/.test(url.pathname)) {
            return { tweetId: parseTweetUrl(value).id };
        }
    }
    throw new ArgumentError('Expected a tweet ID, X status URL or https://x.com/i/article/<id>');
}

// Runs in the tab. A timestamp is weaker evidence than the canonical URL,
// so require a matching article ID from the API when we rely on one.
function resolveParent(articleId) {
    if (location.origin !== 'https://x.com') return null;
    const ids = new Set();
    function collect(value) {
        if (!value || !URL.canParse(value, location.href)) return;
        const url = new URL(value, location.href);
        if (url.origin !== 'https://x.com' && url.origin !== 'https://twitter.com') return;
        const status = url.pathname.match(/^\/[A-Za-z0-9_]{1,15}\/status\/(\d+)\/?$/);
        if (status) ids.add(status[1]);
    }
    collect(location.href);
    if (!ids.size && location.pathname.replace(/\/$/, '') !== '/i/article/' + articleId) return null;
    for (const tag of document.querySelectorAll('link[rel="canonical"], meta[property="og:url"]')) {
        collect(tag.href || tag.content);
    }
    const requireArticleId = !ids.size;
    if (requireArticleId) {
        for (const time of document.querySelectorAll('main article a[href] time')) collect(time.closest('a').href);
    }
    return ids.size === 1 ? { tweetId: [...ids][0], requireArticleId } : null;
}

cli({
    site: 'twitter',
    name: 'article',
    access: 'read',
    description: 'Fetch a Twitter Article (long-form content) and export as Markdown',
    domain: 'x.com',
    strategy: Strategy.COOKIE,
    browser: true,
    args: [
        { name: 'tweet-id', type: 'string', positional: true, required: true, help: 'Tweet ID or URL containing the article' },
    ],
    columns: ['title', 'author', 'content', 'url'],
    func: async (page, kwargs) => {
        const source = parseArticleSource(kwargs['tweet-id']);
        const { articleId } = source;
        let parent = source;
        if (articleId) {
            await page.goto(`https://x.com/i/article/${articleId}`);
            await page.wait(3);
            parent = unwrapBrowserResult(await page.evaluate(`(${resolveParent.toString()})(${JSON.stringify(articleId)})`));
            if (typeof parent?.tweetId !== 'string' || !/^\d+$/.test(parent.tweetId)) {
                throw new CommandExecutionError(`Could not resolve article ${articleId} to a unique tweet`, 'Use its parent status URL');
            }
        }
        const { tweetId } = parent;
        // Navigate to the tweet page for cookie context
        await page.goto(`https://x.com/i/status/${tweetId}`);
        await page.wait(3);
        // Read CSRF token directly from the cookie store via CDP — zero page.evaluate round-trip
        const cookies = await page.getCookies({ url: 'https://x.com' });
        const ct0 = cookies.find((c) => c.name === 'ct0')?.value || null;
        if (!ct0)
            throw new AuthRequiredError('x.com', 'Not logged into x.com (no ct0 cookie)');
        const queryId = await resolveTwitterQueryId(page, 'TweetResultByRestId', TWEET_RESULT_BY_REST_ID_QUERY_ID);
        const rawResult = unwrapBrowserResult(await page.evaluate(`
      async () => {
        if (location.origin !== 'https://x.com') return {error: 'Unexpected origin for X article request'};
        const articleId = ${JSON.stringify(articleId ?? null)};
        const tweetId = ${JSON.stringify(tweetId)};
        const ct0 = ${JSON.stringify(ct0)};

        const bearer = ${JSON.stringify(TWITTER_BEARER_TOKEN)};
        const headers = {
          'Authorization': 'Bearer ' + decodeURIComponent(bearer),
          'X-Csrf-Token': ct0,
          'X-Twitter-Auth-Type': 'OAuth2Session',
          'X-Twitter-Active-User': 'yes'
        };

        const variables = JSON.stringify({
          tweetId: tweetId,
          withCommunity: false,
          includePromotedContent: false,
          withVoice: false,
        });
        const features = JSON.stringify({
          longform_notetweets_consumption_enabled: true,
          responsive_web_twitter_article_tweet_consumption_enabled: true,
          longform_notetweets_rich_text_read_enabled: true,
          longform_notetweets_inline_media_enabled: true,
          articles_preview_enabled: true,
          responsive_web_graphql_exclude_directive_enabled: true,
          verified_phone_label_enabled: false,
        });
        const fieldToggles = JSON.stringify({
          withArticleRichContentState: true,
          withArticlePlainText: true,
        });

        const url = '/i/api/graphql/' + ${JSON.stringify(queryId)} + '/TweetResultByRestId?variables='
          + encodeURIComponent(variables)
          + '&features=' + encodeURIComponent(features)
          + '&fieldToggles=' + encodeURIComponent(fieldToggles);

        let resp;
        try {
          resp = await fetch('https://x.com' + url, {headers, credentials: 'same-origin', redirect: 'error'});
        } catch {
          return {error: 'Twitter article request failed'};
        }
        if (!resp.ok) return {httpStatus: resp.status};
        let d;
        try {
          d = await resp.json();
        } catch {
          return {error: 'Twitter API response was not valid JSON', hint: 'You may be logged out or the request was blocked'};
        }
        if (!d || typeof d !== 'object' || Array.isArray(d)) {
          return {error: 'Twitter API response payload was malformed'};
        }

        const result = d?.data?.tweetResult?.result;
        if (!result) {
          if (Array.isArray(d.errors) && d.errors.length > 0) {
            return {error: 'Twitter TweetResultByRestId returned GraphQL errors'};
          }
          return {error: 'Article not found'};
        }

        // Unwrap TweetWithVisibilityResults
        if (!result || typeof result !== 'object' || Array.isArray(result)) {
          return {error: 'Twitter API response tweet result was malformed'};
        }
        const tw = result.tweet || result;
        if (!tw || typeof tw !== 'object' || Array.isArray(tw)) {
          return {error: 'Twitter API response tweet result was malformed'};
        }
        const legacy = tw.legacy || {};
        const user = tw.core?.user_results?.result;
        const returnedTweetId = tw.rest_id || legacy.id_str;
        if (typeof returnedTweetId !== 'string' || returnedTweetId !== tweetId) {
          return {error: 'Twitter API response did not match requested tweet ' + tweetId};
        }
        const screenName = user?.legacy?.screen_name || user?.core?.screen_name || '';
        if (typeof screenName !== 'string' || !/^[A-Za-z0-9_]{1,15}$/.test(screenName)) {
          return {error: 'Twitter API response did not include a valid author screen name for tweet ' + tweetId};
        }

        // Extract article content
        const articleResults = tw.article?.article_results?.result;
        if (articleId && (${Boolean(parent.requireArticleId)} || articleResults?.rest_id != null)
            && articleResults?.rest_id !== articleId) {
          return {error: 'Twitter API response did not match requested article ' + articleId};
        }
        if (!articleResults) {
          // Fallback: return note_tweet text if present
          const noteText = tw.note_tweet?.note_tweet_results?.result?.text;
          if (!articleId && noteText) {
            return [{
              title: '(Note Tweet)',
              author: screenName,
              content: noteText,
              url: 'https://x.com/' + screenName + '/status/' + tweetId,
            }];
          }
          return {error: 'Tweet ' + tweetId + ' has no article content'};
        }
        if (typeof articleResults !== 'object' || Array.isArray(articleResults)) {
          return {error: 'Twitter API response article result was malformed'};
        }

        const title = articleResults.title || '(Untitled)';
        const contentState = articleResults.content_state || {};
        if (!contentState || typeof contentState !== 'object' || Array.isArray(contentState)) {
          return {error: 'Twitter API response article content was malformed'};
        }
        const blocks = contentState.blocks || [];
        if (!Array.isArray(blocks)) {
          return {error: 'Twitter API response article blocks were malformed'};
        }
        // The current GraphQL response serializes Draft.js entityMap as an
        // unordered [{key, value}] array, not an object keyed by entity id.
        // Normalize both representations before resolving atomic blocks.
        const rawEntityMap = contentState.entityMap || {};
        const entityByKey = {};
        if (Array.isArray(rawEntityMap)) {
          for (const entry of rawEntityMap) {
            if (entry && entry.key != null && entry.value) {
              entityByKey[String(entry.key)] = entry.value;
            }
          }
        } else {
          for (const [key, entry] of Object.entries(rawEntityMap)) {
            entityByKey[String(key)] = entry?.value || entry;
          }
        }

        // Build media_id -> original_img_url lookup from media_entities.
        const mediaEntities = articleResults.media_entities || [];
        const mediaUrlById = {};
        for (const me of Object.values(mediaEntities)) {
          const url = me?.media_info?.original_img_url;
          if (typeof url === 'string' && me?.media_id != null) {
            mediaUrlById[String(me.media_id)] = url;
          }
        }

        // Convert draft.js blocks to Markdown
        const parts = [];
        let orderedCounter = 0;
        for (const block of blocks) {
          if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
          const blockType = block.type || 'unstyled';
          if (blockType === 'atomic') {
            const entityKey = block.entityRanges?.[0]?.key;
            const entity = entityKey == null ? null : entityByKey[String(entityKey)];
            if (entity?.type === 'MEDIA') {
              const mediaId = entity.data?.mediaItems?.[0]?.mediaId;
              const imgUrl = mediaId == null ? null : mediaUrlById[String(mediaId)];
              const caption = String(entity.data?.caption || 'Image').replaceAll(']', '&#93;');
              if (imgUrl) parts.push('![' + caption + '](' + imgUrl + ')');
            } else if (entity?.type === 'MARKDOWN') {
              // Code blocks are stored as atomic MARKDOWN entities whose
              // data.markdown already holds the fenced block.
              const markdown = typeof entity.data?.markdown === 'string' ? entity.data.markdown.trim() : '';
              if (markdown) parts.push(markdown);
            }
            continue;
          }
          const text = block.text || '';
          if (!text) continue;
          if (blockType !== 'ordered-list-item') orderedCounter = 0;

          if (blockType === 'header-one')           parts.push('# ' + text);
          else if (blockType === 'header-two')      parts.push('## ' + text);
          else if (blockType === 'header-three')    parts.push('### ' + text);
          else if (blockType === 'blockquote')       parts.push('> ' + text);
          else if (blockType === 'unordered-list-item') parts.push('- ' + text);
          else if (blockType === 'ordered-list-item') {
            orderedCounter++;
            parts.push(orderedCounter + '. ' + text);
          }
          else if (blockType === 'code-block')       parts.push('\`\`\`\\n' + text + '\\n\`\`\`');
          else                                       parts.push(text);
        }

        return [{
          title,
          author: screenName,
          content: parts.join('\\n\\n') || legacy.full_text || '',
          url: 'https://x.com/' + screenName + '/status/' + tweetId,
        }];
      }
    `));
        if (!Array.isArray(rawResult) && !isPlainObject(rawResult)) {
            throw new CommandExecutionError('Twitter article response payload is malformed');
        }
        if (rawResult?.httpStatus) {
            const message = describeTwitterApiError('TweetResultByRestId', rawResult.httpStatus);
            if (rawResult.httpStatus === 401 || rawResult.httpStatus === 403) {
                throw new AuthRequiredError('x.com', message);
            }
            throw new CommandExecutionError(message);
        }
        if (rawResult?.error) {
            throw new CommandExecutionError(rawResult.error + (rawResult.hint ? ` (${rawResult.hint})` : ''));
        }
        if (!Array.isArray(rawResult)) {
            throw new CommandExecutionError('Twitter article response payload is malformed');
        }
        return rawResult;
    }
});
