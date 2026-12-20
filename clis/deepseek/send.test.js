import { expect, it } from 'vitest';
import { sendCommand } from './send.js';
import { fixture, id, prompt, route } from './__fixtures__/test-composer.js';

it('rejects malformed IDs before navigation', async () => {
    const f = fixture();
    await expect(sendCommand.func(f.page, { id: 'invalid', prompt })).rejects.toMatchObject({ code: 'ARGUMENT' });
    expect(f.page.goto).not.toHaveBeenCalled();
});

it.each(['current', 'legacy'])('submits to the exact thread using the %s control once', async variant => {
    const f = fixture({ old: true });
    if (variant === 'legacy') {
        const legacy = f.document.createElement('div');
        legacy.className = 'ds-icon-button';
        legacy.setAttribute('role', 'button');
        legacy.innerHTML = '<svg></svg>';
        legacy.onclick = f.click;
        f.button.replaceWith(legacy);
    }
    await expect(sendCommand.func(f.page, { id, prompt })).resolves.toEqual([{ Status: 'Success', InjectedText: prompt }]);
    expect(f.page.goto).toHaveBeenCalledWith('https://chat.deepseek.com' + route);
    expect(f.page.nativeType).toHaveBeenCalledExactlyOnceWith(prompt);
    expect(f.click).toHaveBeenCalledTimes(1);
});

it.each(['missing', 'disabled', 'aria-disabled', 'ambiguous', 'wrong input', 'lost focus', 'no native input'])(
    'fails before dispatch on %s', async reason => {
        const f = fixture();
        if (reason === 'missing') f.box.remove();
        if (reason === 'disabled') f.button.disabled = true;
        if (reason === 'aria-disabled') f.button.setAttribute('aria-disabled', 'true');
        if (reason === 'ambiguous') f.button.after(f.button.cloneNode(true));
        if (reason === 'wrong input') f.page.nativeType.mockImplementation(async () => { f.box.value = 'other'; });
        if (reason === 'lost focus') f.box.focus = () => {};
        if (reason === 'no native input') delete f.page.nativeType;
        await expect(sendCommand.func(f.page, { id, prompt })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        expect(f.presses).not.toHaveBeenCalled();
        expect(f.click).not.toHaveBeenCalled();
    },
);
