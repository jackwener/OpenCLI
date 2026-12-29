import { describe, expect, it } from 'vitest';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import './follow.js';
import { createPageMock } from '../test-utils.js';
import { createInteractiveTwitterDomPage } from './test-dom-utils.js';

describe('twitter follow command', () => {
    it('navigates to the profile URL and reports success when the follow script confirms', async () => {
        const cmd = getRegistry().get('twitter/follow');
        expect(cmd?.func).toBeTypeOf('function');
        const page = createPageMock([
            { ok: true, message: 'Successfully followed @alice.' },
        ]);
        const result = await cmd.func(page, {
            username: 'https://x.com/@alice',
        });
        expect(page.goto).toHaveBeenCalledWith('https://x.com/alice');
        // No brittle primaryColumn wait; polls directly inside page.evaluate
        expect(page.wait).toHaveBeenCalledTimes(1);
        expect(page.wait).toHaveBeenCalledWith(2);
        const script = page.evaluate.mock.calls[0][0];
        expect(script).toContain('[data-testid$="-unfollow"]');
        expect(script).toContain('[data-testid$="-follow"]');
        expect(script).toContain('followBtn.click()');
        expect(result).toEqual([
            { status: 'success', message: 'Successfully followed @alice.' },
        ]);
    });

    it('confirms follow on modern X aria-label/aria-pressed profile without data-testid', async () => {
        const cmd = getRegistry().get('twitter/follow');
        const { dom, page } = createInteractiveTwitterDomPage(
            '<main><button aria-label="Follow @alice" aria-pressed="false">Follow</button></main>',
            'https://x.com/alice',
        );
        const btn = dom.window.document.querySelector('button');
        btn.onclick = () => {
            btn.setAttribute('aria-label', 'Unfollow @alice');
            btn.setAttribute('aria-pressed', 'true');
            btn.textContent = 'Following';
        };
        const result = await cmd.func(page, { username: 'alice' });
        expect(result).toEqual([
            { status: 'success', message: 'Successfully followed @alice.' },
        ]);
    });

    it('confirms follow when modern X replaces Follow button with plain Following button inside main', async () => {
        const cmd = getRegistry().get('twitter/follow');
        const { dom, page } = createInteractiveTwitterDomPage(
            '<main><button aria-label="Follow @alice">Follow</button></main>',
            'https://x.com/alice',
        );
        const main = dom.window.document.querySelector('main');
        const btn = main.querySelector('button');
        btn.onclick = () => {
            main.innerHTML = '<button>Following</button>';
        };
        const result = await cmd.func(page, { username: 'alice' });
        expect(result).toEqual([
            { status: 'success', message: 'Successfully followed @alice.' },
        ]);
    });

    it('typed-fails without re-waiting when the follow script reports a UI mismatch', async () => {
        const cmd = getRegistry().get('twitter/follow');
        const page = createPageMock([
            {
                ok: false,
                message: 'Could not find Follow button on @alice. Verify the username and login session.',
            },
        ]);
        await expect(cmd.func(page, {
            username: 'alice',
        })).rejects.toMatchObject({
            name: 'CommandExecutionError',
            code: 'COMMAND_EXEC',
            exitCode: 1,
            message: 'Could not find Follow button on @alice. Verify the username and login session.',
        });
        expect(page.wait).not.toHaveBeenCalled();
    });

    it('throws CommandExecutionError when no page is provided', async () => {
        const cmd = getRegistry().get('twitter/follow');
        await expect(cmd.func(undefined, {
            username: 'alice',
        })).rejects.toThrow(CommandExecutionError);
    });
});
