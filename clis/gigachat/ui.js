import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';

const home = 'https://giga.chat/';

export function check(view) {
    if (view?.login) throw new AuthRequiredError('giga.chat', 'Complete GigaChat sign-in or verification in Chrome.');
    if (view?.consent) throw new CommandExecutionError('GigaChat requires a user decision.',
        'Review the agreement yourself in Chrome. No agreement was accepted by OpenCLI.');
    if (!view || view.changed || view.error) throw new CommandExecutionError(view?.error || 'GigaChat conversation changed.',
        'Check the session and composer before trying again.');
    return view;
}

export async function openChat(page, url) {
    if (url !== undefined && (typeof url !== 'string' || !/^https:\/\/giga\.chat\/sessions\/[\w-]+\/?$/.test(url))) {
        throw new ArgumentError('Use a GigaChat session URL without query parameters or fragments.');
    }
    const current = await page.evaluate('location.origin + location.pathname');
    if (typeof current !== 'string') throw new CommandExecutionError('Cannot identify the active GigaChat tab.');
    if (!current.startsWith(home) || (url && current !== url)) {
        if (current.startsWith(home)) {
            const view = check(await page.evaluate(inspectChat, {}));
            if (view.draft || view.attached || view.generating) {
                throw new CommandExecutionError('GigaChat has an unfinished turn or draft.', 'Finish it before opening another session.');
            }
        }
        await page.goto(url || home);
    }
    return check(await page.waitForFunction(inspectChat, { phase: 'open', url }, { timeout: 15000, polling: 300 }));
}

// Runs in the tab. Each write checks the route and composer again immediately
// before acting. In particular the Send click must not replay across navigation.
export function inspectChat({ phase, url, users, answers, mode, prompt }) {
    const current = location.origin + location.pathname;
    if (location.origin !== 'https://giga.chat' || !/^\/(?:sessions\/[\w-]+\/?)?$/.test(location.pathname) ||
        (url && current !== url)) return { changed: true };
    const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
    const find = selector => [...document.querySelectorAll(selector)].filter(visible);
    const text = el => (el?.innerText ?? el?.textContent ?? '').trim();
    const dialogs = find('[role="dialog"], [aria-modal="true"], [class*="Modal"], [class*="modal"]');
    const agreement = /пользовательское соглашение|user agreement|terms of use/i;
    if (dialogs.some(el => agreement.test(text(el))) ||
        find('input[type="checkbox"]').some(el => agreement.test(text(el.closest('form, label'))))) return { consent: true };
    if (find('iframe[src*="captcha"], [data-testid="captcha"], a[href*="sberid"]').length ||
        find('button, a, [role="dialog"]').some(el => /^(войти по сбер id|войдите, чтобы продолжить|sign in with sber id)/i.test(text(el)))) {
        return { login: true };
    }
    if (find('[role="alert"], #_rht_toaster div').some(el => /достигнут лимит|слишком много запросов|rate limit|quota exceeded/i.test(text(el)))) {
        return { error: 'GigaChat quota reached.' };
    }
    const inputs = find('textarea#chat-input-textarea');
    if (phase === 'open' && !inputs.length) return null;
    if (inputs.length !== 1) return { error: 'Expected one visible GigaChat composer.' };
    const [box] = inputs;
    const buttons = {
        fast: find('button[data-da_name="PromptFormInputModeGigaButton"]'),
        reasoning: find('button[data-da_name="PromptFormInputModeReasoningButton"]'),
    };
    const modes = Object.entries(buttons).filter(([, items]) => items.length === 1).map(([key, [button]]) => ({
        mode: key, label: text(button) || button.getAttribute('aria-label'), selected: button.getAttribute('aria-checked') === 'true',
    }));
    const selected = modes.filter(item => item.selected);
    const active = selected.length === 1 ? selected[0].mode : null;
    const prompts = find('[class*="MessageItem-styled__UserRow"]');
    const responses = find('[class*="MessageItem-styled__AssistantRow"]');
    if (phase === 'open' && url && !prompts.length) return null;
    const generating = !!find('button[data-da_name*="Stop"], button[aria-label*="Stop"], button[aria-label*="Остановить"]').length;
    const attached = find('[data-attachment-id]').some(el =>
        !el.closest('[class*="MessageItem-styled__UserRow"], [class*="MessageItem-styled__AssistantRow"]'));
    const user = prompts.at(-1);
    const reply = responses.at(-1);
    const complete = !generating && user && reply && (user.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING) &&
        reply.querySelector('button[data-da_name="MessageCopyButton"]');
    const content = reply?.querySelector('[class*="MessageItem-styled__AssistantContent"]');
    const answer = content?.querySelector('[class*="MarkdownRoot"]');
    if (!phase || phase === 'open') {
        return {
            url: current, loggedIn: document.querySelector('a[href="/profile"], [class*="ProfileLink-styled__ProfileName"]') ? true : null,
            modes, mode: active, generating, attached, draft: !!box.value, users: prompts.length, answers: responses.length,
            matches: !!user && text(user) === prompt?.trim().replace(/\r\n?/g, '\n'),
            response: complete ? text(answer) : null,
        };
    }
    if (box.disabled || box.readOnly || attached || generating || dialogs.length ||
        users !== prompts.length || answers !== responses.length) {
        return { error: 'GigaChat is busy, has attachments or changed turns.' };
    }
    const enabled = el => el && !el.matches(':disabled, [aria-disabled="true"], [aria-busy="true"]');
    if (phase === 'mode') {
        const controls = buttons[mode];
        if (box.value || controls.length !== 1 || !enabled(controls[0])) return { error: 'Cannot change GigaChat mode.' };
        if (active !== mode) controls[0].click();
        return { requested: mode };
    }
    if (phase === 'verify') return active === mode ? { mode } : null;
    if (mode && mode !== active) return { error: 'GigaChat response mode changed.' };
    if (phase === 'fill') {
        if (box.value) return { error: 'GigaChat already has a draft.' };
        box.focus();
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, prompt);
        box.dispatchEvent(new Event('input', { bubbles: true }));
        return { filled: true };
    }
    if (box.value !== prompt.replace(/\r\n?/g, '\n')) return { error: 'GigaChat draft changed.' };
    const submit = find('button[data-da_name="InputSubmitButton"]');
    if (submit.length !== 1 || !enabled(submit[0])) {
        return phase === 'ready' ? null : { error: 'No unique enabled Send button.' };
    }
    if (phase === 'ready') return { ready: true };
    if (phase !== 'send') return { error: 'Unexpected operation.' };
    const button = submit[0];
    const rect = button.getBoundingClientRect();
    if (!button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) {
        return { error: 'GigaChat Send button is obstructed.' };
    }
    button.click();
    return { clicked: true };
}
