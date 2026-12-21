/**
 * Shared helpers for Xiaohongshu publisher commands (publish.js image notes,
 * publish-video.js video notes): field filling, file upload, topic typing
 * primitives, and the publish/draft submission and success reading used by the
 * creator center.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { evaluateOnce } from '@jackwener/opencli/browser/utils';

/**
 * XHS creator center wraps the publish/save button in an `<xhs-publish-btn>`
 * web component backed by a CLOSED shadow root. Host-level `.click()` does
 * not dispatch into the internal handler. Invoke these instance methods on
 * the host element to trigger publish / save-draft directly (#1606).
 */
export const PUBLISH_METHOD_NAMES = ['_onPublish', 'onPublish', '_onSubmit', '_handlePublish'];

export const DRAFT_METHOD_NAMES = ['_onSave', '_onSaveDraft', '_onDraft'];

/** Selectors for the title field, ordered by priority across current UI variants. */
export const TITLE_SELECTORS = [
    // Some creator-center variants expose the title as contenteditable,
    // others use a normal <input> with the same placeholder. Visible
    // user-facing variants always carry a Chinese placeholder; class-based
    // variants also match a pair of 4 px wide hidden scaffolding inputs
    // (same `class*="title"`, empty placeholder, no v-model commit on save)
    // so placeholder-based selectors take precedence to avoid filling those.
    '[contenteditable="true"][placeholder*="标题"]',
    '[contenteditable="true"][placeholder*="赞"]',
    'input[placeholder*="标题"]',
    'input[placeholder*="title" i]',
    '[contenteditable="true"][class*="title"]',
    'input[maxlength="20"]',
    'input[class*="title"]',
    '.title-input input',
    '.note-title input',
    'input[maxlength]',
];

/** Selectors for the note body / content editor, ordered by priority. */
export const BODY_SELECTORS = [
    '[contenteditable="true"][class*="content"]',
    '[contenteditable="true"][class*="editor"]',
    '[contenteditable="true"][placeholder*="描述"]',
    '[contenteditable="true"][placeholder*="正文"]',
    '[contenteditable="true"][placeholder*="内容"]',
    '.note-content [contenteditable="true"]',
    '.editor-content [contenteditable="true"]',
    // Broad fallback — last resort; filter out any title contenteditable
    '[contenteditable="true"]:not([placeholder*="标题"]):not([placeholder*="赞"]):not([placeholder*="title" i])',
];

export const SUPPORTED_EXTENSIONS = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
};

export function unwrapBrowserResult(value) {
    if (
        value
        && typeof value === 'object'
        && typeof value.session === 'string'
        && Object.prototype.hasOwnProperty.call(value, 'data')
    ) {
        return value.data;
    }
    return value;
}

/**
 * Validate image paths: check existence and extension.
 * Returns resolved absolute paths.
 */
export function validateImagePaths(filePaths) {
    return filePaths.map((filePath) => {
        const absPath = path.resolve(filePath);
        if (!fs.existsSync(absPath))
            throw new ArgumentError(`Image file not found: ${absPath}`);
        const ext = path.extname(absPath).toLowerCase();
        if (!SUPPORTED_EXTENSIONS[ext]) {
            throw new ArgumentError(`Unsupported image format "${ext}". Supported: jpg, png, gif, webp`);
        }
        return absPath;
    });
}

/** CSS selector for image-accepting file inputs. */
export const IMAGE_INPUT_SELECTOR = 'input[type="file"][accept*="image"],'
    + 'input[type="file"][accept*=".jpg"],'
    + 'input[type="file"][accept*=".jpeg"],'
    + 'input[type="file"][accept*=".png"],'
    + 'input[type="file"][accept*=".gif"],'
    + 'input[type="file"][accept*=".webp"]';

/**
 * Upload images via CDP DOM.setFileInputFiles — Chrome reads files directly
 * from the local filesystem, avoiding base64 payload size limits.
 *
 * Falls back to the legacy base64 DataTransfer approach if the extension
 * does not support set-file-input (e.g. older extension version).
 */
export async function uploadImages(page, absPaths) {
    // ── Primary: CDP DOM.setFileInputFiles ──────────────────────────────
    if (page.setFileInput) {
        try {
            // Find image-accepting file input on the page
            const selector = await page.evaluate(`
        (() => {
          const sels = ${JSON.stringify(IMAGE_INPUT_SELECTOR)};
          const el = document.querySelector(sels);
          return el ? sels : null;
        })()
      `);
            if (!selector) {
                return { ok: false, count: 0, error: 'No file input found on page' };
            }
            await page.setFileInput(absPaths, selector);
            return { ok: true, count: absPaths.length };
        }
        catch (err) {
            // Fall through to the legacy path when the extension cannot run the
            // CDP file-injection flow: unsupported action, Chrome rejecting the
            // debugger, or the intercepted chooser never opening (#2670 — the
            // input itself still accepts DataTransfer injection).
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes('Unknown action') || msg.includes('not supported') || msg.includes('Not allowed') || msg.includes('fileChooserOpened not received')) {
                // Extension too old or chooser suppressed — fall through to legacy base64 method
            }
            else {
                return { ok: false, count: 0, error: msg };
            }
        }
    }
    // ── Fallback: legacy base64 DataTransfer injection ─────────────────
    const images = absPaths.map((absPath) => {
        const base64 = fs.readFileSync(absPath).toString('base64');
        const ext = path.extname(absPath).toLowerCase();
        return { name: path.basename(absPath), mimeType: SUPPORTED_EXTENSIONS[ext], base64 };
    });
    // Warn if total payload is large — this may fail with older extensions
    const totalBytes = images.reduce((sum, img) => sum + img.base64.length, 0);
    if (totalBytes > 500_000) {
        console.warn(`[warn] Total image payload is ${(totalBytes / 1024 / 1024).toFixed(1)}MB (base64). ` +
            'This may fail with the browser bridge. Update the extension to v1.6+ for CDP-based upload, ' +
            'or compress images before publishing.');
    }
    const payload = JSON.stringify(images);
    return page.evaluate(`
    (async () => {
      const images = ${payload};

      const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
      const input = inputs.find(el => {
        const accept = el.getAttribute('accept') || '';
        return (
          accept.includes('image') ||
          accept.includes('.jpg') ||
          accept.includes('.jpeg') ||
          accept.includes('.png') ||
          accept.includes('.gif') ||
          accept.includes('.webp')
        );
      });

      if (!input) return { ok: false, count: 0, error: 'No image file input found on page' };

      const dt = new DataTransfer();
      for (const img of images) {
        try {
          const binary = atob(img.base64);
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          const blob = new Blob([bytes], { type: img.mimeType });
          dt.items.add(new File([blob], img.name, { type: img.mimeType }));
        } catch (e) {
          return { ok: false, count: 0, error: 'Failed to create File: ' + e.message };
        }
      }

      Object.defineProperty(input, 'files', { value: dt.files, writable: false });
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.dispatchEvent(new Event('input', { bubbles: true }));

      return { ok: true, count: dt.files.length };
    })()
  `);
}

