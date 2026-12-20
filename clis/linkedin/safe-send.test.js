import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { getRegistry } from '@jackwener/opencli/registry';
import './safe-send.js';

const threadUrl = 'https://www.linkedin.com/messaging/thread/synthetic/';
const args = { 'thread-url': threadUrl, 'expected-name': 'Ada Test', message: 'first\n\n- second' };
const command = getRegistry().get('linkedin/safe-send');
const windows = [];
afterEach(() => { for (const w of windows.splice(0)) w.close(); });

function fixture({ action = '<button type="button">Send</button>', draft = '', name = 'Ada Test' } = {}) {
  const dom = new JSDOM(`<aside><a href="/in/test/">Ada Test</a><button>Send</button><p>private sidebar text</p></aside>
      <main><section class="msg-thread">
        <a class="msg-thread__link-to-profile" href="/in/person/">${name}</a>
        <div class="msg-s-event-listitem__body">older message</div>
        <div class="msg-s-event-listitem__body">latest message</div>
        <form class="msg-form">
          <div class="msg-form__contenteditable" contenteditable="true" role="textbox" tabindex="0">${draft}</div>
          ${action}
        </form>
      </section></main>`, { url: threadUrl, runScripts: 'outside-only' });
  const { window } = dom;
  windows.push(window);
  const { document } = window;
  Object.defineProperty(window.HTMLElement.prototype, 'offsetParent', {
    get() { return this.closest('[hidden]') ? null : document.body; },
  });
  const composer = document.querySelector('[contenteditable]');
  const wrong = vi.fn();
  document.querySelector('aside button').onclick = wrong;
  const send = document.querySelector('form button');
  const click = vi.fn();
  if (send) send.onclick = click;
  const evaluate = async script => window.eval(String(script));
  const page = {
    goto: vi.fn(async url => dom.reconfigure({ url })),
    wait: vi.fn(), sleep: vi.fn(),
    evaluate: vi.fn(evaluate), evaluateOnce: vi.fn(evaluate),
    insertText: vi.fn(async text => { document.activeElement.textContent = text; }),
  };
  return { page, dom, document, composer, click, wrong };
}

