import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { getRegistry } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import './safe-send.js';

const {
  normalizeName,
  hashText,
  assessThreadSafety,
  assessSendMode,
  buildSendModeScript,
} = await import('./safe-send.js').then((m) => m.__test__);

function evaluateSendMode(html) {
  const dom = new JSDOM(html, { url: 'https://www.linkedin.com/messaging/thread/lokesh/', runScripts: 'outside-only' });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get() {
      return this.dataset.hidden === 'true' ? null : dom.window.document.body;
    },
  });
  try { return dom.window.eval(buildSendModeScript()); } finally { dom.window.close(); }
}

function makeFakePage(probe, sendMode = { composerFound: true, hasSendButton: true }) {
  let composerText = probe.composerText || '';
  return {
    goto: vi.fn(async () => undefined),
    wait: vi.fn(async () => undefined),
    evaluate: vi.fn(async (script) => {
      const text = String(script);
      if (text.includes('__OPENCLI_LINKEDIN_PROBE__')) return probe;
      if (text.includes('__OPENCLI_LINKEDIN_SEND_MODE__')) return sendMode;
      if (text.includes('__OPENCLI_LINKEDIN_FOCUS_COMPOSER__')) return { ok: true, composerText: '' };
      if (text.includes('__OPENCLI_LINKEDIN_READ_COMPOSER__')) return { ok: true, composerText };
      if (text.includes('__OPENCLI_LINKEDIN_CLICK_SEND__')) return { ok: true, sent: true };
      return undefined;
    }),
    insertText: vi.fn(async (text) => {
      composerText = text;
    }),
    pressKey: vi.fn(async () => undefined),
    screenshot: vi.fn(async () => 'base64-screenshot'),
  };
}

describe('linkedin safe-send helpers', () => {
  it('normalizes whitespace and LinkedIn names for exact-ish comparisons', () => {
    expect(normalizeName('Lokesh Ramesh • 1st')).toBe('lokesh ramesh');
  });

  it('fails closed when LinkedIn search produced no results even if a composer is visible', () => {
    const result = assessThreadSafety({
      url: 'https://www.linkedin.com/messaging/thread/bora/',
      headerNames: ['Bora Nicholson'],
      bodyText: "We didn't find anything for Victoria Munoz\nBora Nicholson",
      searchFailure: true,
      composerFound: true,
      latestMessageHash: hashText('hello'),
    }, {
      expectedName: 'Victoria Munoz',
      threadUrl: 'https://www.linkedin.com/messaging/thread/victoria/',
      expectedLastText: 'hello',
    });

    expect(result.ok).toBe(false);
    expect(result.blockReason).toBe('search_failure_visible');
  });

  it('fails closed on recipient header mismatch', () => {
    const result = assessThreadSafety({
      url: 'https://www.linkedin.com/messaging/thread/bora/',
      headerNames: ['Bora Nicholson'],
      bodyText: 'Bora Nicholson\nhello',
      composerFound: true,
      latestMessageHash: hashText('hello'),
    }, {
      expectedName: 'Victoria Munoz',
      expectedLastText: 'hello',
    });

    expect(result.ok).toBe(false);
    expect(result.blockReason).toBe('recipient_header_mismatch');
    expect(result.actualValue).toBe('Bora Nicholson');
  });

  it('fails closed when the stored latest message is no longer visible', () => {
    const result = assessThreadSafety({
      url: 'https://www.linkedin.com/messaging/thread/lokesh/',
      headerNames: ['Lokesh Ramesh'],
      bodyText: 'Lokesh Ramesh\na newer inbound arrived',
      composerFound: true,
      latestMessageHash: hashText('a newer inbound arrived'),
    }, {
      expectedName: 'Lokesh Ramesh',
      expectedLastText: 'old inbound text',
    });

    expect(result.ok).toBe(false);
    expect(result.blockReason).toBe('latest_message_mismatch');
  });

  it('passes only when recipient, thread, latest text, and composer are all verified', () => {
    const result = assessThreadSafety({
      url: 'https://www.linkedin.com/messaging/thread/lokesh/?mini=true',
      headerNames: ['Lokesh Ramesh'],
      bodyText: 'Lokesh Ramesh\nI think outside help would fit best for provider doc follow ups',
      composerFound: true,
      latestMessageHash: hashText('I think outside help would fit best for provider doc follow ups'),
    }, {
      expectedName: 'Lokesh Ramesh',
      threadUrl: 'https://www.linkedin.com/messaging/thread/lokesh/',
      expectedLastText: 'provider doc follow ups',
    });

    expect(result.ok).toBe(true);
    expect(result.blockReason).toBe('verified');
  });
});

describe('linkedin safe-send send-mode detection', () => {
  const composer = '<div class="msg-form__contenteditable" contenteditable="true" role="textbox" aria-label="Write a message…"></div>';

  it('classifies a visible Send button as Click Send mode', () => {
    expect(assessSendMode({ composerFound: true, hasSendButton: true })).toEqual({ ok: true, blockReason: 'click_to_send' });
  });

  it('classifies a composer without a Send button as Enter-to-send mode', () => {
    expect(assessSendMode({ composerFound: true, hasSendButton: false })).toEqual({ ok: false, blockReason: 'enter_to_send_mode' });
  });

  it('fails closed when the composer is missing or the probe returned nothing', () => {
    expect(assessSendMode({ composerFound: false, hasSendButton: true })).toEqual({ ok: false, blockReason: 'composer_not_found' });
    expect(assessSendMode(undefined)).toEqual({ ok: false, blockReason: 'composer_not_found' });
  });

  it('sees the Send button in Click Send mode', () => {
    const result = evaluateSendMode(`<form class="msg-form">${composer}<button class="msg-form__send-button" type="submit" disabled>Send</button></form>`);
    expect(result).toEqual({ composerFound: true, hasSendButton: true });
  });

  it('reports no Send button in Enter-to-send mode', () => {
    const result = evaluateSendMode(`<form class="msg-form">${composer}<p>Press Enter to Send</p><button aria-label="Open send options">…</button></form>`);
    expect(result).toEqual({ composerFound: true, hasSendButton: false });
  });

  it('ignores a hidden Send button', () => {
    const result = evaluateSendMode(`<form class="msg-form">${composer}<button data-hidden="true">Send</button></form>`);
    expect(result).toEqual({ composerFound: true, hasSendButton: false });
  });

  it('reports a missing composer', () => {
    const result = evaluateSendMode('<main><button>Send</button></main>');
    expect(result).toEqual({ composerFound: false, hasSendButton: true });
  });
});