/**
 * Fill a visible text input or contenteditable with the given text.
 * Tries multiple selectors in priority order.
 * Returns { ok, sel }.
 */
export async function fillField(page, selectors, text, fieldName) {
    const located = await page.evaluate(`
    (function(selectors) {
      const __opencli_xhs_fill_phase = "locate";
      for (const sel of selectors) {
        const candidates = document.querySelectorAll(sel);
        for (const el of candidates) {
          if (!el || el.offsetParent === null) continue;
          const kind = el.isContentEditable
            ? 'contenteditable'
            : (el.tagName === 'TEXTAREA' ? 'textarea' : 'input');
          return { ok: true, sel, kind };
        }
      }
      return { ok: false };
    })(${JSON.stringify(selectors)})
  `);
    if (!located.ok) {
        await page.screenshot({ path: `/tmp/xhs_publish_${fieldName}_debug.png` });
        throw new CommandExecutionError(`Could not find ${fieldName} input. Debug screenshot: /tmp/xhs_publish_${fieldName}_debug.png`);
    }
    const applyInPage = () => page.evaluate(`
      ((selector, expectedText) => {
        const __opencli_xhs_fill_phase = "apply";
        const normalize = (value) => (value || '').replace(/\\s+/g, ' ').trim();
        const fireBeforeInput = (el, value) => {
          try {
            el.dispatchEvent(new InputEvent('beforeinput', {
              bubbles: true,
              data: value,
              inputType: 'insertText',
            }));
          } catch {
            el.dispatchEvent(new Event('beforeinput', { bubbles: true }));
          }
        };
        const fireInput = (el, value) => {
          try {
            el.dispatchEvent(new InputEvent('input', {
              bubbles: true,
              data: value,
              inputType: 'insertText',
            }));
          } catch {
            el.dispatchEvent(new Event('input', { bubbles: true }));
          }
        };
        const el = Array.from(document.querySelectorAll(selector)).find(node => node && node.offsetParent !== null);
        if (!el) return { ok: false, actual: '' };
        el.focus();
        fireBeforeInput(el, expectedText);
        if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
          const proto = el.tagName === 'TEXTAREA'
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
          const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (nativeSetter) nativeSetter.call(el, expectedText);
          else el.value = expectedText;
          fireInput(el, expectedText);
          el.dispatchEvent(new Event('change', { bubbles: true }));
          el.blur();
          return { ok: el.value === expectedText, actual: el.value || '' };
        }
        el.textContent = '';
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        selection?.removeAllRanges();
        selection?.addRange(range);
        const inserted = document.execCommand('insertText', false, expectedText);
        if (!inserted) el.textContent = expectedText;
        fireInput(el, expectedText);
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.blur();
        const actual = normalize(el.innerText || el.textContent || '');
        return { ok: actual === normalize(expectedText), actual };
      })(${JSON.stringify(located.sel)}, ${JSON.stringify(text)})
    `);
    let result;
    if (located.kind === 'contenteditable' && page.insertText) {
        const prepared = await page.evaluate(`
      ((selector, nextText) => {
        const __opencli_xhs_fill_phase = "prepare";
        const fireBeforeInput = (el, value) => {
          try {
            el.dispatchEvent(new InputEvent('beforeinput', {
              bubbles: true,
              data: value,
              inputType: 'insertText',
            }));
          } catch {
            el.dispatchEvent(new Event('beforeinput', { bubbles: true }));
          }
        };
        const el = Array.from(document.querySelectorAll(selector)).find(node => node && node.offsetParent !== null);
        if (!el) return { ok: false };
        el.focus();
        el.textContent = '';
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        selection?.removeAllRanges();
        selection?.addRange(range);
        fireBeforeInput(el, nextText);
        return { ok: true };
      })(${JSON.stringify(located.sel)}, ${JSON.stringify(text)})
    `);
        if (!prepared?.ok) {
            await page.screenshot({ path: `/tmp/xhs_publish_${fieldName}_debug.png` });
            throw new CommandExecutionError(`Could not prepare ${fieldName} input. Debug screenshot: /tmp/xhs_publish_${fieldName}_debug.png`);
        }
        try {
            await page.insertText(text);
            result = await page.evaluate(`
      ((selector, expectedText) => {
        const __opencli_xhs_fill_phase = "verify";
        const normalize = (value) => (value || '').replace(/\\s+/g, ' ').trim();
        const fireInput = (el, value) => {
          try {
            el.dispatchEvent(new InputEvent('input', {
              bubbles: true,
              data: value,
              inputType: 'insertText',
            }));
          } catch {
            el.dispatchEvent(new Event('input', { bubbles: true }));
          }
        };
        const el = Array.from(document.querySelectorAll(selector)).find(node => node && node.offsetParent !== null);
        if (!el) return { ok: false, actual: '' };
        fireInput(el, expectedText);
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.blur();
        const actual = normalize(el.innerText || el.textContent || '');
        return { ok: actual === normalize(expectedText), actual };
      })(${JSON.stringify(located.sel)}, ${JSON.stringify(text)})
    `);
        }
        catch {
            result = await applyInPage();
        }
    }
    else {
        result = await applyInPage();
    }
    if (!result?.ok) {
        await page.screenshot({ path: `/tmp/xhs_publish_${fieldName}_debug.png` });
        const actual = typeof result?.actual === 'string' ? result.actual : '';
        throw new CommandExecutionError(`Failed to set ${fieldName}. Expected "${text}", got "${actual}". Debug screenshot: /tmp/xhs_publish_${fieldName}_debug.png`);
    }
}