describe('LinkedIn safe-send', () => {
  it('rejects invalid thread URLs before navigation', async () => {
    const { page } = fixture();
    await expect(command.func(page, { ...args, 'thread-url': 'https://www.linkedin.com/feed/' })).rejects.toMatchObject({ code: 'ARGUMENT' });
    expect(page.goto).not.toHaveBeenCalled();
  });

  it('checks the active thread and predicts the write without modifying the composer', async () => {
    const { page, composer, click, wrong } = fixture({ name: 'Ada Test • 1st' });
    const hash = createHash('sha256').update('latest message').digest('hex');
    const rows = await command.func(page, { ...args, 'expected-last-hash': hash, 'expected-last-text': 'latest' });
    expect(rows[0]).toMatchObject({ status: 'verified_dry_run', message_chars: args.message.length });
    expect(composer.textContent).toBe('');
    expect(page.insertText).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    expect(wrong).not.toHaveBeenCalled();
  });

  it.each([
    [{ action: '' }, {}, 'send_button_not_found'],
    [{ action: '<button hidden>Send</button>' }, {}, 'send_button_not_found'],
    [{ action: '<span>Press Enter to Send</span>' }, {}, 'enter_to_send_mode'],
    [{ action: '<button>Send</button><button>Send</button>' }, {}, 'ambiguous'],
    [{ draft: 'Existing draft' }, {}, 'draft'],
    [{ name: 'Another Person' }, {}, 'recipient_header_mismatch'],
    [{}, { 'expected-last-text': 'older message' }, 'latest_message_mismatch'],
    [{}, { 'expected-last-hash': 'outdated' }, 'latest_message_mismatch'],
  ])('blocks before typing in dry-run and send mode (%j, %j)', async (options, overrides, reason) => {
    const { page, composer, click, wrong } = fixture(options);
    for (const send of [false, true]) {
      const error = await command.func(page, { ...args, ...overrides, send }).catch(e => e);
      expect(error).toMatchObject({ code: 'COMMAND_EXEC', message: expect.stringContaining(reason) });
      expect(error.hint || '').not.toContain('private sidebar text');
    }
    expect(composer.textContent).toBe(options.draft || '');
    expect(page.insertText).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    expect(wrong).not.toHaveBeenCalled();
  });

  it.each(['two editors', 'no results', 'logged out'])('blocks on %s without disclosing the page text', async problem => {
    const { page, document, composer, click } = fixture();
    if (problem === 'two editors') composer.after(composer.cloneNode(true));
    if (problem !== 'two editors') {
      const warning = document.createElement('div');
      warning.setAttribute('role', 'alert');
      warning.textContent = problem === 'logged out' ? 'Sign in' : 'No results found';
      document.body.append(warning);
      document.body.innerText = warning.textContent;
    }
    const error = await command.func(page, { ...args, send: true }).catch(e => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.hint || '').not.toContain('private sidebar text');
    expect(page.insertText).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });

  it('does not interpret conversation text as a login wall', async () => {
    const { page, document } = fixture();
    document.querySelector('.msg-s-event-listitem__body').textContent = 'Sign in and check for no results found';
    document.body.innerText = document.body.textContent;
    await expect(command.func(page, args)).resolves.toMatchObject([{ status: 'verified_dry_run' }]);
  });

  it.each(['msg-s-message-group--other', 'unclassified'])('does not count %s as an outgoing acknowledgment', async groupClass => {
    const { page, document, composer, click } = fixture();
    click.mockImplementationOnce(() => {
      const group = document.createElement('div');
      group.className = groupClass;
      const body = document.createElement('div');
      body.className = 'msg-s-event-listitem__body';
      body.textContent = composer.textContent;
      group.append(body);
      document.querySelector('.msg-thread').append(group);
      composer.textContent = '';
    });
    await expect(command.func(page, { ...args, send: true })).rejects.toMatchObject({ code: 'command_result_unknown' });
    expect(click).toHaveBeenCalledTimes(1);
  });

  it.each(['recipient', 'draft', 'latest', 'route'])('rechecks %s before the click', async change => {
    const { page, dom, document, composer, click, wrong } = fixture();
    page.insertText.mockImplementationOnce(async text => {
      composer.textContent = change === 'draft' ? 'first - second' : text;
      if (change === 'recipient') document.querySelector('.msg-thread__link-to-profile').textContent = 'Other';
      if (change === 'latest') document.querySelectorAll('.msg-s-event-listitem__body')[1].textContent = 'Changed';
      if (change === 'route') dom.reconfigure({ url: threadUrl + 'other/' });
    });
    await expect(command.func(page, { ...args, send: true })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(page.insertText).toHaveBeenCalledExactlyOnceWith(args.message);
    expect(click).not.toHaveBeenCalled();
    expect(wrong).not.toHaveBeenCalled();
  });

  it('clicks only the local button once and verifies a new rendered message', async () => {
    const { page, document, composer, click, wrong } = fixture();
    click.mockImplementationOnce(() => {
      const body = document.createElement('div');
      body.className = 'msg-s-event-listitem__body msg-s-event-listitem--self';
      body.textContent = composer.textContent;
      document.querySelector('.msg-thread').append(body);
      composer.textContent = '';
    });
    const result = await command.func(page, { ...args, send: true });
    expect(result[0]).toMatchObject({ status: 'sent', recipient: 'Ada Test', thread_url: threadUrl });
    expect(page.insertText).toHaveBeenCalledExactlyOnceWith(args.message);
    expect(click).toHaveBeenCalledTimes(1);
    expect(wrong).not.toHaveBeenCalled();
  });

  it('does not claim success or click again without evidence of a new message', async () => {
    const { page, click, wrong } = fixture();
    await expect(command.func(page, { ...args, send: true })).rejects.toMatchObject({ code: 'command_result_unknown' });
    expect(click).toHaveBeenCalledTimes(1);
    expect(wrong).not.toHaveBeenCalled();
  });
});

it.each(['revealed', 'duplicate id'])('rejects a %s message even if its text and author match', async change => {
  const { page, composer, click, document } = fixture();
  const last = document.querySelectorAll('.msg-s-event-listitem__body')[1];
  last.setAttribute('data-event-urn', 'old');
  const body = document.createElement('div');
  body.className = 'msg-s-event-listitem__body msg-s-event-listitem--self';
  body.textContent = args.message;
  body.hidden = true;
  if (change === 'revealed') last.after(body);
  else body.setAttribute('data-event-urn', 'old');
  click.mockImplementationOnce(() => {
    last.after(body);
    body.hidden = false;
    composer.textContent = '';
  });
  await expect(command.func(page, { ...args, send: true })).rejects.toMatchObject({ code: 'command_result_unknown' });
  expect(click).toHaveBeenCalledTimes(1);
});