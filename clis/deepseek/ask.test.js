import { expect, it, vi } from 'vitest';
import { askCommand } from './ask.js';
import { fixture, prompt, route } from './__fixtures__/test-composer.js';

it.each(['expert', 'vision'])('rejects incompatible search before navigation (%s)', async model => {
    const f = fixture();
    await expect(askCommand.func(f.page, { prompt, new: true, model, search: true })).rejects.toMatchObject({ code: 'ARGUMENT' });
    expect(f.page.goto).not.toHaveBeenCalled();
    expect(f.click).not.toHaveBeenCalled();
});

it('requires a new chat for an explicit model', async () => {
    const f = fixture();
    await expect(askCommand.func(f.page, { prompt, model: 'expert' })).rejects.toMatchObject({ code: 'ARGUMENT' });
    expect(f.click).not.toHaveBeenCalled();
});

it.each(['instant', 'expert', 'vision'])('checks the selected %s model before sending', async model => {
    const f = fixture({ path: '/', openChat: true, answer: 'reply' });
    const selected = [];
    for (const name of ['instant', 'expert', 'vision']) {
        const radio = f.document.createElement('div');
        radio.setAttribute('role', 'radio');
        radio.onclick = () => { selected.push(name); radio.setAttribute('aria-checked', 'true'); };
        f.box.before(radio);
    }
    await expect(askCommand.func(f.page, { prompt, model })).resolves.toEqual([{ response: 'reply' }]);
    expect(selected).toEqual([model]);
});

it('will not send when a selection did not take effect', async () => {
    const f = fixture({ path: '/', openChat: true, answer: 'reply' });
    const toggle = f.document.createElement('div');
    toggle.className = 'ds-toggle-button';
    const toggleClick = vi.fn();
    toggle.onclick = toggleClick;
    f.box.before(toggle);
    await expect(askCommand.func(f.page, { prompt, think: true })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(toggleClick).toHaveBeenCalledTimes(1);
    expect(f.click).not.toHaveBeenCalled();
});

it('keeps reasoning separate from the answer when enabled', async () => {
    const f = fixture({ answer: 'answer', thinking: true });
    f.box.insertAdjacentHTML('beforebegin', '<div class="ds-toggle-button ds-toggle-button--selected"></div>');
    await expect(askCommand.func(f.page, { prompt, think: true })).resolves.toEqual([
        { thinking: 'Reasoning', thinking_time: null, response: 'answer' },
    ]);
});

it.each(['pinned only', 'redirect', 'unpinned'])('resumes only the intended unpinned chat (%s)', async variant => {
    const f = fixture({ path: '/', answer: 'reply' });
    f.page.evaluate.mockResolvedValueOnce('about:blank');
    f.document.body.insertAdjacentHTML('afterbegin', '<aside><h2>Pinned</h2><a href="/a/chat/s/pinned">title</a></aside>');
    if (variant !== 'pinned only') f.document.body.insertAdjacentHTML('afterbegin', '<nav><a href="' + route + '">recent</a></nav>');
    f.page.goto.mockImplementation(async url => f.move(url.includes('/a/chat/') && variant === 'redirect' ? '/a/chat/s/wrong' : url));
    const result = askCommand.func(f.page, { prompt });
    if (variant === 'unpinned') {
        await expect(result).resolves.toEqual([{ response: 'reply' }]);
        expect(f.page.goto).toHaveBeenLastCalledWith('https://chat.deepseek.com' + route);
    } else {
        await expect(result).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        expect(f.click).not.toHaveBeenCalled();
    }
});

it.each([undefined, 'README.md'])('refuses a late restore before submission with file %s', async file => {
    const f = fixture({ path: '/', switchOnType: true });
    await expect(askCommand.func(f.page, { prompt, new: true, file })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(f.click).not.toHaveBeenCalled();
});

it.each(['disabled', 'no preview', 'previous preview', 'duplicate input', 'no file support'])(
    'requires one native attachment and fresh preview (%s)', async problem => {
        const f = fixture({ disabled: problem === 'disabled' });
        if (problem === 'no preview') f.page.setFileInput.mockImplementation(async () => {});
        if (problem === 'previous preview') f.box.insertAdjacentHTML('afterend', '<img src="blob:old">');
        if (problem === 'duplicate input') f.box.insertAdjacentHTML('afterend', '<input type="file">');
        if (problem === 'no file support') delete f.page.setFileInput;
        await expect(askCommand.func(f.page, { prompt, file: 'README.md' })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        expect(f.page.nativeType).not.toHaveBeenCalled();
        expect(f.click).not.toHaveBeenCalled();
    },
);

it('accepts a new image preview once and requires a completed reply', async () => {
    const f = fixture();
    f.page.setFileInput.mockImplementation(async () => f.box.insertAdjacentHTML('afterend', '<img src="blob:preview">'));
    await expect(askCommand.func(f.page, { prompt, file: 'README.md', timeout: 10 })).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(f.click).toHaveBeenCalledTimes(1);
    expect(f.page.setFileInput).toHaveBeenCalledTimes(1);
});

it('will not accept a mismatched native file receipt', async () => {
    const f = fixture({ answer: 'reply' });
    delete f.page.setFileInput;
    f.page.uploadFiles = vi.fn(async () => {
        f.box.insertAdjacentHTML('afterend', '<img src="blob:preview">');
        return { uploaded: true, files: 1, file_names: ['different.png'] };
    });
    await expect(askCommand.func(f.page, { prompt, file: 'README.md' })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(f.page.nativeType).not.toHaveBeenCalled();
    expect(f.click).not.toHaveBeenCalled();
});

it('does not report a vanished selected toggle as disabled after clicking it', async () => {
    const f = fixture({ answer: 'reply' });
    const toggle = f.document.createElement('div');
    toggle.className = 'ds-toggle-button ds-toggle-button--selected';
    toggle.onclick = () => toggle.remove();
    f.box.before(toggle);
    await expect(askCommand.func(f.page, { prompt })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(f.click).not.toHaveBeenCalled();
});
