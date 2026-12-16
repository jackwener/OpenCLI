import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { evaluateOnce } from '@jackwener/opencli/browser/utils';
import { unwrapBrowserResult } from '../_shared/search-adapter.js';
import { ArgumentError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';

/**
 * Public read-only Twitter web bearer token used by the GraphQL endpoints we
 * call from the page context. This is the same token the Twitter web app
 * itself uses; centralising it here keeps the 12+ GraphQL adapters from
 * drifting when X rotates the value.
 */
export const TWITTER_BEARER_TOKEN = 'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

/** File-input selector used by the X /compose/post route for both posts and replies. */
export const COMPOSER_FILE_INPUT_SELECTOR = 'input[type="file"][data-testid="fileInput"]';

/** Image formats the X composer accepts. */
export const SUPPORTED_IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);

/** 20 MB hard cap. Twitter allows ~5MB images / 15MB GIFs; 20MB is a safety net. */
export const MAX_IMAGE_SIZE_BYTES = 20 * 1024 * 1024;
/** Maximum images X allows per post or reply. */
export const MAX_COMPOSER_IMAGES = 4;
const MEDIA_UPLOAD_POLL_MS = 500;
const MEDIA_UPLOAD_TIMEOUT_MS = 30_000;

const CONTENT_TYPE_TO_EXTENSION = {
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/webp': '.webp',
};

/**
 * Validate a single image path. Throws {@link ArgumentError} on bad input
 * (typed input failure surfaces before any browser interaction).
 *
 * @param {string} imagePath - Local filesystem path, may be relative.
 * @returns {string} Absolute resolved path.
 */
export function resolveImagePath(imagePath) {
    const absPath = path.resolve(imagePath);
    const ext = path.extname(absPath).toLowerCase();
    if (!SUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
        throw new ArgumentError(`Unsupported image format "${ext}". Supported: jpg, jpeg, png, gif, webp`);
    }
    const stat = fs.statSync(absPath, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size === 0) throw new ArgumentError(`Not a valid file: ${absPath}`);
    if (stat.size > MAX_IMAGE_SIZE_BYTES) {
        throw new ArgumentError(`Image too large: ${(stat.size / 1024 / 1024).toFixed(1)} MB (max ${MAX_IMAGE_SIZE_BYTES / 1024 / 1024} MB)`);
    }
    return absPath;
}

export function resolveImagePaths(rawImages) {
    const paths = String(rawImages).split(',').map(part => part.trim());
    if (paths.some(part => !part)) throw new ArgumentError('Each entry in --images must be a non-empty image path.');
    if (paths.length > MAX_COMPOSER_IMAGES) {
        throw new ArgumentError(`Too many images: ${paths.length} (max ${MAX_COMPOSER_IMAGES})`);
    }
    return paths.map(resolveImagePath);
}

/**
 * Resolve the file extension to use when persisting a remote image: prefer
 * Content-Type, fall back to URL pathname.
 */
export function resolveImageExtension(url, contentType) {
    const normalizedContentType = (contentType || '').split(';')[0].trim().toLowerCase();
    if (normalizedContentType && CONTENT_TYPE_TO_EXTENSION[normalizedContentType]) {
        return CONTENT_TYPE_TO_EXTENSION[normalizedContentType];
    }
    try {
        const pathname = new URL(url).pathname;
        const ext = path.extname(pathname).toLowerCase();
        if (SUPPORTED_IMAGE_EXTENSIONS.has(ext))
            return ext;
    } catch {
        // Fall through to the final error below.
    }
    throw new ArgumentError(
        `Unsupported remote image format "${normalizedContentType || 'unknown'}". Supported: jpg, jpeg, png, gif, webp`,
    );
}

/**
 * Download a remote image to a per-call tmp directory. Returns the absolute
 * path on success. Caller owns the tmp dir and must clean it up. Throws
 * {@link ArgumentError} on bad input or download failure.
 *
 * @returns {Promise<{ absPath: string, cleanupDir: string }>}
 */
