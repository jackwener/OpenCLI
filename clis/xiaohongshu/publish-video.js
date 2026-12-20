/**
 * Xiaohongshu 视频笔记 publisher — creator center UI automation.
 *
 * Topics are only accepted when the resulting topic chip text equals the
 * requested name; wrong auto-suggestions are removed and retried with
 * ArrowDown, and a topic that never matches aborts the publish instead of
 * silently attaching a different one. The topics share one line at the end of
 * the body, as they do for image notes. Shared field filling, upload, submit
 * and verification live in publish-helpers.js.
 *
 * --cover applies a custom cover through 「编辑封面」 → 「上传封面图片」 →
 * 「完成」 (live-verified 2026-11-09; the 2026-11-06 note claiming the entry
 * was gone no longer holds). --declaration ai sets 「笔记含AI合成内容」.
 * Both fail closed: a requested cover/declaration that cannot be applied
 * aborts the publish instead of silently posting without it.
 *
 * Usage:
 *   opencli xiaohongshu publish-video --title "标题(20字内)" "正文内容" \
 *     --video /path/to/video.mp4 \
 *     [--cover /path/to/cover-3x4.png] \
 *     [--topics 中式梦核,梦核,怀旧] \
 *     [--declaration ai] \
 *     [--draft]
 */

import * as path from 'node:path';
import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
    BODY_SELECTORS,
    COVER_ACCEPTED_MIMES,
    COVER_MAX_BYTES,
    TITLE_SELECTORS,
    TOPIC_ENTITY_MAX_WAIT_MS,
    TOPIC_SUGGESTION_POLL_MS,
    assertTopicsOnSingleLine,
    fillField,
    focusBodyEnd,
    invokePublishAction,
    pickTopicSuggestion,
    readSaveMarkerText,
    selectDeclaration,
    startTopicEntry,
    uploadCover,
    uploadFiles,
    unwrapBrowserResult,
    validateMediaFile,
    waitForVideoReady,
    verifyPublishSuccess,
} from './publish-helpers.js';

/**
 * The video composer's body is the tiptap editor, kept as a last resort after
 * the selectors the image composer already uses.
 */
const VIDEO_BODY_SELECTORS = [...BODY_SELECTORS, '.tiptap.ProseMirror'];

const PUBLISH_VIDEO_URL = 'https://creator.xiaohongshu.com/publish/publish?from=menu_left&target=video';
const MAX_TITLE_LEN = 20;
const VIDEO_MAX_BYTES = 300 * 1024 * 1024;
const VIDEO_ACCEPTED_MIMES = ['video/mp4', 'video/quicktime'];

/** Discover the video-accepting file input on the publish page. */
async function videoInputSelector(page) {
    return unwrapBrowserResult(await page.evaluate(`
      (() => {
        const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
        const byAccept = inputs.find((inp) => {
          const acc = (inp.getAttribute('accept') || '').toLowerCase();
          return acc.includes('video') || acc.includes('.mp4') || acc.includes('.mov');
        });
        if (byAccept) {
          byAccept.setAttribute('data-opencli-video-input', '1');
          return 'input[data-opencli-video-input="1"]';
        }
        return inputs.length ? 'input[type="file"]' : null;
      })()
    `));
}

