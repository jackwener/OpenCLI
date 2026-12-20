import { evaluateOnce, pageLifetimeCode } from '@jackwener/opencli/browser/utils';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';

export const DEEPSEEK_DOMAIN = 'chat.deepseek.com';
export const DEEPSEEK_URL = 'https://chat.deepseek.com/';
export const TEXTAREA_SELECTOR = 'textarea[placeholder*="DeepSeek"]';
export const MESSAGE_SELECTOR = '.ds-message';
const CONVERSATION_ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

/**
 * Normalize a DeepSeek conversation ID. Accepts a bare UUID or any URL that
 * embeds one (`/a/chat/s/<id>` or full chat URL).
 *
 * Throws ArgumentError when the input does not contain a UUID-shaped id, so
 * `detail` fails before any browser navigation happens.
 */
export function parseDeepSeekConversationId(input) {
    const raw = String(input ?? '').trim();
    if (!raw) {
        throw new ArgumentError('id', 'must be a non-empty conversation ID or URL');
    }
    const urlMatch = raw.match(/\/a\/chat\/s\/([a-f0-9-]+)/i);
    const candidate = urlMatch ? urlMatch[1] : raw;
    if (!CONVERSATION_ID_RE.test(candidate)) {
        throw new ArgumentError(
            'id',
            `not a valid DeepSeek conversation ID (got "${input}"); expected a UUID like "749e6bbd-6a45-4440-beaa-ae5238bf06d8" or a full /a/chat/s/<id> URL`,
        );
    }
    return candidate.toLowerCase();
}

export async function isOnDeepSeek(page) {
    const url = await page.evaluate('window.location.href');
    if (typeof url !== 'string' || !url) return false;
    try {
        const h = new URL(url).hostname;
        return h === 'deepseek.com' || h.endsWith('.deepseek.com');
    } catch {
        return false;
    }
}

export async function ensureOnDeepSeek(page) {
    if (await isOnDeepSeek(page)) return false;
    await page.goto(DEEPSEEK_URL);
    // Wait for the composer textarea instead of a fixed 3 s sleep. On the login
    // page it never mounts; swallow the timeout so callers (status / read /
    // history) can still inspect page state.
    try {
        await page.wait({ selector: TEXTAREA_SELECTOR, timeout: 8 });
    } catch (error) {
        if (pageLifetimeCode(error)) throw error;
        // Login or error page — downstream will see hasTextarea=false / empty results.
    }
    return true;
}

// A mounted composer also exists in restored chats. Check the route and the
// transcript in the same DOM snapshot, including immediately before submission.
const FRESH_COMPOSER = `(location.origin === 'https://${DEEPSEEK_DOMAIN}'
    && location.pathname === '/' && document.querySelectorAll('${TEXTAREA_SELECTOR}').length === 1
    && !document.querySelector('${TEXTAREA_SELECTOR}').value
    && !document.querySelector('${MESSAGE_SELECTOR}'))`;

function freshChatError() {
    return new CommandExecutionError(
        'Could not confirm an empty DeepSeek conversation.',
        'Open a new chat at chat.deepseek.com and check that the composer is empty.',
    );
}

export async function guardDeepSeekDraft(page) {
    const occupied = await page.evaluate(`(() => {
        if (location.origin !== 'https://${DEEPSEEK_DOMAIN}') return false;
        return [...document.querySelectorAll('${TEXTAREA_SELECTOR}')].some(box => !!box.value)
            || !!document.querySelector('[data-streaming="true"],[data-testid="stop-button"]')
            || [...document.querySelectorAll('input[type="file"]')].some(input => input.files.length > 0);
    })()`);
    if (occupied !== false) throw new CommandExecutionError('Cannot confirm an idle DeepSeek composer.',
        'Finish the current generation and save or clear any draft or attachment first.');
}

