import { AuthRequiredError, CliError } from '@jackwener/opencli/errors';

/**
 * JD login / security-verification detection shared by the browser-rendered
 * jd commands (item, search).
 *
 * JD sends an unauthenticated desktop session to passport.jd.com and a flagged
 * session to its risk_handler verification page. Neither page has the target
 * DOM, so an extractor that only looks for products silently returns nothing
 * (#2710). `detectJdGate` runs in the page — callers inject it with
 * `${detectJdGate.toString()}` — and `jdGateError` turns its result into a
 * typed error on the Node side.
 */
export function detectJdGate() {
    const href = location.href;
    const title = document.title || '';
    const bodyText = document.body?.innerText || document.body?.textContent || '';
    // Search terms and return URLs are not evidence of a redirect.
    const { hostname, origin, pathname } = new URL(href);
    const combined = `${title}\n${bodyText}`;
    // Names of products and search terms can mention sliders and security.
    // Prefer a challenge route, a standalone title or an instruction to act.
    const challenge = /^(?:京东验证|安全验证|安全校验|验证中心|captcha)(?:\s*[-_—]\s*京东)?$/i;
    const isLoginPage = hostname === 'passport.jd.com' || hostname === 'plogin.m.jd.com'
        || /\/login\.aspx$/i.test(pathname) || /京东-欢迎登录|京东登录/.test(title);
    const isRateLimited = /访问(?:过于)?频繁|操作(?:过于)?频繁|请求(?:过于)?频繁/.test(combined);
    const hasSecurityChallenge = isRateLimited || hostname === 'safe.jd.com'
        || /\/(?:risk_handler|captcha)(?:\/|$)/i.test(pathname)
        || challenge.test(title.trim()) || challenge.test(bodyText.trim())
        || /(?:请|需要|完成|进行)(?:先|完成|进行)?(?:安全验证|安全校验|滑块验证)|(?:拖动|滑动|移动)滑块|(?:complete|solve) (?:the )?captcha/i.test(bodyText);
    return { href: origin + pathname, title, isLoginPage, isRateLimited, hasSecurityChallenge };
}

function describeLocation(href) {
    try {
        const url = new URL(href);
        return `${url.host}${url.pathname}`;
    }
    catch {
        return String(href || 'unknown page');
    }
}

/**
 * Typed error for a gate reported by `detectJdGate`, or null when the page is
 * neither a login nor a verification page.
 */
export function jdGateError(gate, label) {
    if (gate?.isLoginPage) {
        return new AuthRequiredError('jd.com', `${label} was redirected to the JD login page (${describeLocation(gate.href)})`, 'Run `opencli jd login` (or log in to https://www.jd.com in the browser), then retry.');
    }
    if (gate?.isRateLimited) {
        return new CliError('RATE_LIMITED', `${label} was rate-limited by JD (${describeLocation(gate.href)})`, 'Wait a moment before retrying the JD command.');
    }
    if (gate?.hasSecurityChallenge) {
        return new CliError('SECURITY_BLOCK', `${label} is showing a JD security verification page (${describeLocation(gate.href)})`, 'Open the page in your browser, complete JD verification, then retry.');
    }
    return null;
}

// `gate` is detectJdGate()'s result, passed in because this function is
// serialized into the page and cannot reach module imports there.
export function detectJdPageState(expectedSku, gate) {
    const { href, title, isLoginPage, isRateLimited, hasSecurityChallenge } = gate;
    const hasProductMarker = Boolean(document.querySelector('.product-title, .sku-title, #spec-list, #J-detail, #SPXQ-title, [class*="_gallery_"]'));
    const looksBlocked = isLoginPage || hasSecurityChallenge || isRateLimited;
    const onExpectedItemUrl = href.split(/[?#]/, 1)[0] === `https://item.jd.com/${expectedSku}.html`;
    return {
        href: href.split(/[?#]/, 1)[0],
        title,
        isProductPage: hasProductMarker && onExpectedItemUrl && !looksBlocked,
        hasProductMarker,
        onExpectedItemUrl,
        looksBlocked,
        isLoginPage,
        isRateLimited,
        hasSecurityChallenge,
    };
}
