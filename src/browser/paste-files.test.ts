import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import { ArgumentError } from '../errors.js';
import {
  buildCleanupPasteStagingJs,
  buildPasteDispatchJs,
  buildStagePasteChunkJs,
  inferPasteMimeType,
  MAX_PASTE_FILES,
  PASTE_CHUNK_BYTES,
  preparePasteFiles,
  validatePasteFilePaths,
} from './paste-files.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-paste-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function installDataTransferPolyfill(win: JSDOM['window']): void {
  if (typeof (win as unknown as { DataTransfer?: unknown }).DataTransfer === 'function') return;
  class FakeDataTransfer {
    private _files: File[] = [];
    items = {
      add: (file: File) => {
        this._files.push(file);
      },
    };
    get files(): FileList {
      const list = this._files as unknown as FileList & { item: (i: number) => File | null };
      list.item = (i: number) => this._files[i] ?? null;
      return list;
    }
  }
  (win as unknown as { DataTransfer: unknown }).DataTransfer = FakeDataTransfer;
}

describe('paste-files validation and preparation (#1843)', () => {
  it('infers common MIME types and falls back to application/octet-stream', () => {
    expect(inferPasteMimeType('/tmp/shot.PNG')).toBe('image/png');
    expect(inferPasteMimeType('/tmp/doc.pdf')).toBe('application/pdf');
    expect(inferPasteMimeType('/tmp/data.json')).toBe('application/json');
    expect(inferPasteMimeType('/tmp/archive.bin')).toBe('application/octet-stream');
  });

  it('rejects empty input, missing paths, directories, and > MAX_PASTE_FILES upfront', () => {
    const dir = makeTempDir();
    const emptyRes = validatePasteFilePaths([]);
    expect('error' in emptyRes && emptyRes.error.code).toBe('usage_error');

    const missingRes = validatePasteFilePaths([path.join(dir, 'nope.png')]);
    expect('error' in missingRes && missingRes.error.code).toBe('file_not_found');

    const dirRes = validatePasteFilePaths([dir]);
    expect('error' in dirRes && dirRes.error.code).toBe('not_a_file');

    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'hi');
    const tooManyRes = validatePasteFilePaths(Array.from({ length: MAX_PASTE_FILES + 1 }, () => file));
    expect('error' in tooManyRes && tooManyRes.error.code).toBe('too_many_files');

    expect(() => preparePasteFiles([path.join(dir, 'nope.png')])).toThrow(ArgumentError);
  });

  it('chunks files larger than PASTE_CHUNK_BYTES and keeps small files in one chunk', () => {
    const dir = makeTempDir();
    const small = path.join(dir, 'small.txt');
    const large = path.join(dir, 'large.png');
    fs.writeFileSync(small, 'hello');
    fs.writeFileSync(large, Buffer.alloc(PASTE_CHUNK_BYTES + 123, 0x41));

    const prepared = preparePasteFiles([small, large]);
    expect(prepared.files).toHaveLength(2);
    expect(prepared.files[0].chunks).toHaveLength(1);
    expect(prepared.files[0].mime).toBe('text/plain');
    expect(prepared.files[1].chunks).toHaveLength(2);
    expect(prepared.files[1].mime).toBe('image/png');
    expect(prepared.totalBytes).toBe(5 + PASTE_CHUNK_BYTES + 123);
  });
});