function normalizeTopicName(raw) {
    return String(raw || '')
        .replace(/^#/, '')
        .replace(/\[话题\]#?/g, '')
        .replace(/\s+/g, '')
        .trim();
}

export function buildReadTopicNamesScript(selectors = VIDEO_BODY_SELECTORS) {
    return `
      (selectors => {
        const editor = selectors
          .map(sel => Array.from(document.querySelectorAll(sel)))
          .flat()
          .find(node => node && node.offsetParent !== null && node.isContentEditable);
        if (!editor) return [];
        const chips = Array.from(editor.querySelectorAll('.tiptap-topic, a[data-topic]'))
          .map(el => el.textContent || '');
        const text = editor.innerText || editor.textContent || '';
        // Text-form topics render as "#<name>[话题]"; match on the whole text
        // (splitting on '#' first would eat the marker's trailing '#').
        const markers = [];
        const pattern = /#([^#\\s[\\]]+)\\[话题\\]/g;
        let match;
        while ((match = pattern.exec(text)) !== null) markers.push(match[1].trim());
        return chips.concat(markers);
      })(${JSON.stringify(selectors)})
    `;
}

/** Topic names as the body editor renders them: chip elements plus "#name[话题]" text markers. */
async function readTopicNames(page) {
    const names = unwrapBrowserResult(await page.evaluate(buildReadTopicNamesScript(VIDEO_BODY_SELECTORS)));
    // Keep the rendered spacing: the single-line check looks these names up
    // in the editor text verbatim.
    return Array.isArray(names)
        ? names.map((name) => String(name || '').replace(/^#/, '').replace(/\[话题\]#?/g, '').trim()).filter(Boolean)
        : [];
}

async function deleteLastTopic(page) {
    return unwrapBrowserResult(await page.evaluate(`
      (selectors => {
        const editor = selectors
          .map(sel => Array.from(document.querySelectorAll(sel)))
          .flat()
          .find(node => node && node.offsetParent !== null && node.isContentEditable);
        if (!editor) return false;
        const nodes = editor.querySelectorAll('.tiptap-topic, a[data-topic]');
        const el = nodes[nodes.length - 1];
        if (!el) return false;
        editor.focus();
        const range = document.createRange();
        range.selectNode(el);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        return document.execCommand('delete');
      })(${JSON.stringify(VIDEO_BODY_SELECTORS)})
    `));
}

/** Type "#<topic>" at the end of the body. A retry after a deleted wrong chip continues on the same line. */
async function typeTopicQuery(page, topic, isFirst, needsSeparator) {
    const focused = await focusBodyEnd(page, VIDEO_BODY_SELECTORS);
    if (!focused) {
        throw new CommandExecutionError(`Could not attach topic "${topic}": body editor not found`);
    }
    if (needsSeparator) {
        await startTopicEntry(page, topic, isFirst);
    }
    await page.insertText(`#${topic}`);
    await page.wait({ time: 1.2 });
}

/**
 * Add topics, accepting only a suggestion whose resulting chip equals the
 * requested name. The suggestion dropdown lives in a closed shadow root, so
 * its items cannot be enumerated; XHS highlights the first match, Enter
 * accepts it, and a wrong chip is deleted and retried one ArrowDown step
 * further. A topic that never matches fails the whole publish — publishing
 * under a different topic is not a fallback. Like publish.js, the topics share
 * one line at the end of the body.
 */
async function addTopics(page, topics) {
    const attached = [];
    for (const topic of topics) {
        const want = normalizeTopicName(topic);
        const countNamed = (names) => names.filter((name) => normalizeTopicName(name) === want).length;
        const before = await readTopicNames(page);
        const beforeMatches = countNamed(before);
        let separated = false;
        let matched = null;
        for (let attempt = 0; attempt < 5 && !matched; attempt += 1) {
            await typeTopicQuery(page, topic, attached.length === 0, !separated);
            separated = true;
            if (attempt === 0) {
                const suggestion = await pickTopicSuggestion(page, topic);
                if (suggestion.clicked) {
                    const entityAttempts = Math.ceil(TOPIC_ENTITY_MAX_WAIT_MS / TOPIC_SUGGESTION_POLL_MS);
                    for (let poll = 0; poll < entityAttempts; poll += 1) {
                        await page.wait({ time: TOPIC_SUGGESTION_POLL_MS / 1_000 });
                        const after = await readTopicNames(page);
                        if (countNamed(after) > beforeMatches) {
                            matched = after.find((name) => normalizeTopicName(name) === want);
                            break;
                        }
                    }
                    if (!matched) {
                        throw new CommandExecutionError(
                            `Topic "${topic}" could not be attached with an exact name match after clicking suggestion. Refusing to publish.`,
                        );
                    }
                    continue;
                }
                if (suggestion.count > 0) {
                    throw new CommandExecutionError(
                        `Topic "${topic}" could not be attached with an exact name match (saw: ${suggestion.names.join(' ')}). Refusing to publish.`,
                    );
                }
            }
            for (let down = 0; down < attempt; down += 1) {
                if (typeof page.pressKey === 'function') {
                    await page.pressKey('ArrowDown');
                    await page.wait({ time: 0.15 });
                }
            }
            if (typeof page.pressKey === 'function') {
                await page.pressKey('Enter');
            }
            await page.wait({ time: 0.7 });
            const after = await readTopicNames(page);
            if (countNamed(after) > beforeMatches) {
                matched = after.find((name) => normalizeTopicName(name) === want);
                continue;
            }
            if (after.length <= before.length) {
                // No suggestion was accepted: erase the typed query and stop.
                if (typeof page.pressKey === 'function') {
                    for (let i = 0; i < topic.length + 2; i += 1) {
                        await page.pressKey('Backspace');
                    }
                }
                break;
            }
            // A differently named chip was accepted: remove it before retrying.
            const deleted = await deleteLastTopic(page);
            if (!deleted) {
                throw new CommandExecutionError(
                    `Topic "${topic}" was auto-selected as a different name and could not be removed. Refusing to publish.`,
                );
            }
            const check = await readTopicNames(page);
            if (check.length >= after.length) {
                throw new CommandExecutionError(
                    `Topic "${topic}" could not be cleaned up before retry. Refusing to publish.`,
                );
            }
        }
        if (!matched) {
            throw new CommandExecutionError(
                `Topic "${topic}" could not be attached with an exact name match. Refusing to publish.`,
            );
        }
        attached.push(matched);
    }
    await assertTopicsOnSingleLine(page, attached, VIDEO_BODY_SELECTORS);
    return attached;
}

cli({
    site: 'xiaohongshu',
    name: 'publish-video',
    access: 'write',
    description: '小红书发布视频笔记 (creator center UI automation)',
    domain: 'creator.xiaohongshu.com',
    strategy: Strategy.COOKIE,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'content', required: true, positional: true, help: '笔记正文' },
        { name: 'title', required: true, help: '笔记标题 (最多20字)' },
        { name: 'video', required: true, help: '视频文件路径 (.mp4/.mov，视频内容以文件实际类型校验)' },
        { name: 'topics', required: false, help: '话题标签，逗号分隔，不含 # 号；无法精确匹配时整体失败' },
        { name: 'cover', required: false, help: '自定义封面图片路径 (.png/.jpg)，上传失败即中止发布' },
        { name: 'declaration', required: false, help: '内容类型声明：ai = 笔记含AI合成内容' },
        { name: 'draft', type: 'bool', default: false, help: '保存为草稿，不直接发布' },
    ],
    columns: ['status', 'detail'],
    func: async (page, kwargs) => {
        if (!page) throw new CommandExecutionError('Browser page required');
        // ── Validate everything before touching the account page ──────────────
        const title = String(kwargs.title ?? '').trim();
        if (!title) throw new ArgumentError('--title is required');
        if (title.length > MAX_TITLE_LEN) {
            throw new ArgumentError(`小红书标题限 ${MAX_TITLE_LEN} 字以内（当前 ${title.length} 字）`);
        }
        const video = validateMediaFile(kwargs.video, {
            accepted: VIDEO_ACCEPTED_MIMES,
            maxBytes: VIDEO_MAX_BYTES,
            label: 'Video',
        });
        const topics = String(kwargs.topics ?? '')
            .split(',')
            .map((topic) => topic.trim())
            .filter(Boolean);
        // Each topic is typed as "#<topic>", so a name carrying its own "#"
        // could never match exactly; refuse it before touching the account.
        const markedTopic = topics.find((topic) => topic.includes('#'));
        if (markedTopic) {
            throw new ArgumentError(`Topic "${markedTopic}" must not contain "#"; pass the topic name only.`);
        }
        const cover = kwargs.cover
            ? validateMediaFile(kwargs.cover, {
                accepted: COVER_ACCEPTED_MIMES,
                maxBytes: COVER_MAX_BYTES,
                label: 'Cover',
            })
            : null;
        const declaration = kwargs.declaration ? String(kwargs.declaration).trim().toLowerCase() : '';
        if (declaration && declaration !== 'ai') {
            throw new ArgumentError(`Unsupported --declaration value: ${kwargs.declaration}. Only "ai" is supported.`);
        }
        const isDraft = Boolean(kwargs.draft);

        await page.goto(PUBLISH_VIDEO_URL);
        await page.wait({ time: 3 });

        const currentUrl = String(unwrapBrowserResult(await page.evaluate('() => location.href')) || '');
        if (/\/login|passport|signin/i.test(currentUrl) || (currentUrl && !currentUrl.includes('creator.xiaohongshu.com'))) {
            throw new AuthRequiredError('creator.xiaohongshu.com', 'Run: opencli xiaohongshu login');
        }

        const inputSel = await videoInputSelector(page);
        if (!inputSel) {
            throw new CommandExecutionError('No video file input found on creator.xiaohongshu.com/publish/publish');
        }
        const injected = await uploadFiles(page, [video.absPath], inputSel);
        if (!injected?.ok) {
            throw new CommandExecutionError(`Video upload failed: ${injected?.error || 'unknown'}. Nothing was published.`);
        }
        await waitForVideoReady(page);

        if (cover) {
            await uploadCover(page, cover.absPath);
        }

        await fillField(page, TITLE_SELECTORS, title, 'title');
        await page.wait({ time: 0.5 });
        await fillField(page, VIDEO_BODY_SELECTORS, String(kwargs.content ?? '').trim(), 'content');
        await page.wait({ time: 0.5 });

        const addedTopics = topics.length ? await addTopics(page, topics) : [];
        if (declaration) {
            await selectDeclaration(page, declaration);
        }

        const actionLabels = isDraft ? ['暂存离开', '存草稿'] : ['发布', '发布笔记'];
        const outcomeMarkers = isDraft ? ['草稿已保存', '暂存成功', '保存成功', '保存于'] : ['发布成功'];
        const beforeSaveText = await readSaveMarkerText(page, outcomeMarkers);
        const invoked = await invokePublishAction(page, isDraft, actionLabels);
        if (!invoked?.ok) {
            const viaClause = invoked?.via ? ` (via=${invoked.via})` : '';
            const lastMethodClause = invoked?.lastMethodError ? `, lastMethodError=${invoked.lastMethodError}` : '';
            throw new CommandExecutionError(`Could not trigger "${actionLabels[0]}" action${viaClause}${lastMethodClause}.`);
        }
        const { successMsg } = await verifyPublishSuccess(page, isDraft, { beforeSaveText });

        return [
            {
                status: `✅ ${isDraft ? '暂存成功' : '发布成功'}`,
                detail: [
                    `"${title}"`,
                    path.basename(video.absPath),
                    addedTopics.length ? `话题: ${addedTopics.join(' ')}` : '',
                    cover ? `封面:${path.basename(cover.absPath)}` : '',
                    declaration ? `声明:${declaration}` : '',
                    successMsg || '',
                ].filter(Boolean).join(' · '),
            },
        ];
    },
});
