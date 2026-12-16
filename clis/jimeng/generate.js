import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CliError, CommandExecutionError } from '@jackwener/opencli/errors';
import { evaluateOnce } from '@jackwener/opencli/browser/utils';

// This function runs in the page. Never replay it after a transport interruption.
async function generate(prompt, waitSec) {
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const unique = selector => {
        const nodes = [...document.querySelectorAll(selector)].filter(el =>
            !el.closest('[hidden], [aria-hidden=true]') && el.getClientRects().length);
        return nodes.length === 1 ? nodes[0] : null;
    };
    const button = () => unique('.lv-btn.lv-btn-primary[class*="circle"]');
    const busy = btn => btn?.getAttribute('aria-busy') === 'true'
        || /生成中|正在生成|generating/i.test(btn?.textContent || '')
        || [...document.querySelectorAll('[role=status], [aria-live]')].some(el =>
            el.getClientRects().length && /生成中|正在生成|generating/i.test(el.textContent || ''));
    const images = () => [...document.querySelectorAll('img[src*="dreamina-sign"], img[src*="tb4s082cfz"]')]
        .filter(img => img.getClientRects().length)
        .map(img => img.currentSrc || img.src).filter(url => url.startsWith('https://'));
    // A refreshed query string on an existing thumbnail is not a new asset.
    const key = url => url.split(/[?#]/, 1)[0];
    const route = location.href;
    if (location.origin !== 'https://jimeng.jianying.com' || location.pathname !== '/ai-tool/generate'
        || new URL(route).searchParams.get('type') !== 'image') return { error: 'Expected the Jimeng image workspace' };
    const editor = unique('[contenteditable="true"]');
    const submit = button();
    if (!editor || !submit) return { error: 'Expected one prompt editor and one generation button' };
    if (busy(submit) || editor.textContent.trim()) return { error: 'Generation is busy or the editor has a draft' };
    editor.focus();
    await sleep(200);
    if (location.href !== route || !editor.isConnected || editor.textContent.trim()) return { error: 'The editor changed before input' };
    editor.textContent = prompt;
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
    await sleep(500);
    if (location.href !== route || !editor.isConnected || editor.textContent !== prompt || button() !== submit
        || busy(submit) || submit.matches(':disabled, [aria-disabled=true]')) {
        return { error: 'Prompt or generation button was not ready' };
    }

    const previous = new Set(images().map(key));
    submit.click();
    const deadline = Date.now() + waitSec * 1000;
    let candidate;
    while (Date.now() < deadline) {
        await sleep(Math.min(400, deadline - Date.now()));
        if (location.href !== route) return { pending: true };
        const current = button();
        if (!current || busy(current)) {
            candidate = undefined;
            continue;
        }
        // The feed reuses image nodes. Only accept a stable new prefix, never
        // older entries appended as the user scrolls through the history.
        const fresh = new Map();
        for (const url of images()) {
            const id = key(url);
            if (previous.has(id)) break;
            fresh.set(id, url);
        }
        const ids = JSON.stringify([...fresh.keys()]);
        if (fresh.size && candidate === ids) return { urls: [...fresh.values()] };
        candidate = ids;
    }
    return { pending: true };
}

cli({
    site: 'jimeng',
    name: 'generate',
    access: 'write',
    description: '即梦AI 文生图 — 使用页面当前模型生成图片',
    domain: 'jimeng.jianying.com',
    strategy: Strategy.COOKIE,
    browser: true,
    navigateBefore: 'https://jimeng.jianying.com/ai-tool/generate?type=image&workspace=0',
    args: [
        { name: 'prompt', type: 'string', required: true, positional: true, help: '图片描述 prompt' },
        { name: 'model', type: 'string', help: '暂不支持切换模型，请在页面中选择后省略此参数' },
        { name: 'wait', type: 'int', default: 40, help: '等待生成完成的秒数' },
    ],
    columns: ['status', 'prompt', 'image_count', 'image_urls'],
    func: async (page, args) => {
        const prompt = String(args.prompt ?? '');
        if (!prompt.trim()) throw new ArgumentError('A non-empty prompt is required.');
        if (args.model != null) throw new ArgumentError('Model selection is unavailable.', 'Select the model in Jimeng and omit --model.');
        const wait = Number(args.wait ?? 40);
        if (!Number.isSafeInteger(wait) || wait < 1) throw new ArgumentError('--wait must be a positive integer.');
        await page.wait({ selector: '[contenteditable="true"]', timeout: 10 });
        const result = await evaluateOnce(page, `(${generate.toString()})(${JSON.stringify(prompt)}, ${wait})`).catch(() => null);
        if (result?.error) throw new CommandExecutionError(result.error, 'Inspect the Jimeng editor. No generation was submitted.');
        if (!result?.urls?.length) {
            throw new CliError('command_result_unknown', 'Could not confirm a completed image in the requested workspace.',
                'Check Jimeng history before submitting again. The generation may still be running.');
        }
        return [{ status: 'success', prompt: prompt.slice(0, 80), image_count: result.urls.length, image_urls: result.urls.join('\n') }];
    },
});
