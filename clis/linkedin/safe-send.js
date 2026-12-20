import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CliError, CommandExecutionError } from '@jackwener/opencli/errors';
import { evaluateOnce } from '@jackwener/opencli/browser/utils';
import { createHash } from 'node:crypto';
import { matchesPromptExpression } from '../_shared/composer.js';
import { LINKEDIN_DOMAIN, canonicalizeLinkedInThreadUrl, normalizeWhitespace, unwrapEvaluateResult } from './shared.js';

function normalizeName(value) {
  return normalizeWhitespace(value)
    .replace(/\s*[•·]\s*(?:1st|2nd|3rd\+?|degree connection).*$/i, '')
    .replace(/\s+LinkedIn.*$/i, '')
    .toLowerCase();
}

// Runs in the page. Return nodes only inside this evaluation. A sidebar
// participant or another conversation's Send control cannot verify this chat.
function threadControls(threadUrl) {
  const clean = text => String(text || '').replace(/\s+/g, ' ').trim();
  const visible = el => el.offsetParent !== null && !el.closest('[hidden],[inert],[aria-hidden="true"]')
    && getComputedStyle(el).visibility !== 'hidden';
  const text = Array.from(document.querySelectorAll('[role="alert"], [role="dialog"], main h1, .authwall'))
    .filter(el => visible(el) && !el.closest('.msg-s-message-list, .msg-form'))
    .map(el => el.innerText || el.textContent).join(' ');
  if (/^\/(?:login|checkpoint|authwall|uas)\b/.test(location.pathname)
      || /\b(?:sign in|log in|join linkedin|verification required|captcha)\b/i.test(text)) return { error: 'auth_required' };
  if (/we didn't find anything|no results found|no results for/i.test(text)) return { error: 'search_failure_visible' };
  if (location.origin + location.pathname.replace(/\/?$/, '/') !== threadUrl) return { error: 'thread_url_mismatch' };
  const composers = Array.from(document.querySelectorAll(
    '[contenteditable="true"][role="textbox"], .msg-form__contenteditable[contenteditable="true"]',
  )).filter(visible);
  if (composers.length !== 1) return { error: composers.length ? 'composer_ambiguous' : 'composer_not_found' };
  const composer = composers[0];
  const thread = composer.closest('.msg-thread, .msg-convo-wrapper, .msg-overlay-conversation-bubble');
  const form = composer.closest('form, .msg-form');
  if (!thread || !form || !thread.contains(form)) return { error: 'thread_not_found' };
  const names = new Set(Array.from(thread.querySelectorAll(
    '.msg-thread__link-to-profile, .msg-thread__topcard .msg-entity-lockup__entity-title',
  )).filter(visible).map(el => clean(el.innerText || el.textContent || el.getAttribute('aria-label'))).filter(Boolean));
  if (names.size !== 1) return { error: 'recipient_header_mismatch' };
  const bodies = Array.from(thread.querySelectorAll('.msg-s-event-listitem__body, [data-event-urn] [data-message-body]'));
  const shown = bodies.filter(visible);
  const latest = shown.at(-1);
  const eventId = node => node?.closest('[data-event-urn]')?.getAttribute('data-event-urn');
  const buttons = Array.from(form.querySelectorAll('button')).filter(button => {
    const label = clean(button.getAttribute('aria-label') || button.innerText || button.textContent);
    return visible(button) && (button.matches('.msg-form__send-button') || /^(?:send|send message|发送|傳送)$/i.test(label));
  });
  const empty = !clean(composer.innerText || composer.textContent)
    && !composer.querySelector('img, video, [contenteditable="false"]');
  const state = {
    recipient: [...names][0], count: shown.length, total: bodies.length, latest: clean(latest?.innerText || latest?.textContent),
    latestId: eventId(latest), ids: bodies.map(eventId).filter(Boolean),
  };
  const enter = /press enter to send/i.test(form.innerText || form.textContent);
  return { composer, buttons, empty, state, latest, enter };
}

function actionScript(threadUrl, phase, before, message) {
  return `(() => {
    const controls = (${threadControls.toString()})(${JSON.stringify(threadUrl)});
    if (controls.error) return { error: controls.error };
    const { state, buttons, empty, enter } = controls;
    const before = ${JSON.stringify(before || null)};
    const phase = ${JSON.stringify(phase)};
    if (before && state.recipient !== before.recipient) return { error: 'recipient_header_mismatch' };
    if (phase === 'confirm') {
      const composer = controls.latest;
      return { confirmed: empty && state.count === before.count + 1 && state.total === before.total + 1
        && (!state.latestId || !before.ids.includes(state.latestId))
        && !!composer?.closest('.msg-s-message-group--self, .msg-s-event-listitem--self')
        && !composer.closest('.msg-s-message-group--other, .msg-s-event-listitem--other')
        && ${phase === 'confirm' ? matchesPromptExpression(message) : 'false'} };
    }
    if (before && (state.latest !== before.latest || state.latestId !== before.latestId || state.count !== before.count)) return { error: 'latest_message_mismatch' };
    if (!buttons.length) return { error: enter ? 'enter_to_send_mode' : 'send_button_not_found' };
    if (buttons.length !== 1) return { error: 'send_button_ambiguous' };
    const composer = controls.composer;
    if (phase === 'submit') {
      if (!${phase === 'submit' ? matchesPromptExpression(message) : 'false'}) return { error: 'draft_mismatch' };
      if (buttons[0].matches(':disabled,[aria-disabled="true"]')) return { error: 'send_button_disabled' };
      buttons[0].click();
      return { clicked: true };
    }
    if (!empty) return { error: 'existing_draft' };
    if (phase === 'focus') {
      composer.focus();
      if (document.activeElement !== composer) return { error: 'composer_focus_failed' };
    }
    return { state };
  })()`;
}

function blocked(reason) {
  if (reason === 'auth_required') throw new AuthRequiredError(LINKEDIN_DOMAIN);
  const hint = reason === 'enter_to_send_mode'
    ? 'Choose "Click Send" from the composer options before trying again.'
    : 'Check the open thread, recipient, latest message, draft and Send button.';
  throw new CommandExecutionError(`LinkedIn safe-send blocked: ${reason}`, hint);
}

function unknownResult() {
  return new CliError('command_result_unknown', 'LinkedIn did not confirm a new message.',
    'Check the intended thread before sending again. The message may already have been sent.');
}

cli({
  site: 'linkedin',
  name: 'safe-send',
  access: 'write',
  description: 'Fail-closed LinkedIn message sender that verifies exact thread, recipient, and latest message before filling/sending',
  domain: LINKEDIN_DOMAIN,
  strategy: Strategy.UI,
  browser: true,
  navigateBefore: false,
  args: [
    { name: 'thread-url', required: true, help: 'Exact LinkedIn messaging thread URL to open and verify' },
    { name: 'expected-name', required: true, help: 'Expected visible recipient name in the active thread header' },
    { name: 'message', required: true, help: 'Message body to send or dry-run' },
    { name: 'expected-last-text', help: 'Substring expected in the currently visible latest conversation context' },
    { name: 'expected-last-hash', help: 'SHA-256 hash of expected latest visible message text' },
    { name: 'send', type: 'bool', default: false, help: 'Actually click Send. Default is dry-run verification only.' },
    { name: 'screenshot', type: 'bool', default: false, help: 'Capture a screenshot during verification' },
  ],
  columns: ['status', 'recipient', 'reason', 'thread_url', 'message_chars', 'screenshot'],
  func: async (page, args) => {
    if (!page) throw new CommandExecutionError('Browser session required for linkedin safe-send');

    const threadUrl = canonicalizeLinkedInThreadUrl(args['thread-url']);
    const expectedName = normalizeName(args['expected-name']);
    const message = String(args.message ?? '').replace(/\r\n?/g, '\n');
    if (!threadUrl) throw new ArgumentError('--thread-url must identify an exact LinkedIn messaging thread.');
    if (!expectedName || !message.trim()) throw new ArgumentError('--expected-name and --message must be non-empty.');
    const expectedText = normalizeWhitespace(args['expected-last-text']).toLowerCase();
    const expectedHash = normalizeWhitespace(args['expected-last-hash']);

    await page.goto(threadUrl);
    const check = async (phase, before) => {
      const script = actionScript(threadUrl, phase, before, message);
      const read = phase === 'probe' || phase === 'confirm';
      return unwrapEvaluateResult(await (read ? page.evaluate(script) : evaluateOnce(page, script)));
    };
    let probe;
    for (let attempt = 0; attempt < 12; attempt++) {
      probe = await check('probe');
      if (!['composer_not_found', 'thread_not_found', 'recipient_header_mismatch', 'send_button_not_found'].includes(probe?.error)) break;
      await page.sleep(0.5);
    }
    if (!probe?.state) blocked(probe?.error || 'thread_not_found');
    const before = probe.state;
    if (normalizeName(before.recipient) !== expectedName) blocked('recipient_header_mismatch');
    if ((expectedText && !before.latest.toLowerCase().includes(expectedText))
        || (expectedHash && (!before.latest || createHash('sha256').update(before.latest).digest('hex') !== expectedHash))) {
      blocked('latest_message_mismatch');
    }

    const screenshot = args.screenshot && typeof page.screenshot === 'function'
      ? await page.screenshot({ fullPage: false }) : '';
    const row = {
      recipient: before.recipient, reason: 'verified', thread_url: threadUrl,
      message_chars: message.length, screenshot: screenshot ? 'captured' : '',
    };
    if (args.send !== true) return [{ status: 'verified_dry_run', ...row }];

    const focused = await check('focus', before);
    if (!focused?.state) blocked(focused?.error || 'composer_focus_failed');
    await page.insertText(message);
    const sent = await check('submit', before).catch(() => { throw unknownResult(); });
    if (sent?.error) blocked(sent.error);
    if (!sent?.clicked) throw unknownResult();
    for (let attempt = 0; attempt < 12; attempt++) {
      const result = await check('confirm', before).catch(() => null);
      if (!result || result.error) break;
      if (result.confirmed) return [{ status: 'sent', ...row }];
      await page.sleep(0.5);
    }
    throw unknownResult();
  },
});
