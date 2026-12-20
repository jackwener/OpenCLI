import { describe, expect, it, vi } from 'vitest';
import { CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import './search-talents.js';

describe('maimai/search-talents', () => {
  it('uses supported IPage.goto load/settle options and never calls page.waitForTimeout', async () => {
    const cmd = getRegistry().get('maimai/search-talents');
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      wait: vi.fn().mockResolvedValue(undefined),
      getCookies: vi.fn().mockResolvedValue([{ name: 'csrftoken', value: 'csrf-123' }]),
      evaluate: vi.fn().mockResolvedValue({
        code: 0,
        data: {
          list: [
            {
              name: '张三',
              position: '高级工程师',
              company: '字节跳动',
              exp: [{ company: '字节跳动' }, { company: '百度' }],
              province: '北京',
              city: '北京市',
              work_time: '6 年',
              edu: [{ school: '清华大学', sdegree: '硕士' }],
              active_state_v2: '今日活跃',
              age: '29岁',
              tag_list: ['Go', 'Rust'],
              friends_cnt: 2,
              friends: [{ name: '李四' }],
            },
          ],
        },
      }),
    };

    const rows = await cmd.func(page, { query: 'Go' });

    expect(page.goto).toHaveBeenCalledWith(
      'https://maimai.cn/ent/talents/discover/search_v2',
      { waitUntil: 'load', settleMs: 3000 },
    );
    expect(page.wait).not.toHaveBeenCalled();
    expect(rows).toEqual([
      {
        name: '张三',
        job_title: '高级工程师',
        company: '字节跳动',
        historical_companies: '百度',
        location: '北京·北京市',
        work_year: '6 年',
        school: '清华大学',
        degree: '硕士',
        active_status: '今日活跃',
        age: '29岁',
        tags: 'Go, Rust',
        mutual_friends: '2人 (李四)',
      },
    ]);
  });

  it('waits for csrf-token meta readiness via IPage.wait when csrftoken cookie is initially absent', async () => {
    const cmd = getRegistry().get('maimai/search-talents');
    const getCookies = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ name: 'csrftoken', value: 'late-csrf' }]);
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      wait: vi.fn().mockResolvedValue(undefined),
      getCookies,
      evaluate: vi.fn().mockResolvedValue({ code: 0, data: { list: [] } }),
    };

    await expect(cmd.func(page, { query: 'Rust' })).rejects.toBeInstanceOf(EmptyResultError);
    expect(page.wait).toHaveBeenCalledWith({ selector: 'meta[name="csrf-token"]', timeout: 5 });
    expect(getCookies).toHaveBeenCalledTimes(2);
  });

  it('throws CommandExecutionError when API payload lacks talent list', async () => {
    const cmd = getRegistry().get('maimai/search-talents');
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      wait: vi.fn().mockResolvedValue(undefined),
      getCookies: vi.fn().mockResolvedValue([{ name: 'csrftoken', value: 'csrf-123' }]),
      evaluate: vi.fn().mockResolvedValue({ code: 0, data: {} }),
    };

    await expect(cmd.func(page, { query: 'Java' })).rejects.toBeInstanceOf(CommandExecutionError);
  });
});