// ── Topic attachment primitives ──────────────────────────────────────────────
//
// XHS no longer exposes a "添加话题" search input, so a topic is typed into the
// body editor as "#<name>" and accepted from the inline suggestion dropdown.

/** Focus the body contenteditable and move the caret to its end. */
export async function focusBodyEnd(page, bodySelectors) {
    return unwrapBrowserResult(await page.evaluate(`
    (selectors => {
      const el = selectors
        .map(sel => Array.from(document.querySelectorAll(sel)))
        .flat()
        .find(node => node && node.offsetParent !== null && node.isContentEditable);
      if (!el) return false;
      el.focus();
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      selection?.removeAllRanges();
      selection?.addRange(range);
      return true;
    })(${JSON.stringify(bodySelectors)})
  `));
}

export const TOPIC_SUGGESTION_POLL_MS = 250;
/** Upper bound for the search results to load (hidden tabs take ~2s). */
export const TOPIC_SUGGESTION_MAX_WAIT_MS = 8_000;
/**
 * If no dropdown container shows up at all within this window, assume an
 * editor variant whose dropdown our light-DOM queries cannot see.
 */
export const TOPIC_DROPDOWN_APPEAR_MS = 2_500;
export const TOPIC_ENTITY_MAX_WAIT_MS = 2_000;

/**
 * Inspect the inline topic dropdown and, when `click` is true, click the item
 * named exactly "#<topic>". Polling uses `click = false` (read-only); only the
 * single matched click runs with `click = true` via `evaluateOnce`.
 */
export function topicSuggestionScript(topic, { click = false } = {}) {
    return `
    (topicName => {
      const __opencli_xhs_topic_suggestion = true;
      const __opencli_xhs_topic_suggestion_click = ${Boolean(click)};
      const norm = (value) => String(value || '')
        .replace(/[\\u200b-\\u200d\\u2060\\ufeff]/g, '')
        .replace(/\\s+/g, '')
        .replace(/^#/, '');
      const want = norm(topicName);
      const isVisible = (node) => {
        if (!node || node.offsetParent === null) return false;
        const rect = node.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const tippy = node.closest('[data-tippy-root]');
        return !tippy || getComputedStyle(tippy).visibility !== 'hidden';
      };
      const container = document.querySelector('#creator-editor-topic-container');
      const containerVisible = isVisible(container);
      const ITEM_SELECTORS = [
        '#creator-editor-topic-container .item',
        // Older editor variants.
        '[class*="topic-item"]',
        '[class*="hashtag-item"]',
        '[class*="suggest-item"]',
      ];
      const seen = new Set();
      const items = [];
      for (const sel of ITEM_SELECTORS) {
        for (const node of document.querySelectorAll(sel)) {
          if (seen.has(node) || !isVisible(node)) continue;
          seen.add(node);
          items.push(node);
        }
      }
      const nameOf = (node) => {
        const nameNode = node.querySelector('.name');
        const text = nameNode ? nameNode.textContent : String(node.innerText || node.textContent || '').split('\\n')[0];
        // Not trim(): it also strips the U+FEFF padding that tells look-alikes apart.
        return String(text || '').replace(/^[ \\t\\r\\n]+|[ \\t\\r\\n]+$/g, '');
      };
      const names = items.map(nameOf);
      const placeholder = containerVisible && !items.length
        ? String(container.innerText || container.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40)
        : '';
      // Prefer the literal name; XHS also lists look-alikes padded with
      // zero-width characters, which only count when no literal match exists.
      let index = names.findIndex(name => name.replace(/^#/, '') === String(topicName).trim());
      if (index === -1) index = names.findIndex(name => norm(name) === want);
      if (index === -1) {
        return { container: containerVisible, count: items.length, names: names.slice(0, 8), placeholder, matchIndex: -1, clicked: false };
      }
      if (!__opencli_xhs_topic_suggestion_click) {
        return { container: containerVisible, count: items.length, names: names.slice(0, 8), placeholder, matchIndex: index, name: names[index], index, clicked: false };
      }
      items[index].click();
      return { container: containerVisible, count: items.length, names: names.slice(0, 8), placeholder, matchIndex: index, clicked: true, name: names[index], index };
    })(${JSON.stringify(topic)})
  `;
}

export async function pickTopicSuggestion(page, topic) {
    const maxAttempts = Math.ceil(TOPIC_SUGGESTION_MAX_WAIT_MS / TOPIC_SUGGESTION_POLL_MS);
    const appearAttempts = Math.ceil(TOPIC_DROPDOWN_APPEAR_MS / TOPIC_SUGGESTION_POLL_MS);
    let state = { container: false, count: 0, names: [], placeholder: '', matchIndex: -1, clicked: false };
    // The container briefly unmounts while results load, so remember whether
    // it was ever seen instead of trusting a single poll.
    let seenDropdown = false;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        state = unwrapBrowserResult(await page.evaluate(topicSuggestionScript(topic))) || state;
        seenDropdown = seenDropdown || Boolean(state.container) || state.count > 0;
        if (typeof state.matchIndex === 'number' && state.matchIndex >= 0) {
            const clickResult = unwrapBrowserResult(await evaluateOnce(page, topicSuggestionScript(topic, { click: true }))) || state;
            if (clickResult.clicked) return { ...clickResult, container: true };
            state = clickResult;
        }
        else if (state.clicked) {
            return { ...state, container: true };
        }
        if (!seenDropdown && attempt + 1 >= appearAttempts) break;
        await page.wait({ time: TOPIC_SUGGESTION_POLL_MS / 1_000 });
    }
    return { ...state, container: seenDropdown };
}

/**
 * Count real topic entities for `topic` in the body editor: the current tiptap
 * editor renders each as `<a data-topic='{"name":...}'>`, and every variant
 * serializes it as "#<topic>[话题]" in the editor text.
 */
