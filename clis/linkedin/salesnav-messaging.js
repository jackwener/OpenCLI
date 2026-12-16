import { AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { LINKEDIN_DOMAIN, linkedInFetch, normalizeWhitespace, unwrapEvaluateResult } from './shared.js';

export const SALES_INBOX_URL = 'https://www.linkedin.com/sales/inbox/';
export const THREADS_BASE = 'https://www.linkedin.com/sales-api/salesApiMessagingThreads';
const PAGE_SIZE = 20;
export const THREAD_DECORATION = '(id,restrictions,archived,unreadMessageCount,nextPageStartsAt,totalMessageCount,messages*(id,type,contentFlag,deliveredAt,lastEditedAt,subject,body,footerText,blockCopy,attachments,author,systemMessageContent),participants*~fs_salesProfile(entityUrn,firstName,lastName,fullName,degree,profilePictureDisplayImage,objectUrn,inmailRestriction))';

export function encodeRestliDecoration(value) {
  // LinkedIn's Sales Navigator Rest.li endpoint returns HTTP 400 when this
  // decoration is sent with literal parentheses. Keep parentheses percent-encoded.
  return encodeURIComponent(value).replace(/\(/g, '%28').replace(/\)/g, '%29');
}

export function salesnavThreadUrl(threadId) {
  return threadId ? `https://www.linkedin.com/sales/inbox/${encodeURIComponent(threadId)}` : '';
}

export function threadListUrl({ count = PAGE_SIZE, pageStartsAt = '' } = {}) {
  let url = `${THREADS_BASE}?decoration=${encodeRestliDecoration(THREAD_DECORATION)}&count=${count}&filter=INBOX&q=filter`;
  if (pageStartsAt) url += `&pageStartsAt=${encodeURIComponent(pageStartsAt)}`;
  return url;
}

function getThreadParticipants(thread) {
  const resolution = thread?.participantsResolutionResults || {};
  const participants = Array.isArray(thread?.participants) ? thread.participants : Object.keys(resolution);
  return participants.map((urn) => resolution[urn] || { entityUrn: urn }).filter(Boolean);
}

function isSelfParticipant(profile) {
  const degree = String(profile?.degree ?? '').trim();
  return degree === '0';
}

function otherParticipantName(thread) {
  const participants = getThreadParticipants(thread);
  const other = participants.find((p) => !isSelfParticipant(p)) || participants[0];
  return normalizeWhitespace(other?.fullName || [other?.firstName, other?.lastName].filter(Boolean).join(' '));
}

export function parseSalesnavThreads(json) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.elements)) {
    throw new CommandExecutionError('Sales Navigator messaging threads API returned malformed payload');
  }
  return json.elements.map((thread) => {
    if (!thread || typeof thread !== 'object') {
      throw new CommandExecutionError('Sales Navigator messaging threads API returned malformed thread row');
    }
    const messages = Array.isArray(thread?.messages) ? thread.messages : [];
    const lastMessage = messages[0] || {};
    const deliveredAt = Number(lastMessage.deliveredAt || thread?.nextPageStartsAt || 0);
    const threadId = normalizeWhitespace(thread?.id || '');
    if (!threadId) {
      throw new CommandExecutionError('Sales Navigator messaging thread row missing id');
    }
    return {
      thread_id: threadId,
      thread_url: salesnavThreadUrl(threadId),
      person_name: otherParticipantName(thread),
      last_message_snippet: normalizeWhitespace(lastMessage.body || lastMessage.subject || '').slice(0, 300),
      last_activity_time: deliveredAt ? new Date(deliveredAt).toISOString() : '',
      unread: Number(thread?.unreadMessageCount || 0) > 0,
      unread_count: Number(thread?.unreadMessageCount || 0),
      total_message_count: Number(thread?.totalMessageCount || messages.length || 0),
      archived: Boolean(thread?.archived),
      next_page_starts_at: normalizeWhitespace(thread?.nextPageStartsAt || ''),
      participants: getThreadParticipants(thread).map((p) => ({
        name: normalizeWhitespace(p.fullName || [p.firstName, p.lastName].filter(Boolean).join(' ')),
        entity_urn: normalizeWhitespace(p.entityUrn || ''),
        object_urn: normalizeWhitespace(p.objectUrn || ''),
        degree: normalizeWhitespace(p.degree ?? ''),
      })),
    };
  });
}

function fetchJsonScript(url, csrf) {
  return String.raw`(async () => {
    try {
      const res = await (${linkedInFetch.toString()})(${JSON.stringify(url)}, {
        headers: {
          'csrf-token': ${JSON.stringify(csrf)},
          'x-restli-protocol-version': '2.0.0',
          accept: 'application/json',
        },
      });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
      if (res.status === 401 || res.status === 403) return { authRequired: true, status: res.status };
      if (!res.ok) return { error: 'HTTP ' + res.status, status: res.status };
      return { status: res.status, json };
    } catch {
      return { error: 'Failed to fetch Sales Navigator conversations' };
    }
  })()`;
}

export async function fetchSalesnavJson(page, csrf, url, label) {
  const result = unwrapEvaluateResult(await page.evaluate(fetchJsonScript(url, csrf)));
  if (result?.authRequired) throw new AuthRequiredError(LINKEDIN_DOMAIN, `${label} authentication failed (HTTP ${result.status || 'auth_required'}).`);
  if (result?.error || !result?.json) throw new CommandExecutionError(`${label} returned an unexpected response`, result?.error || 'Missing JSON response');
  return result.json;
}

// Consumers stop at their own result limit. Resolving a name must exhaust
// the inbox (or fail at the page cap) before treating a match as unique.
export async function* iterateSalesnavInbox(page, csrf, maxPages) {
  const seen = new Set();
  const cursors = new Set();
  let pageStartsAt = '';
  for (let i = 0; i < maxPages; i++) {
    const json = await fetchSalesnavJson(page, csrf, threadListUrl({ pageStartsAt }), 'Sales Navigator messaging threads API');
    const rows = parseSalesnavThreads(json);
    for (const row of rows) {
      if (seen.has(row.thread_id)) continue;
      seen.add(row.thread_id);
      yield row;
    }
    pageStartsAt = rows.at(-1)?.next_page_starts_at;
    if (!pageStartsAt) return;
    if (cursors.has(pageStartsAt)) throw new CommandExecutionError('Sales Navigator messaging threads API repeated a cursor');
    cursors.add(pageStartsAt);
  }
  throw new CommandExecutionError(`Sales Navigator inbox scan reached the ${maxPages}-page cap`, 'Increase --max-pages or use a thread ID.');
}