export async function downloadRemoteImage(imageUrl) {
    let parsed;
    try {
        parsed = new URL(imageUrl);
    } catch {
        throw new ArgumentError(`Invalid image URL: ${imageUrl}`);
    }
    if (!/^https?:$/.test(parsed.protocol)) {
        throw new ArgumentError(`Unsupported image URL protocol: ${parsed.protocol}`);
    }
    const response = await fetch(imageUrl);
    if (!response.ok) {
        throw new ArgumentError(`Image download failed: HTTP ${response.status}`);
    }
    const contentLength = Number(response.headers.get('content-length') || '0');
    if (contentLength > MAX_IMAGE_SIZE_BYTES) {
        throw new ArgumentError(`Image too large: ${(contentLength / 1024 / 1024).toFixed(1)} MB (max ${MAX_IMAGE_SIZE_BYTES / 1024 / 1024} MB)`);
    }
    const ext = resolveImageExtension(imageUrl, response.headers.get('content-type'));
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.byteLength || buffer.byteLength > MAX_IMAGE_SIZE_BYTES) {
        throw new ArgumentError(`Invalid image size: ${buffer.byteLength} bytes (max ${MAX_IMAGE_SIZE_BYTES})`);
    }
    const cleanupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-twitter-'));
    const absPath = path.join(cleanupDir, `image${ext}`);
    try {
        fs.writeFileSync(absPath, buffer);
        return { absPath, cleanupDir };
    } catch {
        fs.rmSync(cleanupDir, { recursive: true, force: true });
        throw new CommandExecutionError('Could not save the remote image.', 'Check temporary directory permissions and free space.');
    }
}

function getImageMimeType(absImagePath) {
    const ext = path.extname(absImagePath).toLowerCase();
    if (ext === '.png') return 'image/png';
    if (ext === '.gif') return 'image/gif';
    if (ext === '.webp') return 'image/webp';
    return 'image/jpeg';
}

export async function attachComposerImages(page, absImagePaths, fileInputSelector = COMPOSER_FILE_INPUT_SELECTOR) {
    if (!Array.isArray(absImagePaths) || !absImagePaths.length || absImagePaths.length > MAX_COMPOSER_IMAGES) {
        throw new ArgumentError('Provide one to four image paths.');
    }
    let uploaded = false;
    if (page.setFileInput) {
        try {
            await page.setFileInput(absImagePaths, fileInputSelector);
            uploaded = true;
        } catch (err) {
            if (!isRecoverableFileInputError(err)) throw err;
        }
    }
    if (!uploaded) {
        const files = absImagePaths.map(file => ({
            name: path.basename(file),
            mimeType: getImageMimeType(file),
            base64: fs.readFileSync(file).toString('base64'),
        }));
        const upload = unwrapBrowserResult(await evaluateOnce(page, `(() => {
        const inputs = document.querySelectorAll(${JSON.stringify(fileInputSelector)});
        if (inputs.length !== 1) return { ok: false, error: 'Could not identify the file input.' };
        const input = inputs[0];
        const dt = new DataTransfer();
        for (const file of ${JSON.stringify(files)}) {
          const binary = atob(file.base64);
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          const blob = new Blob([bytes], { type: file.mimeType });
          dt.items.add(new File([blob], file.name, { type: file.mimeType }));
        }

        input.files = dt.files;
        if (input.files?.length !== ${absImagePaths.length}) return { ok: false, error: 'Could not assign files to input' };
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true };
      })()`));
        if (upload?.ok !== true) throw new CommandExecutionError(upload?.error || 'Could not attach the requested images.', 'Check the active X composer.');
    }
    const state = await waitForComposerMediaReady(page, absImagePaths.length, fileInputSelector);
    if (state?.ok !== true || state.previewCount !== absImagePaths.length) {
        throw new TimeoutError('twitter image upload', MEDIA_UPLOAD_TIMEOUT_MS / 1000, 'Image upload timed out. Check the composer previews before trying again.');
    }
}

export function isRecoverableFileInputError(error) {
    if (error?.code != null) return false;
    const msg = error instanceof Error ? error.message : String(error);
    return /^(?:unknown action(?:: set-?file-?input)?|(?:set-?file-?input )?not supported)$|^(?:NotAllowedError|ProtocolError): not[-\s]?allowed|fileChooserOpened not received within \d+s/i.test(msg);
}