export function topicMarkerCountScript(topic, bodySelectors) {
    return `
    ((topicName, selectors) => {
      const __opencli_xhs_topic_marker_count = true;
      const marker = '#' + topicName + '[话题]';
      const editor = selectors
        .map(sel => Array.from(document.querySelectorAll(sel)))
        .flat()
        .find(node => node && node.offsetParent !== null && node.isContentEditable);
      if (!editor || !topicName) return 0;
      const norm = (value) => String(value || '').replace(/[\\u200b-\\u200d\\u2060\\ufeff\\s]/g, '');
      let entities = 0;
      for (const node of editor.querySelectorAll('[data-topic]')) {
        try {
          if (norm(JSON.parse(node.getAttribute('data-topic') || '{}').name) === norm(topicName)) entities += 1;
        } catch { /* not a topic payload */ }
      }
      const text = editor.textContent || '';
      let markers = 0;
      let index = text.indexOf(marker);
      while (index !== -1) {
        markers += 1;
        index = text.indexOf(marker, index + marker.length);
      }
      return Math.max(entities, markers);
    })(${JSON.stringify(topic)}, ${JSON.stringify(bodySelectors)})
  `;
}

export async function countTopicEntities(page, topic, bodySelectors) {
    return Number(unwrapBrowserResult(await page.evaluate(topicMarkerCountScript(topic, bodySelectors)))) || 0;
}

export function topicLineCountScript(topics, bodySelectors) {
    return `
    ((topicNames, selectors) => {
      const __opencli_xhs_topic_line_count = true;
      const editor = selectors
        .map(sel => Array.from(document.querySelectorAll(sel)))
        .flat()
        .find(node => node && node.offsetParent !== null && node.isContentEditable);
      if (!editor) return 0;
      const stripZeroWidth = (value) => String(value || '').replace(/[\\u200b-\\u200d\\u2060\\ufeff]/g, '');
      const markers = topicNames.map(name => '#' + stripZeroWidth(name) + '[话题]');
      const rawInner = stripZeroWidth(typeof editor.innerText === 'string' ? editor.innerText : '');
      const childText = editor.children && editor.children.length > 0
        ? Array.from(editor.children).map(node => node.textContent || '').join('\\n')
        : '';
      const rawText = stripZeroWidth(childText || (typeof editor.textContent === 'string' ? editor.textContent : ''));
      const source = markers.some(marker => rawInner.includes(marker)) ? rawInner : (rawText || rawInner);
      const lines = source
        .split('\\n')
        .map(line => line.trim())
        .filter(Boolean);
      const lastLine = lines[lines.length - 1] || '';
      if (markers.every(marker => lastLine.includes(marker))) return 1;
      return lines.filter(line => markers.some(marker => line.includes(marker))).length;
    })(${JSON.stringify(topics)}, ${JSON.stringify(bodySelectors)})
  `;
}

/**
 * Click the first visible element whose trimmed text equals `label`.
 * Marker constant `__opencli_xhs_click_label` lets the test mock branch on it.
 */
export async function clickByText(page, label, maxWaitMs = 7_000) {
    const pollMs = 500;
    const maxAttempts = Math.max(1, Math.ceil(maxWaitMs / pollMs));
    let result = { ok: false };
    // Retry until the control appears: 生成图片 → 下一步 advances through async
    // render/generation steps, so the target may not exist on the first probe.
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        result = unwrapBrowserResult(await page.evaluate(`
    ((cfg) => {
      const __opencli_xhs_click_label = { wantLabel: ${JSON.stringify(label)} };
      const wantLabel = ${JSON.stringify(label)};
      const isVisible = (el) => {
        if (!el || el.offsetParent === null) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const norm = (v) => (v || '').replace(/\\s+/g, ' ').trim();
      const clickable = (el) => el.closest('button, [role="button"], a, label') || el;
      const enabled = (el) =>
        !(el.getAttribute && el.getAttribute('aria-disabled') === 'true')
        && !el.disabled
        && !(el.className && String(el.className).split(/\\s+/).includes('disabled'));
      // Exact-text matches, innermost first. The real click handler usually lives on
      // an inner control (.edit-text-button 生成图片, .add-text-item-button-text 再写一张);
      // an outer wrapper that merely *contains* the label is a no-op, so prefer the
      // deepest matching node and let the event bubble up to the handler.
      const nodes = Array.from(document.querySelectorAll('button, [role="button"], div, span, a, label, li'));
      const exact = nodes.filter((n) => isVisible(n) && norm(n.innerText || n.textContent) === wantLabel);
      const innermost = exact.filter((n) => !exact.some((o) => o !== n && n.contains(o)));
      const contains = nodes.filter((n) => {
        if (!isVisible(n)) return false;
        const t = norm(n.innerText || n.textContent);
        return t && t.length <= wantLabel.length + 4 && t.includes(wantLabel);
      });
      for (const node of [...(innermost.length ? innermost : exact), ...contains]) {
        const c = clickable(node);
        if (!enabled(c)) continue;
        c.click();
        return { ok: true, text: norm(node.innerText || node.textContent) || wantLabel };
      }
      return { ok: false };
    })()
  `));
        if (result?.ok)
            return result;
        await page.wait({ time: pollMs / 1_000 });
    }
    return result;
}

/**
 * Separate a topic from what precedes it: Enter starts the topic line before
 * the first topic, later topics follow on that line after a space. Pressing
 * Enter before every topic put each one on its own line.
 */
export async function startTopicEntry(page, topic, isFirst) {
    if (isFirst) {
        if (typeof page.pressKey === 'function') {
            try {
                await page.pressKey('Enter');
            }
            catch { /* non-fatal */ }
        }
        return;
    }
    if (typeof page.insertText === 'function') {
        try {
            await page.insertText(' ');
        }
        catch {
            throw new CommandExecutionError(`Could not attach topic "${topic}": failed to insert separator space`);
        }
    }
}

