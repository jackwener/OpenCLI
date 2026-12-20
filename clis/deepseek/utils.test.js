import { describe, expect, it, vi } from 'vitest';
import { ArgumentError } from '@jackwener/opencli/errors';
import {
  parseThinkingResponse,
  parseDeepSeekConversationId,
  pickResumeUrl,
} from './utils.js';

describe('deepseek parseDeepSeekConversationId', () => {
  const id = '749e6bbd-6a45-4440-beaa-ae5238bf06d8';

  it('returns a bare UUID unchanged', () => {
    expect(parseDeepSeekConversationId(id)).toBe(id);
  });

  it('lowercases an upper-case UUID', () => {
    expect(parseDeepSeekConversationId(id.toUpperCase())).toBe(id);
  });

  it('extracts the UUID from a full /a/chat/s/<id> URL', () => {
    expect(parseDeepSeekConversationId(`https://chat.deepseek.com/a/chat/s/${id}`)).toBe(id);
    expect(parseDeepSeekConversationId(`https://chat.deepseek.com/a/chat/s/${id}?from=share`)).toBe(id);
    expect(parseDeepSeekConversationId(`/a/chat/s/${id}`)).toBe(id);
  });

  it('throws ArgumentError on empty input', () => {
    expect(() => parseDeepSeekConversationId('')).toThrow(ArgumentError);
    expect(() => parseDeepSeekConversationId(null)).toThrow(ArgumentError);
    expect(() => parseDeepSeekConversationId(undefined)).toThrow(ArgumentError);
    expect(() => parseDeepSeekConversationId('   ')).toThrow(ArgumentError);
  });

  it('throws ArgumentError on non-UUID input', () => {
    expect(() => parseDeepSeekConversationId('not-an-id')).toThrow(ArgumentError);
    expect(() => parseDeepSeekConversationId('123')).toThrow(ArgumentError);
    // URL with the wrong path shape must not silently fall through to "use raw input".
    expect(() => parseDeepSeekConversationId('https://chat.deepseek.com/somewhere/else')).toThrow(ArgumentError);
  });
});

describe('deepseek parseThinkingResponse', () => {
  it('returns plain response when no thinking header is present', () => {
    const rawText = 'This is a regular response without thinking.';
    const result = parseThinkingResponse(rawText);

    expect(result).toEqual({
      response: rawText,
      thinking: null,
      thinking_time: null,
    });
  });

  it('parses English thinking header — all content after header is thinking', () => {
    const rawText = 'Thought for 3.5 seconds\n\nLet me analyze this problem...\nFirst, I need to consider X.\nThen, Y.\n\nThe answer is 42.';
    const result = parseThinkingResponse(rawText);

    // Text-level parser no longer splits on \n\n; everything after header is thinking.
    // DOM-level extraction in waitForResponse() handles the actual separation.
    expect(result).toEqual({
      response: '',
      thinking: 'Let me analyze this problem...\nFirst, I need to consider X.\nThen, Y.\n\nThe answer is 42.',
      thinking_time: '3.5',
    });
  });

  it('parses Chinese thinking header — all content after header is thinking', () => {
    const rawText = '已思考（用时 2.3 秒）\n\n让我分析这个问题...\n首先需要考虑X。\n然后是Y。\n\n答案是42。';
    const result = parseThinkingResponse(rawText);

    expect(result).toEqual({
      response: '',
      thinking: '让我分析这个问题...\n首先需要考虑X。\n然后是Y。\n\n答案是42。',
      thinking_time: '2.3',
    });
  });

  it('multi-paragraph thinking without final answer is not corrupted', () => {
    const rawText = 'Thought for 1.2 seconds\n\nFirst paragraph.\n\nSecond paragraph.';
    const result = parseThinkingResponse(rawText);

    // Both paragraphs must stay in thinking; response is empty.
    expect(result).toEqual({
      response: '',
      thinking: 'First paragraph.\n\nSecond paragraph.',
      thinking_time: '1.2',
    });
  });

  it('multi-paragraph final answer is not split by text parser', () => {
    const rawText = 'Thought for 3 seconds\n\nreasoning\n\nAnswer para 1.\n\nAnswer para 2.';
    const result = parseThinkingResponse(rawText);

    // Text parser treats everything as thinking; DOM handles separation.
    expect(result).toEqual({
      response: '',
      thinking: 'reasoning\n\nAnswer para 1.\n\nAnswer para 2.',
      thinking_time: '3',
    });
  });

  it('handles thinking without final response', () => {
    const rawText = 'Thought for 1.2 seconds\n\nThinking process here...';
    const result = parseThinkingResponse(rawText);

    expect(result).toEqual({
      response: '',
      thinking: 'Thinking process here...',
      thinking_time: '1.2',
    });
  });

  it('returns null for empty input', () => {
    const result = parseThinkingResponse('');
    expect(result).toBeNull();
  });

  it('returns null for null input', () => {
    const result = parseThinkingResponse(null);
    expect(result).toBeNull();
  });
});


describe('deepseek pickResumeUrl', () => {
  function createPage() {
    return {
      wait: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn(),
    };
  }

  it('returns the URL on the first attempt when the sidebar is already populated', async () => {
    const page = createPage();
    // First evaluate is the sidebar-expand no-op; subsequent ones look up the resume URL.
    page.evaluate
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce('https://chat.deepseek.com/a/chat/s/recent-id');

    const url = await pickResumeUrl(page);

    expect(url).toBe('https://chat.deepseek.com/a/chat/s/recent-id');
    // Sidebar expand + one resume lookup. No retry needed.
    expect(page.evaluate).toHaveBeenCalledTimes(2);
    expect(page.wait).toHaveBeenCalledTimes(1);
  });

  it('polls until the sidebar finishes loading and returns the late URL', async () => {
    const page = createPage();
    page.evaluate
      .mockResolvedValueOnce(undefined)               // sidebar-expand
      .mockResolvedValueOnce(null)                    // attempt 1: nothing
      .mockResolvedValueOnce(null)                    // attempt 2: nothing
      .mockResolvedValueOnce('https://chat.deepseek.com/a/chat/s/late-id'); // attempt 3: ready

    const url = await pickResumeUrl(page);

    expect(url).toBe('https://chat.deepseek.com/a/chat/s/late-id');
    expect(page.evaluate).toHaveBeenCalledTimes(4);
    expect(page.wait).toHaveBeenCalledTimes(3);
  });

  it('returns null after exhausting all retries instead of falling through silently', async () => {
    const page = createPage();
    // Sidebar expand + 5 polling attempts, each returning null.
    page.evaluate.mockResolvedValue(null);

    const url = await pickResumeUrl(page);

    expect(url).toBeNull();
    expect(page.evaluate).toHaveBeenCalledTimes(6);
    expect(page.wait).toHaveBeenCalledTimes(5);
  });
});
