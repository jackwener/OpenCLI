import { expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { newCommand } from './new.js';
import { sendMessage } from './utils.js';

function fixture(html, path = '/a/chat/s/previous') {
  const { window } = new JSDOM(`<textarea placeholder="Ask DeepSeek"></textarea>${html}`, {
    url: 'https://chat.deepseek.com' + path, runScripts: 'outside-only',
  });
  const page = { goto: vi.fn(), wait: vi.fn(), evaluate: (script) => window.eval(script) };
  return { page, window };
}

it.each(['开启新对话 ⌘J', 'New chat', '開啟新對話'])('leaves a restored thread via %s and ignores history links', async label => {
  const { page, window } = fixture(`<a href="/a/chat/s/recent">New chat</a>
    <div class="ds-message"><button>New chat</button></div><button id="start" aria-label="${label}"></button>`);
  const clicked = [];
  window.document.addEventListener('click', event => {
    event.preventDefault();
    clicked.push(event.target.id);
    if (event.target.id === 'start') {
      window.history.replaceState({}, '', '/');
      window.document.querySelector('.ds-message').remove();
    }
  });
  await expect(newCommand.func(page)).resolves.toEqual([{ Status: 'New chat started' }]);
  expect(clicked).toEqual(['start']);
});

it.each(['/a/chat/s/old', '/', '/sign_in'])('cannot report a fresh chat on %s with old messages or no usable control', async path => {
  const { page } = fixture('<div class="ds-message">old</div><a href="/a/chat/s/old">New chat</a>', path);
  await expect(newCommand.func(page)).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
});

it('refuses a delayed restore between typing and clicking send', async () => {
  const { page, window } = fixture('<button class="ds-button--primary"><svg></svg></button>', '/');
  const clicked = vi.fn();
  window.document.addEventListener('click', clicked);
  window.document.execCommand = () => true;
  window.setTimeout = (done) => {
    window.history.replaceState({}, '', '/a/chat/s/old');
    done();
  };
  await expect(sendMessage(page, 'test', true)).resolves.toMatchObject({ ok: false });
  expect(clicked).not.toHaveBeenCalled();
});