export async function ensureFreshConversation(page) {
    await guardDeepSeekDraft(page);
    await page.goto(DEEPSEEK_URL);
    try {
        await page.wait({ selector: TEXTAREA_SELECTOR, timeout: 8 });
    } catch (error) {
        if (pageLifetimeCode(error)) throw error;
        throw new CommandExecutionError('DeepSeek composer did not mount within 8 s', 'Check your login at chat.deepseek.com.');
    }
    // The SPA can restore a conversation just after mounting the composer.
    await page.wait(1);
    if (await page.evaluate(FRESH_COMPOSER) !== true) {
        const clicked = await evaluateOnce(page, `(() => {
            if (location.origin !== 'https://${DEEPSEEK_DOMAIN}' || document.querySelector('${TEXTAREA_SELECTOR}')?.value
                || !location.pathname.startsWith('/a/chat/s/')) return false;
            for (const el of document.querySelectorAll('button, [role="button"], a[href="/"], [tabindex="0"], aside div, nav div')) {
                if (el.closest('.ds-message, a[href*="/a/chat/s/"], [hidden], [aria-hidden="true"], [inert], [aria-disabled="true"], :disabled')) continue;
                const label = el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || el.textContent;
                if (!/^(?:开启新对话|開啟新對話|New chat)(?:\\s*(?:⌘|Ctrl\\s*\\+?)\\s*J)?$/i.test(label.trim())) continue;
                el.click();
                return true;
            }
            return false;
        })()`);
        if (clicked !== true) throw freshChatError();
    }
    await page.wait(1);
    if (await page.evaluate(FRESH_COMPOSER) !== true) throw freshChatError();
}

export async function getPageState(page) {
    return page.evaluate(`(() => {
        const url = window.location.href;
        const title = document.title;
        const textarea = document.querySelector('${TEXTAREA_SELECTOR}');
        const avatar = document.querySelector('img[src*="user-avatar"]');
        return {
            url,
            title,
            hasTextarea: !!textarea,
            isLoggedIn: !!avatar,
        };
    })()`);
}

// Mutating a toggle twice restores its previous value. Click once at most,
// then only read the selection from the intended conversation.
async function selectControl(page, route, selector, index, selected) {
    if (index < 0) return { ok: false };
    const script = click => `(() => {
        if (location.origin !== 'https://${DEEPSEEK_DOMAIN}' || location.pathname !== ${JSON.stringify(route)}
            || document.querySelector('${TEXTAREA_SELECTOR}')?.value) return 'changed';
        const control = [...document.querySelectorAll(${JSON.stringify(selector)})]
            .filter(el => !el.closest('.ds-message,[hidden],[aria-hidden="true"],[inert]'))[${index}];
        if (!control) return 'missing';
        const active = control.getAttribute('aria-checked') === 'true' || control.getAttribute('aria-pressed') === 'true'
            || control.classList.contains('ds-toggle-button--selected');
        if (active === ${selected}) return 'ready';
        if (control.matches(':disabled,[aria-disabled="true"]')) return 'disabled';
        if (${click}) control.click();
        return 'waiting';
    })()`;
    let state = await evaluateOnce(page, script(true));
    if (state === 'missing' && !selected) return { ok: true };
    for (let i = 0; state === 'waiting' && i < 8; i++) {
        await page.wait(0.15);
        state = await page.evaluate(script(false));
    }
    return { ok: state === 'ready' };
}

export function selectModel(page, model, route) {
    return selectControl(page, route, 'div[role="radio"]', ['instant', 'expert', 'vision'].indexOf(model), true);
}

export function setFeature(page, feature, enabled, route) {
    return selectControl(page, route, '.ds-toggle-button', ['DeepThink', 'Search'].indexOf(feature), enabled);
}

// Parse thinking response using text as a fallback when DOM-level extraction
// is not available.  Does NOT split on \n\n — that heuristic silently corrupts
// multi-paragraph thinking or multi-paragraph answers.  Instead, everything
// after the header is treated as thinking content, and `response` stays empty
// until the caller provides a DOM-separated answer.
export function parseThinkingResponse(rawText) {
    if (!rawText) return null;

    // Match thinking header patterns: "Thought for X seconds" or "已思考（用时 X 秒）"
    const thinkHeaderMatch = rawText.match(/^(Thought for ([\d.]+) seconds?|已思考（用时 ([\d.]+) 秒）)\s*/);

    if (!thinkHeaderMatch) {
        // No thinking section found, return plain response
        return { response: rawText, thinking: null, thinking_time: null };
    }

    const thinkingTime = thinkHeaderMatch[2] || thinkHeaderMatch[3];
    const afterHeader = rawText.slice(thinkHeaderMatch[0].length);

    // Treat everything after the header as thinking.  The response will be
    // populated by the DOM-level extraction in waitForResponse().
    return {
        response: '',
        thinking: afterHeader.trim(),
        thinking_time: thinkingTime,
    };
}