/** Fail typed unless every attached topic sits on the last body line. */
export async function assertTopicsOnSingleLine(page, topics, bodySelectors) {
    if (topics.length < 2) return;
    const lineCount = Number(unwrapBrowserResult(await page.evaluate(topicLineCountScript(topics, bodySelectors)))) || 0;
    if (lineCount !== 1) {
        throw new CommandExecutionError(`Topics were attached but not on a single line (found on ${lineCount} lines)`);
    }
}

/**
 * Trigger 发布 / 暂存 on the creator center page and report what happened:
 * { ok: true, via, ... } when a path worked, otherwise
 * { ok: false, via: 'none', hosts, lastMethodError }. The <xhs-publish-btn> web
 * component is backed by a closed shadow root, so host-level .click() does not
 * reach the internal handler: the instance methods are invoked directly, then a
 * text-matched button click, and for drafts the leave-and-save flows. The
 * caller decides how an untriggerable action fails.
 */
export async function invokePublishAction(page, isDraft, actionLabels) {
    const invokeResult = unwrapBrowserResult(await evaluateOnce(page, `
      (cfg => {
        const { isDraftMode, publishNames, draftNames, labels } = cfg;
        const isVisible = (el) => {
          if (!el || el.offsetParent === null) return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };
        // Path 1: web component method invoke on <xhs-publish-btn>.
        const hosts = Array.from(document.querySelectorAll('xhs-publish-btn')).filter(isVisible);
        const wanted = isDraftMode ? draftNames : publishNames;
        // Try every host + every candidate; do NOT bail on the first throw
        // (multiple hosts can exist, and a later name may succeed).
        let lastMethodError = null;
        for (const host of hosts) {
          for (const name of wanted) {
            if (typeof host[name] !== 'function') continue;
            try {
              host[name]();
              return { ok: true, via: 'method', name };
            } catch (err) {
              lastMethodError = String(err && err.message || err);
            }
          }
        }
        // Path 2: legacy <button>/[role=button] text-match click fallback.
        const buttons = document.querySelectorAll('button, [role="button"]');
        for (const btn of buttons) {
          const text = (btn.innerText || btn.textContent || '').trim();
          if (
            labels.some(l => text === l || text.includes(l)) &&
            isVisible(btn) &&
            !btn.disabled
          ) {
            btn.click();
            return { ok: true, via: 'click', text };
          }
        }
        return { ok: false, via: 'none', hosts: hosts.length, lastMethodError };
      })(${JSON.stringify({
            isDraftMode: isDraft,
            publishNames: PUBLISH_METHOD_NAMES,
            draftNames: DRAFT_METHOD_NAMES,
            labels: actionLabels,
        })})
    `));
    if (!invokeResult?.ok) {
        // ── Draft fallback: try leave-and-save flow ──────────────────────────
        if (isDraft) {
            const leaveTriggered = unwrapBrowserResult(await evaluateOnce(page, `
              (() => {
                const labels = ['返回', '关闭', '取消', '离开'];
                const buttons = document.querySelectorAll('button, [role="button"], div, span');
                for (const btn of buttons) {
                  const text = (btn.innerText || btn.textContent || '').trim();
                  if (labels.some(l => text === l || text.includes(l)) && btn.offsetParent !== null) {
                    btn.click();
                    return true;
                  }
                }
                return false;
              })()
            `));
            if (leaveTriggered) {
                await page.wait({ time: 1 });
                const saveLabels = ['暂存离开', '存草稿', '保存草稿'];
                const saved = unwrapBrowserResult(await evaluateOnce(page, `
                (labels => {
                  const buttons = document.querySelectorAll('button, [role="button"]');
                  for (const btn of buttons) {
                    const text = (btn.innerText || btn.textContent || '').trim();
                    if (
                      labels.some(l => text === l || text.includes(l)) &&
                      btn.offsetParent !== null &&
                      !btn.disabled
                    ) {
                      btn.click();
                      return true;
                    }
                  }
                  return false;
                })(${JSON.stringify(saveLabels)})
              `));
                if (saved) {
                    invokeResult.ok = true;
                    invokeResult.via = 'leave-save-fallback';
                }
            }
            // Check if auto-saved
            if (!invokeResult?.ok) {
                await page.wait({ time: 2 });
                const autoSaved = unwrapBrowserResult(await page.evaluate(`
                () => {
                  const markers = ['草稿箱(', '保存于', '编辑于'];
                  for (const el of document.querySelectorAll('*')) {
                    const text = (el.innerText || el.textContent || '').trim();
                    if (text && markers.some(marker => text.includes(marker))) return true;
                  }
                  return false;
                }
              `));
                if (autoSaved) {
                    invokeResult.ok = true;
                    invokeResult.via = 'auto-save';
                }
            }
        }
    }
    return invokeResult;
}

/** Read any currently visible status/save marker text (used to snapshot before submit). */
export async function readSaveMarkerText(page, markers, { strict = true } = {}) {
    const found = unwrapBrowserResult(await page.evaluate(`
      (markers => {
        const __opencli_xhs_save_marker = true;
        for (const el of document.querySelectorAll('*')) {
          if (el.tagName === 'STYLE' || el.tagName === 'SCRIPT') continue;
          ${strict ? "if (el.closest && el.closest('.tiptap, .ProseMirror, .note-content, .editor-content')) continue;" : ''}
          const text = (el.innerText || '').trim();
          if (text.length > 200) continue;
          if (el.children.length === 0 && markers.some(marker => text.includes(marker))) return text;
        }
        return '';
      })(${JSON.stringify(markers)})
    `));
    return typeof found === 'string' ? found : '';
}

/**
 * Wait for the submit's outcome and read it: the first visible success marker
 * among `markers`, the final URL, and whether the page left the composer.
 * With `strict`, text inside the note editor and a bounce to a login wall do
 * not count as success. When `ignoreText` is provided, an unchanged pre-submit
 * marker text is ignored so stale auto-save banners cannot confirm a write.
 */
