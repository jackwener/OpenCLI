import { expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { askCommand } from './ask.js';
import { sendCommand } from './send.js';

it.each([askCommand, sendCommand])('preserves the active draft in $name before any input', async command => {
  const dom = new JSDOM('<textarea>unfinished</textarea><button id="flow-end-msg-send"></button>', {
    url: 'https://www.doubao.com/chat/123', runScripts: 'outside-only',
  });
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 2, y: 2, width: 20, height: 20 });
  dom.window.document.elementFromPoint = () => dom.window.document.querySelector('button');
  const page = {
    wait: vi.fn(), evaluate: async script => dom.window.eval(script),
    goto: vi.fn(), click: vi.fn(), typeText: vi.fn(), nativeType: vi.fn(),
  };
  try {
    await expect(command.func(page, { text: 'new', timeout: 1 })).rejects.toThrow(/unsent draft/);
    expect(dom.window.document.querySelector('textarea').value).toBe('unfinished');
    for (const op of [page.goto, page.click, page.typeText, page.nativeType]) expect(op).not.toHaveBeenCalled();
  } finally { dom.window.close(); }
});