export async function getVisibleMessages(page) {
    const result = await page.evaluate(`(() => {
        const msgs = document.querySelectorAll('${MESSAGE_SELECTOR}');
        return Array.from(msgs).map(m => {
            // User messages carry an extra hash-class alongside ds-message
            const isUser = m.className.split(/\\s+/).length > 2;
            return {
                Role: isUser ? 'user' : 'assistant',
                Text: (m.innerText || '').trim(),
            };
        }).filter(m => m.Text);
    })()`);
    return Array.isArray(result) ? result : [];
}

export async function getConversationList(page) {
    await ensureOnDeepSeek(page);
    // Expand sidebar if collapsed
    await evaluateOnce(page, `(() => {
        if (document.querySelectorAll('a[href*="/a/chat/s/"]').length === 0) {
            const btn = document.querySelector('div[tabindex="0"][role="button"]');
            if (btn) btn.click();
        }
    })()`);
    for (let attempt = 0; attempt < 5; attempt++) {
        await page.wait(2);
        const items = await page.evaluate(`(() => {
            const items = [];
            const links = document.querySelectorAll('a[href*="/a/chat/s/"]');
            links.forEach((link, i) => {
                const title = (link.innerText || '').trim().split('\\n')[0].trim();
                const href = link.getAttribute('href') || '';
                const idMatch = href.match(/\\/s\\/([a-f0-9-]+)/);
                items.push({
                    Index: i + 1,
                    Id: idMatch ? idMatch[1] : href,
                    Title: title || '(untitled)',
                    Url: 'https://chat.deepseek.com' + href,
                });
            });
            return items;
        })()`);
        if (Array.isArray(items) && items.length > 0) return items;
    }
    return [];
}

/**
 * Pick the URL of the most recent non-pinned conversation, or the first overall
 * if every visible conversation is pinned.
 *
 * Used by `ask` when the workspace was recycled and we need to resume an
 * existing thread instead of opening a new chat. Polls the sidebar for up to
 * 10s and returns null if no conversation links surface in time, so callers
 * can fail fast instead of silently navigating to a fresh page.
 *
 * Pinned detection is text-based on the section header ("置顶" / "Pinned"),
 * because DeepSeek's CSS-module class names are randomized per build.
 */
export async function pickResumeUrl(page) {
    await evaluateOnce(page, `(() => {
        if (document.querySelectorAll('a[href*="/a/chat/s/"]').length === 0) {
            const btn = document.querySelector('div[tabindex="0"][role="button"]');
            if (btn) btn.click();
        }
    })()`);
    for (let attempt = 0; attempt < 5; attempt++) {
        await page.wait(2);
        const url = await page.evaluate(`(() => {
            const links = document.querySelectorAll('a[href*="/a/chat/s/"]');
            if (links.length === 0) return null;
            const PINNED_HEADER = /^\\s*(置\\s*顶|Pinned)\\s*$/i;
            const isPinned = (link) => {
                const section = link.parentElement;
                const header = section && section.firstElementChild;
                if (!header || header === link) return false;
                return PINNED_HEADER.test((header.innerText || header.textContent || '').trim());
            };
            const target = Array.from(links).find(link => !isPinned(link)
                && link.origin === 'https://chat.deepseek.com' && link.pathname.startsWith('/a/chat/s/'));
            return target ? target.origin + target.pathname : null;
        })()`);
        if (url) return url;
    }
    return null;
}

export function parseBoolFlag(value) {
    if (typeof value === 'boolean') return value;
    return String(value ?? '').trim().toLowerCase() === 'true';
}