export async function readPublishOutcome(page, markers, { strict = false, ignoreText = '' } = {}) {
    await page.wait({ time: 4 });
    const finalUrl = unwrapBrowserResult(await page.evaluate('() => location.href'));
    const rawMsg = unwrapBrowserResult(await page.evaluate(`
      (markers => {
        for (const el of document.querySelectorAll('*')) {
          if (el.tagName === 'STYLE' || el.tagName === 'SCRIPT') continue;
          ${strict ? "if (el.closest && el.closest('.tiptap, .ProseMirror, .note-content, .editor-content')) continue;" : ''}
          const text = (el.innerText || '').trim();
          if (text.length > 200) continue;
          if (el.children.length === 0 && markers.some(marker => text.includes(marker))) return text;
        }
        return '';
      })(${JSON.stringify(markers)})
    `));
    const candidate = typeof rawMsg === 'string' ? rawMsg : '';
    const successMsg = ignoreText && candidate === ignoreText ? '' : candidate;
    const url = String(finalUrl || '');
    const navigatedAway = !url.includes('/publish/publish') && !(strict && /login|passport|signin|captcha/i.test(url));
    return { successMsg, finalUrl: url, navigatedAway };
}

// ── Video notes ──────────────────────────────────────────────────────────────

/**
 * Sniff a file's MIME type from its leading bytes so uploads do not depend on
 * the file extension. Returns null for unknown signatures.
 */
