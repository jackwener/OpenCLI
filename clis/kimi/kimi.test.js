import { beforeAll, describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { JSDOM } from 'jsdom';
import { clickBySvgNameScript, isKimiUrl, parseChatId } from './_utils.js';
import './chat.js';
import './ui.js';
import './storage.js';
import './audit-extras.js';
import './usage.js';

function makePage(evaluateResults = []) {
    const queue = [...evaluateResults];
    return {
        evaluate: vi.fn(async () => {
            const result = queue.length ? queue.shift() : null;
            if (result instanceof Error) throw result;
            return result;
        }),
        goto: vi.fn(async () => {}),
        wait: vi.fn(async () => {}),
    };
}

describe('kimi adapter registration', () => {
    it('registers read/write command access by maximum side effect', () => {
        const expected = {
            status: 'read',
            history: 'read',
            detail: 'read',
            read: 'read',
            send: 'write',
            ask: 'write',
            new: 'write',
            'copy-message': 'write',
            regenerate: 'write',
            react: 'write',
            share: 'write',
            model: 'write',
            'history-rename': 'write',
            'sign-out': 'write',
            usage: 'read',
        };
        for (const [name, access] of Object.entries(expected)) {
            const cmd = getRegistry().get(`kimi/${name}`);
            expect(cmd, `kimi/${name}`).toBeDefined();
            expect(cmd.access).toBe(access);
            expect(cmd.domain).toBe('kimi.com');
            expect(cmd.siteSession).toBe('persistent');
        }
    });
});

describe('kimi usage command', () => {
    const usageCommand = getRegistry().get('kimi/usage');

    it('returns Kimi membership quota usage as a single read row', async () => {
        const page = makePage([{
            membershipName: 'Kimi Pro',
            membershipValidUntil: '2026-12-31',
            totalUsagePct: '12.5%',
            totalResetIn: '3 天后重置',
            fiveHourUsagePct: '45%',
            fiveHourResetIn: '1 小时后重置',
            sevenDayUsagePct: '22%',
            sevenDayResetIn: '4 天后重置',
            giftUsagePct: '6.5%',
            giftValidUntil: '2026-08-01',
            balance: '¥12.30',
            monthlySpend: '¥2.00 / ¥100',
        }]);

        await expect(usageCommand.func(page)).resolves.toEqual([{
            membershipName: 'Kimi Pro',
            membershipValidUntil: '2026-12-31',
            totalUsagePct: 12.5,
            totalResetIn: '3 天后重置',
            fiveHourUsagePct: 45,
            fiveHourResetIn: '1 小时后重置',
            sevenDayUsagePct: 22,
            sevenDayResetIn: '4 天后重置',
            giftUsagePct: 6.5,
            giftValidUntil: '2026-08-01',
            balance: '¥12.30',
            monthlySpend: '¥2.00 / ¥100',
        }]);
        expect(page.goto).toHaveBeenCalledWith('https://www.kimi.com/membership/subscription?tab=quota');
    });

    it('typed-fails when the membership quota page exposes no required usage sections', async () => {
        const page = makePage([{}]);

        await expect(usageCommand.func(page)).rejects.toBeInstanceOf(CommandExecutionError);
    });

    it('typed-fails malformed membership quota payloads instead of returning null success rows', async () => {
        await expect(usageCommand.func(makePage([[]]))).rejects.toBeInstanceOf(CommandExecutionError);
        await expect(usageCommand.func(makePage([{
            totalUsagePct: '12%',
            totalResetIn: '3 天后重置',
            fiveHourUsagePct: '45%',
            fiveHourResetIn: '1 小时后重置',
        }]))).rejects.toBeInstanceOf(CommandExecutionError);
        await expect(usageCommand.func(makePage([{
            totalUsagePct: 'not a percent',
            totalResetIn: '3 天后重置',
            fiveHourUsagePct: '45%',
            fiveHourResetIn: '1 小时后重置',
            sevenDayUsagePct: '22%',
            sevenDayResetIn: '4 天后重置',
        }]))).rejects.toBeInstanceOf(CommandExecutionError);
    });
});

describe('kimi chat id parsing', () => {
    it('accepts bare ids and exact Kimi chat URLs only', () => {
        expect(parseChatId('1234abcd')).toBe('1234abcd');
        expect(parseChatId('/chat/1234ABCD?x=1')).toBe('1234abcd');
        expect(parseChatId('/chat/1234ABCD')).toBe('1234abcd');
        expect(parseChatId('https://www.kimi.com/chat/1234ABCD?x=1#top')).toBe('1234abcd');
        expect(parseChatId('http://www.kimi.com/chat/1234abcd')).toBe('');
        expect(parseChatId('https://kimi.com.evil/chat/1234abcd')).toBe('');
        expect(parseChatId('https://evil.example/chat/1234abcd')).toBe('');
        expect(parseChatId('https://www.kimi.com/chat/1234abcd/extra')).toBe('');
    });
});

describe('kimi target boundary', () => {
    it('accepts only https kimi hosts as the current app target', () => {
        expect(isKimiUrl('https://kimi.com/')).toBe(true);
        expect(isKimiUrl('https://www.kimi.com/chat/1234abcd')).toBe(true);
        expect(isKimiUrl('http://www.kimi.com/')).toBe(false);
        expect(isKimiUrl('https://kimi.com.evil/chat/1234abcd')).toBe(false);
        expect(isKimiUrl('https://evil.example/?next=https://kimi.com/chat/1234abcd')).toBe(false);
    });
});

describe('kimi svg click helper', () => {
    function runClickScript(html) {
        const dom = new JSDOM(`<!doctype html><body>${html}</body>`, { runScripts: 'outside-only' });
        const { window } = dom;
        if (!window.PointerEvent) window.PointerEvent = window.MouseEvent;
        Object.defineProperty(window.Element.prototype, 'getBoundingClientRect', {
            configurable: true,
            value: () => ({ x: 0, y: 0, width: 20, height: 20, top: 0, left: 0, right: 20, bottom: 20 }),
        });
        const clicked = [];
        window.document.querySelectorAll('[data-click-id]').forEach((el) => {
            el.addEventListener('click', (event) => {
                clicked.push({
                    id: el.getAttribute('data-click-id'),
                    targetId: event.target?.getAttribute?.('data-click-id') || '',
                });
            });
        });

        const result = window.eval(clickBySvgNameScript('Send'));
        return { clicked, result };
    }

    it('falls back to the direct React parent when ancestors are generic wrappers', () => {
        const { clicked, result } = runClickScript(`
          <div data-click-id="wrapper">
            <div data-click-id="owner">
              <svg name="Send"></svg>
            </div>
          </div>
        `);

        expect(result).toMatchObject({ ok: true, targetTag: 'DIV' });
        expect(clicked).toEqual([
            { id: 'owner', targetId: 'owner' },
            { id: 'wrapper', targetId: 'owner' },
        ]);
    });

    it('uses a recognizable clickable grandparent instead of the generic direct parent', () => {
        const { clicked, result } = runClickScript(`
          <div class="send-button-container" data-click-id="button">
            <div data-click-id="inner">
              <svg name="Send"></svg>
            </div>
          </div>
        `);

        expect(result).toMatchObject({ ok: true, targetClass: 'send-button-container' });
        expect(clicked).toEqual([
            { id: 'button', targetId: 'button' },
        ]);
    });
});

describe('kimi write postconditions', () => {
    let sendCommand;
    let askCommand;
    let modelCommand;

    beforeAll(() => {
        sendCommand = getRegistry().get('kimi/send');
        askCommand = getRegistry().get('kimi/ask');
        modelCommand = getRegistry().get('kimi/model');
    });

    it('send fails closed when clicking Send does not create a matching user turn', async () => {
        const page = makePage([
            'https://www.kimi.com/',
            0,
            { ok: true },
            { ok: true },
            false,
            false,
            false,
        ]);
        let now = 1_000;
        const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
            now += 1_000;
            return now;
        });
        try {
            await expect(sendCommand.func(page, { text: 'ping' }))
                .rejects.toBeInstanceOf(CommandExecutionError);
        } finally {
            nowSpy.mockRestore();
        }
    });

    function makeAskPage(polls) {
        return makePage([
            'https://www.kimi.com/', [], // initial transcript
            'https://www.kimi.com/', 0, { ok: true }, { ok: true }, true, // verified send
            ...polls,
        ]);
    }

    it('ask throws typed timeout instead of returning a timeout success row', async () => {
        const page = makeAskPage([[], []]);
        let now = 1_000;
        const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
            now += 2_000;
            return now;
        });
        try {
            await expect(askCommand.func(page, { text: 'ping', timeout: 1 }))
                .rejects.toBeInstanceOf(TimeoutError);
        } finally {
            nowSpy.mockRestore();
        }
    });

    it.each([
        { reason: 'Kimi is still generating', replies: ['draft', 'draft', 'draft', 'draft'], generating: true },
        { reason: 'the reply keeps changing', replies: ['one', 'two', 'three', 'four'], generating: false },
        { reason: 'the reply stabilizes too late', replies: ['draft', 'done', 'done', 'done'], generating: false },
        { reason: 'the generation check fails', replies: ['draft', 'draft', 'draft', 'draft'], generating: new Error('probe failed') },
    ])('ask times out instead of returning a partial reply when $reason', async ({ replies, generating }) => {
        const page = makeAskPage(replies.flatMap((text) => [[{ role: 'Assistant', text }], generating]));
        // At 1.5 s per poll, only the first three observations fit in five seconds.
        vi.useFakeTimers();
        page.wait.mockImplementation(async (seconds) => { vi.advanceTimersByTime(seconds * 1000); });
        try {
            await expect(askCommand.func(page, { text: 'ping', timeout: 5 }))
                .rejects.toBeInstanceOf(TimeoutError);
        } finally {
            vi.useRealTimers();
        }
    });

    it('ask waits for generation to stop before returning stable assistant text', async () => {
        const page = makeAskPage([
            [{ role: 'Assistant', text: '思考中' }],
            true,
            [{ role: 'Assistant', text: '思考中' }],
            true,
            [{ role: 'Assistant', text: '思考中' }],
            true,
            [{ role: 'Assistant', text: '思考中' }],
            false,
        ]);
        let now = 1_000;
        const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
            now += 200;
            return now;
        });
        try {
            const rows = await askCommand.func(page, { text: 'ping', timeout: 10 });
            expect(rows[0].Status).toBe('reply-received');
            expect(rows[0].ReplyPreview).toBe('思考中');
        } finally {
            nowSpy.mockRestore();
        }
    });

    it('model rejects ambiguous partial names before clicking an option', async () => {
        const page = makePage([
            'https://www.kimi.com/',
            'K2.6',
            undefined,
            ['K2.6 思考', 'K2.6 快速'],
        ]);
        await expect(modelCommand.func(page, { set: 'K2.6' }))
            .rejects.toBeInstanceOf(ArgumentError);
    });
});
