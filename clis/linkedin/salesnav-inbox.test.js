import { describe, expect, it, vi } from 'vitest';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import './salesnav-inbox.js';

import {
  THREAD_DECORATION,
  encodeRestliDecoration,
  parseSalesnavThreads,
  salesnavThreadUrl,
  threadListUrl,
} from './salesnav-messaging.js';

describe('linkedin salesnav-inbox command', () => {
  it('percent-encodes Rest.li decoration parentheses for Sales Navigator messaging', () => {
    const encoded = encodeRestliDecoration('(id,messages*(body))');
    expect(encoded).toBe('%28id%2Cmessages*%28body%29%29');
    expect(encoded).not.toContain('(');
    expect(encoded).not.toContain(')');
  });

  it('builds the paginated salesApiMessagingThreads inbox URL', () => {
    const url = threadListUrl({ count: 20, pageStartsAt: '1779070755626' });
    expect(url).toContain('/sales-api/salesApiMessagingThreads?');
    expect(url).toContain('q=filter');
    expect(url).toContain('filter=INBOX');
    expect(url).toContain('count=20');
    expect(url).toContain('pageStartsAt=1779070755626');
    expect(url).toContain(encodeRestliDecoration(THREAD_DECORATION));
  });

  it('rejects invalid limits before navigating', async () => {
    const cmd = getRegistry().get('linkedin/salesnav-inbox');
    await expect(cmd.func({}, { limit: 501 })).rejects.toThrow(/--limit/);
    await expect(cmd.func({}, { 'max-pages': 0 })).rejects.toThrow(/--max-pages/);
  });

  it('parses Sales Navigator thread rows with other participant and unread state', () => {
    const rows = parseSalesnavThreads({ elements: [{
      id: '2-thread',
      unreadMessageCount: 1,
      archived: false,
      totalMessageCount: 2,
      nextPageStartsAt: 1778206803669,
      participants: [
        'urn:li:fs_salesProfile:(OTHER,NAME_SEARCH,T1)',
        'urn:li:fs_salesProfile:(SELF,NAME_SEARCH,T2)',
      ],
      participantsResolutionResults: {
        'urn:li:fs_salesProfile:(OTHER,NAME_SEARCH,T1)': {
          entityUrn: 'urn:li:fs_salesProfile:(OTHER,NAME_SEARCH,T1)',
          firstName: 'Rachael',
          lastName: 'Stolberg',
          fullName: 'Rachael Stolberg',
          degree: 2,
        },
        'urn:li:fs_salesProfile:(SELF,NAME_SEARCH,T2)': {
          entityUrn: 'urn:li:fs_salesProfile:(SELF,NAME_SEARCH,T2)',
          firstName: 'Hanzi',
          lastName: 'Li',
          fullName: 'Hanzi Li',
          degree: 0,
        },
      },
      messages: [{
        id: 'msg-1',
        author: 'urn:li:fs_salesProfile:(OTHER,NAME_SEARCH,T1)',
        body: 'Hi hanzi, happy to chat',
        deliveredAt: 1778206803669,
      }],
    }] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      thread_id: '2-thread',
      thread_url: salesnavThreadUrl('2-thread'),
      person_name: 'Rachael Stolberg',
      last_message_snippet: 'Hi hanzi, happy to chat',
      last_activity_time: '2026-05-08T02:20:03.669Z',
      unread: true,
      unread_count: 1,
      total_message_count: 2,
    });
  });

  it('does not hard-code a specific account name as the inbox owner', () => {
    const rows = parseSalesnavThreads({ elements: [{
      id: '2-thread',
      participants: [
        'urn:li:fs_salesProfile:(HANZI,NAME_SEARCH,T1)',
        'urn:li:fs_salesProfile:(ME,NAME_SEARCH,T2)',
      ],
      participantsResolutionResults: {
        'urn:li:fs_salesProfile:(HANZI,NAME_SEARCH,T1)': {
          fullName: 'Hanzi Li',
          degree: 2,
        },
        'urn:li:fs_salesProfile:(ME,NAME_SEARCH,T2)': {
          fullName: 'Current User',
          degree: 0,
        },
      },
      messages: [],
    }] });
    expect(rows[0].person_name).toBe('Hanzi Li');
  });

  it('fails typed on malformed thread payloads and missing thread identity', () => {
    expect(() => parseSalesnavThreads({})).toThrow(CommandExecutionError);
    expect(() => parseSalesnavThreads({ elements: [{}] })).toThrow(CommandExecutionError);
  });
});

it('applies the unread filter before the output limit across pages', async () => {
  const page = {
    goto: vi.fn(), wait: vi.fn(),
    getCookies: vi.fn().mockResolvedValue([{ name: 'JSESSIONID', value: 'fixture' }]),
    evaluate: vi.fn()
      .mockResolvedValueOnce({ json: { elements: [{ id: '2-read', nextPageStartsAt: 1000 }] } })
      .mockResolvedValueOnce({ json: { elements: [{ id: '2-unread', unreadMessageCount: 1 }] } }),
  };
  const cmd = getRegistry().get('linkedin/salesnav-inbox');
  await expect(cmd.func(page, { limit: 1, 'unread-only': true })).resolves.toMatchObject([{ rank: 1, thread_id: '2-unread' }]);
  expect(page.evaluate).toHaveBeenCalledTimes(2);
});
