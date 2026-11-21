import { ArgumentError, AuthRequiredError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { initializeMaimaiPage } from './navigation.js';

export function parsePostUrl(input) {
  let url;
  try { url = new URL(input); } catch { throw new ArgumentError('Provide the full Maimai post URL returned by search-posts (including egid).'); }
  const match = url.pathname.match(/^\/community\/gossip-detail\/(\d+)\/?$/);
  const egids = url.searchParams.getAll('egid');
  const gids = url.searchParams.getAll('gid');
  if (url.protocol !== 'https:' || url.hostname !== 'maimai.cn' || url.port || url.username || url.password
      || !match || egids.length !== 1 || !/^[\w-]+$/.test(egids[0])
      || gids.length > 1 || (gids.length === 1 && gids[0] !== match[1])) {
    throw new ArgumentError('Expected https://maimai.cn/community/gossip-detail/<id>?egid=<egid>&gid=<id> with matching IDs.');
  }
  const canonical = new URL(`https://maimai.cn/community/gossip-detail/${match[1]}`);
  canonical.search = new URLSearchParams({ egid: egids[0], gid: match[1] }).toString();
  return { id: match[1], egid: egids[0], url: canonical.href };
}

// Self-contained: IPage serializes this function into the authenticated browser.
export async function fetchPostHtml({ url }) {
  if (location.origin !== 'https://maimai.cn') return { kind: 'wrong_origin' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, { credentials: 'same-origin', signal: controller.signal });
    if (response.status === 401 || /\/(?:login|signin)(?:[/?]|$)/i.test(new URL(response.url || url).pathname)) return { kind: 'auth' };
    if (!response.ok) return { kind: 'http', status: response.status };
    if (new URL(response.url || url).origin !== 'https://maimai.cn') return { kind: 'redirect' };
    if (new URL(response.url || url).pathname.replace(/\/$/, '') !== new URL(url).pathname.replace(/\/$/, '')) return { kind: 'redirect' };
    const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
    const roots = [...doc.querySelectorAll('div.bg-background.px-6.mb-6')];
    const candidates = [...doc.querySelectorAll('div.whitespace-pre-wrap.break-words')]
      .filter(node => roots.some(root => root.contains(node)));
    if (candidates.length > 1 || roots.length > 1) return { kind: 'structure', reason: 'ambiguous_body' };
    const root = roots[0];
    if (!root) {
      if (doc.querySelector('input[type="password"], form[action*="login"]')) return { kind: 'auth' };
      // Only recognize dedicated status elements; a post can itself discuss deletion or login.
      const status = doc.querySelector('[role="alert"], main h1, main h2')?.textContent?.trim() || doc.title.trim();
      if (/帖子已删除|内容已删除|帖子不存在|内容不存在/.test(status)) return { kind: 'unavailable', status: 'deleted_or_missing' };
      if (/无权查看|暂无权限|仅.*可见/.test(status)) return { kind: 'unavailable', status: 'access_denied' };
      return { kind: 'structure', reason: 'missing_post_root' };
    }
    const titles = [...root.children].filter(node => node.matches('div.flex.items-center.mt-2.text-base'));
    if (titles.length > 1) return { kind: 'structure', reason: 'ambiguous_title' };
    const text = node => {
      if (!node) return '';
      const copy = node.cloneNode(true);
      copy.querySelectorAll('script,style,button,input,textarea,select,[hidden],[aria-hidden="true"]').forEach(el => el.remove());
      const render = current => {
        if (current.nodeType === 3) return current.textContent || '';
        if (current.nodeName === 'BR') return '\n';
        let result = '';
        for (const child of current.childNodes) {
          const block = /^(P|DIV|LI|UL|OL|BLOCKQUOTE|PRE|H[1-6])$/.test(child.nodeName);
          if (block && result && !result.endsWith('\n')) result += '\n';
          result += render(child);
          if (block) {
            const separator = child.nodeName === 'P' ? '\n\n' : '\n';
            if (!result.endsWith(separator)) result += separator.slice(result.endsWith('\n') ? 1 : 0);
          }
        }
        return result;
      };
      return render(copy).replace(/\r\n?/g, '\n').trim();
    };
    const title = text(titles[0]) || null;
    const body = text(candidates[0]);
    const media = Boolean(root.querySelector('video, audio, .inline-grid img, .grid img')
      || candidates.some(node => node.querySelector('img,video,audio')));
    if (!candidates.length && !media) return { kind: 'structure', reason: 'missing_body' };
    if (!body && !title && !media) return { kind: 'structure', reason: 'empty_body' };
    return {
      kind: 'ok', title, body_text: body,
      content_text: [title, body].filter(Boolean).join('\n\n'),
      status: !body && !title ? 'media_only' : 'ok',
      contains_media: media, fetched_at: new Date().toISOString(),
    };
  } catch (error) {
    return { kind: error?.name === 'AbortError' ? 'timeout' : 'network' };
  } finally { clearTimeout(timer); }
}

export function assertPostResponse(result, label = 'post') {
  if (result?.kind === 'ok' || result?.kind === 'unavailable') return;
  if (result?.kind === 'auth') throw new AuthRequiredError('maimai.cn');
  if (result?.kind === 'timeout') throw new TimeoutError(`Maimai ${label}`, 15);
  if (result?.kind === 'http') throw new CommandExecutionError(`Maimai ${label}: HTTP ${Number(result.status)}`, '403 may indicate access restrictions; 429 requires waiting before retrying.');
  const allowed = ['wrong_origin', 'redirect', 'network', 'structure'];
  const kind = allowed.includes(result?.kind) ? result.kind : 'invalid_response';
  throw new CommandExecutionError(`Maimai ${label}: ${kind}`, 'Verify the signed-in Chrome session and current Maimai page structure.');
}

export async function readPostHtml(page, post) {
  let result;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { result = await page.evaluate(fetchPostHtml, { url: post.url }); }
    catch { result = { kind: 'network' }; }
    if (result?.kind === 'wrong_origin' && attempt === 0) {
      await initializeMaimaiPage(page);
      continue;
    }
    if (!['network', 'timeout'].includes(result?.kind)) break;
  }
  assertPostResponse(result);
  if (result.kind === 'unavailable') return { ...post, status: result.status, fetched_at: new Date().toISOString(), text_source: 'detail_html' };
  if (typeof result.body_text !== 'string' || typeof result.content_text !== 'string') {
    throw new CommandExecutionError('Maimai post: invalid text response');
  }
  return {
    ...post, status: result.status, title: result.title ?? null,
    body_text: result.body_text, content_text: result.content_text,
    contains_media: result.contains_media === true,
    fetched_at: result.fetched_at, text_source: 'detail_html',
  };
}