/** Run inside the composer. An image and its group/preview wrapper are one attachment. */
export function composerMediaState(root) {
    const attachments = '[data-testid="attachments"], [data-testid="media-upload-preview"]';
    const previews = Array.from(root.querySelectorAll('img, video')).filter(el =>
        !el.closest('article,[data-testid="quoteTweet"],[data-testid="card.wrapper"],[hidden],[aria-hidden="true"]')
        && (el.closest(attachments) || el.getAttribute('src')?.startsWith('blob:')));
    const count = new Set(previews.map(el => el.closest('[data-testid="media-upload-preview"],[data-testid="tweetPhoto"]') || el)).size;
    const busy = !!root.querySelector('[data-testid="attachments"] [role="progressbar"], [data-testid="attachments"][aria-busy="true"], [data-testid="media-upload-preview"] [role="progressbar"]');
    return { count, busy };
}

export async function waitForComposerMediaReady(page, expectedCount, inputSelector = COMPOSER_FILE_INPUT_SELECTOR) {
    return unwrapBrowserResult(await page.evaluate(`(async () => {
        const expected = ${JSON.stringify(expectedCount)};
        const mediaState = (${composerMediaState.toString()});
        for (let i = 0; i < ${MEDIA_UPLOAD_TIMEOUT_MS / MEDIA_UPLOAD_POLL_MS}; i++) {
            await new Promise(resolve => setTimeout(resolve, ${MEDIA_UPLOAD_POLL_MS}));
            const inputs = document.querySelectorAll(${JSON.stringify(inputSelector)});
            if (inputs.length !== 1) continue;
            const root = inputs[0].closest('[role="dialog"], form, [data-testid="primaryColumn"]');
            if (!root) continue;
            const { count, busy } = mediaState(root);
            if (!busy && count === expected) return { ok: true, previewCount: count };
        }
        return { ok: false };
    })()`));
}

// ── Engagement scoring (P3) ────────────────────────────────────────────
//
// Used by tweet-shaped read commands (search / timeline / likes / bookmarks /
// list-tweets / tweets / thread). Lets callers ask for the top-N tweets by
// weighted engagement instead of chronological order, so an agent skimming a
// noisy timeline can surface the actually-interesting tweets first.
//
// The weights bias toward "active engagement": bookmarks > retweets > replies
// > likes > views. Views are log-dampened because they often dwarf all other
// signals by 2–4 orders of magnitude on viral tweets and would otherwise
// drown out the active signals.
//
// Pure synchronous — exported via __test__ for unit coverage. Missing fields
// (some adapters don't surface views/replies/bookmarks) coerce to 0 so the
// formula stays well-defined across every read command's row shape.

const ENGAGEMENT_WEIGHTS = Object.freeze({
    likes: 1,
    retweets: 3,
    replies: 2,
    bookmarks: 5,
    viewsLog: 0.5,
});

/**
 * Compute the weighted engagement score for a tweet-shaped row.
 *
 * Formula: likes×1 + retweets×3 + replies×2 + bookmarks×5 + log10(views+1)×0.5
 *
 * - String fields (e.g. views: '12345') are coerced via Number(); non-numeric
 *   strings become 0 instead of NaN-poisoning the score.
 * - log10(views+1) so views=0 maps to 0 (not -Infinity).
 * - Missing fields default to 0 — search returns no `replies`/`bookmarks`,
 *   bookmarks returns no `views`/`replies`, etc.
 *
 * @param {Record<string, unknown>} row
 * @returns {number} Score, rounded to 2 decimals for stable test fixtures.
 */
export function computeEngagementScore(row) {
    if (!row || typeof row !== 'object') return 0;
    const num = (key) => {
        const raw = row[key];
        if (raw === undefined || raw === null) return 0;
        const n = Number(raw);
        return Number.isFinite(n) ? Math.max(0, n) : 0;
    };
    const score
        = num('likes') * ENGAGEMENT_WEIGHTS.likes
        + num('retweets') * ENGAGEMENT_WEIGHTS.retweets
        + num('replies') * ENGAGEMENT_WEIGHTS.replies
        + num('bookmarks') * ENGAGEMENT_WEIGHTS.bookmarks
        + Math.log10(num('views') + 1) * ENGAGEMENT_WEIGHTS.viewsLog;
    return Math.round(score * 100) / 100;
}

