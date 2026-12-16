import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { assertOk, bossFetch, bossRead } from './utils.js';

function detachedMidCommandError() {
    return Object.assign(new Error('Detached while handling command.'), {
        code: 'detached_mid_command',
    });
}

describe('bossFetch', () => {
    it.each(['addMark', 'deleteMark', 'unknown'])('does not make %s replayable via read options', async action => {
        const error = detachedMidCommandError();
        const page = { evaluateOnce: vi.fn().mockRejectedValue(error) };
        await expect(bossRead(page, `https://www.zhipin.com/wapi/zprelation/friend/label/${action}`)).rejects.toThrow();
        expect(page.evaluateOnce).toHaveBeenCalledTimes(1);
    });

    it('preserves the interrupted write cause so session cleanup leaves the page available', async () => {
        const error = detachedMidCommandError();
        const page = { evaluateOnce: vi.fn().mockRejectedValue(error) };
        await expect(bossFetch(page, 'https://www.zhipin.com/wapi/zprelation/friend/label/addMark'))
            .rejects.toMatchObject({ cause: error });
    });

    it('does not return a private response preview on an invalid API reply', async () => {
        class Request {
            open() {}
            setRequestHeader() {}
            send() { this.status = 200; this.responseText = 'personal fixture'; this.onload(); }
        }
        const page = { evaluateOnce: script => runInNewContext('(' + script + ')()', {
            XMLHttpRequest: Request, URL, location: { origin: 'https://www.zhipin.com' },
        }) };
        await expect(bossFetch(page, 'https://www.zhipin.com/wapi/zprelation/friend/label/get'))
            .rejects.toThrow(/JSON/);
        await expect(bossFetch(page, 'https://www.zhipin.com/wapi/zprelation/friend/label/get'))
            .rejects.not.toThrow('personal fixture');
    });

    it('retries a detached GET once because replaying a read is safe', async () => {
        const page = {
            evaluateOnce: vi.fn()
                .mockRejectedValueOnce(detachedMidCommandError())
                .mockResolvedValueOnce({ code: 0, zpData: { jobList: [] } }),
        };

        await expect(bossRead(page, 'https://www.zhipin.com/wapi/zpgeek/search/joblist.json'))
            .resolves.toEqual({ code: 0, zpData: { jobList: [] } });
        expect(page.evaluateOnce).toHaveBeenCalledTimes(2);
    });

    it('propagates a second detached GET without entering a retry loop', async () => {
        const page = { evaluateOnce: vi.fn().mockRejectedValue(detachedMidCommandError()) };

        await expect(bossRead(page, 'https://www.zhipin.com/wapi/zpgeek/search/joblist.json'))
            .rejects.toThrow('Detached while handling command');
        expect(page.evaluateOnce).toHaveBeenCalledTimes(2);
    });

    it.each(['addMark', 'deleteMark'])('never retries the %s GET mutation', async action => {
        const page = { evaluateOnce: vi.fn().mockRejectedValue(detachedMidCommandError()), evaluate: vi.fn() };
        await expect(bossFetch(page, `https://www.zhipin.com/wapi/zprelation/friend/label/${action}`))
            .rejects.toThrow('Detached while handling command');
        expect(page.evaluate).not.toHaveBeenCalled();
        expect(page.evaluateOnce).toHaveBeenCalledTimes(1);
    });

    it('does not retry a detached POST because its outcome may be a completed write', async () => {
        const page = { evaluateOnce: vi.fn().mockRejectedValueOnce(detachedMidCommandError()) };

        await expect(bossFetch(page, 'https://www.zhipin.com/wapi/write', {
            method: 'POST',
            body: 'value=1',
        })).rejects.toThrow('Detached while handling command');
        expect(page.evaluateOnce).toHaveBeenCalledTimes(1);
    });
});

describe('assertOk', () => {
    it('returns silently on code 0', () => {
        expect(() => assertOk({ code: 0 })).not.toThrow();
    });

    it('maps expired cookie codes (7, 37) to AuthRequiredError', () => {
        expect(() => assertOk({ code: 7, message: 'expired' })).toThrow(AuthRequiredError);
        expect(() => assertOk({ code: 37, message: 'expired' })).toThrow(AuthRequiredError);
    });

    it('does not misclassify code 37 environment rejection as expired login', () => {
        let error;
        try {
            assertOk({ code: 37, message: '您的环境存在异常.' }, 'Boss search failed');
        } catch (caught) {
            error = caught;
        }

        expect(error).toBeInstanceOf(CommandExecutionError);
        expect(error).not.toBeInstanceOf(AuthRequiredError);
        expect(error.code).toBe('COMMAND_EXEC');
        expect(error.message).toContain('环境存在异常');
        expect(error.message).toContain('code=37');
        expect(error.hint).toContain('重新登录通常无法解决');
    });

    it('keeps code 37 login-expiry responses as auth required', () => {
        expect(() => assertOk({ code: 37, message: '登录状态已失效' })).toThrow(AuthRequiredError);
    });

    it('keeps code 7 responses as auth required', () => {
        expect(() => assertOk({ code: 7, message: '请重新登录' })).toThrow(AuthRequiredError);
    });

    it('maps code 24 (identity mismatch) to AuthRequiredError with recruiter-only hint', () => {
        try {
            assertOk({ code: 24, message: '请切换身份后再试' });
            throw new Error('assertOk should have thrown');
        } catch (err) {
            expect(err).toBeInstanceOf(AuthRequiredError);
            expect(String(err.message)).toContain('招聘端');
        }
    });

    it('falls through to CommandExecutionError for other non-zero codes', () => {
        expect(() => assertOk({ code: 99, message: 'something else' }))
            .toThrow(CommandExecutionError);
    });

    it('throws CommandExecutionError on malformed (non-object) response', () => {
        expect(() => assertOk(null)).toThrow(CommandExecutionError);
        expect(() => assertOk('not-an-object')).toThrow(CommandExecutionError);
    });
});
