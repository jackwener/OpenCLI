import { expect, it } from 'vitest';
import { askCommand } from './ask.js';
import { sendCommand } from './send.js';
import { newCommand } from './new.js';
import { fixture, id, prompt } from './__fixtures__/test-composer.js';

it.each([{ draft: 'Existing' }, { path: '/a/chat/s/wrong' }])('refuses a wrong destination or occupied draft before input (%#)', async options => {
    const f = fixture(options);
    await expect(sendCommand.func(f.page, { id, prompt })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(f.page.nativeType).not.toHaveBeenCalled();
    expect(f.click).not.toHaveBeenCalled();
});

it.each([{ old: true, noEcho: true }, { old: true, oldId: true }, { lost: true },
    { switchOnClick: true }, { echo: prompt + ' extra' }, { hidden: true }, { assistant: true }])(
    'does not confirm with an unrelated, old or interrupted echo (%#)', async options => {
        const f = fixture(options);
        await expect(sendCommand.func(f.page, { id, prompt })).rejects.toMatchObject({ code: 'command_result_unknown' });
        expect(f.click).toHaveBeenCalledTimes(1);
    },
);

it.each([{ draft: 'Keep this' }, { disabled: true }, { switchOnType: true }])('ask stops on unsafe composer state (%#)', async options => {
    const f = fixture(options);
    await expect(askCommand.func(f.page, { prompt, timeout: 10 })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(f.presses).not.toHaveBeenCalled();
    expect(f.click).not.toHaveBeenCalled();
    if (options.draft) expect(f.box.value).toBe(options.draft);
});

it('requires a genuinely empty new composer', async () => {
    const f = fixture({ path: '/', draft: 'Keep this' });
    await expect(newCommand.func(f.page)).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(f.box.value).toBe('Keep this');
});

it('will not retry an interrupted native attachment through another mechanism', async () => {
    const fileError = Object.assign(new Error('Not allowed'), { code: 'command_result_unknown' });
    const f = fixture({ fileError });
    await expect(askCommand.func(f.page, { prompt, file: 'README.md' })).rejects.toBe(fileError);
    expect(f.page.setFileInput).toHaveBeenCalledTimes(1);
    expect(f.click).not.toHaveBeenCalled();
});

it('does not return an answer from a switched thread', async () => {
    const f = fixture({ answer: 'another answer', onWait: ({ move, clicked }) => { if (clicked) move('/a/chat/s/unrelated'); } });
    await expect(askCommand.func(f.page, { prompt, timeout: 20 })).rejects.toThrow();
    expect(f.click).toHaveBeenCalledTimes(1);
});

it('never returns a changing answer as completed at timeout', async () => {
    const f = fixture({ answer: 'unfinished' });
    await expect(askCommand.func(f.page, { prompt, timeout: 1 })).rejects.toMatchObject({ code: 'TIMEOUT' });
});

it.each([{}, { old: true }, { path: '/', openChat: true }, { file: 'README.md' }])('matches one new prompt with its own stable answer (%#)', async options => {
    const f = fixture({ ...options, answer: 'answer' });
    await expect(askCommand.func(f.page, { prompt, new: !!options.openChat, file: options.file, timeout: 20 })).resolves.toEqual([{ response: 'answer' }]);
    expect(f.click).toHaveBeenCalledTimes(1);
});

it('does not send an empty prompt', async () => {
    const f = fixture();
    await expect(sendCommand.func(f.page, { id, prompt: '  ' })).rejects.toMatchObject({ code: 'ARGUMENT' });
    expect(f.page.goto).not.toHaveBeenCalled();
});


it.each(['send', 'ask', 'new'])('preserves a draft before %s can navigate away', async operation => {
    const f = fixture({ path: '/a/chat/s/previous', draft: 'Do not discard' });
    f.page.goto.mockImplementation(async url => {
        f.box.value = '';
        f.move(url);
    });
    const command = { ask: askCommand, send: sendCommand, new: newCommand }[operation];
    await expect(command.func(f.page, { id, prompt, new: true })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(f.page.goto).not.toHaveBeenCalled();
    expect(f.box.value).toBe('Do not discard');
});

it('will not use an attachment that only appears outside the editor', async () => {
    const f = fixture({ answer: 'reply' });
    f.page.setFileInput.mockImplementation(async () => f.bubble('README.md', false, 'elsewhere'));
    await expect(askCommand.func(f.page, { prompt, file: 'README.md' })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(f.page.nativeType).not.toHaveBeenCalled();
});

it('leaves the active model alone when no option was supplied but honors an SDK selection', async () => {
    const f = fixture({ path: '/', openChat: true, answer: 'reply' });
    await expect(askCommand.func(f.page, { prompt, model: 'expert' })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(f.click).not.toHaveBeenCalled();
});
