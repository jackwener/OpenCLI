import { cli, Strategy } from '@jackwener/opencli/registry';
import { initializeMaimaiPage } from './navigation.js';
import { readPostComments, validateCommentLimits } from './post-comments.js';
import { parsePostUrl, readPostHtml } from './post-shared.js';

cli({
  site: 'maimai', name: 'read-post', access: 'read',
  description: 'Read Maimai post text and optional comments through signed-in Chrome and Browser Bridge. Exit 0 / ok=true can coexist with comments.status=error or comments.partial=true; inspect comment state and pagination.',
  example: 'opencli maimai read-post "<complete-url-from-search>" --comments --max-comments 20 --max-replies 20',
  domain: 'maimai.cn', strategy: Strategy.COOKIE, browser: true,
  navigateBefore: false, defaultFormat: 'json',
  args: [
    { name: 'url', positional: true, required: true, help: 'Full post URL from search-posts, including egid' },
    { name: 'comments', type: 'bool', default: false, help: 'Include main comments and replies; check comments.status and comments.partial (experimental)' },
    { name: 'max-comments', type: 'int', default: 20, help: 'Maximum main comments, 1-200; separate from the displayed aggregate count' },
    { name: 'max-replies', type: 'int', default: 20, help: 'Maximum full replies per main comment, 0-100; 0 keeps previews only' },
  ],
  columns: ['id', 'status', 'title', 'content_text', 'url'],
  func: async (page, kwargs) => {
    const post = parsePostUrl(kwargs.url);
    const limits = validateCommentLimits({
      maxComments: Number(kwargs['max-comments'] ?? 20),
      maxReplies: Number(kwargs['max-replies'] ?? 20),
    });
    await initializeMaimaiPage(page);
    const result = await readPostHtml(page, post);
    if (!kwargs.comments) return { ...result, comments: { status: 'not_requested' } };
    if (!['ok', 'media_only'].includes(result.status)) return { ...result, comments: { status: 'not_read', reason: 'post_unavailable', partial: true } };
    try {
      return { ...result, comments: await readPostComments(page, post, limits) };
    } catch (error) {
      // Keep successfully read text, but never turn failed comments into an
      // exhausted empty list or expose raw browser/response diagnostics.
      const code = ['AUTH_REQUIRED', 'TIMEOUT', 'COMMAND_EXEC'].includes(error?.code) ? error.code : 'COMMAND_EXEC';
      const message = /^Maimai comments failed: [a-z_]+(?: \(HTTP \d{3}\))?$/.test(error?.message ?? '')
        ? error.message : code === 'AUTH_REQUIRED' ? 'Log in to Maimai to read comments'
          : code === 'TIMEOUT' ? 'Maimai comments request timed out'
            : 'Maimai comments could not be read; verify login and the current website protocol.';
      return { ...result, comments: { status: 'error', partial: true, error: { code, message } } };
    }
  },
});
