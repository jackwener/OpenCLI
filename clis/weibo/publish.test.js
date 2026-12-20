import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { getRegistry } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { wrapForEval } from '@jackwener/opencli/browser/utils';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    statSync: vi.fn((p) => {
      if (String(p).includes('missing')) return undefined;
      return { isFile: () => !String(p).includes('directory') };
    }),
  };
});

vi.mock('node:path', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    resolve: vi.fn((p) => `/abs/${p}`),
    extname: vi.fn((p) => {
      const m = String(p).match(/\.[^.]+$/);
      return m ? m[0] : '';
    }),
  };
});

import './publish.js';

function makePage({ evaluateResults = [], evaluateWithArgsResults = [], overrides = {} } = {}) {
  const evaluate = vi.fn();
  for (const result of evaluateResults) {
    evaluate.mockResolvedValueOnce(result);
  }
  evaluate.mockResolvedValue({ ok: true });

  const evaluateWithArgs = vi.fn();
  for (const result of evaluateWithArgsResults) {
    evaluateWithArgs.mockResolvedValueOnce(result);
  }
  evaluateWithArgs.mockResolvedValue(null);

  return {
    goto: vi.fn().mockResolvedValue(undefined),
    wait: vi.fn().mockResolvedValue(undefined),
    evaluate,
    evaluateWithArgs,
    setFileInput: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('weibo publish command', () => {
  const getCommand = () => getRegistry().get('weibo/publish');

  it('publishes a text-only post when the UI reports success', async () => {
    const command = getCommand();
    const page = makePage({
      evaluateResults: [
        '123456',
        { ok: true },
        { found: true, visible: true, rectTop: 100 },
        { ok: true, label: '发送' },
        { ok: true, message: '发送成功' },
      ],
      evaluateWithArgsResults: [
        { ok: true, valueLength: 5 },
      ],
    });

    const result = await command.func(page, { text: 'hello' });

    expect(result).toEqual([{ status: 'success', message: '发送成功', text: 'hello' }]);
    expect(page.goto).toHaveBeenCalledWith('https://weibo.com', { waitUntil: 'load', settleMs: 2000 });
    expect(page.evaluate.mock.calls[2][0]).toContain('有什么新鲜事');
    expect(page.evaluate.mock.calls[2][0]).toContain('textarea._input_13iqr_8');
    expect(page.evaluateWithArgs.mock.calls[0][0]).toContain('有什么新鲜事');
  });

  it('uploads up to nine images before publishing', async () => {
    const command = getCommand();
    const page = makePage({
      evaluateResults: [
        '123456',
        { ok: true },
        { found: true, visible: true, rectTop: 100 },
        true,
        { ok: true, label: '发送' },
        { ok: true, message: '发送成功' },
      ],
      evaluateWithArgsResults: [
        { ok: true, count: 2 },
        { ok: true, valueLength: 11 },
      ],
    });

    await command.func(page, { text: 'with images', images: 'a.png,b.webp' });

    expect(page.evaluate.mock.calls[3][0]).toContain(JSON.stringify('input[type="file"][class*="_file_"]'));
    expect(page.setFileInput).toHaveBeenCalledWith(
      ['/abs/a.png', '/abs/b.webp'],
      '[data-opencli-weibo-file-input="1"]',
    );
  });

  it('maps auth failures to AuthRequiredError', async () => {
    const command = getCommand();
    const page = makePage({ evaluateResults: [null, null] });

    await expect(command.func(page, { text: 'hello' })).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it('validates text and image arguments before navigation', async () => {
    const command = getCommand();
    const page = makePage();

    await expect(command.func(page, { text: '   ' })).rejects.toBeInstanceOf(ArgumentError);
    await expect(command.func(page, { text: 'hi', images: 'a.bmp' })).rejects.toBeInstanceOf(ArgumentError);
    await expect(command.func(page, { text: 'hi', images: 'missing.png' })).rejects.toBeInstanceOf(ArgumentError);
    await expect(command.func(page, { text: 'hi', images: '1.png,2.png,3.png,4.png,5.png,6.png,7.png,8.png,9.png,10.png' })).rejects.toBeInstanceOf(ArgumentError);
    expect(page.goto).not.toHaveBeenCalled();
  });

  it('throws CommandExecutionError when compose cannot be opened', async () => {
    const command = getCommand();
    const page = makePage({
      evaluateResults: ['123456', { ok: false, message: 'Could not find 发微博 button' }],
    });

    await expect(command.func(page, { text: 'hello' })).rejects.toBeInstanceOf(CommandExecutionError);
  });

  it('throws CommandExecutionError when upload readiness is not proven', async () => {
    const command = getCommand();
    const page = makePage({
      evaluateResults: [
        '123456',
        { ok: true },
        { found: true, visible: true, rectTop: 100 },
        true,
      ],
      evaluateWithArgsResults: [null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null],
    });

    await expect(command.func(page, { text: 'hello', images: 'a.png' })).rejects.toBeInstanceOf(CommandExecutionError);
  });

  it('throws CommandExecutionError when publish result is unclear or failed', async () => {
    const command = getCommand();
    const page = makePage({
      evaluateResults: [
        '123456',
        { ok: true },
        { found: true, visible: true, rectTop: 100 },
        { ok: true, label: '发送' },
        { ok: false, message: '内容违规' },
      ],
      evaluateWithArgsResults: [
        { ok: true, valueLength: 5 },
      ],
    });

    await expect(command.func(page, { text: 'hello' })).rejects.toBeInstanceOf(CommandExecutionError);
  });

  it('does not treat editor close as positive publish proof', async () => {
    const command = getCommand();
    // Step 8 polls up to SUBMIT_TIMEOUT_MS / SUBMIT_POLL_MS iterations
    // (= 20000 / 500 = 40 in upstream). Derive the window programmatically
    // so the test stays aligned with the implementation if the timeout
    // changes, and override the makePage default { ok: true } fallback that
    // would otherwise satisfy the success-marker break.
    const SUBMIT_POLL_ITERATIONS = Math.ceil(20_000 / 500);
    const page = makePage({
      evaluateResults: [
        '123456',
        { ok: true },
        { found: true, visible: true, rectTop: 100 },
        { ok: true, label: '发送' },
        ...Array(SUBMIT_POLL_ITERATIONS).fill(null),
      ],
      evaluateWithArgsResults: [
        { ok: true, valueLength: 5 },
      ],
    });

    await expect(command.func(page, { text: 'hello' })).rejects.toBeInstanceOf(CommandExecutionError);

    const submitScript = page.evaluate.mock.calls.at(-1)[0];
    expect(submitScript).not.toContain('Editor closed after publish');
    expect(submitScript).toContain('发布成功');
  });
  it('unwraps Browser Bridge { session, data } envelopes across evaluate and evaluateWithArgs steps', async () => {
    const command = getCommand();
    const env = (data) => ({ session: 'site:weibo:test', data });
    const page = makePage({
      evaluateResults: [
        env('123456'),
        env({ ok: true, beforeCount: 1 }),
        env({ found: true, visible: true, rectTop: 100, count: 2 }),
        env(true),
        env({ ok: true, label: '发送' }),
        env(null),
        env({ ok: true, message: '发布成功' }),
      ],
      evaluateWithArgsResults: [
        env(null),
        env({ ok: true, count: 1 }),
        env({ ok: true, valueLength: 14 }),
      ],
    });

    const result = await command.func(page, { text: 'enveloped post', images: 'a.png' });

    expect(result).toEqual([{ status: 'success', message: '发布成功', text: 'enveloped post' }]);
  });
});

describe('weibo publish DOM composer scoping', () => {
  const getCommand = () => getRegistry().get('weibo/publish');
  const doms = [];

  afterEach(() => {
    for (const dom of doms.splice(0)) dom.window.close();
  });

  function setVisible(el, visible, rectTop = 100) {
    Object.defineProperty(el, 'offsetParent', {
      configurable: true,
      get: () => (visible ? el.ownerDocument.body : null),
    });
    el.getBoundingClientRect = () => ({ top: rectTop, left: 10, width: 120, height: 36 });
  }

  function buildComposerHtml(id, { hasFileInput = true, initialText = '', staticUploadControl = false } = {}) {
    return `
      <div class="_box_vkpry_2" data-test-composer="${id}">
        <div class="_box1_vkpry_6">
          <div class="wbpro-form _wbproform_1rz8r_2">
            <textarea placeholder="有什么新鲜事想分享给大家？" class="_input_1rz8r_8">${initialText}</textarea>
          </div>
        </div>
        <div class="_box2_vkpry_14 grayTheme">
          <div class="picbed-wrap" style="display: none;">
            <div class="u-col-3">
              <div class="woo-box-item-inlineBlock">
                <div class="_picbed_1syq3_2" title="添加">
                  <div class="_box_hqmwy_2">
                    ${hasFileInput ? '<input type="file" class="_file_hqmwy_20" accept="image/*" multiple>' : ''}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div class="grayTheme">
          <div class="woo-box-flex">
            ${staticUploadControl ? '<div class="upload-trigger"><span class="upload-icon">上传图片</span></div>' : ''}
            <div class="woo-picture-main"><img alt="定时微博" src="https://h5.sinaimg.cn/upload/100/1474/2023/08/14/huiyuan.png" class="woo-picture-img"></div>
            <div class="_check_2z30i_81">
              <button class="woo-button-main _btn_2z30i_68" ${initialText ? '' : 'disabled'}>发送</button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function createWeiboDomFixture({
    homeStripDraft = '',
    modalHasFileInput = true,
    modalMountDelayWaits = 0,
    mountModalOnClick = true,
    uploadDelayWaits = 0,
    uploadAddsPreview = true,
    closeModalAfterUpload = false,
    nestedImgItemPreview = false,
    staggerNestedUpload = false,
    staticUploadControl = false,
    wrapEnvelopes = false,
  } = {}) {
    const dom = new JSDOM(`
      <div id="app">
        <header><button title="发微博">发微博</button></header>
        <main id="homeWrap">
          <div class="woo-panel-main _publishCard_1ishf_14">
            ${buildComposerHtml('home-strip', { hasFileInput: true, initialText: homeStripDraft })}
          </div>
          <section class="feed-list">
            <div class="woo-picture-main"><img class="woo-picture-img" src="https://wx1.sinaimg.cn/feed-1.jpg"></div>
            <div class="woo-picture-main"><img class="woo-picture-img" src="https://wx1.sinaimg.cn/feed-2.jpg"></div>
            <div class="woo-picture-main"><img class="woo-picture-img" src="https://wx1.sinaimg.cn/feed-3.jpg"></div>
            <div class="woo-picture-main"><img class="woo-picture-img" src="https://wx1.sinaimg.cn/feed-4.jpg"></div>
            <div class="woo-picture-main"><img class="woo-picture-img" src="https://wx1.sinaimg.cn/feed-5.jpg"></div>
          </section>
        </main>
      </div>
    `, { url: 'https://weibo.com/', runScripts: 'outside-only' });
    doms.push(dom);

    const { window } = dom;
    const { document } = window;
    const app = document.querySelector('#app');
    app.__vue_app__ = { config: { globalProperties: { $store: { state: { config: { config: { uid: '123456' } } } } } } };

    const state = {
      submissions: [],
      uploadsByComposer: { 'home-strip': [], modal: [] },
      uploadPollsEvaluated: 0,
      pendingModalMountWaits: -1,
      pendingUploadFinish: null,
      pendingUploadSteps: [],
    };

    function wireComposer(composerEl, rectTop) {
      const id = composerEl.getAttribute('data-test-composer');
      const ta = composerEl.querySelector('textarea');
      const btn = composerEl.querySelector('button');
      const fileInput = composerEl.querySelector('input[type="file"]');
      setVisible(ta, true, rectTop);
      setVisible(btn, true, rectTop + 90);
      for (const uploadEl of composerEl.querySelectorAll('.upload-trigger, .upload-icon')) {
        setVisible(uploadEl, true, rectTop + 80);
      }
      if (fileInput) {
        // Real Weibo hides the picbed container (display: none) until files are selected.
        setVisible(fileInput, false, 0);
      }

      const syncSendEnabled = () => {
        btn.disabled = ta.value.trim().length === 0 && state.uploadsByComposer[id].length === 0;
      };
      ta.addEventListener('input', syncSendEnabled);
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        state.submissions.push({
          composer: id,
          text: ta.value,
          files: [...state.uploadsByComposer[id]],
        });
        const toast = document.createElement('div');
        toast.className = 'woo-toast';
        toast.textContent = '发布成功';
        toast.innerText = '发布成功';
        document.body.appendChild(toast);
      });
    }

    const openBtn = document.querySelector('button[title="发微博"]');
    setVisible(openBtn, true, 20);
    wireComposer(document.querySelector('[data-test-composer="home-strip"]'), 93);

    function mountModal() {
      if (document.querySelector('[data-test-composer="modal"]')) return;
      const modalWrap = document.createElement('div');
      modalWrap.className = 'woo-modal-wrap';
      modalWrap.innerHTML = `<div class="woo-modal-main"><div class="wbpro-layer"><div>${buildComposerHtml('modal', { hasFileInput: modalHasFileInput, staticUploadControl })}</div></div></div>`;
      document.body.appendChild(modalWrap);
      wireComposer(modalWrap.querySelector('[data-test-composer="modal"]'), 432);
    }

    openBtn.addEventListener('click', () => {
      if (!mountModalOnClick) return;
      if (modalMountDelayWaits <= 0) {
        mountModal();
      } else {
        state.pendingModalMountWaits = modalMountDelayWaits;
      }
    });

    const maybeWrap = (value) => (wrapEnvelopes ? { session: 'site:weibo:test', data: value } : value);

    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      wait: vi.fn(async () => {
        if (state.pendingModalMountWaits > 0) {
          state.pendingModalMountWaits -= 1;
          if (state.pendingModalMountWaits === 0) mountModal();
        }
        if (state.pendingUploadFinish) {
          state.pendingUploadFinish.remainingWaits -= 1;
          if (state.pendingUploadFinish.remainingWaits <= 0) {
            const { finish } = state.pendingUploadFinish;
            state.pendingUploadFinish = null;
            finish();
          }
        }
        if (state.pendingUploadSteps.length > 0) {
          const next = state.pendingUploadSteps[0];
          next.remainingWaits -= 1;
          if (next.remainingWaits <= 0) {
            state.pendingUploadSteps.shift();
            next.run();
          }
        }
      }),
      evaluate: vi.fn(async (script) => maybeWrap(window.eval(wrapForEval(script)))),
      evaluateWithArgs: vi.fn(async (script, args) => {
        if (typeof args?.expected === 'number') {
          state.uploadPollsEvaluated += 1;
        }
        const decls = Object.entries(args)
          .map(([k, v]) => `const ${k} = ${JSON.stringify(v)};`)
          .join('\n');
        const res = window.eval(`{\n${decls}\n${script}\n}`);
        if (closeModalAfterUpload && res?.ok && typeof res.count === 'number') {
          document.querySelector('.woo-modal-wrap')?.remove();
        }
        return maybeWrap(res);
      }),
      setFileInput: vi.fn(async (files, selector) => {
        // Mirrors extension/src/cdp.ts: document.querySelector(selector).click()
        const input = document.querySelector(selector || 'input[type="file"]');
        if (!input) throw new Error(`No element found matching selector: ${selector}`);
        const composerEl = input.closest('[data-test-composer]');
        const id = composerEl.getAttribute('data-test-composer');
        const picbedWrap = composerEl.querySelector('.picbed-wrap');
        picbedWrap.style.display = 'block';

        if (!uploadAddsPreview) {
          return;
        }

        const appendPreview = (file) => {
          state.uploadsByComposer[id].push(file);
          const tile = document.createElement('div');
          if (nestedImgItemPreview) {
            tile.className = 'imgItem';
            tile.innerHTML = `<img class="pic" src="blob:${file}">`;
          } else {
            tile.className = 'woo-picture-main _pic_1syq3_2';
            tile.innerHTML = `<img class="woo-picture-img" src="blob:${file}">`;
          }
          picbedWrap.appendChild(tile);
          composerEl.querySelector('button').disabled = false;
        };

        if (staggerNestedUpload && files.length > 1) {
          // Render the first nested <div class="imgItem"><img class="pic"></div> immediately
          // and delay remaining files by 2 polls so double-counting would short-circuit early.
          appendPreview(files[0]);
          state.pendingUploadSteps.push({
            remainingWaits: 2,
            run: () => {
              for (const file of files.slice(1)) {
                appendPreview(file);
              }
            },
          });
          return;
        }

        const loadingEl = document.createElement('div');
        loadingEl.className = '_loading_1syq3_25';
        loadingEl.innerHTML = '<div class="woo-spinner-main"></div>';
        setVisible(loadingEl, true, 460);
        picbedWrap.appendChild(loadingEl);

        const finish = () => {
          loadingEl.remove();
          for (const file of files) {
            appendPreview(file);
          }
        };

        if (uploadDelayWaits <= 0) {
          finish();
        } else {
          state.pendingUploadFinish = { remainingWaits: uploadDelayWaits, finish };
        }
      }),
    };

    return { dom, document, page, state };
  }

  it('uploads images, inserts text, and clicks send inside the same compose modal when the home-feed strip is also present', async () => {
    const command = getCommand();
    const { document, page, state } = createWeiboDomFixture();

    const result = await command.func(page, {
      text: 'Hello modal with 3 images',
      images: 'a.jpg,b.png,c.webp',
    });

    expect(result).toEqual([{ status: 'success', message: '发布成功', text: 'Hello modal with 3 images' }]);
    expect(state.submissions).toEqual([{
      composer: 'modal',
      text: 'Hello modal with 3 images',
      files: ['/abs/a.jpg', '/abs/b.png', '/abs/c.webp'],
    }]);
    expect(state.uploadsByComposer['home-strip']).toEqual([]);
    expect(document.querySelector('[data-opencli-weibo-composer]')).toBeNull();
    expect(document.querySelector('[data-opencli-weibo-file-input]')).toBeNull();
    expect(document.querySelector('[data-opencli-weibo-existing-pic]')).toBeNull();
  });

  it('waits for modal image uploads instead of short-circuiting on homepage feed images or composer toolbar icons', async () => {
    const command = getCommand();
    const { page, state } = createWeiboDomFixture({ uploadDelayWaits: 3 });

    const result = await command.func(page, {
      text: 'Wait for real upload',
      images: 'only-one.png',
    });

    expect(result).toEqual([{ status: 'success', message: '发布成功', text: 'Wait for real upload' }]);
    expect(state.uploadPollsEvaluated).toBe(3);
    expect(state.submissions).toEqual([{
      composer: 'modal',
      text: 'Wait for real upload',
      files: ['/abs/only-one.png'],
    }]);
  });

  it('submits the modal composer rather than a home-feed strip with a pre-existing draft', async () => {
    const command = getCommand();
    const { page, state } = createWeiboDomFixture({ homeStripDraft: 'unrelated draft in home strip' });

    const result = await command.func(page, { text: 'Fresh modal text' });

    expect(result).toEqual([{ status: 'success', message: '发布成功', text: 'Fresh modal text' }]);
    expect(state.submissions).toEqual([{
      composer: 'modal',
      text: 'Fresh modal text',
      files: [],
    }]);
  });

  it('waits for the compose modal to mount above the home-feed strip before pinning the active composer', async () => {
    const command = getCommand();
    const { page, state } = createWeiboDomFixture({ modalMountDelayWaits: 2 });

    const result = await command.func(page, {
      text: 'Mounted asynchronously',
      images: 'pic.jpg',
    });

    expect(result).toEqual([{ status: 'success', message: '发布成功', text: 'Mounted asynchronously' }]);
    expect(state.submissions).toEqual([{
      composer: 'modal',
      text: 'Mounted asynchronously',
      files: ['/abs/pic.jpg'],
    }]);
  });

  it('fails loudly if the active modal lacks a file input instead of falling back to the home-feed strip', async () => {
    const command = getCommand();
    const { page, state } = createWeiboDomFixture({ modalHasFileInput: false });

    await expect(command.func(page, {
      text: 'Should not leak to home strip',
      images: 'a.jpg',
    })).rejects.toBeInstanceOf(CommandExecutionError);

    expect(page.setFileInput).not.toHaveBeenCalled();
    expect(state.uploadsByComposer['home-strip']).toEqual([]);
    expect(state.submissions).toEqual([]);
  });

  it('fails loudly if the compose modal closes after upload instead of falling back to the home-feed strip', async () => {
    const command = getCommand();
    const { page, state } = createWeiboDomFixture({ closeModalAfterUpload: true });

    await expect(command.func(page, {
      text: 'Must not publish text-only via home strip',
      images: 'a.jpg',
    })).rejects.toBeInstanceOf(CommandExecutionError);

    expect(state.submissions).toEqual([]);
  });

  it('does not treat pre-existing toolbar VIP icons or feed images as uploaded photos when no preview renders', async () => {
    const command = getCommand();
    const { page, state } = createWeiboDomFixture({ uploadAddsPreview: false });

    await expect(command.func(page, {
      text: 'Upload silently dropped',
      images: 'a.png',
    })).rejects.toBeInstanceOf(CommandExecutionError);

    expect(state.submissions).toEqual([]);
  });

  it('falls back to the single visible inline composer if clicking compose does not mount a second modal', async () => {
    const command = getCommand();
    const { page, state } = createWeiboDomFixture({ mountModalOnClick: false });

    const result = await command.func(page, {
      text: 'Inline-only layout',
      images: 'single.png',
    });

    expect(result).toEqual([{ status: 'success', message: '发布成功', text: 'Inline-only layout' }]);
    expect(state.submissions).toEqual([{
      composer: 'home-strip',
      text: 'Inline-only layout',
      files: ['/abs/single.png'],
    }]);
  });

  it('deduplicates nested ancestor/descendant matches in UPLOAD_PIC_SELECTOR so one thumbnail is not counted twice', async () => {
    const command = getCommand();
    const { page, state } = createWeiboDomFixture({
      nestedImgItemPreview: true,
      staggerNestedUpload: true,
    });

    const result = await command.func(page, {
      text: 'Two nested thumbnails',
      images: 'first.jpg,second.png',
    });

    expect(result).toEqual([{ status: 'success', message: '发布成功', text: 'Two nested thumbnails' }]);
    expect(state.uploadPollsEvaluated).toBe(2);
    expect(state.submissions).toEqual([{
      composer: 'modal',
      text: 'Two nested thumbnails',
      files: ['/abs/first.jpg', '/abs/second.png'],
    }]);
  });

  it('snapshots pre-existing visible UPLOADING_SELECTOR nodes so static upload controls do not stall readiness polling', async () => {
    const command = getCommand();
    const { document, page, state } = createWeiboDomFixture({
      staticUploadControl: true,
      uploadDelayWaits: 2,
      wrapEnvelopes: true,
    });

    const result = await command.func(page, {
      text: 'Static upload button present',
      images: 'photo.jpg',
    });

    expect(result).toEqual([{ status: 'success', message: '发布成功', text: 'Static upload button present' }]);
    expect(state.uploadPollsEvaluated).toBe(2);
    expect(state.submissions).toEqual([{
      composer: 'modal',
      text: 'Static upload button present',
      files: ['/abs/photo.jpg'],
    }]);
    expect(document.querySelector('[data-opencli-weibo-existing-uploading]')).toBeNull();
  });

  it('waits across a slower compose modal mount (within widened COMPOSE_MODAL_WAIT_POLLS)', async () => {
    const command = getCommand();
    const { page, state } = createWeiboDomFixture({ modalMountDelayWaits: 7 });

    const result = await command.func(page, {
      text: 'Slow modal mount',
      images: 'slow.png',
    });

    expect(result).toEqual([{ status: 'success', message: '发布成功', text: 'Slow modal mount' }]);
    expect(state.submissions).toEqual([{
      composer: 'modal',
      text: 'Slow modal mount',
      files: ['/abs/slow.png'],
    }]);
  });
});