describe('linkedin safe-send command', () => {

  it('does not type or send when verification fails', async () => {
    const command = getRegistry().get('linkedin/safe-send');
    const page = makeFakePage({
      url: 'https://www.linkedin.com/messaging/thread/bora/',
      headerNames: ['Bora Nicholson'],
      bodyText: 'Bora Nicholson',
      composerFound: true,
      searchFailure: false,
    });

    await expect(command.func(page, {
      'thread-url': 'https://www.linkedin.com/messaging/thread/victoria/',
      'expected-name': 'Victoria Munoz',
      message: 'hello victoria',
      send: true,
    })).rejects.toBeInstanceOf(CommandExecutionError);

    expect(page.insertText).not.toHaveBeenCalled();
    expect(page.pressKey).not.toHaveBeenCalled();
  });

  it('rejects non-thread URLs before navigating or typing', async () => {
    const command = getRegistry().get('linkedin/safe-send');
    const page = makeFakePage({});

    await expect(command.func(page, {
      'thread-url': 'https://www.linkedin.com/feed/',
      'expected-name': 'Victoria Munoz',
      message: 'hello victoria',
      send: true,
    })).rejects.toBeInstanceOf(ArgumentError);

    expect(page.goto).not.toHaveBeenCalled();
    expect(page.insertText).not.toHaveBeenCalled();
  });

  it('dry-runs by default after verification without filling or sending', async () => {
    const command = getRegistry().get('linkedin/safe-send');
    const page = makeFakePage({
      url: 'https://www.linkedin.com/messaging/thread/lokesh/',
      headerNames: ['Lokesh Ramesh'],
      bodyText: 'Lokesh Ramesh\nprovider doc follow ups',
      composerFound: true,
      searchFailure: false,
    });

    const rows = await command.func(page, {
      'thread-url': 'https://www.linkedin.com/messaging/thread/lokesh/',
      'expected-name': 'Lokesh Ramesh',
      message: 'both, but starting hands on',
    });

    expect(rows[0]).toMatchObject({ status: 'verified_dry_run', recipient: 'Lokesh Ramesh', reason: 'verified' });
    expect(page.insertText).not.toHaveBeenCalled();
    expect(page.pressKey).not.toHaveBeenCalled();
  });

  it('fills and sends only when --send is explicitly true and post-fill verification matches exactly', async () => {
    const command = getRegistry().get('linkedin/safe-send');
    const page = makeFakePage({
      url: 'https://www.linkedin.com/messaging/thread/lokesh/',
      headerNames: ['Lokesh Ramesh'],
      bodyText: 'Lokesh Ramesh\nprovider doc follow ups',
      composerFound: true,
      searchFailure: false,
    });

    const rows = await command.func(page, {
      'thread-url': 'https://www.linkedin.com/messaging/thread/lokesh/',
      'expected-name': 'Lokesh Ramesh',
      message: 'both, but starting hands on',
      send: true,
    });

    expect(rows[0]).toMatchObject({ status: 'sent', recipient: 'Lokesh Ramesh', reason: 'verified' });
    expect(page.insertText).toHaveBeenCalledWith('both, but starting hands on');
    expect(page.pressKey).not.toHaveBeenCalled();
  });

  const verifiedProbe = {
    url: 'https://www.linkedin.com/messaging/thread/lokesh/',
    headerNames: ['Lokesh Ramesh'],
    bodyText: 'Lokesh Ramesh\nprovider doc follow ups\nPress Enter to Send',
    composerFound: true,
    searchFailure: false,
  };
  const sendArgs = {
    'thread-url': 'https://www.linkedin.com/messaging/thread/lokesh/',
    'expected-name': 'Lokesh Ramesh',
    message: 'both, but starting hands on',
  };
  const isClickSend = (call) => String(call[0]).includes('__OPENCLI_LINKEDIN_CLICK_SEND__');

  it('blocks before typing when the composer is in Enter-to-send mode', async () => {
    const command = getRegistry().get('linkedin/safe-send');
    const page = makeFakePage(verifiedProbe, { composerFound: true, hasSendButton: false });

    const error = await command.func(page, { ...sendArgs, send: true }).catch((e) => e);

    expect(error).toBeInstanceOf(CommandExecutionError);
    expect(error.message).toContain('enter_to_send_mode');
    expect(error.hint).toContain('Click Send');
    expect(page.insertText).not.toHaveBeenCalled();
    expect(page.evaluate.mock.calls.some(isClickSend)).toBe(false);
  });

  it('reports Enter-to-send mode in dry-run too, so the dry run predicts the real send', async () => {
    const command = getRegistry().get('linkedin/safe-send');
    const page = makeFakePage(verifiedProbe, { composerFound: true, hasSendButton: false });

    await expect(command.func(page, sendArgs)).rejects.toThrow(/enter_to_send_mode/);
    expect(page.insertText).not.toHaveBeenCalled();
  });
});