/**
 * Apply --top-by-engagement post-processing. When `topN > 0` the rows are
 * sorted DESCENDING by computeEngagementScore() and trimmed to the top N.
 * When `topN <= 0` (the default), rows are returned unchanged so adapters
 * that don't pass the flag stay backward compatible.
 *
 * Stable for ties: rows with the same score retain their original order
 * (Array.prototype.sort is guaranteed stable in V8 since 2018).
 *
 * @param {Array<Record<string, unknown>>} rows
 * @param {number} topN
 * @returns {Array<Record<string, unknown>>}
 */
export function applyTopByEngagement(rows, topN) {
    if (!Array.isArray(rows) || rows.length === 0) return rows;
    const n = Number(topN);
    if (!Number.isFinite(n) || n <= 0) return rows;
    return rows
        .map((row, idx) => ({ row, idx, score: computeEngagementScore(row) }))
        .sort((a, b) => b.score - a.score || a.idx - b.idx)
        .slice(0, Math.floor(n))
        .map(entry => entry.row);
}

export function buildTwitterToastClassifierSource(excludeTweetId = null) {
    return `
        const __twToastExcludeId = ${JSON.stringify(excludeTweetId ? String(excludeTweetId) : null)};
        const statusUrl = (root) => {
            if (!root || typeof root.querySelectorAll !== 'function') return {};
            const links = Array.from(root.querySelectorAll('a[href*="/status/"]'));
            for (const link of links) {
                const href = link.href || link.getAttribute('href') || '';
                if (!href) continue;
                try {
                    const url = new URL(href, window.location.origin);
                    const hostname = url.hostname.toLowerCase().replace(/^www\\./, '');
                    if (url.protocol !== 'https:' || url.username || url.password || url.port
                        || !['x.com', 'twitter.com', 'mobile.twitter.com'].includes(hostname)) continue;
                    const match = url.pathname.match(/^\\/([^/]+)\\/status\\/(\\d+)\\/?$/);
                    if (!match) continue;
                    if (__twToastExcludeId && match[2] === __twToastExcludeId) continue;
                    return { url: url.href, id: match[2] };
                } catch {}
            }
            return {};
        };
        // Check error toasts BEFORE success signals so "Your post was not sent" can never match success.
        const __twToastErrorRe = /failed|error|try again|not sent|not posted|could not|something went wrong|发送失败|发布失败|无法发送|无法发布|请重试|出错|發送失敗|發布失敗|送信できません|投稿できません|전송할 수 없|не удалось|ошибка|повторите|nicht gesendet|fehlgeschlagen|impossible d['’]envoyer|échec|no se pudo|errore|não foi possível|gönderilemedi/i;
        const __twToastSuccessRe = /your post was sent|your tweet was sent|your reply was sent|post sent|tweet sent|posted successfully|已发送|已发布|已发出|发布成功|发送成功|已傳送|已發佈|ポストを送信|ツイートを送信|返信を送信|게시물이 전송|답글이 전송|пост отправлен|твит отправлен|ответ отправлен|опубликован|post wurde gesendet|tweet wurde gesendet|antwort wurde gesendet|votre post a été envoyé|votre réponse a été envoyée|se envió tu post|se envió tu respuesta|seu post foi enviado|sua resposta foi enviada|il tuo post è stato inviato|gönderin paylaşıldı/i;
        const __twClassifySubmitToasts = (toasts) => {
            const errorToast = toasts.find((el) => __twToastErrorRe.test(el.textContent || ''));
            if (errorToast) return { kind: 'error', message: (errorToast.textContent || '').trim() };
            // Generic alerts can also be mentions. Only the dedicated X toast
            // can confirm by permalink alone, across interface languages.
            for (const toast of toasts) {
                if (!toast.matches('[data-testid="toast"]')) continue;
                const status = statusUrl(toast);
                if (status.url) return { kind: 'success', ...status };
            }
            const successToast = toasts.find((el) => __twToastSuccessRe.test(el.textContent || ''));
            if (successToast) return { kind: 'success', ...statusUrl(successToast) };
            return null;
        };
    `;
}

export const __test__ = {
    resolveImagePath,
    resolveImageExtension,
    downloadRemoteImage,
    attachComposerImages,
    resolveImagePaths,
    isRecoverableFileInputError,
    waitForComposerMediaReady,
    computeEngagementScore,
    applyTopByEngagement,
    buildTwitterToastClassifierSource,
    ENGAGEMENT_WEIGHTS,
};