describe('paste-files JSDOM dispatch (#1843)', () => {
  it('dispatches a single-round-trip paste event with multiple files onto the focused element', async () => {
    const dir = makeTempDir();
    const f1 = path.join(dir, 'note.txt');
    const f2 = path.join(dir, 'pixel.png');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fs.writeFileSync(f1, 'hello paste');
    fs.writeFileSync(f2, pngBytes);

    const prepared = preparePasteFiles([f1, f2]);
    const dom = new JSDOM('<!doctype html><textarea id="editor"></textarea>', { runScripts: 'outside-only' });
    installDataTransferPolyfill(dom.window);

    const editor = dom.window.document.getElementById('editor') as HTMLTextAreaElement;
    editor.focus();

    let receivedFiles: Array<{ name: string; type: string; bytes: Uint8Array }> = [];
    editor.addEventListener('paste', (event: Event) => {
      event.preventDefault();
      const dt = (event as ClipboardEvent).clipboardData;
      const out: Array<{ name: string; type: string; bytes: Uint8Array }> = [];
      if (dt?.files) {
        for (let i = 0; i < dt.files.length; i++) {
          const file = dt.files[i];
          out.push({ name: file.name, type: file.type, bytes: new Uint8Array() });
        }
      }
      receivedFiles = out;
      (dom.window as unknown as { __captured?: FileList | null }).__captured = dt?.files ?? null;
    });

    const script = buildPasteDispatchJs(
      null,
      prepared.files.map((f) => ({
        name: f.name,
        mime: f.mime,
        lastModified: f.lastModified,
        chunkCount: f.chunks.length,
        inlineChunks: f.chunks,
      })),
      false,
    );
    const result = dom.window.eval(script) as Record<string, unknown>;

    expect(result).toEqual({
      ok: true,
      files: 2,
      file_names: ['note.txt', 'pixel.png'],
      target_tag: 'textarea',
      focused: true,
      default_prevented: true,
    });
    expect(receivedFiles.map((f) => [f.name, f.type])).toEqual([
      ['note.txt', 'text/plain'],
      ['pixel.png', 'image/png'],
    ]);
    const captured = (dom.window as unknown as { __captured: FileList }).__captured;
    expect(await captured[0].text()).toBe('hello paste');
    expect(Buffer.from(await captured[1].arrayBuffer())).toEqual(pngBytes);
  });

  it('reconstructs staged chunks, focuses explicit window.__resolved target, and cleans up staging', async () => {
    const dir = makeTempDir();
    const payload = Buffer.alloc(PASTE_CHUNK_BYTES + 64, 0x6b);
    const bigFile = path.join(dir, 'big.bin');
    fs.writeFileSync(bigFile, payload);
    const prepared = preparePasteFiles([bigFile]);

    const dom = new JSDOM('<!doctype html><div id="composer" tabindex="0"></div>', { runScripts: 'outside-only' });
    installDataTransferPolyfill(dom.window);

    const composer = dom.window.document.getElementById('composer') as HTMLDivElement;
    (dom.window as unknown as { __resolved: Element }).__resolved = composer;

    let capturedFile: File | null = null;
    composer.addEventListener('paste', (event: Event) => {
      capturedFile = (event as ClipboardEvent).clipboardData?.files?.[0] ?? null;
    });

    const stagingKey = '__opencli_paste_test_key';
    for (const chunk of prepared.files[0].chunks) {
      dom.window.eval(buildStagePasteChunkJs(stagingKey, 0, chunk));
    }

    const result = dom.window.eval(
      buildPasteDispatchJs(
        stagingKey,
        [{
          name: prepared.files[0].name,
          mime: prepared.files[0].mime,
          lastModified: prepared.files[0].lastModified,
          chunkCount: prepared.files[0].chunks.length,
        }],
        true,
      ),
    ) as Record<string, unknown>;

    expect(result).toEqual({
      ok: true,
      files: 1,
      file_names: ['big.bin'],
      target_tag: 'div',
      focused: true,
      default_prevented: false,
    });
    expect(capturedFile).not.toBeNull();
    expect(Buffer.from(await capturedFile!.arrayBuffer())).toEqual(payload);
    // Staging global must be cleaned up automatically after dispatch.
    expect((dom.window as unknown as Record<string, unknown>)[stagingKey]).toBeUndefined();
    expect(dom.window.eval(buildCleanupPasteStagingJs(stagingKey))).toBe(true);
  });
});