export function sniffMime(filePath) {
    let head;
    try {
        const fd = fs.openSync(filePath, 'r');
        try {
            const buf = Buffer.alloc(32);
            const read = fs.readSync(fd, buf, 0, 32, 0);
            head = buf.subarray(0, read);
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return null;
    }
    if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
    if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
    if (head.length >= 6 && head.subarray(0, 6).toString('latin1') === 'GIF87a') return 'image/gif';
    if (head.length >= 6 && head.subarray(0, 6).toString('latin1') === 'GIF89a') return 'image/gif';
    if (head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
    if (head.length >= 12 && head.subarray(4, 8).toString('latin1') === 'ftyp') {
        const brand = head.subarray(8, 12).toString('latin1').toLowerCase();
        if (brand.startsWith('qt') || brand.startsWith('m4')) return 'video/quicktime';
        return 'video/mp4';
    }
    return null;
}

/**
 * Validate a media file before any navigation: must exist, sniff to one of the
 * accepted MIME types, and stay under the size cap. Returns { absPath, mime, size }.
 */
export function validateMediaFile(filePath, { accepted, maxBytes, label }) {
    const absPath = path.resolve(String(filePath || '').trim());
    if (!fs.existsSync(absPath)) {
        throw new ArgumentError(`${label} file not found: ${absPath}`);
    }
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) {
        throw new ArgumentError(`${label} is not a file: ${absPath}`);
    }
    if (stat.size <= 0) {
        throw new ArgumentError(`${label} file is empty: ${absPath}`);
    }
    if (maxBytes && stat.size > maxBytes) {
        throw new ArgumentError(`${label} is ${(stat.size / 1024 / 1024).toFixed(1)}MB; the limit is ${(maxBytes / 1024 / 1024).toFixed(0)}MB`);
    }
    const mime = sniffMime(absPath);
    if (!mime || !accepted.includes(mime)) {
        throw new ArgumentError(`${label} is not a supported file type (sniffed ${mime || 'unknown'}); accepted: ${accepted.join(', ')}`);
    }
    return { absPath, mime, size: stat.size };
}

/**
 * File bytes staged per evaluate call in the DataTransfer fallback. The daemon
 * rejects command bodies over 1 MB, so one whole video cannot be sent at once;
 * each base64 chunk stays well below that limit.
 */
export const UPLOAD_CHUNK_BYTES = 256 * 1024;

/**
 * Stage local files into the page and hand them to the file input as a
 * DataTransfer: each file is read in bounded chunks, pushed into a per-run
 * array as base64, then decoded and wrapped in File objects in the page.
 * Returns { ok, count, via } or { ok: false, error } and always drops the
 * staged bytes.
 */
export async function stageFilesIntoInput(page, absPaths, selector) {
    const key = `__opencliXhsUpload_${randomUUID().replace(/-/g, '')}`;
    const files = absPaths.map((absPath) => ({
        name: path.basename(absPath),
        mimeType: sniffMime(absPath) || 'application/octet-stream',
    }));
    const resetStaged = `(() => { window.${key} = []; return true; })()`;
    const cleanupStaged = `(() => { delete window.${key}; return true; })()`;
    await page.evaluate(resetStaged);
    try {
        let staged = 0;
        for (let index = 0; index < absPaths.length; index += 1) {
            const fd = fs.openSync(absPaths[index], 'r');
            try {
                const size = fs.fstatSync(fd).size;
                const expected = Math.ceil(size / UPLOAD_CHUNK_BYTES);
                const before = staged;
                const buffer = Buffer.allocUnsafe(UPLOAD_CHUNK_BYTES);
                for (let position = 0; position < size;) {
                    const read = fs.readSync(fd, buffer, 0, UPLOAD_CHUNK_BYTES, position);
                    if (read <= 0) break;
                    position += read;
                    staged += 1;
                    const count = unwrapBrowserResult(await page.evaluate(`
          (() => { window.${key}.push(${JSON.stringify(buffer.subarray(0, read).toString('base64'))}); return window.${key}.length; })()
        `));
                    // A reloaded page or a dropped evaluate leaves the array
                    // short; assembling it would hand the site a truncated file.
                    if (count !== staged) {
                        throw new CommandExecutionError(`staged ${count} of ${staged} chunks for ${files[index].name}`);
                    }
                }
                files[index].chunks = staged - before;
                if (files[index].chunks !== expected) {
                    throw new CommandExecutionError(`${files[index].name} changed while it was being read`);
                }
            } finally {
                fs.closeSync(fd);
            }
        }
        return unwrapBrowserResult(await page.evaluate(`
      (() => {
        const files = ${JSON.stringify(files)};
        const parts = window.${key};
        const input = document.querySelector(${JSON.stringify(selector)});
        if (!input) return { ok: false, count: 0, error: 'File input not found: ' + ${JSON.stringify(selector)} };
        const dt = new DataTransfer();
        let cursor = 0;
        for (const file of files) {
          const slices = parts.slice(cursor, cursor + file.chunks);
          cursor += file.chunks;
          const bytes = slices.map((chunk) => {
            const binary = atob(chunk);
            const out = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
            return out;
          });
          dt.items.add(new File(bytes, file.name, { type: file.mimeType }));
        }
        Object.defineProperty(input, 'files', { value: dt.files, writable: false, configurable: true });
        input.dispatchEvent(new Event('change', { bubbles: true }));
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return { ok: true, count: dt.files.length, via: 'chunkedDataTransfer' };
      })()
    `));
    } finally {
        await Promise.resolve(page.evaluate(cleanupStaged)).catch(() => {});
    }
}

/**
 * Upload files into a file input. page.setFileInput (CDP DOM.setFileInputFiles)
 * goes first: Chrome reads the files from disk and nothing crosses the bridge.
 * When it cannot run — the intercepted chooser never opens on a hidden input
 * (#2670), or Chrome rejects the debugger call ("-32000 Not allowed", crbug
 * 928255) — the bytes are staged into the page in chunks instead, the fallback
 * wechat-channels/publish.js and weixin/create-sticker.js use. MIME types come
 * from the file bytes.
 */
export async function uploadFiles(page, absPaths, selector) {
    let setFileInputError;
    if (typeof page.setFileInput === 'function') {
        try {
            await page.setFileInput(absPaths, selector);
            return { ok: true, count: absPaths.length, via: 'setFileInput' };
        } catch (err) {
            setFileInputError = err instanceof Error ? err.message : String(err);
        }
    }
    if (typeof page.evaluate !== 'function') {
        return { ok: false, count: 0, error: setFileInputError || 'No upload path available' };
    }
    const withOrigin = (error) => (setFileInputError ? `${error} (setFileInput: ${setFileInputError})` : error);
    try {
        const injected = unwrapBrowserResult(await stageFilesIntoInput(page, absPaths, selector));
        if (injected && typeof injected === 'object' && 'ok' in injected && !injected.ok) {
            injected.error = withOrigin(injected.error);
        }
        return injected;
    } catch (err) {
        return { ok: false, count: 0, error: withOrigin(err instanceof Error ? err.message : String(err)) };
    }
}

/**
 * Verify a video note's submit: a visible success marker, or a navigation away
 * from the composer that is not a bounce to a login wall. Returns the marker
 * text (may be '' when navigation alone proves success); throws a typed error
 * otherwise.
 */
export async function verifyPublishSuccess(page, isDraft, { beforeSaveText = '' } = {}) {
    const markers = isDraft ? ['草稿已保存', '暂存成功', '保存成功', '保存于'] : ['发布成功'];
    const { successMsg, finalUrl, navigatedAway } = await readPublishOutcome(page, markers, {
        strict: true,
        ignoreText: beforeSaveText,
    });
    if (/\/login|passport|signin/i.test(String(finalUrl || ''))) {
        throw new AuthRequiredError(
            'creator.xiaohongshu.com',
            `${isDraft ? '暂存成功' : '发布成功'} could not be verified: session redirected to login (${finalUrl}). Log in and check creator center before retrying.`,
        );
    }
    if (!successMsg && !navigatedAway) {
        throw new CommandExecutionError(
            `${isDraft ? '暂存成功' : '发布成功'} could not be verified: no success marker or post-submit navigation was observed. `
            + `Current URL: ${finalUrl || 'empty'}`,
        );
    }
    return { successMsg, finalUrl };
}

/** Total wait for a video upload + transcode before failing closed. */
export const TRANSCODE_TIMEOUT_MS = 180_000;

/**
 * Wait until a creator-center video upload finished and the editor form
 * rendered. Fails closed on a reported failure or on timeout — a
 * half-uploaded video must not be published.
 */
export async function waitForVideoReady(page, { timeoutMs = TRANSCODE_TIMEOUT_MS, titleSelectors = TITLE_SELECTORS, pollSeconds = 2 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastState = null;
    while (Date.now() < deadline) {
        lastState = unwrapBrowserResult(await page.evaluate(`
          (titleSels => {
            const bodyText = document.body.innerText || '';
            const hasForm = titleSels.some((s) => {
              const el = document.querySelector(s);
              return el && el.offsetParent !== null;
            });
            const uploading = bodyText.includes('上传中') || bodyText.includes('转码中') || !!document.querySelector('[class*="progress"][class*="upload"]');
            const failed = bodyText.includes('上传失败') || bodyText.includes('转码失败');
            const done = bodyText.includes('上传成功') || bodyText.includes('重新上传') || bodyText.includes('替换视频') || bodyText.includes('设置封面') || bodyText.includes('修改封面');
            return { hasForm, uploading, done, failed };
          })(${JSON.stringify(titleSelectors)})
        `));
        if (lastState?.failed) {
            throw new CommandExecutionError('Xiaohongshu reported a video upload/transcode failure.');
        }
        if (lastState?.hasForm && lastState?.done && !lastState?.uploading) return;
        await page.wait({ time: pollSeconds });
    }
    throw new CommandExecutionError(
        `Video upload did not finish within ${Math.round(timeoutMs / 1000)}s (last state: ${JSON.stringify(lastState)}). Nothing was published.`,
    );
}

/** Cover images are small; anything larger is a mistake, not a cover. */
export const COVER_MAX_BYTES = 20 * 1024 * 1024;

export const COVER_ACCEPTED_MIMES = ['image/png', 'image/jpeg'];

/**
 * Apply a custom cover to the video note.
 *
 * Flow (creator center, verified 2026-11-09): the cover preview hides
 * 「编辑封面」 until hovered, so the entry is clicked directly in the page;
 * the editor exposes `input[aria-label="上传封面图片"]`, and 「完成」 closes
 * it. Every stage is a postcondition: a requested cover that cannot be
 * opened, uploaded or confirmed throws — the publish must not silently fall
 * back to the default frame.
 */
const COVER_PREVIEW_SCRIPT = `
  (() => {
    const __opencli_xhs_cover_preview = true;
    const preview = document.querySelector('.default.row, .cover-plugin-preview img');
    if (!preview) return { hasPreview: false, value: '' };
    if (preview.tagName === 'IMG') {
      const src = String(preview.currentSrc || preview.getAttribute('src') || '').trim();
      return { hasPreview: Boolean(src), value: src };
    }
    const bg = String(getComputedStyle(preview).backgroundImage || '').trim();
    return { hasPreview: /url\\(/.test(bg), value: bg };
  })()
`;

export async function uploadCover(page, coverPath) {
    const beforePreview = unwrapBrowserResult(await page.evaluate(COVER_PREVIEW_SCRIPT));
    const opened = unwrapBrowserResult(await page.evaluate(`
      (() => {
        const entry = document.querySelector('.cover-edit-entry');
        if (entry) { entry.click(); return true; }
        const labels = ['编辑封面', '设置封面', '修改封面', '更换封面'];
        const el = Array.from(document.querySelectorAll('div,span,button'))
          .find(node => node.offsetParent !== null && labels.includes((node.textContent || '').trim()));
        if (!el) return false;
        el.click();
        return true;
      })()
    `));
    if (!opened) {
        throw new CommandExecutionError('Cover editor entry was not found on the publish page.');
    }
    await page.wait({ time: 2 });

    const selector = unwrapBrowserResult(await page.evaluate(`
      (() => {
        let input = document.querySelector('input[aria-label="上传封面图片"]');
        if (!input) {
          const clear = document.querySelector('.uploaded-thumbnail-clear');
          if (clear) clear.click();
          input = document.querySelector('input[aria-label="上传封面图片"]');
        }
        if (!input) {
          input = Array.from(document.querySelectorAll('input[type="file"]')).find(el => {
            const accept = (el.getAttribute('accept') || '').toLowerCase();
            const aria = el.getAttribute('aria-label') || '';
            return /image|png|jpe?g/.test(accept) || /封面/.test(aria);
          });
        }
        if (!input) return null;
        input.setAttribute('data-opencli-cover-input', '1');
        return 'input[data-opencli-cover-input="1"]';
      })()
    `));
    if (!selector) {
        throw new CommandExecutionError('Cover upload input was not found after opening the cover editor.');
    }

    const uploaded = await uploadFiles(page, [coverPath], selector);
    if (!uploaded?.ok) {
        throw new CommandExecutionError(`Cover upload failed: ${uploaded?.error || 'unknown'}. Nothing was published.`);
    }
    await page.wait({ time: 3 });

    let confirmed = false;
    for (let attempt = 0; attempt < 3 && !confirmed; attempt += 1) {
        confirmed = Boolean(unwrapBrowserResult(await page.evaluate(`
          (() => {
            const btn = Array.from(document.querySelectorAll('button, .d-button'))
              .find(el => el.offsetParent !== null && (el.textContent || '').trim() === '完成');
            if (!btn) return false;
            btn.click();
            return true;
          })()
        `)));
        if (!confirmed) await page.wait({ time: 1 });
    }
    if (!confirmed) {
        throw new CommandExecutionError('Cover editor confirm (完成) was not found; the cover was not applied.');
    }
    await page.wait({ time: 2 });

    const afterPreview = unwrapBrowserResult(await page.evaluate(COVER_PREVIEW_SCRIPT));
    const afterOk = afterPreview === true
        || (afterPreview && typeof afterPreview === 'object' && afterPreview.hasPreview === true);
    if (!afterOk) {
        throw new CommandExecutionError('Cover preview did not update after confirming; the cover was not applied.');
    }
    const beforeVal = beforePreview && typeof beforePreview === 'object' ? String(beforePreview.value || '') : '';
    const afterVal = afterPreview && typeof afterPreview === 'object' ? String(afterPreview.value || '') : '';
    if (beforeVal && afterVal && beforeVal === afterVal) {
        throw new CommandExecutionError('Cover preview did not change after confirming; the cover was not applied.');
    }
    return 'ok';
}

/**
 * Set the note's content-type declaration. Only `ai` is supported today:
 * 「笔记含AI合成内容」. The control is a d-select whose options are mounted
 * hidden until the select is opened, so the option is clicked by exact text.
 */
export async function selectDeclaration(page, declaration) {
    const value = String(declaration || '').trim().toLowerCase();
    if (value !== 'ai') {
        throw new ArgumentError(`Unsupported --declaration value: ${declaration}. Only "ai" is supported.`);
    }
    const label = '笔记含AI合成内容';

    const opened = unwrapBrowserResult(await page.evaluate(`
      (() => {
        const host = Array.from(document.querySelectorAll('.wrapper, .d-select-wrapper'))
          .find(el => el && el.offsetParent !== null && /添加内容类型声明|内容类型声明|AI合成/.test(el.innerText || ''));
        if (!host) return false;
        host.scrollIntoView({ block: 'center' });
        const select = host.querySelector('.d-select') || host;
        select.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        select.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        select.click();
        return true;
      })()
    `));
    if (!opened) {
        throw new CommandExecutionError('Content-type declaration control was not found on the publish page.');
    }
    await page.wait({ time: 1 });

    const clicked = unwrapBrowserResult(await page.evaluate(`
      (label => {
        const visible = Array.from(document.querySelectorAll('.d-option, [role="option"]'))
          .filter(el => el && el.offsetParent !== null && (el.textContent || '').trim() === label);
        const all = Array.from(document.querySelectorAll('.d-option, [role="option"], div, span'))
          .filter(el => el && (el.textContent || '').trim() === label);
        const el = visible[visible.length - 1] || all[all.length - 1];
        if (!el) return false;
        el.click();
        return true;
      })(${JSON.stringify(label)})
    `));
    if (!clicked) {
        throw new CommandExecutionError(`Declaration option "${label}" was not found; refusing to publish without it.`);
    }
    await page.wait({ time: 1.5 });

    const applied = unwrapBrowserResult(await page.evaluate(`
      (label => {
        const host = Array.from(document.querySelectorAll('.wrapper, .d-select-wrapper'))
          .find(el => el && el.offsetParent !== null && /内容类型声明|AI合成/.test(el.innerText || ''));
        return Boolean(host && (host.innerText || '').includes(label));
      })(${JSON.stringify(label)})
    `));
    if (!applied) {
        throw new CommandExecutionError('The declaration was not applied; refusing to publish without it.');
    }
    return label;
}
