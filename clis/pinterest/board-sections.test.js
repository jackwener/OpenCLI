import { beforeAll, describe, expect, it } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { ArgumentError } from '@jackwener/opencli/errors';
import { createPageMock } from '../test-utils.js';
import './board-sections.js';

let cmd;

const boardMeta = { resource_response: { data: { id: '999', name: 'Home' } } };
const sections = {
  resource_response: {
    data: [
      { id: 's1', title: 'Cats', slug: 'cats', pin_count: 3 },
      { id: 's2', title: 'Dogs', slug: 'dogs', pin_count: 5 },
      { id: 's3', title: 'Birds', slug: 'birds', pin_count: 1 },
    ],
  },
};

beforeAll(() => {
  cmd = getRegistry().get('pinterest/board-sections');
  expect(cmd?.func).toBeTypeOf('function');
});

describe('pinterest board-sections', () => {
  it('supports --limit for backward compatibility and validates bounds', async () => {
    expect(cmd.args.some((arg) => arg.name === 'limit')).toBe(true);
    const page = createPageMock([boardMeta, sections]);
    const rows = await cmd.func(page, { board: 'me/home', limit: 2 });
    expect(rows.map((r) => r.sectionId)).toEqual(['s1', 's2']);
    await expect(cmd.func(createPageMock([]), { board: 'me/home', limit: 0 })).rejects.toThrow(ArgumentError);
  });
});
