import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';

const home = 'https://alice.yandex.ru/';

export function checkView(view) {
    if (view?.login) throw new AuthRequiredError('alice.yandex.ru', 'Sign in to Alice or complete verification in Chrome.');
    if (!view || view.error) throw new CommandExecutionError(view?.error || 'Alice is not ready.',
        'Check the original Alice tab, its focus and any draft before retrying.');
    return view;
}

export async function openAlice(page, url) {
    if (url !== undefined && (typeof url !== 'string' || !/^https:\/\/alice\.yandex\.ru\/chats?\/[\w-]+\/?$/.test(url))) {
        throw new ArgumentError('Expected an Alice conversation URL without query parameters or fragments.');
    }
    const current = await page.evaluate('location.origin + location.pathname');
    if (typeof current !== 'string') throw new CommandExecutionError('Cannot identify the active Alice tab.');
    if (!current.startsWith(home) || (url && current !== url)) {
        if (current.startsWith(home)) {
            const state = checkView(await page.evaluate(aliceView, {}));
            if (state.draft || state.attached || state.generating) {
                throw new CommandExecutionError('Alice has an active draft or turn.', 'Finish it before switching chats.');
            }
        }
        await page.goto(url || home);
    }
    const state = checkView(await page.waitForFunction(aliceView, { phase: 'open', url },
        { timeout: 15000, polling: 300 }));
    return state;
}

// Browser-side snapshot. All input checks run in the same document as the edit.
export function aliceView({ phase, url, prompt, users, answers }) {
    if (location.origin !== 'https://alice.yandex.ru' || !/^\/(?:chats?\/[\w-]+\/?)?$/.test(location.pathname)) {
        return { error: 'Unexpected Alice origin or route.' };
    }
    const current = location.origin + location.pathname;
    if (url && url !== current) return { error: 'Alice conversation changed.' };
    const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
    const all = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);
    const text = el => (el?.innerText ?? el?.textContent ?? '').trim();
    const profile = document.querySelector('[data-testid="chat-sidebar-hybrid-trigger"]');
    if (/^(войти|sign in|log in)$/i.test(text(profile)) ||
        all(document, 'iframe[src*="smartcaptcha"], [data-testid="captcha"]').length) return { login: true };
    const inputs = all(document, 'textarea[data-testid="inputbase-textarea"]');
    if (!inputs.length && phase === 'open') return null;
    if (inputs.length !== 1) return { error: 'Expected one visible Alice composer.' };
    const box = inputs[0];
    if (all(document, '[role="alert"], [role="dialog"]').some(el =>
        /достигнут лимит|лимит обновится|quota exceeded|usage limit|rate limit/i.test(text(el)))) {
        return { error: 'Alice quota reached.' };
    }
    const root = document.querySelector('[data-testid="alice-chat"]') || document.body;
    const turns = all(root, '.Message.Message_from_user');
    const markdown = all(root, '[data-testid="futuris-card-renderer-progressive-markdown"]')
        .filter(el => !el.closest('.Message_from_user'));
    if (phase === 'open' && url && !turns.length) return null;
    const user = turns.at(-1);
    const reply = markdown.filter(node => user && (user.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING));
    const last = reply.at(-1);
    const finished = last && all(root, 'button[data-testid="context-menu-copy-button"], button[aria-label="Copy"], button[aria-label="Копировать"]')
        .some(btn => !btn.closest('[data-testid="codeblock"], .Message_from_user') &&
            (last.compareDocumentPosition(btn) & Node.DOCUMENT_POSITION_FOLLOWING));
    const controls = all(document, 'button[data-testid="oknyx"]');
    const generating = controls.some(b => /stop|стоп|остановить/i.test(b.getAttribute('aria-label'))) ||
        !!all(root, '[data-testid="stop-button"], [data-streaming="true"]').length;
    const attached = !!document.querySelector('[data-testid="file-stack-item-file"]');
    const trigger = document.querySelector('button[aria-label="Выбор режима интеллекта Алисы"], button[aria-label="Select intelligence mode"]');
    const state = {
        url: current, loggedIn: text(profile) ? true : null, generating, attached,
        mode: text(trigger).replace(/^(интеллект|intelligence):\s*/i, '') || null,
        users: turns.length, answers: markdown.length, draft: !!box.value,
        matches: !!user && text(user) === prompt?.trim().replace(/\r\n?/g, '\n'),
        response: finished && !generating ? reply.map(text).filter(Boolean).join('\n\n') : null,
    };
    if (phase !== 'fill' && phase !== 'send') return state;
    if (box.disabled || box.readOnly || attached || generating || state.users !== users || state.answers !== answers ||
        all(document, '[role="dialog"], [aria-modal="true"]').length) {
        return { error: 'Alice composer or conversation changed; not sending.' };
    }
    if (document.visibilityState !== 'visible' || !document.hasFocus()) return { error: 'Alice requires a focused tab.' };
    if (phase === 'fill') {
        if (box.value) return { error: 'Alice already has a draft.' };
        box.focus();
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, prompt);
        box.dispatchEvent(new InputEvent('input', { bubbles: true, data: prompt, inputType: 'insertText' }));
        return { filled: true };
    }
    if (box.value !== prompt.replace(/\r\n?/g, '\n')) return { error: 'Alice draft changed; not sending.' };
    const [button] = controls;
    if (controls.length > 1) return { error: 'Ambiguous Alice submit controls.' };
    if (!button || !/^(отправить|send)$/i.test(button.getAttribute('aria-label')) ||
        button.matches(':disabled, [aria-disabled="true"], .StandaloneOknyx_disabled')) return null;
    const rect = button.getBoundingClientRect();
    const x = Math.round(rect.x + rect.width / 2);
    const y = Math.round(rect.y + rect.height / 2);
    return button.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
}

export async function listModes(url) {
    if (location.origin + location.pathname !== url) return null;
    const trigger = document.querySelector('button[aria-label="Выбор режима интеллекта Алисы"], button[aria-label="Select intelligence mode"]');
    if (!trigger) return null;
    const wasOpen = trigger.getAttribute('aria-expanded') === 'true';
    if (!wasOpen) trigger.click();
    try {
        for (let tick = 0; tick < 15; tick++) {
            if (location.origin + location.pathname !== url) return null;
            const items = [...document.querySelectorAll('menu [role="menuitemcheckbox"], .InputControlsMenu-Item')]
                .filter(item => item.getClientRects().length);
            if (items.length) return items.map(item => ({
                name: (item.querySelector('.InputControlsMenu-ItemTitle') || item).textContent.trim(),
                selected: item.getAttribute('aria-checked') === 'true',
            })).filter(row => row.name);
            await new Promise(resolve => setTimeout(resolve, 150));
        }
        return null;
    } finally {
        if (location.origin + location.pathname === url && !wasOpen && trigger.isConnected && trigger.getAttribute('aria-expanded') === 'true') trigger.click();
    }
}
